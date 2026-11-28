import { parentPort, workerData } from 'node:worker_threads';
import { openLedger, resolveLedgerPath } from './db.mjs';
import { syncAllHarnessesAsync } from './sync.mjs';

const ledgerPath = workerData?.ledgerPath || resolveLedgerPath();
let db;
let running = false;

async function runSync() {
  if (running) return;
  running = true;
  const startedAt = Date.now();
  try {
    if (!db) db = openLedger(ledgerPath);
    const res = await syncAllHarnessesAsync(db);
    parentPort?.postMessage({
      type: 'sync-complete',
      changed: res.changed,
      processed: res.processed,
      durationMs: Date.now() - startedAt,
    });
  } catch (err) {
    parentPort?.postMessage({
      type: 'sync-error',
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    running = false;
  }
}

parentPort?.on('message', (msg) => {
  if (msg?.type === 'sync') {
    void runSync();
  } else if (msg?.type === 'close') {
    try {
      db?.close();
    } catch {
      // Ignore close errors on shutdown.
    }
    process.exit(0);
  }
});

// Trigger initial background sync immediately on worker boot.
void runSync();
