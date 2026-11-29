---
name: cache-ttl
description: >-
  Use when the user asks for the actual or estimated KV cache TTL, cache
  expiration window, cache decay curve, or hit-rate vs idle gap across past
  sessions or coding agents.
---

# Empirical Cache TTL & Hit-Rate

Measure real-world KV cache survival times and hit-rate decay curves across past
sessions stored in the Token Pulse SQLite ledger
(`~/.gemini/antigravity/plugin_data/token-pulse/ledger.sqlite`).

## What It Distinguishes

- **Hard step TTL** (e.g., Anthropic `5m` vs `1h` `cache_write` tiers): high hit
  rate up to a fixed boundary, then sharp drop to `0%` full retention past the cutoff.
- **Probabilistic / LRU implicit decay** (e.g., Gemini / Antigravity): gradual
  decay curve with no hard boundary, summarized by empirical 50% survival half-life,
  regular hit ceiling, and `<1m` cold/replica miss rate.
- **Lower-bound only**: high hit rate across all observed gaps with no `≥1m` misses.
- **Unmeasurable**: output-only telemetry (such as standard GitHub Copilot Chat turns).

Context compactions (`cache_read = 0` with `>50%` prompt shrinkage) and `<min-prompt`
warmups are excluded so resets do not masquerade as cache expiration.

## Running the Estimator

```bash
python3 scripts/estimate_cache_ttl.py --format markdown
```

Useful flags:

- `--harness all|antigravity_app|antigravity_cli|claude_code|gemini_cli|copilot_chat`: Filter by coding agent.
- `--model <substring>`: Filter by model identifier (case-insensitive).
- `--workspace <name>`: Filter by repository/workspace name.
- `--status all|active|deleted`: Filter by session lifecycle state.
- `--hours N` / `--today` / `--since ISO` / `--until ISO`: Filter turns in local timezone (`--tz-offset +05:30`).
- `--min-prompt N`: Minimum prior prompt tokens (default `5000`).
- `--hit-ratio R`: Minimum `cache_read / prev_prompt` ratio for a full hit (default `0.50`).
- `--group-by model|harness`: Per `(agent, model)` (default) or rolled up per agent.
- `--format markdown|json`: Human-readable tables or machine-readable JSON.

## Interpreting Results

- **Full Hit vs Partial vs Cold Miss**: A full hit preserves `≥50%` of the prior
  prompt from cache (`cache_read`); partial hits (`0 < ratio < 0.50`) typically
  indicate only a shared static prefix (system prompt + tools) survived; cold misses
  reprocess the full prompt as fresh input or `cache_write`.
- **Fresh Input Jump**: Compare `Med Fresh (Hit)` vs `Med Fresh (Miss)` to see the
  token penalty of pausing past a model's effective cache window.
- **Outliers**: Rare long-gap hits in implicit caches can come from preempted/aborted
  calls or warmer replicas—rely on the bucket curve and half-life rather than a single max outlier.

## UI Sidecar Panel

If the **Token Pulse** plugin sidecar (`token-pulse/token_pulse`) is enabled,
offer a clickable pill to open the Aux Pane dashboard:

`[Token Pulse](sidecar://token-pulse/token_pulse/)`
