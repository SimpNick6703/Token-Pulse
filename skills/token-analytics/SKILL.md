---
name: token-analytics
description: >-
  Use when the user asks to analyze token consumption, KV cache hit rates,
  swarm/subagent token attribution, deleted/archived session history, or
  direct API vs subscription equivalent cost across Antigravity App,
  Antigravity CLI, Claude Code, Gemini CLI, and GitHub Copilot Chat.
---

# Token Analytics

Analyze per-turn token usage, KV cache economics, and Direct API equivalent cost
across **Antigravity App**, **Antigravity CLI**, **Claude Code**, **Gemini CLI**,
and **GitHub Copilot Chat**, backed by the persistent Token Pulse SQLite ledger
at `~/.gemini/antigravity/plugin_data/token-pulse/ledger.sqlite` (kept fresh
automatically via the plugin's `Stop` hook).

## Verified Accounting Rules by Agent

- **Antigravity App & CLI** (`transcript.jsonl`, `PLANNER_RESPONSE`):
  - `input_tokens` = fresh/uncached input tokens only
  - `cache_read_tokens` = KV cache read tokens
  - `output_tokens` = generated output + thinking tokens
- **Claude Code** (`~/.claude/projects/*/*.jsonl`):
  - Deduplicates streaming chunks by `message.id` / `requestId` and skips `<synthetic>` placeholders
  - Separates 5-minute (`1.25x`) vs 1-hour (`2.0x`) ephemeral `cache_creation` writes
  - Captures `output_tokens_details.thinking_tokens`, `server_tool_use`, `inference_geo` (`1.1x` US residency), and `service_tier`
- **Gemini CLI** (`~/.gemini/tmp/*/chats/session-*.json`):
  - `tokens.input` includes `tokens.cached`, so `fresh_input = max(0, input - cached)`
  - Captures `thoughts` (thinking) and `tool` tokens inside `output = output + thoughts + tool`
- **GitHub Copilot Chat** (VS Code `User/workspaceStorage/*/chatSessions/*.jsonl` across Linux/macOS/Windows):
  - Output-only telemetry (`completionTokens`) for normal turns, plus full `prompt_tokens` / `cached_tokens` / `completion_tokens` when `result.metadata.summaries[].usage` is present (`mixed` mode)
  - Tracks mid-session model changes via `request.modelId` and `inputState.selectedModel`

## Pricing & Mid-Session Model Switches

- Rates are defined in `config/pricing.json` (synced against `https://models.dev/api.json` via `scripts/update_pricing.mjs` or the UI's **Verify Live Rates** button).
- Cost is computed **per turn** using each turn's own model and context size (including `>100k` / `>200k` long-context tier cliffs), so mid-session model switches are priced accurately.

## Running the Analyzer Script

```bash
python3 scripts/analyze_usage.py --hours 24 --plan-usd 20 --format markdown
```

Useful flags:

- `--conversation <uuid>`: Analyze a conversation and auto-discover subagent/swarm workers.
- `--harness all|antigravity_app|antigravity_cli|claude_code|gemini_cli|copilot_chat`: Filter by coding agent.
- `--status all|active|deleted`: Filter by lifecycle state (`deleted` includes both `deleted` and `archived`).
- `--workspace <name>`: Filter sessions and rollups by repository/workspace name.
- `--hours N` / `--today` / `--since ISO` / `--until ISO`: Filter turns in local timezone (`--tz-offset -05:00`).
- `--tier auto|mid-high|light` or `--rates in,cache,out`: Exact per-model pricing (`auto`) or flat fallback tier.
- `--plan-usd N`: Compare Direct API spend against a monthly subscription baseline (prorated to the actual turn span).
- `--format markdown|json`: Clean tables or machine-readable JSON.

## UI Sidecar Panel

If the **Token Pulse** plugin sidecar (`token-pulse/token_pulse`) is enabled,
offer a clickable pill to open the Aux Pane dashboard:

`[Token Pulse](sidecar://token-pulse/token_pulse/)`
