# Implicit State Machines in Token Pulse

Token Pulse relies on five interacting state machines across background synchronization, session lifecycle management, external rate-limit handling, UI navigation, and SQLite schema upgrades.

## 1. Sidecar Startup & Asynchronous Sync

Opening the sidecar prioritizes the active chat (**This Chat**) in under 5 ms via `GET /api/session`, while global history indexing runs asynchronously in `lib/sync_worker.mjs` with a `12s` debounce.

```mermaid
stateDiagram-v2
  [*] --> WorkerBooting: SidecarApp.run()
  WorkerBooting --> WorkerSyncing: postMessage("sync") on boot

  state RequestPath {
    [*] --> QuickCheck: GET /api/session
    QuickCheck --> WaitingFirstTurn: convId valid & not in ledger
    QuickCheck --> ETagHit: unchanged convId/turns/syncSeq/tier
    QuickCheck --> SessionPayload: new turns ingested or inspectKey set
  }

  WorkerSyncing --> Idle: msg("sync-complete") -> syncSeq++
  WorkerSyncing --> Idle: msg("sync-error") / exit
  Idle --> WorkerSyncing: API request & elapsed >= 12s
  Idle --> WorkerSyncing: POST /api/sync/refresh (forced)
```

## 2. Antigravity Session Lifecycle & Purge Tombstones

Because Antigravity leaves transcript files on disk after a conversation is deleted from `conversation_summaries.db` (and may write the transcript slightly before updating SQLite), deletion detection and user-triggered purges follow a tombstone-guarded lifecycle in `lib/sync.mjs` and `lib/analytics.mjs`:

```mermaid
stateDiagram-v2
  [*] --> Unseen
  Unseen --> Active: In conversation_summaries.db
  Unseen --> Active: Missing from DB but mtime < 15s (Stop hook grace)
  Active --> Active: Modified -> re-parsed on mtime/size change
  Active --> DeletedOrArchived: Missing from DB & mtime >= 15s (full scan)
  DeletedOrArchived --> Active: Restored in conversation_summaries.db
  DeletedOrArchived --> PurgedTombstone: POST /api/ledger/purge-deleted
  PurgedTombstone --> PurgedTombstone: Skipped by loadPurgedKeys(db) on all syncs
```

- **Why the 15-second grace window exists**: When `scripts/sync_hook.mjs` runs at the end of turn 1 in a brand-new conversation, `transcript.jsonl` already exists on disk while `conversation_summaries.db` may not have flushed the new row yet. Without `!recentlyWritten`, turn 1 would briefly flash as `deleted`.
- **Why `purged_sessions` exists**: Deleting rows only from `sessions`/`turns` would cause the next worker scan to re-ingest leftover `.gemini/antigravity/brain/*` transcripts. Recording `session_key` in `purged_sessions` blocks re-ingestion persistently.

## 3. Online Pricing Refresh & Rate-Limit State Machine

`lib/pricing_sync.mjs` protects `https://models.dev/api.json` with single-flight coalescing, persistent `Retry-After` backoff (`5s`..`1h`), a `60s` cooldown, and conditional HTTP caching (`If-None-Match` / `If-Modified-Since`):

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> CoalescedWait: Duplicate target in inFlightByTarget
  Idle --> BlockedBackoff: rateLimitedUntil > now && !force
  Idle --> CooledDown: elapsed < 60s && !force
  Idle --> Fetching: Issue conditional GET (10s AbortSignal)

  Fetching --> CacheNotModified: HTTP 304 -> update checkedAtMs
  Fetching --> BackoffPersisted: HTTP 429/503 -> write rateLimitedUntil
  Fetching --> CacheUpdated: HTTP 200 -> merge provider costs & ETag
  Fetching --> Idle: Network/parse error

  CacheNotModified --> Idle
  BackoffPersisted --> Idle
  CacheUpdated --> Idle
  CoalescedWait --> Idle
```

## 4. UI Navigation, Inspection, & Two-Step Purge

The sidecar UI (`sidecars/token_pulse/app.js`) separates **inspecting** a session inside the pane from **opening** an active Antigravity chat in the host window, and uses a two-step timer arm for destructive purges:

```mermaid
stateDiagram-v2
  [*] --> LoadingShell
  LoadingShell --> ThisChat: First /api/session response

  ThisChat --> WindowAndAPI: Click "Window & API" -> fetch /api/snapshot
  ThisChat --> AllSessions: Click "All Sessions" -> fetch /api/snapshot
  WindowAndAPI --> ThisChat: Click "This Chat"
  AllSessions --> PinnedInspect: Click session row -> set inspectKey
  PinnedInspect --> ThisChat: Click "Back to Current" / purge reset

  state PurgeButton {
    [*] --> Disarmed
    Disarmed --> Armed: 1st click ("Confirm Purge?")
    Armed --> Disarmed: 4000ms timer expires
    Armed --> Purging: 2nd click -> POST /api/ledger/purge-deleted
    Purging --> Disarmed: Success or error toast
  }
```

- **Drawer lazy-loading**: `#rates-drawer` (`<details>`) inside **Window & API** starts closed and fetches `/api/pricing` only on toggle or after the initial `400ms` warm-up delay.
- **Count isolation**: When `statusFilter` is not `'all'`, `/api/session` skips overwriting `#harness-bar` chip counts so fast 12s session polls do not clobber filtered global counts.

## 5. SQLite Schema Migration & Parser Backfill

`lib/db.mjs` guarantees forward-compatible upgrades from any v1/v2 `ledger.sqlite` on startup:

```mermaid
stateDiagram-v2
  [*] --> OpenSQLite: PRAGMA busy_timeout=5000 + WAL
  OpenSQLite --> MigrateColumns: ensureColumns(sessions, turns) + CREATE TABLE purged_sessions
  MigrateColumns --> CheckParserVersion: Compare meta.parser_version vs PARSER_VERSION (3)
  CheckParserVersion --> IncrementalScan: Version matches -> check mtime/size
  CheckParserVersion --> ForcedBackfill: Missing or older version -> force full re-parse
  ForcedBackfill --> IncrementalScan: Persist meta.parser_version = 3
```
