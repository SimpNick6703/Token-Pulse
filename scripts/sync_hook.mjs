/**
 * Antigravity Stop hook: incrementally ingests only the just-finished conversation's
 * transcript into ledger.sqlite so Token Pulse stays fresh without blocking exit.
 *
 * Example:
 *   echo '{"conversationId":"...","transcriptPath":"..."}' | node scripts/sync_hook.mjs
 */
import { readFileSync } from 'node:fs';
import { openLedger, resolveLedgerPath, syncSingleAntigravityTranscript } from '../lib/ledger.mjs';

function main() {
  let payload = {};
  try {
    const raw = readFileSync(0, 'utf-8').trim();
    if (raw) payload = JSON.parse(raw);
  } catch {
    // Ignore malformed stdin and allow stop.
  }

  const transcriptPath = String(payload.transcriptPath || '').trim();
  const conversationId = String(payload.conversationId || '').trim();
  const segments = transcriptPath.split(/[\\/]/);
  if (transcriptPath && conversationId && segments.includes('brain')) {
    const harness = segments.includes('antigravity-cli') ? 'antigravity_cli' : 'antigravity_app';
    let db;
    try {
      db = openLedger(resolveLedgerPath());
      syncSingleAntigravityTranscript(db, transcriptPath, conversationId, harness);
    } catch {
      // Never block agent completion if ledger write encounters transient lock.
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  process.stdout.write(JSON.stringify({ decision: 'allow' }));
}

main();
