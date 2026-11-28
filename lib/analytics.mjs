import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getHarnessLabels } from './adapters/index.mjs';
import { UUID_RE } from './db.mjs';
import { computeTurnCost, loadPricingCatalog } from './pricing.mjs';
import { syncAllHarnesses } from './sync.mjs';

const VALID_STATUSES = new Set(['all', 'active', 'deleted']);
const WINDOW_MS = {
  '5h': 5 * 3600 * 1000,
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
  '30d': 30 * 24 * 3600 * 1000,
  all: null,
};
const FIXED_WINDOW_DAYS = {
  '5h': 5 / 24,
  '24h': 1,
  '7d': 7,
  '30d': 30,
};

export function statusMatches(rowStatus, filter) {
  if (filter === 'active') return rowStatus === 'active';
  if (filter === 'deleted') return rowStatus === 'deleted' || rowStatus === 'archived';
  return true;
}

function parseJsonArray(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/**
 * Compute prorated subscription plan comparison for any window (5h, 24h, 7d, 30d, or all).
 */
export function computePlanComparison(costWithCache, planUsd, windowKey, minTurnTs, maxTurnTs) {
  if (!planUsd || planUsd <= 0) {
    return {
      planUsd: 0,
      proratedPlanUsd: 0,
      planWindowDays: 0,
      apiValueMultiple: null,
      netSavingsVsPlan: null,
      projectedMonthlyUsd: null,
    };
  }
  let windowDays = FIXED_WINDOW_DAYS[windowKey];
  if (!windowDays) {
    windowDays =
      minTurnTs > 0 && maxTurnTs >= minTurnTs
        ? Math.max(1, (maxTurnTs - minTurnTs) / 86_400_000)
        : 30;
  }
  const proratedPlanUsd = planUsd * (windowDays / 30);
  return {
    planUsd,
    proratedPlanUsd,
    planWindowDays: windowDays,
    apiValueMultiple: proratedPlanUsd > 0 ? costWithCache / proratedPlanUsd : null,
    netSavingsVsPlan: costWithCache - proratedPlanUsd,
    projectedMonthlyUsd: windowDays > 0 ? (costWithCache / windowDays) * 30 : null,
  };
}

/**
 * Walk parent_id, Antigravity swarm members.json, and transcript subagent_refs
 * to attribute a full coordinator + subagent/swarm session tree.
 */
export function discoverSessionTree(rootKey, allSessionsByKey, sessionsByConvId, geminiRoot = join(homedir(), '.gemini')) {
  const root = allSessionsByKey.get(rootKey);
  if (!root) return new Map();

  const roles = new Map([[rootKey, root.role || 'coordinator']]);
  const queue = [rootKey];
  const seen = new Set([rootKey]);
  const isAntigravity = root.harness.startsWith('antigravity_');
  const appDir = root.harness === 'antigravity_cli' ? 'antigravity-cli' : 'antigravity';

  while (queue.length > 0) {
    const curKey = queue.shift();
    const cur = allSessionsByKey.get(curKey);
    if (!cur) continue;

    for (const candidate of allSessionsByKey.values()) {
      if (candidate.parent_id === cur.conversation_id && candidate.harness === cur.harness && !seen.has(candidate.session_key)) {
        seen.add(candidate.session_key);
        roles.set(candidate.session_key, candidate.role || 'subagent');
        queue.push(candidate.session_key);
      }
    }

    if (!isAntigravity || !UUID_RE.test(cur.conversation_id)) continue;

    const membersFile = join(geminiRoot, appDir, 'brain', cur.conversation_id, '.system_generated', 'swarm', 'members.json');
    if (existsSync(membersFile)) {
      try {
        const parsed = JSON.parse(readFileSync(membersFile, 'utf-8'));
        for (const [name, m] of Object.entries(parsed.members || {})) {
          const cid = String(m?.conversation_id || '').trim();
          const match = sessionsByConvId.get(cid);
          if (match && !seen.has(match.session_key)) {
            seen.add(match.session_key);
            roles.set(match.session_key, `swarm:${name}`);
            queue.push(match.session_key);
          }
        }
      } catch {
        // Ignore malformed swarm roster.
      }
    }

    for (const refCid of parseJsonArray(cur.subagent_refs)) {
      const match = sessionsByConvId.get(refCid);
      if (match && !seen.has(match.session_key)) {
        seen.add(match.session_key);
        roles.set(match.session_key, match.role || 'subagent');
        queue.push(match.session_key);
      }
    }
  }
  return roles;
}

function emptyModelAgg(model) {
  return {
    model,
    turns: 0,
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    costWithCache: 0,
    costWithoutCache: 0,
    exactRateTurns: 0,
    contextCliffTurns: 0,
    rateSample: null,
  };
}

function accumulateModelAgg(agg, t, cost) {
  agg.turns += 1;
  agg.inputTokens += t.input_tokens;
  agg.cacheWriteTokens += t.cache_write_tokens;
  agg.cacheWrite5mTokens += t.cache_write_5m_tokens || 0;
  agg.cacheWrite1hTokens += t.cache_write_1h_tokens || 0;
  agg.cacheReadTokens += t.cache_read_tokens;
  agg.outputTokens += t.output_tokens;
  agg.thinkingTokens += t.thinking_tokens || 0;
  agg.costWithCache += cost.costWithCache;
  agg.costWithoutCache += cost.costWithoutCache;
  if (cost.rates.rateSource === 'exact' || cost.rates.rateSource === 'exact_long_context') {
    agg.exactRateTurns += 1;
  }
  if (cost.rates.contextCliffApplied) {
    agg.contextCliffTurns += 1;
  }
  agg.rateSample = cost.rates;
}

function finalizeModelRows(map) {
  return [...map.values()]
    .map((m) => {
      const totIn = m.inputTokens + m.cacheWriteTokens + m.cacheReadTokens;
      return {
        ...m,
        totalInput: totIn,
        grandTotal: totIn + m.outputTokens,
        cacheHitPct: totIn > 0 ? (m.cacheReadTokens / totIn) * 100 : 0,
        cacheSavings: Math.max(0, m.costWithoutCache - m.costWithCache),
      };
    })
    .sort((a, b) => b.grandTotal - a.grandTotal);
}

/**
 * Group chronological turns into contiguous model runs so mid-session switches are clear.
 */
function buildModelTimeline(turns) {
  const segments = [];
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    const model = t.model || 'unknown';
    const tok = t.input_tokens + t.cache_write_tokens + t.cache_read_tokens + t.output_tokens;
    const prev = segments[segments.length - 1];
    if (prev && prev.model === model) {
      prev.endTurn = i + 1;
      prev.turns += 1;
      prev.grandTotal += tok;
      prev.costWithCache += t.costWithCache;
    } else {
      segments.push({
        model,
        startTurn: i + 1,
        endTurn: i + 1,
        turns: 1,
        grandTotal: tok,
        costWithCache: t.costWithCache,
      });
    }
  }
  return segments;
}

export function buildDailySeries(filteredTurns, tier, catalog, days = 7) {
  const now = new Date();
  const buckets = new Map();
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    buckets.set(key, {
      date: key,
      label: d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
      inputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      grandTotal: 0,
      costWithCache: 0,
    });
  }

  for (const t of filteredTurns) {
    const d = new Date(t.ts_ms);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const b = buckets.get(key);
    if (!b) continue;
    const costWithCache = t.costWithCache ?? computeTurnCost(t, tier, catalog).costWithCache;
    b.inputTokens += t.input_tokens;
    b.cacheWriteTokens += t.cache_write_tokens;
    b.cacheReadTokens += t.cache_read_tokens;
    b.outputTokens += t.output_tokens;
    b.grandTotal += t.input_tokens + t.cache_write_tokens + t.cache_read_tokens + t.output_tokens;
    b.costWithCache += costWithCache;
  }
  return [...buckets.values()];
}

function queryTurnsForKeys(ledgerDb, sessionKeys) {
  if (sessionKeys.length === 0) return [];
  const placeholders = sessionKeys.map(() => '?').join(', ');
  return ledgerDb
    .prepare(`SELECT * FROM turns WHERE session_key IN (${placeholders}) ORDER BY ts_ms ASC`)
    .all(...sessionKeys);
}

function loadSessionIndex(ledgerDb) {
  const allSessionRows = ledgerDb.prepare('SELECT * FROM sessions ORDER BY last_ts_ms DESC').all();
  const allSessionsByKey = new Map(allSessionRows.map((r) => [r.session_key, r]));
  const sessionsByConvId = new Map();
  for (const r of allSessionRows) {
    if (!sessionsByConvId.has(r.conversation_id)) {
      sessionsByConvId.set(r.conversation_id, r);
    }
  }
  return { allSessionRows, allSessionsByKey, sessionsByConvId };
}

function computeHeaderCounts(allSessionRows, statusFilter, harnessLabels) {
  const harnessCounts = { all: 0 };
  for (const id of Object.keys(harnessLabels)) harnessCounts[id] = 0;
  const statusCounts = { active: 0, deleted: 0, archived: 0 };

  for (const r of allSessionRows) {
    if (r.status === 'active') statusCounts.active += 1;
    else if (r.status === 'deleted') statusCounts.deleted += 1;
    else statusCounts.archived += 1;
    if (statusMatches(r.status, statusFilter)) {
      harnessCounts.all += 1;
      if (Object.hasOwn(harnessCounts, r.harness)) harnessCounts[r.harness] += 1;
    }
  }
  return { harnessCounts, statusCounts };
}

function buildCurrentSessionPayload(
  ledgerDb,
  targetKey,
  { allSessionsByKey, sessionsByConvId, harnessLabels, tier, catalog, isFallback, isPinnedInspect },
) {
  if (!targetKey || !allSessionsByKey.has(targetKey)) return null;
  const rootRow = allSessionsByKey.get(targetKey);
  const roles = discoverSessionTree(targetKey, allSessionsByKey, sessionsByConvId);
  const treeKeys = [...roles.keys()];
  const treeTurns = queryTurnsForKeys(ledgerDb, treeKeys);

  const turnsBySession = new Map();
  const costBySession = new Map();
  const sessionByModelMap = new Map();
  let unknownModelTurns = 0;
  let unknownModelTokens = 0;
  let outputOnlyTurns = 0;

  for (const t of treeTurns) {
    const cost = computeTurnCost(t, tier, catalog);
    let list = turnsBySession.get(t.session_key);
    if (!list) {
      list = [];
      turnsBySession.set(t.session_key, list);
    }
    list.push({ ...t, ...cost });

    const prev = costBySession.get(t.session_key) || { withCache: 0, withoutCache: 0 };
    prev.withCache += cost.costWithCache;
    prev.withoutCache += cost.costWithoutCache;
    costBySession.set(t.session_key, prev);

    if (!t.is_synthetic) {
      if (t.model === 'unknown') {
        unknownModelTurns += 1;
        unknownModelTokens += t.input_tokens + t.cache_write_tokens + t.cache_read_tokens + t.output_tokens;
      }
      if (t.input_tokens + t.cache_write_tokens + t.cache_read_tokens === 0 && t.output_tokens > 0) {
        outputOnlyTurns += 1;
      }
      let mAgg = sessionByModelMap.get(t.model);
      if (!mAgg) {
        mAgg = emptyModelAgg(t.model);
        sessionByModelMap.set(t.model, mAgg);
      }
      accumulateModelAgg(mAgg, t, cost);
    }
  }

  const agents = [];
  let sTurns = 0;
  let sInput = 0;
  let sCacheWrite = 0;
  let sCacheWrite5m = 0;
  let sCacheWrite1h = 0;
  let sCacheRead = 0;
  let sOutput = 0;
  let sThinking = 0;
  let sCostWith = 0;
  let sCostWithout = 0;
  let minSpan = Infinity;
  let maxSpan = 0;

  for (const [sKey, role] of roles.entries()) {
    const r = allSessionsByKey.get(sKey);
    if (!r || r.turns === 0) continue;
    const cost = costBySession.get(sKey) || { withCache: 0, withoutCache: 0 };
    const totIn = r.input_tokens + r.cache_write_tokens + r.cache_read_tokens;
    sTurns += r.turns;
    sInput += r.input_tokens;
    sCacheWrite += r.cache_write_tokens;
    sCacheWrite5m += Number(r.cache_write_5m_tokens || 0);
    sCacheWrite1h += Number(r.cache_write_1h_tokens || 0);
    sCacheRead += r.cache_read_tokens;
    sOutput += r.output_tokens;
    sThinking += Number(r.thinking_tokens || 0);
    sCostWith += cost.withCache;
    sCostWithout += cost.withoutCache;
    if (r.first_ts_ms && r.first_ts_ms < minSpan) minSpan = r.first_ts_ms;
    if (r.last_ts_ms && r.last_ts_ms > maxSpan) maxSpan = r.last_ts_ms;

    const modelsUsed = parseJsonArray(r.models_json);
    agents.push({
      sessionKey: sKey,
      harness: r.harness,
      harnessLabel: harnessLabels[r.harness] || r.harness,
      conversationId: r.conversation_id,
      role,
      status: r.status,
      workspace: r.workspace || '',
      telemetryMode: r.telemetry_mode || 'full',
      title: r.title || r.conversation_id.slice(0, 8),
      modelsUsed: modelsUsed.length ? modelsUsed : [r.primary_model],
      modelSwitches: Number(r.model_switches || 0),
      turns: r.turns,
      inputTokens: r.input_tokens,
      cacheWriteTokens: r.cache_write_tokens,
      cacheWrite5mTokens: Number(r.cache_write_5m_tokens || 0),
      cacheWrite1hTokens: Number(r.cache_write_1h_tokens || 0),
      cacheReadTokens: r.cache_read_tokens,
      outputTokens: r.output_tokens,
      thinkingTokens: Number(r.thinking_tokens || 0),
      grandTotal: r.grand_total,
      cacheHitPct: totIn > 0 ? (r.cache_read_tokens / totIn) * 100 : 0,
      costWithCache: cost.withCache,
      isCoordinator: sKey === targetKey,
    });
  }

  agents.sort((a, b) => (a.isCoordinator === b.isCoordinator ? b.grandTotal - a.grandTotal : a.isCoordinator ? -1 : 1));

  const concurrent = [];
  if (Number.isFinite(minSpan) && maxSpan > 0) {
    const overlapTurns = ledgerDb
      .prepare('SELECT * FROM turns WHERE ts_ms >= ? AND ts_ms <= ? AND is_synthetic = 0')
      .all(minSpan, maxSpan);
    const overlapMap = new Map();
    for (const t of overlapTurns) {
      if (roles.has(t.session_key)) continue;
      let agg = overlapMap.get(t.session_key);
      if (!agg) {
        agg = { turns: 0, grandTotal: 0, costWithCache: 0 };
        overlapMap.set(t.session_key, agg);
      }
      agg.turns += 1;
      agg.grandTotal += t.input_tokens + t.cache_write_tokens + t.cache_read_tokens + t.output_tokens;
      agg.costWithCache += computeTurnCost(t, tier, catalog).costWithCache;
    }
    for (const [sKey, agg] of overlapMap.entries()) {
      const r = allSessionsByKey.get(sKey);
      if (!r) continue;
      concurrent.push({
        sessionKey: sKey,
        harness: r.harness,
        harnessLabel: harnessLabels[r.harness] || r.harness,
        conversationId: r.conversation_id,
        title: r.title || r.conversation_id.slice(0, 8),
        turns: agg.turns,
        grandTotal: agg.grandTotal,
        costWithCache: agg.costWithCache,
      });
    }
    concurrent.sort((a, b) => b.grandTotal - a.grandTotal);
  }

  const rootTurns = (turnsBySession.get(targetKey) || []).filter((t) => !t.is_synthetic);
  const turnSeries = rootTurns.map((t) => {
    const totIn = t.input_tokens + t.cache_write_tokens + t.cache_read_tokens;
    return {
      idx: t.turn_idx,
      inputTokens: t.input_tokens,
      cacheWriteTokens: t.cache_write_tokens,
      cacheWrite5mTokens: t.cache_write_5m_tokens || 0,
      cacheWrite1hTokens: t.cache_write_1h_tokens || 0,
      cacheReadTokens: t.cache_read_tokens,
      outputTokens: t.output_tokens,
      thinkingTokens: t.thinking_tokens || 0,
      totalInput: totIn,
      cacheHitPct: totIn > 0 ? Math.round((t.cache_read_tokens / totIn) * 1000) / 10 : 0,
      model: t.model,
      costWithCache: t.costWithCache,
      iso: t.iso,
    };
  });

  const sTotalIn = sInput + sCacheWrite + sCacheRead;
  const rootModels = parseJsonArray(rootRow.models_json);
  return {
    sessionKey: targetKey,
    conversationId: rootRow.conversation_id,
    harness: rootRow.harness,
    harnessLabel: harnessLabels[rootRow.harness] || rootRow.harness,
    status: rootRow.status,
    workspace: rootRow.workspace || '',
    telemetryMode: rootRow.telemetry_mode || 'full',
    modelsUsed: rootModels.length ? rootModels : [rootRow.primary_model],
    modelSwitches: Number(rootRow.model_switches || 0),
    modelTimeline: buildModelTimeline(rootTurns),
    isFallback,
    isPinnedInspect,
    title: rootRow.title || rootRow.conversation_id.slice(0, 8),
    totals: {
      agents: agents.length,
      turns: sTurns,
      inputTokens: sInput,
      cacheWriteTokens: sCacheWrite,
      cacheWrite5mTokens: sCacheWrite5m,
      cacheWrite1hTokens: sCacheWrite1h,
      cacheReadTokens: sCacheRead,
      totalInput: sTotalIn,
      outputTokens: sOutput,
      thinkingTokens: sThinking,
      grandTotal: sTotalIn + sOutput,
      cacheHitPct: sTotalIn > 0 ? (sCacheRead / sTotalIn) * 100 : 0,
      costWithCache: sCostWith,
      costWithoutCache: sCostWithout,
      cacheSavings: Math.max(0, sCostWithout - sCostWith),
      unknownModelTurns,
      unknownModelTokens,
      outputOnlyTurns,
    },
    byModel: finalizeModelRows(sessionByModelMap),
    agents,
    concurrent,
    turnSeries,
  };
}

/**
 * Fast-path snapshot focused strictly on the active chat (or pinned inspection target).
 * Example: buildSessionSnapshot(db, { convId, tier: 'auto', etag, syncMeta });
 *
 * @param {import('node:sqlite').DatabaseSync} ledgerDb
 * @param {{
 *   convId?: string,
 *   inspectKey?: string,
 *   tier?: string,
 *   etag?: string,
 *   syncMeta?: { syncing?: boolean, lastSyncedAt?: number, syncSeq?: number },
 * }} [opts]
 */
export function buildSessionSnapshot(
  ledgerDb,
  { convId = '', inspectKey = '', tier = 'auto', etag = '', syncMeta = /** @type {{ syncing?: boolean, lastSyncedAt?: number, syncSeq?: number }} */ ({}) } = {},
) {
  const harnessLabels = getHarnessLabels();
  const catalog = loadPricingCatalog();
  const safeTier = tier === 'mid-high' || tier === 'light' ? tier : 'auto';
  const { allSessionRows, allSessionsByKey, sessionsByConvId } = loadSessionIndex(ledgerDb);
  const { harnessCounts, statusCounts } = computeHeaderCounts(allSessionRows, 'all', harnessLabels);

  let targetKey = '';
  let isFallback = false;
  let waitingForFirstTurn = false;

  if (inspectKey && allSessionsByKey.has(inspectKey)) {
    targetKey = inspectKey;
  } else if (convId && UUID_RE.test(convId)) {
    if (sessionsByConvId.has(convId)) {
      targetKey = sessionsByConvId.get(convId).session_key;
    } else {
      waitingForFirstTurn = true;
    }
  } else if (allSessionRows.length > 0) {
    targetKey = allSessionRows[0].session_key;
    isFallback = true;
  }

  const targetRow = targetKey ? allSessionsByKey.get(targetKey) : null;
  const nextEtag = [
    targetKey || 'none',
    targetRow?.turns || 0,
    targetRow?.last_ts_ms || 0,
    safeTier,
    syncMeta.syncSeq || 0,
    syncMeta.syncing ? 1 : 0,
    waitingForFirstTurn ? 1 : 0,
  ].join('|');

  if (etag && etag === nextEtag) {
    return { unchanged: true, etag: nextEtag };
  }

  const currentSession = targetKey
    ? buildCurrentSessionPayload(ledgerDb, targetKey, {
        allSessionsByKey,
        sessionsByConvId,
        harnessLabels,
        tier: safeTier,
        catalog,
        isFallback,
        isPinnedInspect: Boolean(inspectKey && inspectKey === targetKey),
      })
    : null;

  return {
    generatedAt: Date.now(),
    etag: nextEtag,
    convId,
    waitingForFirstTurn,
    tier: safeTier,
    syncStatus: {
      syncing: Boolean(syncMeta.syncing),
      lastSyncedAt: syncMeta.lastSyncedAt || 0,
      syncSeq: syncMeta.syncSeq || 0,
    },
    harnessCounts,
    statusCounts,
    pricingMeta: {
      source: catalog.source || 'models.dev',
      verifiedAt: catalog.verifiedAt || '',
      fromCache: Boolean(catalog.fromCache),
      modelCount: Object.keys(catalog.models || {}).length,
    },
    currentSession,
  };
}

/**
 * Full multi-agent snapshot with 5h/24h/7d/30d/all windows, prorated plan ROI,
 * workspace breakdowns, and truthful unknown/output-only indicators.
 *
 * Example:
 *   const snap = buildSnapshot(db, { windowKey: '30d', planUsd: 20, workspaceFilter: 'Token-Pulse' });
 *
 * @param {import('node:sqlite').DatabaseSync} ledgerDb
 * @param {{
 *   convId?: string,
 *   inspectKey?: string,
 *   windowKey?: string,
 *   tier?: string,
 *   harnessFilter?: string,
 *   statusFilter?: string,
 *   workspaceFilter?: string,
 *   planUsd?: number,
 *   sync?: boolean,
 *   includeSessions?: boolean,
 *   syncMeta?: { syncing?: boolean, lastSyncedAt?: number, syncSeq?: number },
 * }} [opts]
 */
export function buildSnapshot(
  ledgerDb,
  {
    convId = '',
    inspectKey = '',
    windowKey = '24h',
    tier = 'auto',
    harnessFilter = 'all',
    statusFilter = 'all',
    workspaceFilter = 'all',
    planUsd = 0,
    sync = true,
    includeSessions = true,
    syncMeta = /** @type {{ syncing?: boolean, lastSyncedAt?: number, syncSeq?: number }} */ ({}),
  } = {},
) {
  if (sync) {
    syncAllHarnesses(ledgerDb);
  }

  const harnessLabels = getHarnessLabels();
  const catalog = loadPricingCatalog();
  const safeWindow = Object.hasOwn(WINDOW_MS, windowKey) ? windowKey : '24h';
  const safeTier = tier === 'mid-high' || tier === 'light' ? tier : 'auto';
  const safeHarness = harnessFilter === 'all' || Object.hasOwn(harnessLabels, harnessFilter) ? harnessFilter : 'all';
  const safeStatus = VALID_STATUSES.has(statusFilter) ? statusFilter : 'all';
  const safeWorkspace = String(workspaceFilter || 'all').trim() || 'all';
  const safePlanUsd = Number.isFinite(Number(planUsd)) && Number(planUsd) > 0 ? Number(planUsd) : 0;
  const nowMs = Date.now();
  const minTsMs = WINDOW_MS[safeWindow] ? nowMs - WINDOW_MS[safeWindow] : 0;
  const sevenDaysAgoMs = nowMs - 7 * 24 * 3600 * 1000;

  const { allSessionRows, allSessionsByKey, sessionsByConvId } = loadSessionIndex(ledgerDb);
  const { harnessCounts, statusCounts } = computeHeaderCounts(allSessionRows, safeStatus, harnessLabels);

  const filteredSessions = allSessionRows.filter(
    (r) =>
      (safeHarness === 'all' || r.harness === safeHarness) &&
      statusMatches(r.status, safeStatus) &&
      (safeWorkspace === 'all' || (r.workspace || '') === safeWorkspace),
  );
  const filteredKeySet = new Set(filteredSessions.map((r) => r.session_key));

  const queryStartMs = includeSessions || safeWindow === 'all' ? 0 : Math.min(minTsMs, sevenDaysAgoMs);
  /** @type {Array<{ session_key: string, ts_ms: number, model: string, input_tokens: number, cache_write_tokens: number, cache_write_5m_tokens: number, cache_write_1h_tokens: number, cache_read_tokens: number, output_tokens: number, thinking_tokens: number, is_synthetic: number, inference_geo: string, service_tier: string }>} */
  const selectedTurns = /** @type {Array<{ session_key: string, ts_ms: number, model: string, input_tokens: number, cache_write_tokens: number, cache_write_5m_tokens: number, cache_write_1h_tokens: number, cache_read_tokens: number, output_tokens: number, thinking_tokens: number, is_synthetic: number, inference_geo: string, service_tier: string }>} */ (
    /** @type {unknown} */ (
      queryStartMs > 0
        ? ledgerDb.prepare('SELECT * FROM turns WHERE ts_ms >= ? ORDER BY ts_ms ASC').all(queryStartMs)
        : ledgerDb.prepare('SELECT * FROM turns ORDER BY ts_ms ASC').all()
    )
  );

  const fullCostBySession = new Map();
  const windowTurns = [];
  const dailyTurns = [];

  for (const t of selectedTurns) {
    const cost = computeTurnCost(t, safeTier, catalog);
    if (includeSessions) {
      const prevCost = fullCostBySession.get(t.session_key) || { withCache: 0, withoutCache: 0 };
      prevCost.withCache += cost.costWithCache;
      prevCost.withoutCache += cost.costWithoutCache;
      fullCostBySession.set(t.session_key, prevCost);
    }
    if (filteredKeySet.has(t.session_key) && !t.is_synthetic) {
      if (t.ts_ms >= minTsMs) {
        windowTurns.push({ ...t, ...cost });
      }
      if (t.ts_ms >= sevenDaysAgoMs) {
        dailyTurns.push({ ...t, ...cost });
      }
    }
  }

  const sessions = includeSessions
    ? filteredSessions.map((r) => {
        const totalIn = r.input_tokens + r.cache_write_tokens + r.cache_read_tokens;
        const hitPct = totalIn > 0 ? (r.cache_read_tokens / totalIn) * 100 : 0;
        const cost = fullCostBySession.get(r.session_key) || { withCache: 0, withoutCache: 0 };
        const modelsUsed = parseJsonArray(r.models_json);
        return {
          sessionKey: r.session_key,
          harness: r.harness,
          harnessLabel: harnessLabels[r.harness] || r.harness,
          conversationId: r.conversation_id,
          title: r.title || r.conversation_id.slice(0, 8),
          role: r.role,
          parentId: r.parent_id,
          workspace: r.workspace || '',
          primaryModel: r.primary_model,
          modelsUsed: modelsUsed.length ? modelsUsed : [r.primary_model],
          modelSwitches: Number(r.model_switches || 0),
          status: r.status,
          telemetryMode: r.telemetry_mode || 'full',
          turns: r.turns,
          inputTokens: r.input_tokens,
          cacheWriteTokens: r.cache_write_tokens,
          cacheWrite5mTokens: Number(r.cache_write_5m_tokens || 0),
          cacheWrite1hTokens: Number(r.cache_write_1h_tokens || 0),
          cacheReadTokens: r.cache_read_tokens,
          outputTokens: r.output_tokens,
          thinkingTokens: Number(r.thinking_tokens || 0),
          grandTotal: r.grand_total,
          cacheHitPct: hitPct,
          costWithCache: cost.withCache,
          costWithoutCache: cost.withoutCache,
          cacheSavings: Math.max(0, cost.withoutCache - cost.withCache),
          lastTsMs: r.last_ts_ms,
        };
      })
    : [];

  let targetKey = '';
  let isFallback = false;
  if (inspectKey && allSessionsByKey.has(inspectKey)) {
    targetKey = inspectKey;
  } else if (convId && UUID_RE.test(convId) && sessionsByConvId.has(convId)) {
    targetKey = sessionsByConvId.get(convId).session_key;
  } else if (filteredSessions.length > 0) {
    targetKey = filteredSessions[0].session_key;
    isFallback = true;
  }

  const currentSession = targetKey
    ? buildCurrentSessionPayload(ledgerDb, targetKey, {
        allSessionsByKey,
        sessionsByConvId,
        harnessLabels,
        tier: safeTier,
        catalog,
        isFallback,
        isPinnedInspect: Boolean(inspectKey && inspectKey === targetKey),
      })
    : null;

  let winTurns = 0;
  let winInput = 0;
  let winCacheWrite = 0;
  let winCacheWrite5m = 0;
  let winCacheWrite1h = 0;
  let winCacheRead = 0;
  let winOutput = 0;
  let winThinking = 0;
  let winCostWith = 0;
  let winCostWithout = 0;
  let winUnknownTurns = 0;
  let winUnknownTokens = 0;
  let winOutputOnlyTurns = 0;
  let winOutputOnlyCost = 0;
  let minTurnTs = 0;
  let maxTurnTs = 0;

  const winConvs = new Set();
  const byModelMap = new Map();
  const byHarnessMap = new Map();
  const byWorkspaceMap = new Map();

  for (const t of windowTurns) {
    winTurns += 1;
    winInput += t.input_tokens;
    winCacheWrite += t.cache_write_tokens;
    winCacheWrite5m += t.cache_write_5m_tokens || 0;
    winCacheWrite1h += t.cache_write_1h_tokens || 0;
    winCacheRead += t.cache_read_tokens;
    winOutput += t.output_tokens;
    winThinking += t.thinking_tokens || 0;
    winCostWith += t.costWithCache;
    winCostWithout += t.costWithoutCache;
    winConvs.add(t.session_key);
    if (!minTurnTs || t.ts_ms < minTurnTs) minTurnTs = t.ts_ms;
    if (!maxTurnTs || t.ts_ms > maxTurnTs) maxTurnTs = t.ts_ms;

    if (t.model === 'unknown') {
      winUnknownTurns += 1;
      winUnknownTokens += t.input_tokens + t.cache_write_tokens + t.cache_read_tokens + t.output_tokens;
    }
    if (t.input_tokens + t.cache_write_tokens + t.cache_read_tokens === 0 && t.output_tokens > 0) {
      winOutputOnlyTurns += 1;
      winOutputOnlyCost += t.costWithCache;
    }

    let m = byModelMap.get(t.model);
    if (!m) {
      m = emptyModelAgg(t.model);
      byModelMap.set(t.model, m);
    }
    accumulateModelAgg(m, t, t);

    const sRow = allSessionsByKey.get(t.session_key);
    const hKey = sRow?.harness || 'antigravity_app';
    let h = byHarnessMap.get(hKey);
    if (!h) {
      h = {
        harness: hKey,
        harnessLabel: harnessLabels[hKey] || hKey,
        sessions: new Set(),
        turns: 0,
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costWithCache: 0,
        costWithoutCache: 0,
      };
      byHarnessMap.set(hKey, h);
    }
    h.sessions.add(t.session_key);
    h.turns += 1;
    h.inputTokens += t.input_tokens;
    h.cacheWriteTokens += t.cache_write_tokens;
    h.cacheWrite5mTokens += t.cache_write_5m_tokens || 0;
    h.cacheWrite1hTokens += t.cache_write_1h_tokens || 0;
    h.cacheReadTokens += t.cache_read_tokens;
    h.outputTokens += t.output_tokens;
    h.thinkingTokens += t.thinking_tokens || 0;
    h.costWithCache += t.costWithCache;
    h.costWithoutCache += t.costWithoutCache;

    const wsKey = sRow?.workspace || '(unassigned)';
    let ws = byWorkspaceMap.get(wsKey);
    if (!ws) {
      ws = {
        workspace: wsKey,
        sessions: new Set(),
        turns: 0,
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costWithCache: 0,
      };
      byWorkspaceMap.set(wsKey, ws);
    }
    ws.sessions.add(t.session_key);
    ws.turns += 1;
    ws.inputTokens += t.input_tokens;
    ws.cacheWriteTokens += t.cache_write_tokens;
    ws.cacheReadTokens += t.cache_read_tokens;
    ws.outputTokens += t.output_tokens;
    ws.costWithCache += t.costWithCache;
  }

  const byModel = finalizeModelRows(byModelMap);
  const byHarness = [...byHarnessMap.values()]
    .map((h) => {
      const totIn = h.inputTokens + h.cacheWriteTokens + h.cacheReadTokens;
      return {
        harness: h.harness,
        harnessLabel: h.harnessLabel,
        sessions: h.sessions.size,
        turns: h.turns,
        inputTokens: h.inputTokens,
        cacheWriteTokens: h.cacheWriteTokens,
        cacheWrite5mTokens: h.cacheWrite5mTokens,
        cacheWrite1hTokens: h.cacheWrite1hTokens,
        cacheReadTokens: h.cacheReadTokens,
        outputTokens: h.outputTokens,
        thinkingTokens: h.thinkingTokens,
        grandTotal: totIn + h.outputTokens,
        cacheHitPct: totIn > 0 ? (h.cacheReadTokens / totIn) * 100 : 0,
        costWithCache: h.costWithCache,
        costWithoutCache: h.costWithoutCache,
      };
    })
    .sort((a, b) => b.grandTotal - a.grandTotal);

  const byWorkspace = [...byWorkspaceMap.values()]
    .map((ws) => {
      const totIn = ws.inputTokens + ws.cacheWriteTokens + ws.cacheReadTokens;
      return {
        workspace: ws.workspace,
        sessions: ws.sessions.size,
        turns: ws.turns,
        grandTotal: totIn + ws.outputTokens,
        cacheHitPct: totIn > 0 ? (ws.cacheReadTokens / totIn) * 100 : 0,
        costWithCache: ws.costWithCache,
      };
    })
    .sort((a, b) => b.costWithCache - a.costWithCache);

  const winTotalIn = winInput + winCacheWrite + winCacheRead;
  const planMeta = computePlanComparison(winCostWith, safePlanUsd, safeWindow, minTurnTs, maxTurnTs);

  return {
    generatedAt: nowMs,
    window: safeWindow,
    tier: safeTier,
    harness: safeHarness,
    statusFilter: safeStatus,
    workspaceFilter: safeWorkspace,
    filteredSessionCount: filteredSessions.length,
    planUsd: safePlanUsd,
    syncStatus: {
      syncing: Boolean(syncMeta.syncing),
      lastSyncedAt: syncMeta.lastSyncedAt || 0,
      syncSeq: syncMeta.syncSeq || 0,
    },
    harnessCounts,
    statusCounts,
    pricingMeta: {
      source: catalog.source || 'models.dev',
      verifiedAt: catalog.verifiedAt || '',
      fromCache: Boolean(catalog.fromCache),
      modelCount: Object.keys(catalog.models || {}).length,
    },
    currentSession,
    windowSummary: {
      conversations: winConvs.size,
      turns: winTurns,
      inputTokens: winInput,
      cacheWriteTokens: winCacheWrite,
      cacheWrite5mTokens: winCacheWrite5m,
      cacheWrite1hTokens: winCacheWrite1h,
      cacheReadTokens: winCacheRead,
      totalInput: winTotalIn,
      outputTokens: winOutput,
      thinkingTokens: winThinking,
      grandTotal: winTotalIn + winOutput,
      cacheHitPct: winTotalIn > 0 ? (winCacheRead / winTotalIn) * 100 : 0,
      costWithCache: winCostWith,
      costWithoutCache: winCostWithout,
      cacheSavings: Math.max(0, winCostWithout - winCostWith),
      unknownModelTurns: winUnknownTurns,
      unknownModelTokens: winUnknownTokens,
      outputOnlyTurns: winOutputOnlyTurns,
      outputOnlyCost: winOutputOnlyCost,
      ...planMeta,
      byModel,
      byHarness,
      byWorkspace,
      dailySeries: buildDailySeries(dailyTurns, safeTier, catalog, 7),
    },
    sessions,
  };
}

/**
 * Purge deleted/archived sessions and record tombstones so lingering brain/ files
 * are not re-inserted by background sync.
 */
export function purgeDeletedFromLedger(ledgerDb) {
  const nowMs = Date.now();
  ledgerDb.exec('BEGIN IMMEDIATE');
  try {
    const victims = ledgerDb
      .prepare("SELECT session_key FROM sessions WHERE status IN ('deleted', 'archived')")
      .all();
    const insPurged = ledgerDb.prepare(
      'INSERT OR REPLACE INTO purged_sessions (session_key, purged_at_ms) VALUES (?, ?)',
    );
    for (const v of victims) {
      insPurged.run(v.session_key, nowMs);
    }
    const delTurns = ledgerDb
      .prepare("DELETE FROM turns WHERE session_key IN (SELECT session_key FROM sessions WHERE status IN ('deleted', 'archived'))")
      .run();
    const delSess = ledgerDb
      .prepare("DELETE FROM sessions WHERE status IN ('deleted', 'archived')")
      .run();
    ledgerDb.exec('COMMIT');
    return { purgedSessions: delSess.changes, purgedTurns: delTurns.changes };
  } catch (err) {
    ledgerDb.exec('ROLLBACK');
    throw err;
  }
}
