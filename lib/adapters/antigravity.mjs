import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UUID_RE } from '../db.mjs';
import { workspaceBasename } from './shared.mjs';

const SUBAGENT_ID_RE = /"conversationId"\s*:\s*"([0-9a-f-]{8,64})"/gi;

/**
 * Read Antigravity's conversation_summaries.db metadata in read-only mode.
 * @param {string} rootPath
 * @returns {{ metaMap: Map<string, object>, dbAvailable: boolean }}
 */
export function loadAntigravityDbMeta(rootPath) {
  const metaMap = new Map();
  const dbPath = join(rootPath, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return { metaMap, dbAvailable: false };

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT conversation_id, title, agent_name, parent_conversation_id, workspace_uris FROM conversation_summaries',
      )
      .all();
    for (const row of rows) {
      const wsRaw = typeof row.workspace_uris === 'string' ? row.workspace_uris.trim() : '';
      let wsFirst = '';
      if (wsRaw.startsWith('[')) {
        try {
          const arr = JSON.parse(wsRaw);
          if (Array.isArray(arr) && arr.length > 0) wsFirst = String(arr[0] || '');
        } catch {
          wsFirst = '';
        }
      } else if (wsRaw) {
        wsFirst = wsRaw.split('\n')[0];
      }
      metaMap.set(row.conversation_id, {
        title: String(row.title || '').trim(),
        agentName: String(row.agent_name || '').trim(),
        parentId: String(row.parent_conversation_id || '').trim(),
        workspace: workspaceBasename(wsFirst),
      });
    }
    return { metaMap, dbAvailable: true };
  } catch {
    return { metaMap, dbAvailable: false };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Parse an Antigravity transcript.jsonl into normalized turns and discovered subagent refs.
 * @param {string} convId
 * @param {string} filePath
 */
export function parseAntigravityTranscript(convId, filePath) {
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  const turns = [];
  const subagentRefs = new Set();

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.includes('conversationId') || trimmed.includes('invoke_subagent')) {
      SUBAGENT_ID_RE.lastIndex = 0;
      let m;
      while ((m = SUBAGENT_ID_RE.exec(trimmed)) !== null) {
        if (m[1] !== convId && UUID_RE.test(m[1])) {
          subagentRefs.add(m[1]);
        }
      }
    }

    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj.type !== 'PLANNER_RESPONSE' || obj.input_tokens === undefined) continue;
    const tsMs = Date.parse(obj.created_at || '');
    if (!Number.isFinite(tsMs)) continue;

    turns.push({
      tsMs,
      iso: obj.created_at,
      model: String(obj.model || 'unknown'),
      inputTokens: Number(obj.input_tokens || 0),
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      cacheReadTokens: Number(obj.cache_read_tokens || 0),
      outputTokens: Number(obj.output_tokens || 0),
      thinkingTokens: 0,
      toolTokens: 0,
      serverToolRequests: 0,
      inferenceGeo: '',
      serviceTier: '',
      isSynthetic: false,
    });
  }

  return { turns, subagentRefs: [...subagentRefs] };
}

/**
 * Factory for Antigravity App and Antigravity CLI adapters.
 * @param {{ id: string, label: string, subDir: string, trackDeletedInDb: boolean }} cfg
 */
export function createAntigravityAdapter({ id, label, subDir, trackDeletedInDb }) {
  return {
    id,
    label,
    telemetryMode: 'full',

    createContext(opts = {}) {
      const geminiRoot = opts.geminiRoot || join(homedir(), '.gemini');
      const rootPath = join(geminiRoot, subDir);
      const { metaMap, dbAvailable } = loadAntigravityDbMeta(rootPath);
      return { rootPath, metaMap, dbAvailable };
    },

    discoverFiles(ctx) {
      const brainDir = join(ctx.rootPath, 'brain');
      if (!existsSync(brainDir)) return [];
      let dirs = [];
      try {
        dirs = readdirSync(brainDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const items = [];
      for (const ent of dirs) {
        if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
        const tPath = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(tPath)) continue;
        const meta = ctx.metaMap.get(ent.name);
        const status = trackDeletedInDb && ctx.dbAvailable && !meta ? 'deleted' : 'active';
        items.push({
          convId: ent.name,
          filePath: tPath,
          status,
          meta,
          title: meta?.title || meta?.workspace || ent.name.slice(0, 8),
          role: meta?.agentName || (meta?.parentId ? 'subagent' : 'main'),
          parentId: meta?.parentId || '',
          workspace: meta?.workspace || '',
        });
      }
      return items;
    },

    parseFile(item) {
      const parsed = parseAntigravityTranscript(item.convId, item.filePath);
      if (!parsed || parsed.turns.length === 0) return null;
      return {
        conversationId: item.convId,
        title: item.title,
        role: item.role,
        parentId: item.parentId,
        workspace: item.workspace,
        status: item.status,
        telemetryMode: 'full',
        subagentRefs: parsed.subagentRefs,
        turns: parsed.turns,
      };
    },
  };
}

export const antigravityAppAdapter = createAntigravityAdapter({
  id: 'antigravity_app',
  label: 'AGY App',
  subDir: 'antigravity',
  trackDeletedInDb: true,
});

export const antigravityCliAdapter = createAntigravityAdapter({
  id: 'antigravity_cli',
  label: 'AGY CLI',
  subDir: 'antigravity-cli',
  trackDeletedInDb: false,
});
