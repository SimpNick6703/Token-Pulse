import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Response, SidecarApp } from 'sidecar_sdk';
import { buildSessionSnapshot, buildSnapshot, purgeDeletedFromLedger } from '../../lib/analytics.mjs';
import { openLedger, resolveLedgerPath } from '../../lib/db.mjs';
import { loadPricingCatalog } from '../../lib/pricing.mjs';
import { refreshPricingFromOnline } from '../../lib/pricing_sync.mjs';
import { syncActiveConversationQuick } from '../../lib/sync.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = join(__dirname, '..', '..', 'lib', 'sync_worker.mjs');
const UI_MODULES = new Set([
  'api.js',
  'charts.js',
  'format.js',
  'rates_view.js',
  'session_view.js',
  'sessions_table.js',
  'window_view.js',
]);

const ledgerPath = resolveLedgerPath();
const ledgerDb = openLedger(ledgerPath);

const syncState = {
  syncing: true,
  lastSyncedAt: 0,
  syncSeq: 0,
  lastDurationMs: 0,
};

let syncWorker = null;

function ensureSyncWorker() {
  if (syncWorker) return syncWorker;
  syncWorker = new Worker(WORKER_PATH, { workerData: { ledgerPath } });
  syncWorker.on('message', (msg) => {
    if (msg?.type === 'sync-complete') {
      syncState.syncing = false;
      syncState.lastSyncedAt = Date.now();
      syncState.lastDurationMs = Number(msg.durationMs || 0);
      if (msg.changed > 0 || syncState.syncSeq === 0) {
        syncState.syncSeq += 1;
      }
    } else if (msg?.type === 'sync-error') {
      syncState.syncing = false;
    }
  });
  syncWorker.on('error', () => {
    syncState.syncing = false;
    syncWorker = null;
  });
  syncWorker.on('exit', () => {
    syncState.syncing = false;
    syncWorker = null;
  });
  return syncWorker;
}

function scheduleBackgroundSync(minIntervalMs = 12_000) {
  const now = Date.now();
  if (syncState.syncing) return;
  if (syncState.lastSyncedAt && now - syncState.lastSyncedAt < minIntervalMs) return;
  syncState.syncing = true;
  ensureSyncWorker().postMessage({ type: 'sync' });
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));
app.api(
  '/styles.css',
  () => new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), { contentType: 'text/css' }),
  'GET',
);
app.api(
  '/app.js',
  () => new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), { contentType: 'application/javascript' }),
  'GET',
);

for (const fileName of UI_MODULES) {
  app.api(
    `/ui/${fileName}`,
    () =>
      new Response(readFileSync(join(__dirname, 'ui', fileName), 'utf-8'), {
        contentType: 'application/javascript',
      }),
    'GET',
  );
}

// Fast current-chat route: checks only active conversation file (< 5ms) and uses ETag.
app.api(
  '/api/session',
  (data) => {
    try {
      const convId = String(data.conversationId || app.config.conversationId || '').trim();
      const inspectKey = String(data.inspectKey || '').trim();
      if (convId && !inspectKey) {
        if (syncActiveConversationQuick(ledgerDb, convId)) {
          syncState.syncSeq += 1;
        }
      }
      scheduleBackgroundSync(12_000);
      return buildSessionSnapshot(ledgerDb, {
        convId,
        inspectKey,
        tier: String(data.tier || 'auto').trim(),
        etag: String(data.etag || '').trim(),
        syncMeta: syncState,
      });
    } catch (err) {
      console.error('[token-pulse] /api/session error:', err);
      throw err;
    }
  },
  'GET',
);

// Lazy global route for Window & API and All Sessions tabs (never blocks on full sync).
app.api(
  '/api/snapshot',
  (data) => {
    try {
      scheduleBackgroundSync(12_000);
      return buildSnapshot(ledgerDb, {
        convId: String(data.conversationId || app.config.conversationId || '').trim(),
        inspectKey: String(data.inspectKey || '').trim(),
        windowKey: String(data.window || '24h').trim(),
        tier: String(data.tier || 'auto').trim(),
        harnessFilter: String(data.harness || 'all').trim(),
        statusFilter: String(data.status || 'all').trim(),
        workspaceFilter: String(data.workspace || 'all').trim(),
        planUsd: Number(data.planUsd || 0),
        includeSessions: data.includeSessions !== '0',
        sync: false,
        syncMeta: syncState,
      });
    } catch (err) {
      console.error('[token-pulse] /api/snapshot error:', err);
      throw err;
    }
  },
  'GET',
);

app.api(
  '/api/pricing',
  () => {
    const catalog = loadPricingCatalog();
    return {
      source: catalog.source || 'models.dev',
      sourceUrl: catalog.sourceUrl || '',
      verifiedAt: catalog.verifiedAt || '',
      fromCache: Boolean(catalog.fromCache),
      modelCount: Object.keys(catalog.models || {}).length,
      models: catalog.models || {},
      aliases: catalog.aliases || {},
    };
  },
  'GET',
);

app.api('/api/pricing/refresh', async () => refreshPricingFromOnline(), 'POST');
app.api('/api/sync/refresh', () => {
  scheduleBackgroundSync(0);
  return { scheduled: true, syncStatus: syncState };
}, 'POST');
app.api('/api/ledger/purge-deleted', () => purgeDeletedFromLedger(ledgerDb), 'POST');

app.run().then(() => {
  // Start async background worker immediately without blocking HTTP requests.
  ensureSyncWorker();
});
