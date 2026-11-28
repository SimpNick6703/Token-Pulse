import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PRICING_PATH = join(__dirname, '..', 'config', 'pricing.json');

const catalogMemo = new Map();

function safeMtimeMs(filePath) {
  if (!filePath || filePath === '__skip__' || !existsSync(filePath)) return -1;
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

/**
 * Resolve the dynamic pricing cache path inside plugin_data if available.
 * @param {string} [dataDir]
 * @returns {string}
 */
export function resolvePricingCachePath(dataDir) {
  if (dataDir) return join(dataDir, 'pricing-cache.json');
  const envPluginData = process.env.PLUGIN_DATA;
  if (envPluginData) return join(envPluginData, 'pricing-cache.json');
  return join(dirname(DEFAULT_PRICING_PATH), 'pricing-cache.json');
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Filter unsafe prototype-polluting keys from parsed JSON maps. */
function pickSafeEntries(source) {
  const out = Object.create(null);
  if (!source || typeof source !== 'object') return out;
  for (const [k, v] of Object.entries(source)) {
    if (!UNSAFE_KEYS.has(k)) out[k] = v;
  }
  return out;
}

/**
 * Load bundled config/pricing.json merged with any cached online pricing overrides,
 * memoized by file mtime to avoid repeated disk reads on polling intervals.
 * @param {{ pricingPath?: string, cachePath?: string }} [opts]
 * @returns {object}
 */
export function loadPricingCatalog(opts = {}) {
  const basePath = opts.pricingPath || DEFAULT_PRICING_PATH;
  const cachePath = opts.cachePath || resolvePricingCachePath();
  const baseMtime = safeMtimeMs(basePath);
  const cacheMtime = cachePath !== basePath ? safeMtimeMs(cachePath) : -1;
  const memoKey = `${basePath}|${cachePath}`;
  const cachedMemo = catalogMemo.get(memoKey);
  if (cachedMemo && cachedMemo.baseMtime === baseMtime && cachedMemo.cacheMtime === cacheMtime) {
    return cachedMemo.catalog;
  }

  const base = JSON.parse(readFileSync(basePath, 'utf-8'));
  const safeBaseModels = pickSafeEntries(base.models);
  const safeBaseAliases = pickSafeEntries(base.aliases);
  let catalog = { ...base, models: safeBaseModels, aliases: safeBaseAliases, fromCache: false };

  if (cacheMtime >= 0) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, 'utf-8'));
      if (cached && typeof cached.models === 'object') {
        catalog = {
          ...base,
          verifiedAt: cached.verifiedAt || base.verifiedAt,
          source: cached.source || base.source,
          models: { ...safeBaseModels, ...pickSafeEntries(cached.models) },
          aliases: { ...safeBaseAliases, ...pickSafeEntries(cached.aliases) },
          fromCache: true,
        };
      }
    } catch {
      // Fall back cleanly to bundled catalog if cache file is corrupt.
    }
  }

  catalogMemo.set(memoKey, { baseMtime, cacheMtime, catalog });
  return catalog;
}

/**
 * Normalize raw transcript model identifiers to canonical catalog keys.
 * @param {string} model
 * @param {object} catalog
 * @returns {string}
 */
export function normalizeModelKey(model, catalog) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw || raw === 'unknown' || raw === '<synthetic>') return raw || 'unknown';
  const stripped = raw.replace(/^(copilot|anthropic|google|openai|deepseek)\//, '');
  if (UNSAFE_KEYS.has(stripped)) return 'unknown';
  const aliases = catalog.aliases || {};
  const models = catalog.models || {};
  if (Object.hasOwn(aliases, stripped)) return aliases[stripped];
  if (Object.hasOwn(models, stripped)) return stripped;

  // Strip Antigravity / provider effort & date suffixes like -high, -xhigh, -thinking, -20251101.
  const withoutSuffix = stripped
    .replace(/-(xhigh|high|medium|low|thinking|tiered|customtools)$/g, '')
    .replace(/-\d{8}$/, '');
  if (Object.hasOwn(aliases, withoutSuffix)) return aliases[withoutSuffix];
  if (Object.hasOwn(models, withoutSuffix)) return withoutSuffix;

  // Prefix match against longest canonical key for dated/variant IDs.
  const keys = Object.keys(models).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (stripped.startsWith(key) || withoutSuffix.startsWith(key)) {
      return key;
    }
  }
  return stripped;
}

/**
 * Resolve per-1M token rates for a turn, accounting for pricing tier overrides,
 * exact model match, long-context cliff thresholds, and regional/batch modifiers.
 *
 * @param {string} model
 * @param {{ tier?: string, totalContextTokens?: number, inferenceGeo?: string, serviceTier?: string }} [opts]
 * @param {object} [catalog]
 * @returns {{
 *   input: number,
 *   cacheWrite5m: number,
 *   cacheWrite1h: number,
 *   cacheRead: number,
 *   output: number,
 *   matchedModel: string,
 *   rateSource: 'tier_override' | 'exact' | 'exact_long_context' | 'fallback',
 *   contextCliffApplied: boolean,
 *   multiplier: number,
 * }}
 */
export function resolveRates(model, opts = {}, catalog = loadPricingCatalog()) {
  const tier = opts.tier || 'auto';
  const defaults = catalog.tierDefaults || {};

  if (tier === 'mid-high' || tier === 'light') {
    const d = defaults[tier];
    return {
      ...d,
      matchedModel: tier,
      rateSource: 'tier_override',
      contextCliffApplied: false,
      multiplier: 1,
    };
  }

  const normalized = normalizeModelKey(model, catalog);
  const spec = catalog.models?.[normalized];

  let base;
  /** @type {'tier_override' | 'exact' | 'exact_long_context' | 'fallback'} */
  let rateSource;
  let contextCliffApplied = false;

  if (spec) {
    const ctx = Number(opts.totalContextTokens || 0);
    if (spec.contextTier && ctx > Number(spec.contextTier.threshold || Infinity)) {
      base = { ...spec.contextTier };
      rateSource = 'exact_long_context';
      contextCliffApplied = true;
    } else {
      base = { ...spec };
      rateSource = 'exact';
    }
  } else {
    const lower = String(model || '').toLowerCase();
    const bucket = lower.includes('flash') || lower.includes('lite') || lower.includes('haiku') || lower.includes('mini') || lower.includes('nano')
      ? 'light'
      : 'mid-high';
    base = { ...defaults[bucket] };
    rateSource = 'fallback';
  }

  // Anthropic strict data residency (inference_geo != global) carries 1.1x; Batch API is 0.5x.
  let multiplier = 1;
  const geo = String(opts.inferenceGeo || '').toLowerCase();
  if (geo && geo !== 'global' && (spec?.provider === 'anthropic' || normalized.startsWith('claude-'))) {
    multiplier *= 1.1;
  }
  if (String(opts.serviceTier || '').toLowerCase() === 'batch') {
    multiplier *= 0.5;
  }

  const input = Number(base.input || 0) * multiplier;
  const cacheWrite5m = Number(base.cacheWrite5m ?? input * 1.25) * (base.cacheWrite5m !== undefined ? multiplier : 1);
  const cacheWrite1h = Number(base.cacheWrite1h ?? input * 2.0) * (base.cacheWrite1h !== undefined ? multiplier : 1);
  const cacheRead = Number(base.cacheRead ?? input * 0.1) * (base.cacheRead !== undefined ? multiplier : 1);
  const output = Number(base.output || 0) * multiplier;

  return {
    input,
    cacheWrite5m,
    cacheWrite1h,
    cacheRead,
    output,
    matchedModel: spec ? normalized : 'fallback',
    rateSource,
    contextCliffApplied,
    multiplier,
  };
}

/**
 * Compute direct API cost (with KV cache vs without KV cache) for a single turn.
 * Handles separate 5-minute and 1-hour ephemeral cache write buckets when present.
 *
 * @param {{
 *   input_tokens?: number,
 *   inputTokens?: number,
 *   cache_write_tokens?: number,
 *   cacheWriteTokens?: number,
 *   cache_write_5m_tokens?: number,
 *   cacheWrite5mTokens?: number,
 *   cache_write_1h_tokens?: number,
 *   cacheWrite1hTokens?: number,
 *   cache_read_tokens?: number,
 *   cacheReadTokens?: number,
 *   output_tokens?: number,
 *   outputTokens?: number,
 *   model?: string,
 *   inference_geo?: string,
 *   inferenceGeo?: string,
 *   service_tier?: string,
 *   serviceTier?: string,
 *   is_synthetic?: number | boolean,
 *   isSynthetic?: boolean,
 * }} turn
 * @param {string} [tier]
 * @param {object} [catalog]
 */
export function computeTurnCost(turn, tier = 'auto', catalog = loadPricingCatalog()) {
  if (turn.is_synthetic || turn.isSynthetic || turn.model === '<synthetic>') {
    return {
      costWithCache: 0,
      costWithoutCache: 0,
      cacheSavings: 0,
      rates: resolveRates('unknown', { tier }, catalog),
    };
  }

  const inp = Number(turn.input_tokens ?? turn.inputTokens ?? 0);
  const cwTotal = Number(turn.cache_write_tokens ?? turn.cacheWriteTokens ?? 0);
  const cw5mExplicit = Number(turn.cache_write_5m_tokens ?? turn.cacheWrite5mTokens ?? 0);
  const cw1hExplicit = Number(turn.cache_write_1h_tokens ?? turn.cacheWrite1hTokens ?? 0);
  const cr = Number(turn.cache_read_tokens ?? turn.cacheReadTokens ?? 0);
  const out = Number(turn.output_tokens ?? turn.outputTokens ?? 0);

  // If 5m/1h split is recorded, use exact bucket rates; otherwise attribute legacy cwTotal to 5m.
  let cw5m = cw5mExplicit;
  let cw1h = cw1hExplicit;
  if (cw5m + cw1h === 0 && cwTotal > 0) {
    cw5m = cwTotal;
  } else if (cwTotal > cw5m + cw1h) {
    cw5m += cwTotal - (cw5m + cw1h);
  }

  const totalContextTokens = inp + cw5m + cw1h + cr;
  const rates = resolveRates(
    turn.model,
    {
      tier,
      totalContextTokens,
      inferenceGeo: turn.inference_geo ?? turn.inferenceGeo ?? '',
      serviceTier: turn.service_tier ?? turn.serviceTier ?? '',
    },
    catalog,
  );

  const costWithCache =
    (inp * rates.input +
      cw5m * rates.cacheWrite5m +
      cw1h * rates.cacheWrite1h +
      cr * rates.cacheRead +
      out * rates.output) /
    1_000_000;

  // Without KV cache, every input token (fresh + cache writes + cache reads) would be billed as uncached input.
  const costWithoutCache = (totalContextTokens * rates.input + out * rates.output) / 1_000_000;

  return {
    costWithCache,
    costWithoutCache,
    cacheSavings: Math.max(0, costWithoutCache - costWithCache),
    rates,
  };
}
