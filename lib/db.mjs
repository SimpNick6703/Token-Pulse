import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PARSER_VERSION = 3;

/**
 * Resolve the persistent Token Pulse SQLite ledger path.
 * @param {string} [explicitDataDir]
 * @returns {string}
 */
export function resolveLedgerPath(explicitDataDir) {
  if (explicitDataDir) {
    return join(explicitDataDir, 'ledger.sqlite');
  }
  const envPluginData = process.env.PLUGIN_DATA;
  if (envPluginData) {
    return join(envPluginData, 'ledger.sqlite');
  }
  const sidecarData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (sidecarData) {
    for (let d = sidecarData; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        return join(dirname(d), 'plugin_data', 'token-pulse', 'ledger.sqlite');
      }
    }
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'token-pulse', 'ledger.sqlite');
}

function ensureColumns(db, tableName, additions) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
  for (const [col, ddl] of additions) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${col} ${ddl}`);
    }
  }
}

/**
 * Open and initialize/migrate the SQLite ledger in WAL mode.
 * @param {string} ledgerPath
 * @returns {DatabaseSync}
 */
export function openLedger(ledgerPath) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const db = new DatabaseSync(ledgerPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purged_sessions (
      session_key TEXT PRIMARY KEY,
      purged_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      session_key TEXT PRIMARY KEY,
      harness TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'main',
      parent_id TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '',
      primary_model TEXT NOT NULL DEFAULT 'unknown',
      models_json TEXT NOT NULL DEFAULT '[]',
      model_switches INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      telemetry_mode TEXT NOT NULL DEFAULT 'full',
      source_path TEXT NOT NULL DEFAULT '',
      source_mtime_ms REAL NOT NULL DEFAULT 0,
      source_size INTEGER NOT NULL DEFAULT 0,
      first_ts_ms INTEGER NOT NULL DEFAULT 0,
      last_ts_ms INTEGER NOT NULL DEFAULT 0,
      turns INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      grand_total INTEGER NOT NULL DEFAULT 0,
      subagent_refs TEXT NOT NULL DEFAULT '[]',
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS turns (
      session_key TEXT NOT NULL,
      turn_idx INTEGER NOT NULL,
      ts_ms INTEGER NOT NULL,
      iso TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      tool_tokens INTEGER NOT NULL DEFAULT 0,
      server_tool_requests INTEGER NOT NULL DEFAULT 0,
      inference_geo TEXT NOT NULL DEFAULT '',
      service_tier TEXT NOT NULL DEFAULT '',
      is_synthetic INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_key, turn_idx)
    );
    CREATE INDEX IF NOT EXISTS idx_turns_ts ON turns(ts_ms);
    CREATE INDEX IF NOT EXISTS idx_sessions_harness ON sessions(harness, status);
  `);

  ensureColumns(db, 'sessions', [
    ['telemetry_mode', "TEXT NOT NULL DEFAULT 'full'"],
    ['models_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['model_switches', 'INTEGER NOT NULL DEFAULT 0'],
    ['first_ts_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_ts_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['turns', 'INTEGER NOT NULL DEFAULT 0'],
    ['input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['cache_write_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['cache_write_5m_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['cache_write_1h_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['thinking_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['grand_total', 'INTEGER NOT NULL DEFAULT 0'],
    ['subagent_refs', "TEXT NOT NULL DEFAULT '[]'"],
  ]);

  ensureColumns(db, 'turns', [
    ['cache_write_5m_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['cache_write_1h_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['thinking_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['tool_tokens', 'INTEGER NOT NULL DEFAULT 0'],
    ['server_tool_requests', 'INTEGER NOT NULL DEFAULT 0'],
    ['inference_geo', "TEXT NOT NULL DEFAULT ''"],
    ['service_tier', "TEXT NOT NULL DEFAULT ''"],
    ['is_synthetic', 'INTEGER NOT NULL DEFAULT 0'],
  ]);

  return db;
}

export function getLedgerMeta(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? String(row.value) : fallback;
}

export function setLedgerMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}

/**
 * Summarize distinct real models and mid-session model switches across ordered turns.
 * Synthetic turns and 'unknown' models do not count as spurious model switches.
 *
 * @param {Array<object>} turns
 */
export function summarizeTurnModels(turns) {
  const modelCounts = new Map();
  const orderedModels = [];
  const seenModels = new Set();
  let lastKnownModel = '';
  let modelSwitches = 0;

  for (const t of turns) {
    const isSynth = Boolean(t.isSynthetic || t.model === '<synthetic>');
    const model = String(t.model || 'unknown');
    if (!isSynth) {
      modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
      if (model !== 'unknown' && !seenModels.has(model)) {
        seenModels.add(model);
        orderedModels.push(model);
      }
      if (model !== 'unknown') {
        if (lastKnownModel && lastKnownModel !== model) {
          modelSwitches += 1;
        }
        lastKnownModel = model;
      }
    }
  }

  const primaryModel = [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown';
  return { primaryModel, orderedModels, modelSwitches };
}

/**
 * Atomically upsert a session row and replace its turn rows.
 * @param {DatabaseSync} db
 * @param {object} record
 * @param {Array<object>} turns
 */
export function upsertSession(db, record, turns) {
  let inp = 0;
  let cw = 0;
  let cw5m = 0;
  let cw1h = 0;
  let cr = 0;
  let out = 0;
  let think = 0;
  let realTurns = 0;
  let firstTs = 0;
  let lastTs = 0;

  for (const t of turns) {
    const isSynth = Boolean(t.isSynthetic || t.model === '<synthetic>');
    if (!isSynth) realTurns += 1;
    inp += Number(t.inputTokens || 0);
    cw += Number(t.cacheWriteTokens || 0);
    cw5m += Number(t.cacheWrite5mTokens || 0);
    cw1h += Number(t.cacheWrite1hTokens || 0);
    cr += Number(t.cacheReadTokens || 0);
    out += Number(t.outputTokens || 0);
    think += Number(t.thinkingTokens || 0);
    if (!firstTs || t.tsMs < firstTs) firstTs = t.tsMs;
    if (!lastTs || t.tsMs > lastTs) lastTs = t.tsMs;
  }

  const { primaryModel, orderedModels, modelSwitches } = summarizeTurnModels(turns);
  const grandTotal = inp + cw + cr + out;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO sessions (
        session_key, harness, conversation_id, title, role, parent_id, workspace,
        primary_model, models_json, model_switches, status, telemetry_mode,
        source_path, source_mtime_ms, source_size, first_ts_ms, last_ts_ms, turns,
        input_tokens, cache_write_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
        cache_read_tokens, output_tokens, thinking_tokens, grand_total, subagent_refs, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        title = excluded.title,
        role = excluded.role,
        parent_id = excluded.parent_id,
        workspace = excluded.workspace,
        primary_model = excluded.primary_model,
        models_json = excluded.models_json,
        model_switches = excluded.model_switches,
        status = excluded.status,
        telemetry_mode = excluded.telemetry_mode,
        source_path = excluded.source_path,
        source_mtime_ms = excluded.source_mtime_ms,
        source_size = excluded.source_size,
        first_ts_ms = excluded.first_ts_ms,
        last_ts_ms = excluded.last_ts_ms,
        turns = excluded.turns,
        input_tokens = excluded.input_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        cache_write_5m_tokens = excluded.cache_write_5m_tokens,
        cache_write_1h_tokens = excluded.cache_write_1h_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        output_tokens = excluded.output_tokens,
        thinking_tokens = excluded.thinking_tokens,
        grand_total = excluded.grand_total,
        subagent_refs = excluded.subagent_refs,
        updated_at_ms = excluded.updated_at_ms`,
    ).run(
      record.sessionKey,
      record.harness,
      record.conversationId,
      record.title,
      record.role,
      record.parentId,
      record.workspace,
      primaryModel,
      JSON.stringify(orderedModels),
      modelSwitches,
      record.status,
      record.telemetryMode || 'full',
      record.sourcePath,
      record.mtimeMs,
      record.size,
      firstTs,
      lastTs,
      realTurns || turns.length,
      inp,
      cw,
      cw5m,
      cw1h,
      cr,
      out,
      think,
      grandTotal,
      JSON.stringify(record.subagentRefs || []),
      Date.now(),
    );

    db.prepare('DELETE FROM turns WHERE session_key = ?').run(record.sessionKey);
    const insTurn = db.prepare(
      `INSERT INTO turns (
        session_key, turn_idx, ts_ms, iso, model, input_tokens,
        cache_write_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
        cache_read_tokens, output_tokens, thinking_tokens, tool_tokens,
        server_tool_requests, inference_geo, service_tier, is_synthetic
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    turns.forEach((t, idx) => {
      insTurn.run(
        record.sessionKey,
        idx + 1,
        t.tsMs,
        t.iso || '',
        t.model || 'unknown',
        Number(t.inputTokens || 0),
        Number(t.cacheWriteTokens || 0),
        Number(t.cacheWrite5mTokens || 0),
        Number(t.cacheWrite1hTokens || 0),
        Number(t.cacheReadTokens || 0),
        Number(t.outputTokens || 0),
        Number(t.thinkingTokens || 0),
        Number(t.toolTokens || 0),
        Number(t.serverToolRequests || 0),
        String(t.inferenceGeo || ''),
        String(t.serviceTier || ''),
        t.isSynthetic || t.model === '<synthetic>' ? 1 : 0,
      );
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
