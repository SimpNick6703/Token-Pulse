import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { collectFiles, hasPathSegment, workspaceBasename } from './shared.mjs';

function defaultCopilotStorageDir() {
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Code', 'User', 'workspaceStorage');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Code', 'User', 'workspaceStorage');
}

function cleanCopilotModel(raw) {
  return String(raw || '').replace(/^copilot\//, '').trim();
}

function readWorkspaceFolderName(sessionFilePath) {
  const wsJsonPath = join(dirname(dirname(sessionFilePath)), 'workspace.json');
  if (!existsSync(wsJsonPath)) return '';
  try {
    const ws = JSON.parse(readFileSync(wsJsonPath, 'utf-8'));
    return workspaceBasename(ws.folder || ws.workspace || '');
  } catch {
    return '';
  }
}

/**
 * Parse a VS Code GitHub Copilot Chat delta-log JSONL file.
 * Captures per-request completionTokens, tracks mid-session model changes via
 * both request.modelId and inputState.selectedModel, and extracts compaction
 * summary prompt/cached usage when recorded in result.metadata.summaries.
 *
 * @param {string} filePath
 */
export function parseCopilotChatSession(filePath) {
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  const requests = [];
  let title = '';
  let sessionId = basename(filePath, '.jsonl');
  let creationDate = 0;
  let activeSelectedModel = '';
  let workspace = '';

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const kind = obj.kind;
    if (kind === 0 && obj.v && typeof obj.v === 'object') {
      if (obj.v.sessionId) sessionId = String(obj.v.sessionId);
      if (obj.v.customTitle) title = String(obj.v.customTitle);
      if (Number.isFinite(obj.v.creationDate)) creationDate = Number(obj.v.creationDate);
      const selId = cleanCopilotModel(obj.v.inputState?.selectedModel?.identifier);
      if (selId) activeSelectedModel = selId;
      if (Array.isArray(obj.v.requests)) {
        for (const r of obj.v.requests) {
          if (r && typeof r === 'object') {
            requests.push({ ...r, _fallbackModel: activeSelectedModel });
          }
        }
      }
    } else if (kind === 2 && Array.isArray(obj.k) && obj.k.length === 1 && obj.k[0] === 'requests' && Array.isArray(obj.v)) {
      if (typeof obj.i === 'number' && obj.i >= 0) {
        requests.splice(obj.i, requests.length - obj.i, ...obj.v.filter((r) => r && typeof r === 'object').map((r) => ({ ...r, _fallbackModel: activeSelectedModel })));
      } else {
        for (const r of obj.v) {
          if (r && typeof r === 'object') {
            requests.push({ ...r, _fallbackModel: activeSelectedModel });
          }
        }
      }
    } else if (kind === 3 && Array.isArray(obj.k) && obj.k[0] === 'requests' && typeof obj.k[1] === 'number' && obj.k.length === 2) {
      requests.splice(obj.k[1], 1);
    } else if (kind === 1 && Array.isArray(obj.k)) {
      if (obj.k.length === 1 && obj.k[0] === 'customTitle' && typeof obj.v === 'string') {
        title = obj.v;
      } else if (obj.k.length === 2 && obj.k[0] === 'inputState' && obj.k[1] === 'selectedModel') {
        const selId = cleanCopilotModel(obj.v?.identifier);
        if (selId) activeSelectedModel = selId;
      } else if (obj.k[0] === 'requests' && typeof obj.k[1] === 'number') {
        const idx = obj.k[1];
        while (requests.length <= idx) requests.push({ _fallbackModel: activeSelectedModel });
        const field = obj.k[2];
        if (obj.k.length === 3 && field) {
          requests[idx][field] = obj.v;
          if (field === 'result' && obj.v && typeof obj.v === 'object') {
            const cacheKey = obj.v.metadata?.cacheKey;
            if (!workspace && typeof cacheKey === 'string') {
              workspace = workspaceBasename(cacheKey);
            }
          }
        }
      }
    }
  }

  if (!workspace) {
    workspace = readWorkspaceFolderName(filePath);
  }

  const turns = [];
  let hasFullInputTurn = false;

  for (const r of requests) {
    const model = cleanCopilotModel(r.modelId || r._fallbackModel || activeSelectedModel) || 'copilot';
    const tsMs = Number(r.timestamp || creationDate || 0);
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;

    const outTok = Number(r?.completionTokens || 0);
    if (outTok > 0) {
      turns.push({
        tsMs,
        iso: new Date(tsMs).toISOString(),
        model,
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        cacheReadTokens: 0,
        outputTokens: outTok,
        thinkingTokens: 0,
        toolTokens: 0,
        serverToolRequests: 0,
        inferenceGeo: '',
        serviceTier: '',
        isSynthetic: false,
      });
    }

    // Some Copilot Agent compaction steps include full prompt/cached/completion token usage.
    const summaries = r?.result?.metadata?.summaries;
    if (Array.isArray(summaries)) {
      for (const s of summaries) {
        const u = s?.usage;
        if (!u || typeof u !== 'object') continue;
        const promptTok = Number(u.prompt_tokens || 0);
        const cachedTok = Number(u.prompt_tokens_details?.cached_tokens || 0);
        const compTok = Number(u.completion_tokens || 0);
        if (promptTok <= 0 && compTok <= 0) continue;
        hasFullInputTurn = true;
        turns.push({
          tsMs,
          iso: new Date(tsMs).toISOString(),
          model,
          inputTokens: Math.max(0, promptTok - cachedTok),
          cacheWriteTokens: 0,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          cacheReadTokens: cachedTok,
          outputTokens: compTok,
          thinkingTokens: 0,
          toolTokens: 0,
          serverToolRequests: 0,
          inferenceGeo: '',
          serviceTier: '',
          isSynthetic: false,
        });
      }
    }
  }

  if (turns.length === 0) return null;
  return {
    sessionId,
    turns,
    title: title || (workspace ? `Copilot (${workspace})` : `Copilot (${sessionId.slice(0, 8)})`),
    workspace,
    role: 'main',
    parentId: '',
    telemetryMode: hasFullInputTurn ? 'mixed' : 'output_only',
    subagentRefs: [],
  };
}

export const copilotChatAdapter = {
  id: 'copilot_chat',
  label: 'Copilot',
  telemetryMode: 'output_only',

  createContext(opts = {}) {
    return {
      copilotStorageDir: opts.copilotStorageDir || defaultCopilotStorageDir(),
    };
  },

  discoverFiles(ctx) {
    if (!existsSync(ctx.copilotStorageDir)) return [];
    return collectFiles(
      ctx.copilotStorageDir,
      (name, full) => name.endsWith('.jsonl') && hasPathSegment(full, 'chatSessions'),
    ).map((filePath) => ({
      convId: basename(filePath, '.jsonl'),
      filePath,
    }));
  },

  parseFile(item) {
    const parsed = parseCopilotChatSession(item.filePath);
    if (!parsed || parsed.turns.length === 0) return null;
    return {
      conversationId: parsed.sessionId || item.convId,
      status: 'active',
      ...parsed,
    };
  },
};
