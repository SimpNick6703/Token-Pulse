import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseAntigravityTranscript } from '../lib/adapters/antigravity.mjs';
import { claudeCodeAdapter, parseClaudeCodeTranscript } from '../lib/adapters/claude_code.mjs';
import { parseCopilotChatSession } from '../lib/adapters/copilot_chat.mjs';
import { parseGeminiCliSession } from '../lib/adapters/gemini_cli.mjs';
import { registerAdapter, getAdapter } from '../lib/adapters/index.mjs';
import { hasPathSegment, workspaceBasename } from '../lib/adapters/shared.mjs';
import {
  buildSessionSnapshot,
  buildSnapshot,
  computePlanComparison,
  discoverSessionTree,
  purgeDeletedFromLedger,
} from '../lib/analytics.mjs';
import { openLedger, PARSER_VERSION, summarizeTurnModels, upsertSession } from '../lib/db.mjs';
import { computeTurnCost, loadPricingCatalog, normalizeModelKey, resolveRates } from '../lib/pricing.mjs';
import { mapModelsDevCost, parseRetryAfterMs, refreshPricingFromOnline } from '../lib/pricing_sync.mjs';
import { syncAllHarnesses, syncAllHarnessesAsync, syncSingleAntigravityTranscript } from '../lib/sync.mjs';

test('pricing normalizes variants, applies 5m vs 1h cache writes, context cliffs, and US geo multiplier', () => {
  const catalog = loadPricingCatalog({ cachePath: '__none__' });

  const hydro = resolveRates('gemini-4-hydrogen-high', { tier: 'auto' }, catalog);
  assert.equal(hydro.matchedModel, 'gemini-4-hydrogen');
  assert.equal(hydro.rateSource, 'exact');
  assert.equal(hydro.input, 1.5);
  assert.equal(hydro.output, 7.5);

  // Haiku 5.5 context cliff above 100k tokens
  const haikuBase = resolveRates('claude-haiku-5-5', { totalContextTokens: 50_000 }, catalog);
  const haikuCliff = resolveRates('claude-haiku-5-5', { totalContextTokens: 150_000 }, catalog);
  assert.equal(haikuBase.input, 0.1);
  assert.equal(haikuCliff.input, 0.5);
  assert.equal(haikuCliff.contextCliffApplied, true);

  // Claude Opus 5.5 1h cache write (2x = $8/M) + US geo multiplier (1.1x)
  const turn = {
    model: 'claude-opus-5-5',
    input_tokens: 1_000_000,
    cache_write_tokens: 1_000_000,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 1_000_000,
    cache_read_tokens: 1_000_000,
    output_tokens: 1_000_000,
    inference_geo: 'us',
  };
  const cost = computeTurnCost(turn, 'auto', catalog);
  // Base sum = 4 + 8 + 0.2 + 20 = 32.2; * 1.1 = 35.42
  assert.ok(Math.abs(cost.costWithCache - 35.42) < 1e-6);
});

test('mapModelsDevCost parses base and context-tier rates', () => {
  const mapped = mapModelsDevCost('google', {
    input: 2,
    output: 12,
    cache_read: 0.2,
    tiers: [{ input: 4, output: 18, cache_read: 0.4, tier: { type: 'context', size: 200000 } }],
  });
  assert.equal(mapped.input, 2);
  assert.equal(mapped.contextTier.threshold, 200000);
  assert.equal(mapped.contextTier.output, 18);
});

test('summarizeTurnModels tracks mid-session model switches and ignores synthetic turns', () => {
  const summary = summarizeTurnModels([
    { model: 'claude-opus-4-6-thinking', isSynthetic: false },
    { model: '<synthetic>', isSynthetic: true },
    { model: 'gemini-4-hydrogen-high', isSynthetic: false },
    { model: 'gemini-3.8-flash-high', isSynthetic: false },
  ]);
  assert.deepEqual(summary.orderedModels, [
    'claude-opus-4-6-thinking',
    'gemini-4-hydrogen-high',
    'gemini-3.8-flash-high',
  ]);
  assert.equal(summary.modelSwitches, 2);
});

test('adapters decode Claude 1h/thinking, Gemini CLI thoughts/tool, Copilot mixed summaries, and AGY turns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-adapters-'));
  try {
    // 1. Claude Code
    const clPath = join(dir, 'claude.jsonl');
    const sampleCwd = join(dir, 'my-app');
    writeFileSync(
      clPath,
      [
        JSON.stringify({
          cwd: sampleCwd,
          slug: 'cool-slug',
          timestamp: '2026-11-28T01:00:00Z',
          message: {
            id: 'm1',
            model: 'claude-opus-5-5',
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 1000,
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
              cache_read_input_tokens: 5000,
              output_tokens: 300,
              output_tokens_details: { thinking_tokens: 200 },
              inference_geo: 'us',
            },
          },
        }),
        JSON.stringify({
          cwd: sampleCwd,
          timestamp: '2026-11-28T01:01:00Z',
          message: {
            id: 'm2',
            model: '<synthetic>',
            usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
          },
        }),
      ].join('\n'),
    );
    const cl = parseClaudeCodeTranscript(clPath);
    assert.equal(cl.turns.length, 2);
    assert.equal(cl.turns[0].cacheWrite1hTokens, 1000);
    assert.equal(cl.turns[0].thinkingTokens, 200);
    assert.equal(cl.turns[0].inferenceGeo, 'us');
    assert.equal(cl.turns[1].isSynthetic, true);

    // 2. Gemini CLI
    const gmPath = join(dir, 'session-1.json');
    writeFileSync(
      gmPath,
      JSON.stringify({
        projectHash: 'abcd1234',
        messages: [
          {
            timestamp: '2026-11-28T01:02:00Z',
            model: 'gemini-2.5-pro',
            tokens: { input: 1200, cached: 800, output: 100, thoughts: 50, tool: 25 },
          },
        ],
      }),
    );
    const gm = parseGeminiCliSession(gmPath);
    assert.equal(gm.turns[0].inputTokens, 400);
    assert.equal(gm.turns[0].cacheReadTokens, 800);
    assert.equal(gm.turns[0].outputTokens, 175);
    assert.equal(gm.turns[0].thinkingTokens, 50);
    assert.equal(gm.turns[0].toolTokens, 25);

    // 3. Copilot Chat with model switch + compaction summary usage
    const cpPath = join(dir, 'cp.jsonl');
    writeFileSync(
      cpPath,
      [
        JSON.stringify({
          kind: 0,
          v: {
            sessionId: 'cp-1',
            creationDate: 1777234187897,
            inputState: { selectedModel: { identifier: 'copilot/gemini-3-flash-preview' } },
            requests: [],
          },
        }),
        JSON.stringify({
          kind: 2,
          k: ['requests'],
          v: [{ timestamp: 1777234200000, completionTokens: 250 }],
        }),
        JSON.stringify({
          kind: 1,
          k: ['inputState', 'selectedModel'],
          v: { identifier: 'copilot/gemini-3.1-pro-preview' },
        }),
        JSON.stringify({
          kind: 2,
          k: ['requests'],
          v: [{ timestamp: 1777234300000, completionTokens: 500 }],
        }),
        JSON.stringify({
          kind: 1,
          k: ['requests', 1, 'result'],
          v: {
            metadata: {
              cacheKey: 'file:///home/user/repo-name',
              summaries: [
                { usage: { prompt_tokens: 10000, completion_tokens: 400, prompt_tokens_details: { cached_tokens: 8000 } } },
              ],
            },
          },
        }),
      ].join('\n'),
    );
    const cp = parseCopilotChatSession(cpPath);
    assert.equal(cp.workspace, 'repo-name');
    assert.equal(cp.telemetryMode, 'mixed');
    assert.equal(cp.turns[0].model, 'gemini-3-flash-preview');
    assert.equal(cp.turns[1].model, 'gemini-3.1-pro-preview');
    assert.equal(cp.turns[2].inputTokens, 2000);
    assert.equal(cp.turns[2].cacheReadTokens, 8000);

    // 4. Antigravity
    const agPath = join(dir, 'transcript.jsonl');
    writeFileSync(
      agPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-28T01:05:00Z',
          model: 'gemini-4-hydrogen-high',
          input_tokens: 1000,
          cache_read_tokens: 9000,
          output_tokens: 400,
        }),
      ].join('\n'),
    );
    const ag = parseAntigravityTranscript('11111111-1111-1111-1111-111111111111', agPath);
    assert.equal(ag.turns.length, 1);
    assert.equal(ag.turns[0].cacheReadTokens, 9000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite ledger upsert, custom plug-and-play adapter sync, and snapshot ROI work end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-db-'));
  try {
    const db = openLedger(join(dir, 'ledger.sqlite'));
    const customFile = join(dir, 'custom.json');
    writeFileSync(customFile, 'ok');

    const customAdapter = {
      id: 'custom_test',
      label: 'Custom Agent',
      telemetryMode: 'full',
      discoverFiles: () => [{ convId: 'sess-1', filePath: customFile }],
      parseFile: () => ({
        conversationId: 'sess-1',
        title: 'Multi-model test',
        role: 'main',
        parentId: '',
        workspace: 'demo',
        status: 'active',
        turns: [
          {
            tsMs: Date.now() - 1000,
            iso: new Date().toISOString(),
            model: 'claude-opus-5-5',
            inputTokens: 1_000_000,
            cacheWriteTokens: 0,
            cacheWrite5mTokens: 0,
            cacheWrite1hTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 500_000,
          },
          {
            tsMs: Date.now(),
            iso: new Date().toISOString(),
            model: 'gemini-4-hydrogen-high',
            inputTokens: 1_000_000,
            cacheWriteTokens: 0,
            cacheWrite5mTokens: 0,
            cacheWrite1hTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          },
        ],
      }),
    };

    syncAllHarnesses(db, { adapters: [customAdapter] });

    registerAdapter(customAdapter);
    assert.ok(getAdapter('custom_test'));

    const snap = buildSnapshot(db, {
      windowKey: '24h',
      tier: 'auto',
      harnessFilter: 'custom_test',
      planUsd: 20,
      sync: false,
    });

    assert.equal(snap.currentSession.modelSwitches, 1);
    assert.equal(snap.currentSession.byModel.length, 2);
    // Opus 5.5: $4 + 0.5*$20 = $14; Hydrogen: $1.5 => $15.5 total
    // Over 24h, $20/mo plan prorates to $20 * (1/30) = $0.6667 => 23.25x API value
    assert.ok(Math.abs(snap.windowSummary.costWithCache - 15.5) < 1e-6);
    assert.ok(Math.abs(snap.windowSummary.apiValueMultiple - 23.25) < 1e-6);
    const snap30 = buildSnapshot(db, {
      windowKey: '30d',
      tier: 'auto',
      harnessFilter: 'custom_test',
      planUsd: 20,
      sync: false,
    });
    assert.ok(Math.abs(snap30.windowSummary.apiValueMultiple - 0.775) < 1e-6);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('async sync and buildSessionSnapshot support waiting state and ETag short-circuit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-async-'));
  try {
    const db = openLedger(join(dir, 'ledger.sqlite'));
    const f = join(dir, 't.json');
    writeFileSync(f, '1');
    const adapter = {
      id: 'custom_async',
      label: 'Custom Async',
      telemetryMode: 'full',
      discoverFiles: () => [{ convId: '11111111-1111-1111-1111-111111111111', filePath: f }],
      parseFile: () => ({
        conversationId: '11111111-1111-1111-1111-111111111111',
        title: 'Async Chat',
        role: 'main',
        parentId: '',
        workspace: 'demo',
        status: 'active',
        turns: [
          {
            tsMs: Date.now(),
            iso: new Date().toISOString(),
            model: 'gemini-4-hydrogen-high',
            inputTokens: 1000,
            cacheWriteTokens: 0,
            cacheReadTokens: 9000,
            outputTokens: 200,
          },
        ],
      }),
    };
    const res = await syncAllHarnessesAsync(db, { adapters: [adapter] });
    assert.equal(res.changed, 1);

    const waiting = buildSessionSnapshot(db, {
      convId: '22222222-2222-2222-2222-222222222222',
    });
    assert.equal(waiting.waitingForFirstTurn, true);
    assert.equal(waiting.currentSession, null);

    const active = buildSessionSnapshot(db, {
      convId: '11111111-1111-1111-1111-111111111111',
    });
    assert.equal(active.currentSession.title, 'Async Chat');
    assert.ok(active.etag);

    const cached = buildSessionSnapshot(db, {
      convId: '11111111-1111-1111-1111-111111111111',
      etag: active.etag,
    });
    assert.equal(cached.unchanged, true);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pricing sync handles ETag 304, cooldown throttling, and HTTP 429 Retry-After backoff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ratelimit-'));
  try {
    const cachePath = join(dir, 'pricing-cache.json');
    assert.equal(parseRetryAfterMs('45'), 45_000);
    assert.equal(parseRetryAfterMs('1'), 5_000); // clamped minimum

    let calls = 0;
    const okFetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ anthropic: { models: { 'claude-opus-5-5': { cost: { input: 4, output: 20 } } } } }),
        { status: 200, headers: { etag: '"v1"', 'last-modified': 'Sat, 28 Nov 2026 00:00:00 GMT' } },
      );
    };
    const r1 = await refreshPricingFromOnline({ cachePath, fetchImpl: okFetch, minIntervalMs: 60_000 });
    assert.equal(r1.ok, true);
    assert.equal(r1.updatedModels, 1);

    // Within cooldown: does not hit network
    const r2 = await refreshPricingFromOnline({ cachePath, fetchImpl: okFetch, minIntervalMs: 60_000 });
    assert.equal(r2.throttled, true);
    assert.equal(calls, 1);

    // Conditional 304 Not Modified when cooldown bypassed
    const r3 = await refreshPricingFromOnline({
      cachePath,
      minIntervalMs: 0,
      fetchImpl: async (_url, init) => {
        assert.equal(init.headers['If-None-Match'], '"v1"');
        return new Response(null, { status: 304 });
      },
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.notModified, true);

    // 429 Retry-After blocks subsequent calls without hitting network
    let rateCalls = 0;
    const r429 = await refreshPricingFromOnline({
      cachePath,
      minIntervalMs: 0,
      fetchImpl: async () => {
        rateCalls += 1;
        return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '120' } });
      },
    });
    assert.equal(r429.ok, false);
    assert.equal(r429.rateLimited, true);
    assert.equal(r429.retryAfterSec, 120);

    const rBlocked = await refreshPricingFromOnline({
      cachePath,
      minIntervalMs: 0,
      fetchImpl: async () => {
        rateCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(rBlocked.rateLimited, true);
    assert.equal(rateCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite v1 schema migrates cleanly to v3 and backfills parser_version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-migrate-'));
  try {
    const dbPath = join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE sessions (
        session_key TEXT PRIMARY KEY,
        harness TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        title TEXT NOT NULL,
        role TEXT NOT NULL,
        parent_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        primary_model TEXT NOT NULL,
        models_json TEXT NOT NULL,
        model_switches INTEGER NOT NULL,
        status TEXT NOT NULL,
        telemetry_mode TEXT NOT NULL,
        source_path TEXT NOT NULL,
        source_mtime_ms REAL NOT NULL,
        source_size INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        turn_idx INTEGER NOT NULL,
        ts_ms INTEGER NOT NULL,
        iso TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL
      );
    `);
    legacy.close();

    const db = openLedger(dbPath);
    try {
      const sessCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
      assert.equal(sessCols.has('subagent_refs'), true);

      const turnCols = new Set(db.prepare('PRAGMA table_info(turns)').all().map((c) => c.name));
      for (const col of ['cache_write_5m_tokens', 'cache_write_1h_tokens', 'thinking_tokens', 'tool_tokens', 'inference_geo', 'service_tier', 'is_synthetic']) {
        assert.equal(turnCols.has(col), true, `missing migrated turn column ${col}`);
      }

      const purgedExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='purged_sessions'")
        .get();
      assert.ok(purgedExists);

      syncAllHarnesses(db, {
        geminiRoot: join(dir, 'empty-gem'),
        claudeProjectsDir: join(dir, 'empty-claude'),
        copilotStorageDir: join(dir, 'empty-vsc'),
        force: true,
      });
      const verRow = db.prepare("SELECT value FROM meta WHERE key = 'parser_version'").get();
      assert.equal(verRow?.value, String(PARSER_VERSION));
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('purge tombstones prevent re-ingestion and Stop sync honors 15s grace window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-purge-grace-'));
  try {
    const db = openLedger(join(dir, 'ledger.sqlite'));
    try {
      const convActive = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const convPurged = '11111111-2222-4333-8444-555555555555';
      const gemRoot = join(dir, '.gemini');
      const activeTranscript = join(gemRoot, 'antigravity', 'brain', convActive, '.system_generated', 'logs', 'transcript.jsonl');
      const purgedTranscript = join(gemRoot, 'antigravity', 'brain', convPurged, '.system_generated', 'logs', 'transcript.jsonl');
      mkdirSync(join(gemRoot, 'antigravity', 'brain', convActive, '.system_generated', 'logs'), { recursive: true });
      mkdirSync(join(gemRoot, 'antigravity', 'brain', convPurged, '.system_generated', 'logs'), { recursive: true });

      const sampleLine = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-hydrogen-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
      });
      writeFileSync(activeTranscript, `${sampleLine}\n`);
      writeFileSync(purgedTranscript, `${sampleLine}\n`);

      // Seed an empty conversation_summaries DB without convActive so !meta is true;
      // recentlyWritten (<15s) keeps convActive status='active' via syncSingleAntigravityTranscript.
      const dbDir = join(gemRoot, 'antigravity');
      const convDb = new DatabaseSync(join(dbDir, 'conversation_summaries.db'));
      convDb.exec(
        'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, agent_name TEXT, parent_conversation_id TEXT, workspace_uris TEXT);',
      );
      convDb.close();

      const didSync = syncSingleAntigravityTranscript(db, activeTranscript, convActive, 'antigravity_app');
      assert.equal(didSync, true);
      const activeRow = db.prepare('SELECT status FROM sessions WHERE session_key = ?').get(`antigravity_app:${convActive}`);
      assert.equal(activeRow?.status, 'active');

      // Insert deleted session, purge it, and confirm subsequent sync does NOT re-insert it.
      upsertSession(
        db,
        {
          sessionKey: `antigravity_app:${convPurged}`,
          harness: 'antigravity_app',
          conversationId: convPurged,
          title: 'Deleted',
          role: 'main',
          parentId: '',
          workspace: '',
          status: 'deleted',
          telemetryMode: 'full',
          sourcePath: purgedTranscript,
          mtimeMs: Date.now(),
          size: 100,
          subagentRefs: [],
        },
        [
          {
            tsMs: Date.now(),
            iso: new Date().toISOString(),
            model: 'gemini-4-hydrogen-high',
            inputTokens: 10,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 5,
          },
        ],
      );
      const purged = purgeDeletedFromLedger(db);
      assert.equal(purged.purgedSessions, 1);

      syncAllHarnesses(db, {
        geminiRoot: gemRoot,
        claudeProjectsDir: join(dir, 'none-claude'),
        copilotStorageDir: join(dir, 'none-vsc'),
        force: true,
      });
      const stillGone = db.prepare('SELECT 1 FROM sessions WHERE session_key = ?').get(`antigravity_app:${convPurged}`);
      assert.equal(stillGone, undefined);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverSessionTree walks Swarm members.json and subagent_refs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-swarm-tree-'));
  try {
    const coordId = 'c0000000-0000-4000-8000-000000000001';
    const workerId = 'w0000000-0000-4000-8000-000000000002';
    const subId = 's0000000-0000-4000-8000-000000000003';
    const gemRoot = join(dir, '.gemini');
    const swarmDir = join(gemRoot, 'antigravity', 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({ members: { workerA: { conversation_id: workerId } } }),
    );

    const rows = [
      {
        session_key: `antigravity_app:${coordId}`,
        harness: 'antigravity_app',
        conversation_id: coordId,
        role: 'coordinator',
        parent_id: '',
        subagent_refs: JSON.stringify([subId]),
      },
      {
        session_key: `antigravity_app:${workerId}`,
        harness: 'antigravity_app',
        conversation_id: workerId,
        role: 'worker',
        parent_id: '',
        subagent_refs: '[]',
      },
      {
        session_key: `antigravity_app:${subId}`,
        harness: 'antigravity_app',
        conversation_id: subId,
        role: 'researcher',
        parent_id: '',
        subagent_refs: '[]',
      },
    ];
    const byKey = new Map(rows.map((r) => [r.session_key, r]));
    const byConv = new Map(rows.map((r) => [r.conversation_id, r]));

    const roles = discoverSessionTree(`antigravity_app:${coordId}`, byKey, byConv, gemRoot);
    assert.equal(roles.size, 3);
    assert.equal(roles.get(`antigravity_app:${workerId}`), 'swarm:workerA');
    assert.equal(roles.get(`antigravity_app:${subId}`), 'researcher');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claudeCodeAdapter disambiguates subagent collisions and triggers sync on meta.json mtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-claude-discover-'));
  try {
    const p1 = join(dir, 'projA', 'subagents');
    const p2 = join(dir, 'projB', 'subagents');
    mkdirSync(p1, { recursive: true });
    mkdirSync(p2, { recursive: true });

    const f1 = join(p1, 'agent-a1.jsonl');
    const f2 = join(p2, 'agent-a1.jsonl');
    const m1 = join(p1, 'agent-a1.meta.json');
    const line = JSON.stringify({
      timestamp: '2026-11-28T04:00:00Z',
      sessionId: 'parent-1',
      cwd: join(dir, 'app-alpha'),
      message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 } },
    });
    writeFileSync(f1, `${line}\n`);
    writeFileSync(f2, `${line}\n`);
    writeFileSync(m1, JSON.stringify({ agentType: 'reviewer', description: 'Code audit' }));
    const future = new Date(Date.now() + 60_000);
    utimesSync(m1, future, future);

    const ctx = claudeCodeAdapter.createContext({ claudeProjectsDir: dir });
    const discovered = claudeCodeAdapter.discoverFiles(ctx);
    assert.equal(discovered.length, 2);
    assert.deepEqual(
      discovered.map((d) => d.convId).sort(),
      ['projA:agent-a1', 'projB:agent-a1'],
    );
    const withMeta = discovered.find((d) => d.filePath === f1);
    assert.ok(withMeta && withMeta.extraMtimeMs >= future.getTime() - 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copilot parser handles kind:2 splice index (obj.i) and kind:3 request delete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-copilot-splice-'));
  try {
    const f = join(dir, 'session.jsonl');
    const lines = [
      JSON.stringify({
        kind: 0,
        v: {
          sessionId: 'cop-1',
          creationDate: 1795800000000,
          inputState: { selectedModel: { identifier: 'copilot/claude-haiku-4.5' } },
          requests: [
            { timestamp: 1795800001000, modelId: 'copilot/claude-haiku-4.5', completionTokens: 100 },
            { timestamp: 1795800002000, modelId: 'copilot/claude-haiku-4.5', completionTokens: 999 },
          ],
        },
      }),
      // Splice at index 1 replacing trailing items with two requests
      JSON.stringify({
        kind: 2,
        k: ['requests'],
        i: 1,
        v: [
          { timestamp: 1795800003000, modelId: 'copilot/claude-sonnet-4.6', completionTokens: 250 },
          { timestamp: 1795800004000, modelId: 'copilot/claude-sonnet-4.6', completionTokens: 333 },
        ],
      }),
      // Delete request index 2 (333 tokens)
      JSON.stringify({ kind: 3, k: ['requests', 2] }),
    ];
    writeFileSync(f, `${lines.join('\n')}\n`);
    const parsed = parseCopilotChatSession(f);
    assert.ok(parsed);
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0].outputTokens, 100);
    assert.equal(parsed.turns[1].outputTokens, 250);
    assert.equal(parsed.turns[1].model, 'claude-sonnet-4.6');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('30d window, prorated plan ROI, modelTimeline, workspaceFilter, and caveats work together', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-analytics-phase12-'));
  try {
    const db = openLedger(join(dir, 'ledger.sqlite'));
    try {
      const now = Date.now();
      const t20dAgo = now - 20 * 86_400_000;
      const t40dAgo = now - 40 * 86_400_000;
      upsertSession(
        db,
        {
          sessionKey: 'claude_code:ws1',
          harness: 'claude_code',
          conversationId: 'ws1',
          title: 'Workspace One',
          role: 'main',
          parentId: '',
          workspace: 'app-alpha',
          status: 'active',
          telemetryMode: 'full',
          sourcePath: join(dir, 'ws1.jsonl'),
          mtimeMs: now,
          size: 100,
          subagentRefs: [],
        },
        [
          {
            tsMs: t40dAgo,
            iso: new Date(t40dAgo).toISOString(),
            model: 'claude-opus-5-5',
            inputTokens: 1_000_000,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          },
          {
            tsMs: t20dAgo,
            iso: new Date(t20dAgo).toISOString(),
            model: 'claude-opus-5-5',
            inputTokens: 1_000_000,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          },
          {
            tsMs: t20dAgo + 1000,
            iso: new Date(t20dAgo + 1000).toISOString(),
            model: 'unknown',
            inputTokens: 500_000,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          },
          {
            tsMs: t20dAgo + 2000,
            iso: new Date(t20dAgo + 2000).toISOString(),
            model: 'claude-opus-5-5',
            inputTokens: 1_000_000,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          },
        ],
      );
      upsertSession(
        db,
        {
          sessionKey: 'copilot_chat:ws2',
          harness: 'copilot_chat',
          conversationId: 'ws2',
          title: 'Workspace Two',
          role: 'main',
          parentId: '',
          workspace: 'app-beta',
          status: 'active',
          telemetryMode: 'output_only',
          sourcePath: join(dir, 'ws2.jsonl'),
          mtimeMs: now,
          size: 100,
          subagentRefs: [],
        },
        [
          {
            tsMs: now - 1000,
            iso: new Date(now - 1000).toISOString(),
            model: 'claude-haiku-4.5',
            inputTokens: 0,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 100_000,
          },
        ],
      );

      const cmp = computePlanComparison(10, 20, '7d', 0, 0);
      assert.equal(cmp.planWindowDays, 7);
      assert.ok(Math.abs(cmp.proratedPlanUsd - (20 * 7) / 30) < 1e-9);

      const snap30 = buildSnapshot(db, {
        inspectKey: 'claude_code:ws1',
        windowKey: '30d',
        planUsd: 20,
        sync: false,
      });
      assert.equal(snap30.window, '30d');
      assert.equal(snap30.filteredSessionCount, 2);
      assert.equal(snap30.windowSummary.turns, 4); // 40d-ago turn excluded from 30d window
      assert.equal(snap30.windowSummary.unknownModelTurns, 1);
      assert.equal(snap30.windowSummary.unknownModelTokens, 500_000);
      assert.equal(snap30.windowSummary.outputOnlyTurns, 1);
      assert.equal(snap30.windowSummary.byWorkspace.length, 2);
      assert.equal(snap30.currentSession.modelTimeline.length, 3);
      assert.equal(snap30.currentSession.modelTimeline[0].model, 'claude-opus-5-5');
      assert.equal(snap30.currentSession.modelTimeline[1].model, 'unknown');
      assert.equal(snap30.currentSession.modelTimeline[2].model, 'claude-opus-5-5');

      const snapWs = buildSnapshot(db, {
        windowKey: '30d',
        workspaceFilter: 'app-beta',
        sync: false,
      });
      assert.equal(snapWs.filteredSessionCount, 1);
      assert.equal(snapWs.sessions.length, 1);
      assert.equal(snapWs.sessions[0].workspace, 'app-beta');
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-platform path segment and workspaceBasename helpers handle Windows and POSIX paths', () => {
  assert.equal(hasPathSegment('C:\\Users\\dev\\.gemini\\tmp\\p1\\chats\\session-1.json', 'chats'), true);
  assert.equal(hasPathSegment('/home/dev/.claude/projects/p/subagents/agent.jsonl', 'subagents'), true);
  assert.equal(hasPathSegment('/home/dev/.claude/projects/my-chats/file.jsonl', 'chats'), false);
  assert.equal(workspaceBasename('C:\\Users\\dev\\my-project'), 'my-project');
  assert.equal(workspaceBasename('file:///c%3A/Users/dev/demo-repo'), 'demo-repo');
  assert.equal(workspaceBasename('file:///home/user/repo-name'), 'repo-name');
});

test('pricing catalog and models.dev sync reject __proto__/constructor pollution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-sec-'));
  try {
    const poisonedCache = join(dir, 'pricing-cache.json');
    writeFileSync(
      poisonedCache,
      '{"verifiedAt":"2026-11-28T00:00:00Z","models":{"__proto__":{"input":999,"output":999},"safe-model":{"input":1,"output":2}}}',
    );
    const catalog = loadPricingCatalog({ cachePath: poisonedCache });
    assert.equal(Object.hasOwn(catalog.models, '__proto__'), false);
    assert.equal(Object.hasOwn(catalog.models, 'safe-model'), true);
    assert.equal(normalizeModelKey('constructor', catalog), 'unknown');

    const outCache = join(dir, 'out.json');
    const res = await refreshPricingFromOnline({
      cachePath: outCache,
      minIntervalMs: 0,
      fetchImpl: async () =>
        new Response(
          '{"openai":{"models":{"__proto__":{"cost":{"input":99,"output":99}},"gpt-5-sec":{"cost":{"input":2,"output":8}}}}}',
          { status: 200 },
        ),
    });
    assert.equal(res.ok, true);
    assert.equal(res.updatedModels, 1);
    const loadedOut = loadPricingCatalog({ cachePath: outCache });
    assert.equal(Object.hasOwn(loadedOut.models, '__proto__'), false);
    assert.equal(Object.hasOwn(loadedOut.models, 'gpt-5-sec'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sidecar HTTP server serves session/snapshot/pricing routes and token-guards POST purge', async (t) => {
  const loaderPath =
    process.env.SIDECAR_SDK_LOADER ||
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'register_loader.js');
  if (!existsSync(loaderPath)) {
    t.skip('Antigravity sidecar_sdk register_loader.js not installed on host');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'tp-http-sidecar-'));
  const pluginData = join(dir, 'plugin_data');
  mkdirSync(pluginData, { recursive: true });
  const sidecarEntry = join(process.cwd(), 'sidecars', 'token_pulse', 'main.mjs');
  const port = 18940 + Math.floor(Math.random() * 500);
  const uiToken = 'test-ui-token';

  const child = spawn(
    process.execPath,
    ['--no-warnings', '--import', loaderPath, sidecarEntry],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
        ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
        ANTIGRAVITY_SIDECAR_UI_TOKEN: uiToken,
        HOME: dir,
        USERPROFILE: dir,
        PLUGIN_DATA: pluginData,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  try {
    let listening = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/pricing`);
        if (res.ok) {
          listening = true;
          break;
        }
      } catch {
        // Server still starting.
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(listening, true, 'sidecar HTTP server failed to start');

    const pricing = await (await fetch(`http://127.0.0.1:${port}/api/pricing`)).json();
    assert.ok(pricing.modelCount > 0);

    const sessionRes = await fetch(`http://127.0.0.1:${port}/api/session`);
    assert.equal(sessionRes.status, 200);
    const sessionJson = await sessionRes.json();
    assert.ok('syncStatus' in sessionJson);

    const snapRes = await fetch(`http://127.0.0.1:${port}/api/snapshot?window=30d&includeSessions=0`);
    assert.equal(snapRes.status, 200);
    const snapJson = await snapRes.json();
    assert.equal(snapJson.window, '30d');
    assert.equal(Array.isArray(snapJson.sessions), true);
    assert.equal(snapJson.sessions.length, 0);
    assert.equal(typeof snapJson.filteredSessionCount, 'number');

    const unauthPurge = await fetch(`http://127.0.0.1:${port}/api/ledger/purge-deleted`, { method: 'POST' });
    assert.equal(unauthPurge.status, 401);

    const authPurge = await fetch(`http://127.0.0.1:${port}/api/ledger/purge-deleted`, {
      method: 'POST',
      headers: { 'x-sidecar-token': uiToken },
    });
    assert.equal(authPurge.status, 200);
    const purgeJson = await authPurge.json();
    assert.equal(purgeJson.purgedSessions, 0);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', () => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin.json suggestedPrompts includes cache TTL prompt and bin install-skill installs all skills', () => {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'plugin.json'), 'utf-8'));
  assert.equal(Array.isArray(manifest.suggestedPrompts), true);
  assert.equal(manifest.suggestedPrompts.length, 3);
  assert.ok(manifest.suggestedPrompts.some((p) => p.toLowerCase().includes('cache ttl')));

  const dir = mkdtempSync(join(tmpdir(), 'tp-skills-install-'));
  try {
    const cli = join(process.cwd(), 'bin', 'token-pulse.mjs');
    const resAll = spawnSync(process.execPath, [cli, 'install-skill', '--target', dir], { encoding: 'utf-8' });
    assert.equal(resAll.status, 0, resAll.stderr);
    assert.equal(existsSync(join(dir, 'token-analytics', 'SKILL.md')), true);
    assert.equal(existsSync(join(dir, 'cache-ttl', 'SKILL.md')), true);
    assert.equal(existsSync(join(dir, 'cache-ttl', 'scripts', 'estimate_cache_ttl.py')), true);

    const legacyTarget = join(dir, 'legacy', 'token-analytics');
    const resLegacy = spawnSync(process.execPath, [cli, 'install-skill', '--target', legacyTarget], { encoding: 'utf-8' });
    assert.equal(resLegacy.status, 0, resLegacy.stderr);
    assert.equal(existsSync(join(legacyTarget, 'SKILL.md')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
