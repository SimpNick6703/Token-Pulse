import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { collectFiles, hasPathSegment, safeStat } from './shared.mjs';

/**
 * Parse a Claude Code session or subagent JSONL file.
 * Captures 5m vs 1h ephemeral cache writes, thinking tokens, server tool calls,
 * inference_geo residency, service_tier, and synthetic placeholders.
 *
 * @param {string} filePath
 */
export function parseClaudeCodeTranscript(filePath) {
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  // Claude Code streams multiple lines per message.id / requestId; keep final usage per message.
  const byMsgKey = new Map();
  let orderCounter = 0;
  let workspace = '';
  let slug = '';
  let sessionId = '';
  let isSidechain = false;
  const isSubagentPath = hasPathSegment(filePath, 'subagents');

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!workspace && typeof obj.cwd === 'string' && obj.cwd) {
      workspace = basename(obj.cwd);
    }
    if (!slug && typeof obj.slug === 'string' && obj.slug) {
      slug = obj.slug;
    }
    if (!sessionId && typeof obj.sessionId === 'string' && obj.sessionId) {
      sessionId = obj.sessionId;
    }
    if (obj.isSidechain === true) isSidechain = true;

    const msg = obj.message;
    if (!msg || typeof msg !== 'object' || !msg.usage) continue;
    const u = msg.usage;
    const tsMs = Date.parse(obj.timestamp || '');
    if (!Number.isFinite(tsMs)) continue;

    const msgKey = String(msg.id || obj.requestId || obj.uuid || `line-${orderCounter}`);
    orderCounter += 1;

    const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : {};
    const cw5m = Number(cc.ephemeral_5m_input_tokens || 0);
    const cw1h = Number(cc.ephemeral_1h_input_tokens || 0);
    const cwTotal = Number(u.cache_creation_input_tokens ?? cw5m + cw1h);
    const otd = u.output_tokens_details && typeof u.output_tokens_details === 'object' ? u.output_tokens_details : {};
    const stu = u.server_tool_use && typeof u.server_tool_use === 'object' ? u.server_tool_use : {};
    const serverTools = Number(stu.web_search_requests || 0) + Number(stu.web_fetch_requests || 0);
    const model = String(msg.model || obj.requestedModel || 'claude');

    byMsgKey.set(msgKey, {
      order: byMsgKey.has(msgKey) ? byMsgKey.get(msgKey).order : orderCounter,
      tsMs,
      iso: obj.timestamp,
      model,
      inputTokens: Number(u.input_tokens || 0),
      cacheWriteTokens: cwTotal,
      cacheWrite5mTokens: cw5m,
      cacheWrite1hTokens: cw1h,
      cacheReadTokens: Number(u.cache_read_input_tokens || 0),
      outputTokens: Number(u.output_tokens || 0),
      thinkingTokens: Number(otd.thinking_tokens || 0),
      toolTokens: 0,
      serverToolRequests: serverTools,
      inferenceGeo: String(u.inference_geo || ''),
      serviceTier: String(u.service_tier || ''),
      isSynthetic: model === '<synthetic>',
    });
  }

  let role = isSubagentPath || isSidechain ? 'subagent' : 'main';
  let subDesc = '';
  if (isSubagentPath) {
    const metaPath = filePath.replace(/\.jsonl$/, '.meta.json');
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf-8'));
        if (meta.agentType) role = String(meta.agentType);
        if (meta.description) subDesc = String(meta.description);
      } catch {
        // Ignore malformed subagent metadata.
      }
    }
  }

  const turns = [...byMsgKey.values()].sort((a, b) => a.order - b.order);
  const title = subDesc
    ? `${subDesc} (${workspace || 'claude'})`
    : slug
      ? `${workspace || 'claude'} (${slug})`
      : workspace || basename(filePath, '.jsonl').slice(0, 8);

  return {
    turns,
    title,
    workspace,
    role,
    parentId: isSubagentPath ? sessionId : '',
    telemetryMode: 'full',
    subagentRefs: [],
  };
}

export const claudeCodeAdapter = {
  id: 'claude_code',
  label: 'Claude Code',
  telemetryMode: 'full',

  createContext(opts = {}) {
    return { claudeProjectsDir: opts.claudeProjectsDir || join(homedir(), '.claude', 'projects') };
  },

  discoverFiles(ctx) {
    if (!existsSync(ctx.claudeProjectsDir)) return [];
    const files = collectFiles(ctx.claudeProjectsDir, (name) => name.endsWith('.jsonl')).sort();
    const seenIds = new Set();
    return files.map((filePath) => {
      const baseId = basename(filePath, '.jsonl');
      const isSubagent = hasPathSegment(filePath, 'subagents');
      const parentDir = basename(dirname(dirname(filePath)));
      // Always namespace subagents deterministically by parent session so directory order cannot flip IDs.
      let convId = isSubagent ? `${parentDir}:${baseId}` : baseId;
      if (seenIds.has(convId)) {
        convId = `${parentDir}:${baseId}`;
      }
      seenIds.add(convId);
      const metaStat = isSubagent ? safeStat(filePath.replace(/\.jsonl$/, '.meta.json')) : null;
      return {
        convId,
        filePath,
        isSubagent,
        extraMtimeMs: metaStat ? metaStat.mtimeMs : 0,
      };
    });
  },

  parseFile(item) {
    const parsed = parseClaudeCodeTranscript(item.filePath);
    if (!parsed || parsed.turns.length === 0) return null;
    return {
      conversationId: item.convId,
      status: 'active',
      ...parsed,
    };
  },
};
