/**
 * CLI utility to refresh Token Pulse API model pricing from https://models.dev/api.json.
 *
 * Examples:
 *   node scripts/update_pricing.mjs
 *   node scripts/update_pricing.mjs --write-bundled --force
 */
import { refreshPricingFromOnline } from '../lib/pricing_sync.mjs';

const writeBundled = process.argv.includes('--write-bundled');
const force = process.argv.includes('--force');
const result = await refreshPricingFromOnline({ writeToBundled: writeBundled, force });

if (!result.ok) {
  console.error(`Pricing refresh skipped/failed: ${result.error}`);
  process.exitCode = 1;
} else if (result.notModified) {
  console.log(`Rates up to date (304 Not Modified) -> ${result.cachePath}`);
} else if (result.throttled) {
  console.log(`Rates checked recently (use --force to override) -> ${result.cachePath}`);
} else {
  console.log(
    `Updated ${result.updatedModels} model rate entries from models.dev (${result.verifiedAt}) -> ${result.cachePath}`,
  );
}
