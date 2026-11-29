# Token Pulse

Persistent multi-agent token ledger, KV cache efficiency, Swarm/subagent tree attribution, workspace breakdowns, and Direct API equivalent cost analytics across **Antigravity App**, **Antigravity CLI**, **Claude Code**, **Gemini CLI**, and **GitHub Copilot Chat**.

![Token Pulse Aux Pane UI — This Chat & Window Analytics](docs/assets/showcase-ui.png)

## Highlights

- **Current-chat-first Sidecar UI** ([`sidecars/token_pulse/`](sidecars/token_pulse/index.html)): Opens cleanly in 3 Swarm-styled tabs (**This Chat**, **Window & API**, and **All Sessions**), with a collapsible **Model API Rate Card** inside **Window & API**.
- **Async background ingestion** ([`lib/sync_worker.mjs`](lib/sync_worker.mjs), [`scripts/sync_hook.mjs`](scripts/sync_hook.mjs)): Keeps the UI responsive while indexing thousands of turns in a background worker thread and updating the active chat on every Antigravity `Stop` hook.
- **Exact per-turn API pricing & prorated ROI** ([`lib/pricing.mjs`](lib/pricing.mjs), [`lib/pricing_sync.mjs`](lib/pricing_sync.mjs)): Accounts for 5m vs 1h cache writes, context-length tier cliffs, mid-session model switches (via an inline chronological timeline), Anthropic US residency (`1.1x`) / Batch API (`0.5x`), `unknown`/`output_only` telemetry caveats, and prorated subscription comparisons (`5h`, `24h`, `7d`, `30d`, `All`).
- **Plug-and-play adapters** ([`lib/adapters/`](lib/adapters/index.mjs)): Cross-platform log discovery (Linux, macOS, Windows) with Swarm `members.json` and subagent tree attribution.
- **Python CLI skills** ([`skills/token-analytics/`](skills/token-analytics/SKILL.md), [`skills/cache-ttl/`](skills/cache-ttl/SKILL.md)): Read-only SQLite reporters for token/cost attribution (`--workspace`, `--conversation`, `--hours`, `--plan-usd`) and empirical KV cache TTL / decay estimation.

## Roadmap

Token Pulse reads logs from **Antigravity App**, **Antigravity CLI**, **Claude Code**, **Gemini CLI**, and **GitHub Copilot Chat**, while its Aux Pane UI runs natively inside Antigravity (`sidecar_sdk`) and its portable `SKILL.md` + Python CLI works in terminal harnesses today. Planned next-wave work covers both **new adapters** and **cross-harness runtime surfaces**:

- **New Coding-Agent Adapters** ([`lib/adapters/`](lib/adapters/index.mjs)):
  - **DeepSeek Harness / CLI** — native cache hit/miss and reasoning token tracking
  - **OpenAI Codex CLI** — session rollout parser with cached input and reasoning attribution
  - **OpenCode** — multi-provider local session ingestion across Anthropic, OpenAI, DeepSeek, and Google backends
  - **Extended IDE Harnesses** — Cursor, Windsurf, Cline, and Aider
- **Cross-Harness Runtime & UI Fallbacks** (decoupled from `sidecar_sdk`):
  - **Terminal TUI Mode** — lightweight interactive ANSI dashboard (`token-pulse tui`) when running inside terminal CLIs without a WebView host
  - **Standalone Local Web & MCP Modes** — serve the existing `sidecars/token_pulse/ui/` assets on `127.0.0.1` without `sidecar_sdk`, plus optional MCP/hook installers (similar to `deja` and `ponytail`) for non-Antigravity harnesses

## Documentation

- [Architecture & Data Flow](docs/architecture.md)
- [Implicit State Machines (Mermaid Diagrams)](docs/state-machines.md)
- [Coding-Agent Adapters Guide](docs/adapters.md)

## Install

### 1. The Prompt Way (Any Coding Agent)

Paste this prompt into **Antigravity**, **Claude Code**, **Codex**, **OpenCode**, or **Gemini CLI**:

> Install Token Pulse from `https://github.com/SimpNick6703/Token-Pulse`: if running in Antigravity, clone it into my Antigravity plugins directory; otherwise install `skills/token-analytics` and `skills/cache-ttl` into my agent's skills directory.

### 2. Antigravity Plugin (Full Sidecar UI + Stop Hook + Skills)

Requires **Node.js >= 22** (uses built-in `node:sqlite` and `node:worker_threads`):

```bash
git clone https://github.com/SimpNick6703/Token-Pulse.git ~/.gemini/config/plugins/token-pulse
```

Then enable **Token Pulse** in Antigravity's Plugins Manager and open the **Token Pulse** Aux Pane.

### 3. `npx` CLI (Node 22+, Zero Runtime Dependencies)

Run reports, sync the SQLite ledger, refresh `models.dev` pricing, or install the Agent Skill directly from the repo without a manual clone:

```bash
npx --yes github:SimpNick6703/Token-Pulse report --window 24h --plan-usd 20
npx --yes github:SimpNick6703/Token-Pulse sync
npx --yes github:SimpNick6703/Token-Pulse pricing
npx --yes github:SimpNick6703/Token-Pulse install-skill
```

### 4. `uvx` CLI (Python 3.10+, Zero Third-Party Dependencies)

Run the read-only Python analyzer directly via [`uvx`](https://docs.astral.sh/uv/):

```bash
uvx --from git+https://github.com/SimpNick6703/Token-Pulse token-pulse --hours 24 --plan-usd 20 --format markdown
uvx --from git+https://github.com/SimpNick6703/Token-Pulse token-pulse --workspace my-repo --format json
```

---

## Security & Privacy

- **Zero external runtime dependencies** in both Node (`package.json`) and Python (`pyproject.toml`) — minimal supply-chain surface.
- **Local-only telemetry**: Reads only local transcript/history files and stores aggregates in your local `ledger.sqlite`; the only outbound request is the optional rate verification GET to `https://models.dev/api.json`.
- **Hardened boundaries**: Loopback-bound HTTP server with token-guarded `POST` routes, strict Content Security Policy (`script-src 'self'`, `object-src 'none'`, `frame-src 'none'`), DOM updates via `textContent`, parameterized SQLite queries, bounded recursion (`collectFiles`), UUID-validated tree traversal, and prototype-pollution key filtering.

## Verification & Tests

```bash
# Node unit & live sidecar HTTP integration tests
node --no-warnings --test tests/*.mjs

# Python CLI & parity tests
python3 -m unittest discover -s tests -p "test_*.py"

# Static type & JSDoc checks (Pyright + TypeScript checkJs)
npx pyright
npx -p typescript tsc --noEmit -p jsconfig.json

# Validate Antigravity plugin manifest & structure
agy plugin validate --strict .

# Refresh cached model rates from models.dev (ETag / 429 rate-limit aware)
node scripts/update_pricing.mjs
```
