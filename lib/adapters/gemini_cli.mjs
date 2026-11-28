import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { collectFiles, hasPathSegment, workspaceBasename } from './shared.mjs';

/**
 * Parse a Gemini CLI chat session JSON file.
 * Verified on disk: `tokens.input` includes `tokens.cached`, while `output + thoughts + tool`
 * accounts for all generated output tokens.
 *
 * @param {string} filePath
 */
export function parseGeminiCliSession(filePath) {
  let obj;
  try {
    obj = JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }

  const turns = [];
  for (const m of obj.messages || []) {
    const tok = m?.tokens;
    if (!tok || typeof tok !== 'object') continue;
    const tsMs = Date.parse(m.timestamp || obj.lastUpdated || obj.startTime || '');
    if (!Number.isFinite(tsMs)) continue;

    const rawIn = Number(tok.input || 0);
    const cached = Number(tok.cached || 0);
    const freshIn = Math.max(0, rawIn - cached);
    const thoughts = Number(tok.thoughts || 0);
    const tool = Number(tok.tool || 0);
    const out = Number(tok.output || 0) + thoughts + tool;

    turns.push({
      tsMs,
      iso: m.timestamp || obj.lastUpdated || '',
      model: String(m.model || 'gemini-cli'),
      inputTokens: freshIn,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      cacheReadTokens: cached,
      outputTokens: out,
      thinkingTokens: thoughts,
      toolTokens: tool,
      serverToolRequests: 0,
      inferenceGeo: '',
      serviceTier: '',
      isSynthetic: false,
    });
  }

  const projHash = String(obj.projectHash || '').slice(0, 8);
  let workspace = projHash;
  const projectDir = dirname(dirname(filePath));
  const rootMarker = join(projectDir, '.project_root');
  if (existsSync(rootMarker)) {
    try {
      const rootStr = readFileSync(rootMarker, 'utf-8').trim();
      if (rootStr) workspace = workspaceBasename(rootStr) || projHash;
    } catch {
      // Keep projectHash fallback.
    }
  }

  return {
    turns,
    title: workspace ? `Gemini CLI (${workspace})` : basename(filePath, '.json'),
    workspace,
    role: 'main',
    parentId: '',
    telemetryMode: 'full',
    subagentRefs: [],
  };
}

export const geminiCliAdapter = {
  id: 'gemini_cli',
  label: 'Gemini CLI',
  telemetryMode: 'full',

  createContext(opts = {}) {
    return { geminiTmpDir: opts.geminiTmpDir || join(homedir(), '.gemini', 'tmp') };
  },

  discoverFiles(ctx) {
    if (!existsSync(ctx.geminiTmpDir)) return [];
    return collectFiles(
      ctx.geminiTmpDir,
      (name, full) => name.startsWith('session-') && name.endsWith('.json') && hasPathSegment(full, 'chats'),
    ).map((filePath) => ({
      convId: basename(filePath, '.json'),
      filePath,
    }));
  },

  parseFile(item) {
    const parsed = parseGeminiCliSession(item.filePath);
    if (!parsed || parsed.turns.length === 0) return null;
    return {
      conversationId: item.convId,
      status: 'active',
      ...parsed,
    };
  },
};
