import { antigravityAppAdapter, antigravityCliAdapter } from './antigravity.mjs';
import { claudeCodeAdapter } from './claude_code.mjs';
import { copilotChatAdapter } from './copilot_chat.mjs';
import { geminiCliAdapter } from './gemini_cli.mjs';

const registry = new Map();

/**
 * Register a coding-agent telemetry adapter (plug-and-play extension point).
 * @param {object} adapter
 */
export function registerAdapter(adapter) {
  if (!adapter || !adapter.id || typeof adapter.discoverFiles !== 'function' || typeof adapter.parseFile !== 'function') {
    throw new Error('Adapter must define id, discoverFiles(), and parseFile()');
  }
  registry.set(adapter.id, adapter);
}

export function getAdapters() {
  return [...registry.values()];
}

export function getAdapter(id) {
  return registry.get(id) || null;
}

export function getHarnessLabels() {
  const labels = {};
  for (const adapter of registry.values()) {
    labels[adapter.id] = adapter.label || adapter.id;
  }
  return labels;
}

for (const builtin of [
  antigravityAppAdapter,
  antigravityCliAdapter,
  claudeCodeAdapter,
  geminiCliAdapter,
  copilotChatAdapter,
]) {
  registerAdapter(builtin);
}

export const HARNESS_LABELS = getHarnessLabels();
