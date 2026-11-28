import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_PRICING_PATH, loadPricingCatalog, resolvePricingCachePath } from './pricing.mjs';

const TARGET_PROVIDERS = ['anthropic', 'google', 'openai', 'deepseek'];
const DEFAULT_MIN_INTERVAL_MS = 60_000;
const DEFAULT_RATE_LIMIT_MS = 60_000;
const MAX_RATE_LIMIT_MS = 3_600_000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const inFlightByTarget = new Map();

/**
 * Parse an HTTP Retry-After header (seconds or HTTP-date) into clamped milliseconds.
 * @param {string | null | undefined} value
 * @param {number} [nowMs]
 * @returns {number}
 */
export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (!value) return DEFAULT_RATE_LIMIT_MS;
  const trimmed = String(value).trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(MAX_RATE_LIMIT_MS, Math.max(5_000, Number(trimmed) * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.min(MAX_RATE_LIMIT_MS, Math.max(5_000, parsedDate - nowMs));
  }
  return DEFAULT_RATE_LIMIT_MS;
}

/**
 * Convert a single models.dev cost entry into Token Pulse's normalized pricing spec.
 * @param {string} provider
 * @param {object} rawCost
 * @returns {object | null}
 */
export function mapModelsDevCost(provider, rawCost) {
  if (!rawCost || typeof rawCost.input !== 'number' || typeof rawCost.output !== 'number') {
    return null;
  }
  const input = Number(rawCost.input);
  const output = Number(rawCost.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;

  const cacheRead = Number(rawCost.cache_read ?? input * 0.1);
  const defaultCw5m = provider === 'anthropic' || provider === 'google' ? input * 1.25 : input;
  const cacheWrite5m = Number(rawCost.cache_write ?? defaultCw5m);
  const cacheWrite1h = provider === 'anthropic' || provider === 'google' ? input * 2.0 : cacheWrite5m;

  const entry = {
    provider,
    input,
    cacheWrite5m,
    cacheWrite1h,
    cacheRead,
    output,
  };

  const tierObj =
    (Array.isArray(rawCost.tiers) && rawCost.tiers.find((t) => t?.tier?.type === 'context' && t?.tier?.size)) ||
    null;
  if (tierObj && typeof tierObj.input === 'number' && typeof tierObj.output === 'number') {
    const tIn = Number(tierObj.input);
    const tCw5m = Number(tierObj.cache_write ?? (provider === 'anthropic' || provider === 'google' ? tIn * 1.25 : tIn));
    entry.contextTier = {
      threshold: Number(tierObj.tier.size),
      input: tIn,
      cacheWrite5m: tCw5m,
      cacheWrite1h: provider === 'anthropic' || provider === 'google' ? tIn * 2.0 : tCw5m,
      cacheRead: Number(tierObj.cache_read ?? tIn * 0.1),
      output: Number(tierObj.output),
    };
  }
  return entry;
}

function readCachedJson(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return null;
  try {
    return JSON.parse(readFileSync(cachePath, 'utf-8'));
  } catch {
    return null;
  }
}

function writeCacheJson(cachePath, payload) {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
}

async function performRefresh(opts) {
  const base = loadPricingCatalog({ cachePath: '__skip__' });
  const sourceUrl = String(base.sourceUrl || 'https://models.dev/api.json');
  if (!opts.fetchImpl && !sourceUrl.startsWith('https://')) {
    throw new Error('Refusing non-HTTPS pricing source URL');
  }
  const cachePath = opts.writeToBundled ? DEFAULT_PRICING_PATH : opts.cachePath || resolvePricingCachePath();
  const existingCache = opts.writeToBundled ? null : readCachedJson(cachePath);
  const nowMs = Date.now();

  // Respect any persisted Retry-After window before touching the network.
  const rateLimitedUntil = Number(existingCache?.rateLimitedUntil || 0);
  if (!opts.force && rateLimitedUntil > nowMs) {
    const retryAfterSec = Math.ceil((rateLimitedUntil - nowMs) / 1000);
    return {
      ok: false,
      rateLimited: true,
      retryAfterSec,
      verifiedAt: existingCache?.verifiedAt || base.verifiedAt || '',
      updatedModels: 0,
      cachePath,
      error: `Rate limited; retry in ${retryAfterSec}s`,
    };
  }

  // Honor minimum cooldown between network checks unless forced.
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const lastCheckedMs = Number(existingCache?.checkedAtMs || 0);
  if (!opts.force && minIntervalMs > 0 && lastCheckedMs > 0 && nowMs - lastCheckedMs < minIntervalMs) {
    return {
      ok: true,
      throttled: true,
      verifiedAt: existingCache?.verifiedAt || base.verifiedAt || '',
      updatedModels: Object.keys(existingCache?.models || {}).length,
      cachePath,
    };
  }

  const fetchFn = opts.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 10_000);
  const headers = { 'User-Agent': 'TokenPulse/1.2 (+https://models.dev)' };
  if (existingCache?.etag) headers['If-None-Match'] = existingCache.etag;
  if (existingCache?.lastModified) headers['If-Modified-Since'] = existingCache.lastModified;

  try {
    const res = await fetchFn(sourceUrl, { headers, signal: controller.signal });

    if (res.status === 304) {
      if (existingCache && !opts.writeToBundled) {
        writeCacheJson(cachePath, { ...existingCache, checkedAtMs: nowMs, rateLimitedUntil: 0 });
      }
      return {
        ok: true,
        notModified: true,
        verifiedAt: existingCache?.verifiedAt || base.verifiedAt || '',
        updatedModels: Object.keys(existingCache?.models || {}).length,
        cachePath,
      };
    }

    if (res.status === 429 || res.status === 503) {
      const waitMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowMs);
      const retryAfterSec = Math.ceil(waitMs / 1000);
      if (!opts.writeToBundled) {
        writeCacheJson(cachePath, {
          ...(existingCache || { source: 'models.dev', sourceUrl, models: base.models }),
          checkedAtMs: nowMs,
          rateLimitedUntil: nowMs + waitMs,
        });
      }
      return {
        ok: false,
        rateLimited: true,
        retryAfterSec,
        verifiedAt: existingCache?.verifiedAt || base.verifiedAt || '',
        updatedModels: 0,
        cachePath,
        error: `HTTP ${res.status} (retry in ${retryAfterSec}s)`,
      };
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${sourceUrl}`);
    }

    const remote = await res.json();
    const mergedModels = Object.assign(Object.create(null), base.models);
    let updatedModels = 0;

    for (const provider of TARGET_PROVIDERS) {
      const provModels = remote?.[provider]?.models;
      if (!provModels || typeof provModels !== 'object') continue;
      for (const [modelId, meta] of Object.entries(provModels)) {
        if (UNSAFE_KEYS.has(modelId)) continue;
        const mapped = mapModelsDevCost(provider, meta?.cost);
        if (!mapped) continue;
        if ((modelId.includes('-tts') || modelId.includes('-image') || modelId.includes('embedding')) && !mergedModels[modelId]) {
          continue;
        }
        mergedModels[modelId] = mapped;
        updatedModels += 1;
      }
    }

    const verifiedAt = new Date(nowMs).toISOString();
    const etag = res.headers?.get?.('etag') || '';
    const lastModified = res.headers?.get?.('last-modified') || '';

    const nextPayload = opts.writeToBundled
      ? { ...base, verifiedAt, models: mergedModels }
      : {
          source: 'models.dev',
          sourceUrl,
          verifiedAt,
          checkedAtMs: nowMs,
          etag,
          lastModified,
          rateLimitedUntil: 0,
          models: mergedModels,
        };

    delete nextPayload.fromCache;
    writeCacheJson(cachePath, nextPayload);

    return { ok: true, verifiedAt, updatedModels, cachePath };
  } catch (err) {
    return {
      ok: false,
      verifiedAt: existingCache?.verifiedAt || base.verifiedAt || '',
      updatedModels: 0,
      cachePath,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch live official model rates from models.dev with single-flight deduplication,
 * conditional ETag/If-Modified-Since caching, cooldown throttling, and HTTP 429 Retry-After backoff.
 *
 * @param {{ writeToBundled?: boolean, cachePath?: string, timeoutMs?: number, minIntervalMs?: number, force?: boolean, fetchImpl?: Function }} [opts]
 */
export async function refreshPricingFromOnline(opts = {}) {
  const key = opts.writeToBundled ? DEFAULT_PRICING_PATH : opts.cachePath || resolvePricingCachePath();
  if (inFlightByTarget.has(key)) {
    return inFlightByTarget.get(key);
  }
  const promise = performRefresh(opts).finally(() => {
    inFlightByTarget.delete(key);
  });
  inFlightByTarget.set(key, promise);
  return promise;
}
