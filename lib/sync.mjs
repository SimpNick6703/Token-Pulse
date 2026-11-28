import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { antigravityAppAdapter, loadAntigravityDbMeta, parseAntigravityTranscript } from './adapters/antigravity.mjs';
import { getAdapters } from './adapters/index.mjs';
import { safeStat } from './adapters/shared.mjs';
import { PARSER_VERSION, UUID_RE, getLedgerMeta, setLedgerMeta, upsertSession } from './db.mjs';

async function safeStatAsync(filePath) {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

function yieldTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function loadPurgedKeys(db) {
  try {
    return new Set(db.prepare('SELECT session_key FROM purged_sessions').all().map((r) => r.session_key));
  } catch {
    return new Set();
  }
}

/**
 * Incrementally sync a single Antigravity transcript (used by Stop hook and quick active-chat check).
 * Avoids marking freshly updated (<15s) conversations 'deleted' before conversation_summaries.db commits.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} transcriptPath
 * @param {string} convId
 * @param {string} [harness]
 * @returns {boolean}
 */
export function syncSingleAntigravityTranscript(db, transcriptPath, convId, harness = 'antigravity_app') {
  if (!transcriptPath || !existsSync(transcriptPath) || !UUID_RE.test(convId)) return false;
  const st = safeStat(transcriptPath);
  if (!st) return false;

  const sessionKey = `${harness}:${convId}`;
  if (loadPurgedKeys(db).has(sessionKey)) return false;

  const existing = db
    .prepare('SELECT source_mtime_ms, source_size FROM sessions WHERE session_key = ?')
    .get(sessionKey);
  if (existing && existing.source_mtime_ms === st.mtimeMs && existing.source_size === st.size) {
    return false;
  }

  const rootDir = dirname(dirname(dirname(dirname(transcriptPath))));
  const { metaMap, dbAvailable } = loadAntigravityDbMeta(rootDir);
  const meta = metaMap.get(convId);
  const parsed = parseAntigravityTranscript(convId, transcriptPath);
  if (!parsed || parsed.turns.length === 0) return false;

  const recentlyWritten = Date.now() - st.mtimeMs < 15_000;
  const status = harness === 'antigravity_app' && dbAvailable && !meta && !recentlyWritten ? 'deleted' : 'active';
  upsertSession(
    db,
    {
      sessionKey,
      harness,
      conversationId: convId,
      title: meta?.title || meta?.workspace || convId.slice(0, 8),
      role: meta?.agentName || (meta?.parentId ? 'subagent' : 'main'),
      parentId: meta?.parentId || '',
      workspace: meta?.workspace || '',
      status,
      telemetryMode: antigravityAppAdapter.telemetryMode,
      sourcePath: transcriptPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      subagentRefs: parsed.subagentRefs,
    },
    parsed.turns,
  );
  return true;
}

/**
 * Fast-path sync for only the active conversation and its known child/swarm sessions (< 5ms).
 */
export function syncActiveConversationQuick(db, convId, geminiRoot = join(homedir(), '.gemini')) {
  if (!convId || !UUID_RE.test(convId)) return false;
  let updated = false;
  for (const [harness, subDir] of [
    ['antigravity_app', 'antigravity'],
    ['antigravity_cli', 'antigravity-cli'],
  ]) {
    const tPath = join(geminiRoot, subDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(tPath)) {
      if (syncSingleAntigravityTranscript(db, tPath, convId, harness)) {
        updated = true;
      }
      const children = db
        .prepare('SELECT conversation_id, source_path FROM sessions WHERE parent_id = ? AND harness = ?')
        .all(convId, harness);
      for (const ch of children) {
        if (ch.source_path && existsSync(ch.source_path)) {
          if (syncSingleAntigravityTranscript(db, ch.source_path, ch.conversation_id, harness)) {
            updated = true;
          }
        }
      }
    }
  }
  return updated;
}

function processAdapterItem(db, adapter, ctx, item, st, prev, needsBackfill) {
  const sessionKey = `${adapter.id}:${item.convId}`;
  const effectiveMtimeMs = Math.max(st.mtimeMs, Number(item.extraMtimeMs || 0));
  const nextStatus = item.status || 'active';
  const canSkipParse =
    !needsBackfill &&
    prev &&
    prev.source_mtime_ms === effectiveMtimeMs &&
    prev.source_size === st.size &&
    (!item.isSubagent || prev.parent_id !== '');

  if (canSkipParse) {
    const nextTitle = item.title ?? prev.title;
    const nextRole = item.role ?? prev.role;
    const nextParent = item.parentId ?? prev.parent_id;
    const nextWorkspace = item.workspace ?? prev.workspace;
    if (
      prev.status !== nextStatus ||
      prev.title !== nextTitle ||
      prev.role !== nextRole ||
      prev.parent_id !== nextParent ||
      prev.workspace !== nextWorkspace
    ) {
      db.prepare(
        'UPDATE sessions SET status = ?, title = ?, role = ?, parent_id = ?, workspace = ? WHERE session_key = ?',
      ).run(nextStatus, nextTitle, nextRole, nextParent, nextWorkspace, sessionKey);
      return true;
    }
    return false;
  }

  const parsed = adapter.parseFile(item, ctx);
  if (!parsed || !parsed.turns?.length) return false;

  upsertSession(
    db,
    {
      sessionKey,
      harness: adapter.id,
      conversationId: parsed.conversationId || item.convId,
      title: parsed.title || item.convId.slice(0, 8),
      role: parsed.role || 'main',
      parentId: parsed.parentId || '',
      workspace: parsed.workspace || '',
      status: parsed.status || nextStatus,
      telemetryMode: parsed.telemetryMode || adapter.telemetryMode || 'full',
      sourcePath: item.filePath,
      mtimeMs: effectiveMtimeMs,
      size: st.size,
      subagentRefs: parsed.subagentRefs || [],
    },
    parsed.turns,
  );
  return true;
}

/**
 * Synchronous multi-harness sync (used by CLI tools and unit tests).
 */
export function syncAllHarnesses(db, opts = {}) {
  const storedParserVersion = Number(getLedgerMeta(db, 'parser_version', '1'));
  const needsBackfill = storedParserVersion < PARSER_VERSION;
  const purgedKeys = loadPurgedKeys(db);

  const existingRows = new Map(
    db
      .prepare('SELECT session_key, status, title, role, parent_id, workspace, source_mtime_ms, source_size FROM sessions')
      .all()
      .map((r) => [r.session_key, r]),
  );
  const seenKeys = new Set();
  let changed = 0;

  const adapters = opts.adapters || getAdapters();
  for (const adapter of adapters) {
    const ctx = typeof adapter.createContext === 'function' ? adapter.createContext(opts) : {};
    const items = adapter.discoverFiles(ctx) || [];

    for (const item of items) {
      const sessionKey = `${adapter.id}:${item.convId}`;
      if (purgedKeys.has(sessionKey)) continue;
      const st = safeStat(item.filePath);
      if (!st) continue;
      seenKeys.add(sessionKey);
      if (processAdapterItem(db, adapter, ctx, item, st, existingRows.get(sessionKey), needsBackfill)) {
        changed += 1;
      }
    }
  }

  const markArchived = db.prepare(
    "UPDATE sessions SET status = 'archived' WHERE session_key = ? AND status != 'archived'",
  );
  for (const [key, row] of existingRows.entries()) {
    if (!seenKeys.has(key) && row.status !== 'archived') {
      markArchived.run(key);
      changed += 1;
    }
  }

  if (needsBackfill) {
    setLedgerMeta(db, 'parser_version', String(PARSER_VERSION));
  }
  return { changed };
}

/**
 * Asynchronous non-blocking multi-harness sync that yields to the event loop between files.
 */
export async function syncAllHarnessesAsync(db, opts = {}) {
  const storedParserVersion = Number(getLedgerMeta(db, 'parser_version', '1'));
  const needsBackfill = storedParserVersion < PARSER_VERSION;
  const purgedKeys = loadPurgedKeys(db);

  const existingRows = new Map(
    db
      .prepare('SELECT session_key, status, title, role, parent_id, workspace, source_mtime_ms, source_size FROM sessions')
      .all()
      .map((r) => [r.session_key, r]),
  );
  const seenKeys = new Set();
  let changed = 0;
  let processed = 0;

  const adapters = opts.adapters || getAdapters();
  for (const adapter of adapters) {
    const ctx = typeof adapter.createContext === 'function' ? adapter.createContext(opts) : {};
    const items = adapter.discoverFiles(ctx) || [];

    for (const item of items) {
      const sessionKey = `${adapter.id}:${item.convId}`;
      if (purgedKeys.has(sessionKey)) continue;
      const st = await safeStatAsync(item.filePath);
      if (!st) continue;
      seenKeys.add(sessionKey);
      if (processAdapterItem(db, adapter, ctx, item, st, existingRows.get(sessionKey), needsBackfill)) {
        changed += 1;
      }
      processed += 1;
      if (processed % 8 === 0) {
        await yieldTick();
      }
    }
  }

  const markArchived = db.prepare(
    "UPDATE sessions SET status = 'archived' WHERE session_key = ? AND status != 'archived'",
  );
  for (const [key, row] of existingRows.entries()) {
    if (!seenKeys.has(key) && row.status !== 'archived') {
      markArchived.run(key);
      changed += 1;
    }
  }

  if (needsBackfill) {
    setLedgerMeta(db, 'parser_version', String(PARSER_VERSION));
  }
  return { changed, processed };
}
