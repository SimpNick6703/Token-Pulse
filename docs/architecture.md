# Token Pulse Architecture

Token Pulse is a local-first, multi-agent token observability plugin for Google Antigravity. It ingests native conversation telemetry from five coding harnesses into a persistent SQLite WAL ledger (`ledger.sqlite`) and surfaces exact KV-cache economics, Swarm/subagent attribution, and Direct API equivalent cost in both a non-blocking Sidecar UI and a standalone Python CLI.

## Data Flow

```mermaid
flowchart LR
  subgraph Sources["Coding Agent Logs & Metadata"]
    AGY["Antigravity App & CLI<br/>transcript.jsonl + conversation_summaries.db"]
    CC["Claude Code<br/>projects/*/*.jsonl + subagents/*.meta.json"]
    GEM["Gemini CLI<br/>tmp/*/chats/session-*.json"]
    COP["Copilot Chat<br/>workspaceStorage/*/chatSessions/*.jsonl"]
  end

  subgraph Ingestion["Ingestion & Storage"]
    HOOK["scripts/sync_hook.mjs<br/>Stop hook (<5ms)"]
    QUICK["syncActiveConversationQuick<br/>Active chat fast path"]
    WORKER["lib/sync_worker.mjs<br/>Async worker thread"]
    DB["lib/db.mjs<br/>SQLite WAL (ledger.sqlite)"]
  end

  subgraph Pricing["Rate Resolution"]
    CAT["config/pricing.json"]
    ONLINE["lib/pricing_sync.mjs<br/>models.dev ETag / 429 cache"]
    CALC["lib/pricing.mjs<br/>resolveRates & computeTurnCost"]
  end

  subgraph Surfaces["User Surfaces"]
    HTTP["sidecars/token_pulse/main.mjs<br/>SidecarApp HTTP Server"]
    UI["sidecars/token_pulse/ui/*<br/>3-Tab Dashboard"]
    CLI["skills/token-analytics/scripts/analyze_usage.py"]
  end

  AGY --> HOOK --> DB
  AGY --> QUICK --> DB
  Sources --> WORKER --> DB
  CAT --> CALC
  ONLINE --> CALC
  DB --> HTTP --> UI
  CALC --> HTTP
  DB --> CLI
  CAT --> CLI
```

## Module Map

| Layer | File | Responsibility |
| :--- | :--- | :--- |
| Manifest & Hooks | `plugin.json`, `hooks.json` | Registers the `token-analytics` skill, `token_pulse` sidecar, and `Stop` hook. |
| Adapter Registry | `lib/adapters/index.mjs`, `lib/adapters/shared.mjs` | Plug-and-play harness registry plus safe filesystem traversal and URI basename parsing. |
| Adapters | `lib/adapters/{antigravity,claude_code,gemini_cli,copilot_chat}.mjs` | Normalize native agent formats into unified `TurnRecord` objects. |
| Storage | `lib/db.mjs`, `lib/ledger.mjs` | Opens SQLite in WAL mode (`busy_timeout=5000`), runs v1-to-v3 schema migrations, upserts sessions/turns, and summarizes model switches. |
| Sync Engine | `lib/sync.mjs`, `lib/sync_worker.mjs`, `scripts/sync_hook.mjs` | Performs instant active-chat sync, `Stop`-hook updates, and chunked non-blocking worker scans. |
| Pricing Engine | `lib/pricing.mjs`, `lib/pricing_sync.mjs`, `config/pricing.json` | Mtime-memoized rate lookup with 5m/1h cache writes, context cliffs (`>100k`/`>200k`), `inference_geo` `1.1x`, `batch` `0.5x`, and rate-limited `models.dev` refresh. |
| Analytics & API | `lib/analytics.mjs`, `sidecars/token_pulse/main.mjs` | Builds `/api/session` ETag snapshots, `/api/snapshot` rollups (`5h`/`24h`/`7d`/`30d`/`All`), Swarm trees, workspace rollups, and prorated ROI. |
| Frontend UI | `sidecars/token_pulse/index.html`, `app.js`, `styles.css`, `ui/*.js` | Classic defer-loaded UI under Swarm CSP (**This Chat**, **Window & API** + collapsible Rate Card, **All Sessions**). |
| Python CLI | `skills/token-analytics/scripts/analyze_usage.py` | Read-only SQLite reporter mirroring Node pricing, workspace filters, and prorated plan ROI. |

## Cost & Telemetry Invariants

1. **Per-turn pricing**: `computeTurnCost()` prices every turn individually against its own `model`, `cacheWrite5mTokens` / `cacheWrite1hTokens`, context size threshold, `inference_geo`, and `service_tier`, so mid-session model switches never blend rates.
2. **Truthful telemetry modes**: Copilots without `summaries[].usage` report `telemetryMode = "output_only"` (`input_tokens = 0`); UI banners explicitly note when totals exclude unlogged prompt/cache tokens or use fallback rates for `unknown` model IDs.
3. **Prorated plan ROI**: Monthly plan comparisons (`$20/mo`, `$100/mo`, `$200/mo`, or custom `$`) prorate linearly as `planUsd * (windowDays / 30)` so `5h`, `24h`, and `7d` API values are apples-to-apples rather than misleadingly compared against a full 30-day bill.

## Host Surface Portability (Antigravity vs External Harnesses)

While Token Pulse's ingestion (`lib/adapters/*`) already reads logs from five harnesses, its interactive UI (`sidecars/token_pulse/main.mjs`) currently targets Antigravity's `sidecar_sdk` Aux Pane and `Stop` hook contract. Terminal or IDE harnesses without `sidecar_sdk` cannot mount the sidecar UI natively, so portable distribution decouples **core analytics** from the **host surface**:

```mermaid
flowchart TB
  CORE["Portable Core<br/>lib/* + node:sqlite ledger + pricing.json"] --> AGY["Antigravity Host<br/>sidecar_sdk Aux Pane + Stop Hook"]
  CORE --> SKILL["Portable Agent Skill (Today)<br/>skills/token-analytics/ (Markdown & JSON CLI)"]
  CORE -.-> TUI["Roadmap: Terminal TUI Mode<br/>Standalone ANSI view when no WebView/UI exists"]
  CORE -.-> WEB["Roadmap: Local Web / MCP Mode<br/>127.0.0.1 HTTP + cross-harness installers (deja/ponytail style)"]
```

- **Available everywhere today**: `skills/token-analytics/` (`SKILL.md` + `analyze_usage.py`) has zero `sidecar_sdk` dependency and works as a read-only CLI/skill in any agent supporting Agent Skills or shell commands.
- **Zero-dependency core**: `lib/` relies exclusively on Node 22 built-ins (`node:sqlite`, `node:fs`, `node:worker_threads`), enabling future TUI (`token-pulse tui`), standalone browser fallback, and MCP server wrappers without rewriting ingestion or pricing logic.
