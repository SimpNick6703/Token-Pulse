#!/usr/bin/env node
/**
 * Token Pulse CLI entrypoint for npx / global execution.
 * Supports syncing the SQLite ledger, reporting token/cost summaries,
 * refreshing models.dev rates, and installing the portable Agent Skill.
 *
 * Examples:
 *   npx token-pulse report --window 24h --plan-usd 20
 *   npx token-pulse sync
 *   npx token-pulse pricing
 *   npx token-pulse install-skill
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSnapshot,
  openLedger,
  refreshPricingFromOnline,
  resolveLedgerPath,
  syncAllHarnesses,
} from '../lib/ledger.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(__dirname);

/**
 * Parse a flag value like `--flag value` or `--flag=value`.
 * @param {string[]} argv
 * @param {string} flag
 * @param {string} [fallback]
 * @returns {string}
 */
function readFlag(argv, flag, fallback = '') {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flag && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return fallback;
}

function printHelp() {
  console.log(`Token Pulse CLI

Usage:
  token-pulse report [--window 5h|24h|7d|30d|all] [--harness all|...] [--workspace NAME] [--plan-usd N] [--format text|json]
  token-pulse sync
  token-pulse pricing [--force]
  token-pulse install-skill [--target DIR]
`);
}

function runReport(argv) {
  const windowKey = readFlag(argv, '--window', '24h');
  const harnessFilter = readFlag(argv, '--harness', 'all');
  const workspaceFilter = readFlag(argv, '--workspace', 'all');
  const planUsd = Number(readFlag(argv, '--plan-usd', '0')) || 0;
  const format = readFlag(argv, '--format', 'text');

  const db = openLedger(resolveLedgerPath());
  try {
    syncAllHarnesses(db);
    const snap = buildSnapshot(db, {
      windowKey,
      harnessFilter,
      workspaceFilter,
      planUsd,
      sync: false,
      includeSessions: format === 'json',
    });

    if (format === 'json') {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }

    const w = snap.windowSummary;
    console.log(`Token Pulse (${snap.window}) · ${w.conversations} sessions · ${w.turns} turns`);
    console.log(
      `Tokens: ${w.grandTotal.toLocaleString()} total | ${w.cacheReadTokens.toLocaleString()} cache read (${w.cacheHitPct.toFixed(1)}%) | ${w.outputTokens.toLocaleString()} output`,
    );
    console.log(
      `Direct API Cost: $${w.costWithCache.toFixed(4)} (saved $${w.cacheSavings.toFixed(4)} via KV cache)`,
    );
    if (w.planUsd > 0 && w.proratedPlanUsd > 0) {
      console.log(
        `vs $${w.planUsd}/mo plan ($${w.proratedPlanUsd.toFixed(2)} prorated): ${(w.apiValueMultiple || 0).toFixed(2)}x value`,
      );
    }
    if (w.byHarness?.length) {
      console.log('\nBy Agent:');
      for (const h of w.byHarness) {
        console.log(`  - ${h.harnessLabel}: ${h.turns} turns, ${h.grandTotal.toLocaleString()} tokens, $${h.costWithCache.toFixed(4)}`);
      }
    }
  } finally {
    db.close();
  }
}

function runSync() {
  const db = openLedger(resolveLedgerPath());
  try {
    const res = syncAllHarnesses(db);
    console.log(`Synced Token Pulse ledger (${res.changed} session(s) updated) -> ${resolveLedgerPath()}`);
  } finally {
    db.close();
  }
}

async function runPricing(argv) {
  const force = argv.includes('--force');
  const res = await refreshPricingFromOnline({ force });
  if (!res.ok) {
    console.error(`Pricing refresh skipped/failed: ${res.error}`);
    process.exitCode = 1;
  } else if (res.notModified) {
    console.log(`Rates up to date (304 Not Modified) -> ${res.cachePath}`);
  } else if (res.throttled) {
    console.log(`Rates checked recently (use --force to override) -> ${res.cachePath}`);
  } else {
    console.log(`Updated ${res.updatedModels} model rate entries -> ${res.cachePath}`);
  }
}

function runInstallSkill(argv) {
  const target = readFlag(argv, '--target', join(homedir(), '.agents', 'skills', 'token-analytics'));
  const src = join(REPO_ROOT, 'skills', 'token-analytics');
  if (!existsSync(src)) {
    throw new Error('skills/token-analytics source directory not found');
  }
  mkdirSync(dirname(target), { recursive: true });
  cpSync(src, target, { recursive: true });
  console.log(`Installed token-analytics skill -> ${target}`);
}

const [, , cmd = 'help', ...rest] = process.argv;
if (cmd === 'report') runReport(rest);
else if (cmd === 'sync') runSync();
else if (cmd === 'pricing') await runPricing(rest);
else if (cmd === 'install-skill') runInstallSkill(rest);
else if (cmd === '-h' || cmd === '--help' || cmd === 'help') printHelp();
else {
  printHelp();
  process.exitCode = 1;
}
