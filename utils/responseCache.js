/**
 * Bounded in-memory LRU + TTL response cache with prefix invalidation.
 * Designed for public storefront GET endpoints to deliver sub-millisecond hits
 * without unbounded heap growth.
 */

const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_TTL_MS = 120 * 1000;

const CACHE_PREFIXES = Object.freeze({
  PRODUCTS: 'products:',
  STOREFRONT: 'storefront:',
  SHIPPING: 'shipping:'
});

const CACHE_TTLS_MS = Object.freeze({
  PRODUCTS: 120 * 1000,
  STOREFRONT: 180 * 1000,
  SHIPPING: 180 * 1000
});

/**
 * Create a bounded in-memory LRU cache with per-entry TTL and prefix invalidation.
 */
function createResponseCache({
  maxEntries = DEFAULT_MAX_ENTRIES,
  defaultTtlMs = DEFAULT_TTL_MS
} = {}) {
  const limit = Math.max(1, Number(maxEntries) || DEFAULT_MAX_ENTRIES);
  const fallbackTtlMs = Math.max(1, Number(defaultTtlMs) || DEFAULT_TTL_MS);
  const store = new Map();

  function purgeExpired(now = Date.now()) {
    for (const [key, entry] of store.entries()) {
      if (entry.expiresAt <= now) {
        store.delete(key);
      }
    }
  }

  function get(key) {
    if (!key) return null;
    const k = String(key);
    const entry = store.get(k);
    if (!entry) return null;

    if (entry.expiresAt <= Date.now()) {
      store.delete(k);
      return null;
    }

    // Refresh insertion order so active keys stay hot in LRU
    store.delete(k);
    store.set(k, entry);
    return entry.value;
  }

  function set(key, value, ttlMs = fallbackTtlMs) {
    if (!key) return false;
    const k = String(key);
    const resolvedTtlMs =
      typeof ttlMs === 'object' && ttlMs !== null
        ? Number(
            ttlMs.ttlMs ??
              (Number(ttlMs.ttlSeconds) > 0 ? Number(ttlMs.ttlSeconds) * 1000 : fallbackTtlMs)
          )
        : Number(ttlMs);

    if (!Number.isFinite(resolvedTtlMs) || resolvedTtlMs <= 0) {
      return false;
    }

    const now = Date.now();
    if (store.has(k)) {
      store.delete(k);
    } else if (store.size >= limit) {
      purgeExpired(now);
      while (store.size >= limit) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
      }
    }

    store.set(k, {
      value,
      expiresAt: now + resolvedTtlMs
    });
    return true;
  }

  function del(key) {
    if (!key) return false;
    return store.delete(String(key));
  }

  function invalidatePrefix(prefix) {
    if (!prefix) return 0;
    const p = String(prefix);
    let removed = 0;
    for (const key of Array.from(store.keys())) {
      if (key.startsWith(p)) {
        store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function clearAll() {
    const previousSize = store.size;
    store.clear();
    return previousSize;
  }

  function size() {
    purgeExpired();
    return store.size;
  }

  return {
    maxEntries: limit,
    get,
    set,
    del,
    invalidatePrefix,
    clearAll,
    size
  };
}

const defaultCache = createResponseCache({
  maxEntries: DEFAULT_MAX_ENTRIES,
  defaultTtlMs: DEFAULT_TTL_MS
});

function invalidateProductCaches({ includeStorefront = false } = {}) {
  let removed = defaultCache.invalidatePrefix(CACHE_PREFIXES.PRODUCTS);
  if (includeStorefront) {
    removed += defaultCache.invalidatePrefix(CACHE_PREFIXES.STOREFRONT);
  }
  return removed;
}

function invalidateShippingCaches({ includeStorefront = true } = {}) {
  let removed = defaultCache.invalidatePrefix(CACHE_PREFIXES.SHIPPING);
  if (includeStorefront) {
    removed += defaultCache.invalidatePrefix(CACHE_PREFIXES.STOREFRONT);
  }
  return removed;
}

function invalidateAllStorefrontCaches() {
  return (
    defaultCache.invalidatePrefix(CACHE_PREFIXES.STOREFRONT) +
    defaultCache.invalidatePrefix(CACHE_PREFIXES.SHIPPING) +
    defaultCache.invalidatePrefix(CACHE_PREFIXES.PRODUCTS)
  );
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_TTL_MS,
  CACHE_PREFIXES,
  CACHE_TTLS_MS,
  maxEntries: defaultCache.maxEntries,
  createResponseCache,
  get: defaultCache.get,
  set: defaultCache.set,
  del: defaultCache.del,
  invalidatePrefix: defaultCache.invalidatePrefix,
  clearAll: defaultCache.clearAll,
  size: defaultCache.size,
  invalidateProductCaches,
  invalidateShippingCaches,
  invalidateAllStorefrontCaches
};
