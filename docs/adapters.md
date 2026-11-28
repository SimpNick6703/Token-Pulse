# Coding-Agent Adapters

Token Pulse isolates every coding harness behind a small adapter contract registered in [`lib/adapters/index.mjs`](../lib/adapters/index.mjs).

## Built-In Adapters

| Adapter ID | Cross-Platform Log Locations | Key Accounting Rules |
| :--- | :--- | :--- |
| `antigravity_app` | `~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript.jsonl` + `conversation_summaries.db` | `PLANNER_RESPONSE` gives uncached `input_tokens`, `cache_read_tokens`, and `output_tokens`. Walks `parent_conversation_id`, `swarm/members.json`, and embedded `conversationId` subagent refs. |
| `antigravity_cli` | `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl` | Same turn schema as `antigravity_app`; stays `active` on disk without GUI DB deletion checks. |
| `claude_code` | `~/.claude/projects/*/*.jsonl` & `subagents/*.jsonl` (+ `.meta.json`) | Deduplicates streaming chunks by `message.id` / `requestId`, marks `<synthetic>` placeholders `isSynthetic = true`, separates `ephemeral_5m_input_tokens` vs `ephemeral_1h_input_tokens`, captures `thinking_tokens`, `server_tool_use`, `inference_geo`, and `service_tier`. Colliding short subagent IDs disambiguate to `${parentDir}:${baseId}` and `.meta.json` mtimes invalidate sync caches. |
| `gemini_cli` | `~/.gemini/tmp/*/chats/session-*.json` + `.project_root` | `tokens.input` includes `tokens.cached`, so fresh input is `max(0, input - cached)`, and output is `output + thoughts + tool`. |
| `copilot_chat` | Linux: `~/.config/Code/User/workspaceStorage/*/chatSessions/*.jsonl`<br/>macOS: `~/Library/Application Support/Code/User/workspaceStorage/*/chatSessions/*.jsonl`<br/>Windows: `%APPDATA%\Code\User\workspaceStorage\*\chatSessions\*.jsonl` | Reconstructs append/patch delta logs (`kind: 0` snapshot, `kind: 1` key patch, `kind: 2` append or splice at `obj.i`, `kind: 3` delete). Tracks mid-session `request.modelId` / `inputState.selectedModel` switches, `completionTokens` (`output_only`), and `result.metadata.summaries[].usage` (`mixed`). |

## Future Roadmap (Planned Adapters)

Because every harness implements the same normalized adapter contract (`{ id, label, telemetryMode, createContext, discoverFiles, parseFile }`), upcoming coding agents drop directly into `lib/adapters/` without schema changes:

- **DeepSeek Harness / CLI (`deepseek`)**: Track DeepSeek Reasoner/Chat sessions, prompt-cache hit/miss tokens, and chain-of-thought reasoning tokens.
- **OpenAI Codex CLI (`codex`)**: Parse Codex session rollouts, reasoning token accounting, cached input tokens, and model switches across OpenAI series models.
- **OpenCode (`opencode`)**: Ingest OpenCode local session/message logs across configured providers (Anthropic, OpenAI, DeepSeek, Gemini, local models) with provider-aware pricing attribution.
- **Additional IDE Agents**: Cursor, Windsurf, Cline, and Aider adapters sharing the common normalized turn ledger.

## Adding a Custom Adapter (Plug-and-Play)

Any object implementing `{ id, label, telemetryMode, discoverFiles, parseFile }` can register at runtime or during startup:

```js
import { registerAdapter, openLedger, syncAllHarnesses } from './lib/ledger.mjs';

registerAdapter({
  id: 'my_agent',
  label: 'My Agent',
  telemetryMode: 'full',
  discoverFiles: () => [{ convId: 'conv-1', filePath: '/path/to/log.jsonl', extraMtimeMs: 0 }],
  parseFile: (item) => ({
    conversationId: item.convId,
    title: 'My Session',
    role: 'main',
    parentId: '',
    workspace: 'my-repo',
    status: 'active',
    subagentRefs: [],
    turns: [
      {
        tsMs: Date.now(),
        iso: new Date().toISOString(),
        model: 'claude-sonnet-4-6',
        inputTokens: 1200,
        cacheWriteTokens: 0,
        cacheReadTokens: 8000,
        outputTokens: 350,
      },
    ],
  }),
});

const db = openLedger();
syncAllHarnesses(db);
```
