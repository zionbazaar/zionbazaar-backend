/**
 * ZionBazaar Dynamic Shipping, Zone Matching, Dual-Courier & Anti-RTO Engine
 */

const { getCachedComplianceState } = require('./productCompliance');
const { getEffectiveShippingConfig, buildPublicShippingRules } = require('./shippingConfig');
const { calculateParcelSpecs } = require('./parcelCalculator');
const shiprocket = require('./shiprocket');

const PINCODE_META_CACHE = new Map();
const PINCODE_CACHE_MAX_ENTRIES = 2000;
const PINCODE_LOOKUP_TIMEOUT_MS = 2200;

const STANDARD_LIVE_TIMEOUT_MS = 4500;
const HYPERLOCAL_LIVE_TIMEOUT_MS = 4000;
const SHIPROCKET_OVERALL_DEADLINE_MS = 5500;

const QUOTE_CACHE = new Map();
const LIVE_SR_CACHE = new Map();
const QUOTE_CACHE_TTL_MS = 90 * 1000;
const QUOTE_CACHE_MAX_ENTRIES = 500;

const BUILTIN_LOCAL_PINCODE_MAP = new Map([
  ['421302', { city: 'Bhiwandi', state: 'Maharashtra', country: 'India' }],
  ['421308', { city: 'Bhiwandi', state: 'Maharashtra', country: 'India' }]
]);

const CITY_ALIAS_MAP = new Map([
  ['new delhi', 'delhi'],
  ['nct of delhi', 'delhi'],
  ['central delhi', 'delhi'],
  ['north delhi', 'delhi'],
  ['south delhi', 'delhi'],
  ['east delhi', 'delhi'],
  ['west delhi', 'delhi'],
  ['north west delhi', 'delhi'],
  ['south west delhi', 'delhi'],
  ['north east delhi', 'delhi'],
  ['south east delhi', 'delhi'],
  ['shahdara', 'delhi'],
  ['dwarka', 'delhi'],
  ['rohini', 'delhi'],
  ['saket', 'delhi'],
  ['delhi', 'delhi'],
  ['mumbai suburban', 'mumbai'],
  ['mumbai city', 'mumbai'],
  ['greater mumbai', 'mumbai'],
  ['bombay', 'mumbai'],
  ['mumbai', 'mumbai'],
  ['bengaluru', 'bengaluru'],
  ['bangalore', 'bengaluru'],
  ['bengaluru urban', 'bengaluru'],
  ['bengaluru rural', 'bengaluru'],
  ['bangalore urban', 'bengaluru'],
  ['bangalore rural', 'bengaluru'],
  ['gurgaon', 'gurugram'],
  ['gurugram', 'gurugram'],
  ['allahabad', 'prayagraj'],
  ['prayagraj', 'prayagraj'],
  ['baroda', 'vadodara'],
  ['vadodara', 'vadodara'],
  ['trivandrum', 'thiruvananthapuram'],
  ['thiruvananthapuram', 'thiruvananthapuram'],
  ['calcutta', 'kolkata'],
  ['kolkata', 'kolkata'],
  ['madras', 'chennai'],
  ['chennai', 'chennai'],
  ['cochin', 'kochi'],
  ['ernakulam', 'kochi'],
  ['kochi', 'kochi'],
  ['poona', 'pune'],
  ['pune', 'pune'],
  ['secunderabad', 'hyderabad'],
  ['hyderabad', 'hyderabad']
]);

const STATE_ALIAS_MAP = new Map([
  ['nct of delhi', 'delhi'],
  ['delhi', 'delhi'],
  ['orissa', 'odisha'],
  ['odisha', 'odisha'],
  ['uttaranchal', 'uttarakhand'],
  ['uttarakhand', 'uttarakhand'],
  ['pondicherry', 'puducherry'],
  ['puducherry', 'puducherry'],
  ['jammu & kashmir', 'jammu and kashmir'],
  ['jammu and kashmir', 'jammu and kashmir'],
  ['andaman & nicobar islands', 'andaman and nicobar islands'],
  ['andaman and nicobar islands', 'andaman and nicobar islands'],
  ['andaman & nicobar', 'andaman and nicobar islands'],
  ['dadra and nagar haveli and daman and diu', 'dadra and nagar haveli and daman and diu'],
  ['dadra & nagar haveli', 'dadra and nagar haveli and daman and diu'],
  ['daman & diu', 'dadra and nagar haveli and daman and diu'],
  ['daman and diu', 'dadra and nagar haveli and daman and diu']
]);

const COUNTRY_ALIAS_MAP = new Map([
  ['in', 'india'],
  ['ind', 'india'],
  ['india', 'india'],
  ['us', 'united states'],
  ['usa', 'united states'],
  ['united states', 'united states'],
  ['united states of america', 'united states'],
  ['uae', 'united arab emirates'],
  ['ae', 'united arab emirates'],
  ['united arab emirates', 'united arab emirates'],
  ['uk', 'united kingdom'],
  ['gb', 'united kingdom'],
  ['united kingdom', 'united kingdom']
]);

const OFFLINE_PINCODE_PREFIX_HINTS = [
  { prefix: '421302', city: 'Bhiwandi', state: 'Maharashtra', country: 'India' },
  { prefix: '421308', city: 'Bhiwandi', state: 'Maharashtra', country: 'India' },
  { prefix: '400', city: 'Mumbai', state: 'Maharashtra', country: 'India' },
  { prefix: '401', city: 'Thane', state: 'Maharashtra', country: 'India' },
  { prefix: '421', city: 'Thane', state: 'Maharashtra', country: 'India' },
  { prefix: '411', city: 'Pune', state: 'Maharashtra', country: 'India' },
  { prefix: '110', city: 'Delhi', state: 'Delhi', country: 'India' },
  { prefix: '122', city: 'Gurugram', state: 'Haryana', country: 'India' },
  { prefix: '2013', city: 'Noida', state: 'Uttar Pradesh', country: 'India' },
  { prefix: '560', city: 'Bengaluru', state: 'Karnataka', country: 'India' },
  { prefix: '500', city: 'Hyderabad', state: 'Telangana', country: 'India' },
  { prefix: '600', city: 'Chennai', state: 'Tamil Nadu', country: 'India' },
  { prefix: '700', city: 'Kolkata', state: 'West Bengal', country: 'India' },
  { prefix: '380', city: 'Ahmedabad', state: 'Gujarat', country: 'India' },
  { prefix: '395', city: 'Surat', state: 'Gujarat', country: 'India' },
  { prefix: '302', city: 'Jaipur', state: 'Rajasthan', country: 'India' },
  { prefix: '226', city: 'Lucknow', state: 'Uttar Pradesh', country: 'India' }
];

function cleanGeoText(val) {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[.,]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function normalizeCityName(val) {
  const cleaned = cleanGeoText(val);
  if (!cleaned) return '';
  return CITY_ALIAS_MAP.get(cleaned) || cleaned;
}

function normalizeStateName(val) {
  const cleaned = cleanGeoText(val);
  if (!cleaned) return '';
  return STATE_ALIAS_MAP.get(cleaned) || cleaned;
}

function normalizeCountryName(val) {
  const cleaned = cleanGeoText(val);
  if (!cleaned) return 'india';
  if (cleaned === 'all') return 'all';
  return COUNTRY_ALIAS_MAP.get(cleaned) || cleaned;
}

function formatNumberLabel(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return '0';
  return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.00$/, '');
}

function interpolateMessage(template, { threshold = 0, remaining = 0 } = {}) {
  return String(template || '')
    .replace(/\{threshold\}/gi, formatNumberLabel(threshold))
    .replace(/\{remaining\}/gi, formatNumberLabel(Math.max(0, remaining)));
}

function getLruCache(cacheMap, key, ttlMs = 0) {
  const entry = cacheMap.get(key);
  if (!entry) return null;
  if (ttlMs > 0 && entry.expiresAt <= Date.now()) {
    cacheMap.delete(key);
    return null;
  }
  cacheMap.delete(key);
  cacheMap.set(key, entry);
  return entry.value;
}

function setLruCache(cacheMap, key, value, maxEntries, ttlMs = 0) {
  if (cacheMap.has(key)) {
    cacheMap.delete(key);
  } else if (cacheMap.size >= maxEntries) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey !== undefined) {
      cacheMap.delete(oldestKey);
    }
  }
  cacheMap.set(key, {
    value,
    expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0
  });
}

function invalidateQuoteCache() {
  QUOTE_CACHE.clear();
  LIVE_SR_CACHE.clear();
}

function runWithDeadline(promise, timeoutMs, timeoutMessage = 'Operation timed out') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(timeoutMessage);
      err.timedOut = true;
      reject(err);
    }, Math.max(100, Number(timeoutMs) || 4000));
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

async function defaultPincodeLookup(pincode) {
  const cleanPin = String(pincode || '').trim();
  if (!/^[1-9]\d{5}$/.test(cleanPin)) return null;

  const builtin = BUILTIN_LOCAL_PINCODE_MAP.get(cleanPin);
  if (builtin) return builtin;

  const cached = getLruCache(PINCODE_META_CACHE, cleanPin, 0);
  if (cached) {
    return cached;
  }

  try {
    const res = await fetch(`https://api.postalpincode.in/pincode/${encodeURIComponent(cleanPin)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PINCODE_LOOKUP_TIMEOUT_MS)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const entry = Array.isArray(data) ? data[0] : null;
    const po = Array.isArray(entry?.PostOffice) ? entry.PostOffice[0] : null;
    if (!entry || entry.Status !== 'Success' || !po) return null;

    const result = {
      city: String(po.District || po.Division || po.Block || '').trim(),
      state: String(po.State || '').trim(),
      country: 'India'
    };
    setLruCache(PINCODE_META_CACHE, cleanPin, result, PINCODE_CACHE_MAX_ENTRIES, 0);
    return result;
  } catch (_) {
    return null;
  }
}

async function resolveGeoContext({
  pincode,
  city,
  state,
  country,
  pincodeLookupFn,
  localPincodes = []
}) {
  const cleanPin = String(pincode || '').trim();
  let resolvedCity = String(city || '').trim();
  let resolvedState = String(state || '').trim();
  let resolvedCountry = String(country || 'India').trim() || 'India';

  const isLocalPincode =
    BUILTIN_LOCAL_PINCODE_MAP.has(cleanPin) ||
    (Array.isArray(localPincodes) && localPincodes.includes(cleanPin));

  if ((!resolvedCity || !resolvedState) && isLocalPincode) {
    const localMeta = BUILTIN_LOCAL_PINCODE_MAP.get(cleanPin) || {
      city: 'Bhiwandi',
      state: 'Maharashtra',
      country: 'India'
    };
    if (!resolvedCity) resolvedCity = localMeta.city;
    if (!resolvedState) resolvedState = localMeta.state;
    if (!country) resolvedCountry = localMeta.country;
  } else if ((!resolvedCity || !resolvedState) && /^[1-9]\d{5}$/.test(cleanPin)) {
    const lookupFn = typeof pincodeLookupFn === 'function' ? pincodeLookupFn : defaultPincodeLookup;
    const lookedUp = await lookupFn(cleanPin);
    if (lookedUp) {
      if (!resolvedCity && lookedUp.city) resolvedCity = String(lookedUp.city).trim();
      if (!resolvedState && lookedUp.state) resolvedState = String(lookedUp.state).trim();
      if (lookedUp.country) resolvedCountry = String(lookedUp.country).trim();
    }
  }

  if (!resolvedCity || !resolvedState) {
    const hint = OFFLINE_PINCODE_PREFIX_HINTS.find((h) => cleanPin.startsWith(h.prefix));
    if (hint) {
      if (!resolvedCity) resolvedCity = hint.city;
      if (!resolvedState) resolvedState = hint.state;
      if (!country) resolvedCountry = hint.country;
    }
  }

  return {
    pincode: cleanPin,
    city: resolvedCity,
    state: resolvedState,
    country: resolvedCountry,
    normCity: normalizeCityName(resolvedCity),
    normState: normalizeStateName(resolvedState),
    normCountry: normalizeCountryName(resolvedCountry)
  };
}

function matchBestZoneRule(zoneRules = [], geo) {
  if (!Array.isArray(zoneRules) || zoneRules.length === 0) return null;

  const matches = [];
  zoneRules.forEach((rule, index) => {
    if (!rule || rule.enabled === false) return;

    const ruleCountry = normalizeCountryName(rule.country || 'India');
    const ruleStateRaw = cleanGeoText(rule.state || 'ALL');
    const ruleState = ruleStateRaw === 'all' || ruleStateRaw === '' ? 'all' : normalizeStateName(rule.state);
    const rulePincodes = Array.isArray(rule.pincodes)
      ? rule.pincodes.map((p) => String(p || '').trim()).filter(Boolean)
      : [];
    const ruleCities = Array.isArray(rule.cities)
      ? rule.cities.map((c) => normalizeCityName(c)).filter(Boolean)
      : [];
    const rawRuleCitiesLower = Array.isArray(rule.cities)
      ? rule.cities.map((c) => cleanGeoText(c)).filter(Boolean)
      : [];

    // Tier 4: Exact pincode match
    if (geo.pincode && rulePincodes.includes(geo.pincode)) {
      matches.push({ rule, tier: 4, priority: Number(rule.priority || 0), index });
      return;
    }

    const countryMatches = ruleCountry === 'all' || ruleCountry === geo.normCountry;
    if (!countryMatches) return;

    if (ruleState === 'all') {
      // Country-wide match (tier 1) vs worldwide catch-all (tier 0)
      const tier = ruleCountry === 'all' ? 0 : 1;
      matches.push({ rule, tier, priority: Number(rule.priority || 0), index });
      return;
    }

    if (!geo.normState || ruleState !== geo.normState) return;

    if (rule.cityScope === 'specific') {
      const cityMatched =
        Boolean(geo.normCity && ruleCities.includes(geo.normCity)) ||
        Boolean(cleanGeoText(geo.city) && rawRuleCitiesLower.includes(cleanGeoText(geo.city)));
      if (cityMatched) {
        matches.push({ rule, tier: 3, priority: Number(rule.priority || 0), index });
      }
      return;
    }

    // Specific State + All Cities
    matches.push({ rule, tier: 2, priority: Number(rule.priority || 0), index });
  });

  if (matches.length === 0) return null;

  matches.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.index - b.index;
  });

  return { rule: matches[0].rule, tier: matches[0].tier };
}

function buildFreeDeliveryBanner({
  enabled,
  threshold,
  subtotal,
  showPromoMessage = true,
  promoMessage = '',
  unlockedMessage = ''
}) {
  const th = Number(threshold || 0);
  if (!enabled || th <= 0) {
    return {
      show: false,
      unlocked: false,
      threshold: th,
      remaining: 0,
      progressPercent: 0,
      message: ''
    };
  }

  const remaining = Math.max(0, Number((th - subtotal).toFixed(2)));
  const unlocked = subtotal >= th;
  const progressPercent = Math.min(100, Math.max(0, Math.round((subtotal / th) * 100)));
  const message = unlocked
    ? interpolateMessage(unlockedMessage || 'FREE delivery unlocked!', { threshold: th, remaining: 0 })
    : interpolateMessage(
        promoMessage || 'Order ₹{threshold}+ for FREE Delivery! Add ₹{remaining} more.',
        { threshold: th, remaining }
      );

  return {
    show: Boolean(showPromoMessage),
    unlocked,
    threshold: th,
    remaining,
    progressPercent,
    message
  };
}

function computePrepaidSurfaceRate({
  billableWeightKg,
  config,
  matchedZoneRule,
  cheapestSurface
}) {
  const fallbackFee = Number(config.fallbackStandardFee ?? 59);
  const liveOrFallback = cheapestSurface ? cheapestSurface.liveTotalRate : fallbackFee;

  if (matchedZoneRule) {
    if (matchedZoneRule.pricingOverrideMode === 'free') {
      return 0;
    }
    if (matchedZoneRule.pricingOverrideMode === 'fixed_rate') {
      return Number(matchedZoneRule.fixedPrepaidRate || 0);
    }
    if (matchedZoneRule.pricingOverrideMode === 'live_rate') {
      return liveOrFallback;
    }
  }

  const slabs = config.prepaidSlabs;
  if (billableWeightKg <= 0.5) {
    if (slabs.slab0To05.pricingMode === 'fixed') {
      return Number(slabs.slab0To05.fixedRate ?? 49);
    }
    return liveOrFallback;
  }

  if (billableWeightKg <= 1.0) {
    if (slabs.slab05To1.pricingMode === 'fixed') {
      return Number(slabs.slab05To1.fixedRate ?? 69);
    }
    return liveOrFallback;
  }

  // Heavy (> 1 kg)
  const heavy = slabs.slabAbove1;
  if (heavy.pricingMode === 'fixed_plus_per_kg') {
    const extraKgs = Math.max(0, Math.ceil(billableWeightKg - 1));
    return Number(heavy.fixedBaseRate ?? 99) + extraKgs * Number(heavy.perExtraKgRate ?? 40);
  }

  let rate = liveOrFallback;
  if (Number(heavy.markupPercent || 0) !== 0) {
    rate = Math.ceil(rate * (1 + Number(heavy.markupPercent) / 100));
  }
  if (Number(heavy.maxCap || 0) > 0) {
    rate = Math.min(Number(heavy.maxCap), rate);
  }
  return Math.max(0, Math.ceil(rate));
}

function makeOptionPayload({
  id,
  mode,
  transportMode,
  badge,
  label,
  courierId = null,
  courierName = '',
  eta = '',
  rate = 0,
  originalRate = null,
  isFree = false,
  baseRate = null,
  codExtraFee = 0,
  bypassShiprocket = false,
  isFallback = false,
  distanceKm = null,
  note = ''
}) {
  const cleanRate = Math.max(0, Math.ceil(Number(rate || 0)));
  const cleanOrig = originalRate !== null && originalRate !== undefined
    ? Math.max(0, Math.ceil(Number(originalRate)))
    : cleanRate;
  return {
    id,
    mode,
    transportMode,
    badge,
    label,
    courierId,
    courierName,
    eta,
    estimatedDelivery: eta,
    rate: cleanRate,
    shippingCharge: cleanRate,
    originalRate: cleanOrig,
    isFree: Boolean(isFree || cleanRate === 0),
    baseRate: baseRate !== null && baseRate !== undefined ? Math.max(0, Math.ceil(Number(baseRate))) : cleanRate,
    codExtraFee: Math.max(0, Math.ceil(Number(codExtraFee || 0))),
    bypassShiprocket: Boolean(bypassShiprocket),
    isFallback: Boolean(isFallback),
    isSurface: transportMode === 'surface',
    ...(distanceKm !== null && distanceKm !== undefined ? { distanceKm } : {}),
    ...(note ? { note } : {})
  };
}

/**
 * Compute authoritative shipping quote from dynamic ShippingEngine config.
 */
async function calculateQuote({
  deliveryPincode,
  pincode,
  city,
  state,
  country = 'India',
  deliveryLat,
  lat,
  deliveryLng,
  lng,
  items = [],
  parcelSpecs = null,
  weightKg = null,
  subtotal = 0,
  paymentMethod = 'PREPAID',
  configOverride = null,
  shiprocketClient = null,
  pincodeLookupFn = null
}) {
  const cleanPin = String(deliveryPincode || pincode || '').trim();
  const isCod = String(paymentMethod || 'PREPAID').trim().toUpperCase() === 'COD';
  const numericSubtotal = Number(Number(subtotal || 0).toFixed(2));

  let siteConfig = null;
  let config;
  if (configOverride) {
    config = getEffectiveShippingConfig(configOverride);
  } else {
    const compliance = await getCachedComplianceState();
    siteConfig = compliance.siteConfig;
    config = getEffectiveShippingConfig(siteConfig);
  }

  let parcel;
  if (parcelSpecs && Number(parcelSpecs.billableWeightKg) > 0) {
    parcel = parcelSpecs;
  } else if (Number.isFinite(Number(weightKg)) && Number(weightKg) > 0) {
    const w = Number(Number(weightKg).toFixed(2));
    const billable = Math.max(0.5, w);
    const dims = calculateParcelSpecs([{ product: { weight: w, length: 10, breadth: 10, height: 5 }, quantity: 1 }]);
    parcel = {
      ...dims,
      actualWeightKg: w,
      billableWeightKg: billable,
      weight: billable
    };
  } else {
    parcel = calculateParcelSpecs(items);
  }

  const srClient = shiprocketClient || shiprocket;
  const srConfig = shiprocket.getShiprocketConfig();
  const rawLat = shiprocket.parseCoordinate(deliveryLat ?? lat);
  const rawLng = shiprocket.parseCoordinate(deliveryLng ?? lng);
  const hasDeliveryCoords = shiprocket.isValidCoordinatePair(rawLat, rawLng);
  const hasPickupCoords = shiprocket.isValidCoordinatePair(srConfig.pickupLat, srConfig.pickupLng);
  const distanceKm =
    hasDeliveryCoords && hasPickupCoords
      ? Number(shiprocket.calculateDistanceKm(srConfig.pickupLat, srConfig.pickupLng, rawLat, rawLng).toFixed(2))
      : null;

  const canUseQuoteCache = !shiprocketClient && !configOverride;
  const configUpdatedAt = siteConfig
    ? `${Number(siteConfig.configVersion || 1)}:${siteConfig.updatedAt ? new Date(siteConfig.updatedAt).getTime() : 0}`
    : 'default';
  const roundedLatLng = hasDeliveryCoords ? `${rawLat.toFixed(3)},${rawLng.toFixed(3)}` : '';
  const srCacheKey = [
    String(srConfig.pickupPincode || ''),
    cleanPin,
    Number(parcel.billableWeightKg || 0.5).toFixed(2),
    isCod ? '1' : '0',
    hasDeliveryCoords ? '1' : '0',
    roundedLatLng
  ].join('|');
  const fullQuoteCacheKey = [
    srCacheKey,
    configUpdatedAt,
    numericSubtotal.toFixed(2),
    cleanGeoText(city),
    cleanGeoText(state),
    cleanGeoText(country)
  ].join('|');

  if (canUseQuoteCache) {
    const cachedQuote = getLruCache(QUOTE_CACHE, fullQuoteCacheKey, QUOTE_CACHE_TTL_MS);
    if (cachedQuote) {
      return JSON.parse(JSON.stringify(cachedQuote));
    }
  }

  const lz = config.localZone;
  const inLocalPincodes = Boolean(cleanPin && Array.isArray(lz.pincodes) && lz.pincodes.includes(cleanPin));
  const withinLocalRadius = distanceKm !== null && distanceKm <= Number(lz.radiusKm || 15);
  const isLocalZone = Boolean(lz.enabled && (inLocalPincodes || withinLocalRadius));

  const movThreshold = config.minOrderValueEnabled ? Number(config.minOrderValue || 0) : 0;
  const movPassed = !config.minOrderValueEnabled || movThreshold <= 0 || numericSubtotal >= movThreshold;
  const mov = {
    enabled: Boolean(config.minOrderValueEnabled && movThreshold > 0),
    minOrderValue: movThreshold,
    subtotal: numericSubtotal,
    shortfall: movPassed ? 0 : Number((movThreshold - numericSubtotal).toFixed(2)),
    passed: movPassed
  };

  const codMaxBlocked =
    isCod && config.codMaxOrderAmount > 0 && numericSubtotal > config.codMaxOrderAmount;

  let geo;
  let prefetchedDualResult = null;
  let prefetchedDualDone = false;
  let prefetchedDualSuccess = false;

  const shouldPrefetchCaseBDual =
    !isLocalZone &&
    !codMaxBlocked &&
    (config.allIndiaCouriers.enableSurface || config.allIndiaCouriers.enableAir) &&
    (!isCod || config.codRules.enabled !== false || (Array.isArray(config.zoneRules) && config.zoneRules.length > 0));

  const geoPromise = resolveGeoContext({
    pincode: cleanPin,
    city,
    state,
    country,
    pincodeLookupFn,
    localPincodes: lz.pincodes
  });

  if (shouldPrefetchCaseBDual) {
    const cachedSr = canUseQuoteCache
      ? getLruCache(LIVE_SR_CACHE, srCacheKey, QUOTE_CACHE_TTL_MS)
      : null;

    if (cachedSr && cachedSr.dualResult !== undefined) {
      geo = await geoPromise;
      prefetchedDualResult = cachedSr.dualResult;
      prefetchedDualSuccess = Boolean(cachedSr.shiprocketReachable);
      prefetchedDualDone = true;
    } else {
      const dualCall = srClient.getDualServiceability({
        deliveryPincode: cleanPin,
        weight: parcel.billableWeightKg,
        length: parcel.length,
        breadth: parcel.breadth,
        height: parcel.height,
        isCod,
        declaredValue: numericSubtotal,
        timeoutMs: STANDARD_LIVE_TIMEOUT_MS
      });

      const dualTask = runWithDeadline(dualCall, STANDARD_LIVE_TIMEOUT_MS, 'Standard serviceability timed out')
        .then((val) => {
          prefetchedDualResult = val;
          prefetchedDualSuccess = true;
          prefetchedDualDone = true;
        })
        .catch((err) => {
          console.warn('[ShippingEngine] Shiprocket serviceability fallback:', err.message);
          prefetchedDualResult = null;
          prefetchedDualSuccess = false;
          prefetchedDualDone = true;
        });

      await runWithDeadline(
        Promise.allSettled([geoPromise, dualTask]),
        SHIPROCKET_OVERALL_DEADLINE_MS,
        'Shipping quote overall deadline reached'
      ).catch(() => {});

      geo = await geoPromise.catch(() => ({
        pincode: cleanPin,
        city: String(city || '').trim(),
        state: String(state || '').trim(),
        country: String(country || 'India').trim() || 'India',
        normCity: normalizeCityName(city),
        normState: normalizeStateName(state),
        normCountry: normalizeCountryName(country || 'India')
      }));

      if (canUseQuoteCache && prefetchedDualSuccess) {
        setLruCache(
          LIVE_SR_CACHE,
          srCacheKey,
          { dualResult: prefetchedDualResult, shiprocketReachable: true },
          QUOTE_CACHE_MAX_ENTRIES,
          QUOTE_CACHE_TTL_MS
        );
      }
    }
  } else {
    geo = await geoPromise;
  }

  const zoneMatchResult = !isLocalZone ? matchBestZoneRule(config.zoneRules, geo) : null;
  const matchedZoneRule = zoneMatchResult ? zoneMatchResult.rule : null;

  const zoneMatched = isLocalZone
    ? {
        name: lz.name || 'Local Bhiwandi',
        type: 'local_zone',
        zoneType: 'local_zone',
        country: geo.country,
        state: geo.state,
        city: geo.city,
        pincode: cleanPin,
        ...(distanceKm !== null ? { distanceKm } : {})
      }
    : matchedZoneRule
      ? {
          id: matchedZoneRule.id,
          name: matchedZoneRule.name,
          type: 'custom_zone',
          zoneType: 'custom_zone',
          tier: zoneMatchResult.tier,
          country: geo.country,
          state: geo.state,
          city: geo.city,
          pincode: cleanPin
        }
      : {
          name: 'All-India Standard',
          type: 'all_india',
          zoneType: 'all_india',
          country: geo.country,
          state: geo.state,
          city: geo.city,
          pincode: cleanPin
        };

  const zoneCodOverride = matchedZoneRule?.codEnabled;
  const allIndiaCodEnabled =
    zoneCodOverride !== null && zoneCodOverride !== undefined
      ? Boolean(zoneCodOverride)
      : config.codRules.enabled !== false;

  const codInfo = {
    allowed: !codMaxBlocked && (isLocalZone ? true : allIndiaCodEnabled),
    blockedReason: codMaxBlocked
      ? `Cash on Delivery is unavailable for orders above ₹${config.codMaxOrderAmount}. Please use online payment.`
      : (!isLocalZone && isCod && !allIndiaCodEnabled)
        ? 'Cash on Delivery is disabled for this delivery zone. Please pay online via Razorpay.'
        : null,
    showNotice: Boolean(config.codRules.showCodNotice),
    noticeText: config.codRules.codNoticeText || '',
    requiresConfirmation: Boolean(config.requireAdminCodConfirmation)
  };

  let quickStatus = {
    checked: false,
    available: false,
    reason: null
  };
  let options = [];
  let defaultOptionId = null;
  let freeDeliveryBanner = {
    show: false,
    unlocked: false,
    threshold: 0,
    remaining: 0,
    progressPercent: 0,
    message: ''
  };

  // ============================================================================
  // CASE A: LOCAL BHIWANDI ZONE
  // ============================================================================
  if (isLocalZone) {
    const sd = lz.selfDelivery;
    const selfAllowedForMethod = !codMaxBlocked && (!isCod || sd.appliesToCod !== false);
    const selfCodFee = isCod ? Number(sd.codExtraFee || 0) : 0;
    const selfOrigRate = Number(sd.charge ?? 30) + selfCodFee;
    const selfFree = Boolean(sd.freeDeliveryEnabled && numericSubtotal >= Number(sd.freeDeliveryThreshold ?? 499));
    const selfFinalRate = selfFree ? selfCodFee : selfOrigRate;

    const localSelfOption = selfAllowedForMethod
      ? makeOptionPayload({
          id: 'local_self',
          mode: 'local',
          transportMode: 'local_self',
          badge: 'LOCAL',
          label: sd.label || 'Local Self-Delivery (Bhiwandi)',
          courierId: null,
          courierName: sd.label || 'Local Self-Delivery (Bhiwandi)',
          eta: sd.etaText || 'Same-Day / 2-4 hrs',
          rate: selfFinalRate,
          originalRate: selfOrigRate,
          isFree: selfFinalRate === 0,
          baseRate: selfFree ? 0 : Number(sd.charge ?? 30),
          codExtraFee: selfCodFee,
          bypassShiprocket: true,
          distanceKm
        })
      : null;

    if (lz.mode === 'self_delivery_only') {
      quickStatus = {
        checked: false,
        available: false,
        reason: 'Shiprocket bypassed (Local Self-Delivery Only mode)'
      };
      if (isCod && !selfAllowedForMethod) {
        codInfo.allowed = false;
        codInfo.blockedReason = codInfo.blockedReason || 'Cash on Delivery is unavailable for Local Self-Delivery.';
      } else if (localSelfOption) {
        options.push(localSelfOption);
        defaultOptionId = 'local_self';
      }

      if (sd.freeDeliveryEnabled) {
        freeDeliveryBanner = buildFreeDeliveryBanner({
          enabled: true,
          threshold: sd.freeDeliveryThreshold,
          subtotal: numericSubtotal,
          showPromoMessage: true,
          promoMessage: sd.freeDeliveryMessage,
          unlockedMessage: sd.freeDeliveryUnlockedMessage
        });
      }
    } else {
      // 'shiprocket_live' OR 'both_self_and_quick'
      let quickVal = null;
      let quickTimedOut = false;
      let quickErrored = false;
      let dualVal = null;
      let shiprocketReachable = false;

      const cachedLocalSr = canUseQuoteCache
        ? getLruCache(LIVE_SR_CACHE, srCacheKey, QUOTE_CACHE_TTL_MS)
        : null;

      if (cachedLocalSr && cachedLocalSr.localHandled) {
        quickVal = cachedLocalSr.quickVal;
        quickTimedOut = Boolean(cachedLocalSr.quickTimedOut);
        dualVal = cachedLocalSr.dualResult;
        shiprocketReachable = Boolean(cachedLocalSr.shiprocketReachable);
      } else {
        const allowQuickNow = Boolean(hasDeliveryCoords);
        const parallelTasks = [];

        if (allowQuickNow) {
          const hyperPromise = srClient.getHyperlocalServiceability({
            deliveryPincode: cleanPin,
            deliveryLat: rawLat,
            deliveryLng: rawLng,
            weight: parcel.billableWeightKg,
            length: parcel.length,
            breadth: parcel.breadth,
            height: parcel.height,
            isCod,
            declaredValue: numericSubtotal,
            localPincodesOverride: lz.pincodes,
            localRadiusKmOverride: lz.radiusKm,
            timeoutMs: HYPERLOCAL_LIVE_TIMEOUT_MS
          });

          parallelTasks.push(
            runWithDeadline(hyperPromise, HYPERLOCAL_LIVE_TIMEOUT_MS, 'Hyperlocal riders did not respond in time')
              .then((val) => {
                quickVal = val;
                if (val && !val.available && /timed out|did not respond/i.test(String(val.reason || ''))) {
                  quickTimedOut = true;
                }
              })
              .catch((err) => {
                quickErrored = true;
                if (err?.timedOut || /timeout|abort/i.test(String(err?.message || ''))) {
                  quickTimedOut = true;
                }
              })
          );
        }

        const dualPromise = srClient.getDualServiceability({
          deliveryPincode: cleanPin,
          weight: parcel.billableWeightKg,
          length: parcel.length,
          breadth: parcel.breadth,
          height: parcel.height,
          isCod,
          declaredValue: numericSubtotal,
          timeoutMs: STANDARD_LIVE_TIMEOUT_MS
        });

        parallelTasks.push(
          runWithDeadline(dualPromise, STANDARD_LIVE_TIMEOUT_MS, 'Standard serviceability timed out')
            .then((val) => {
              dualVal = val;
              shiprocketReachable = true;
            })
            .catch((err) => {
              console.warn('[ShippingEngine] Local dual serviceability fallback:', err.message);
              shiprocketReachable = false;
            })
        );

        await runWithDeadline(
          Promise.allSettled(parallelTasks),
          SHIPROCKET_OVERALL_DEADLINE_MS,
          'Shiprocket live quote deadline reached'
        ).catch(() => {
          if (allowQuickNow && !quickVal) quickTimedOut = true;
        });

        if (canUseQuoteCache && shiprocketReachable && !quickTimedOut) {
          setLruCache(
            LIVE_SR_CACHE,
            srCacheKey,
            {
              localHandled: true,
              quickVal,
              quickTimedOut,
              dualResult: dualVal,
              shiprocketReachable
            },
            QUOTE_CACHE_MAX_ENTRIES,
            QUOTE_CACHE_TTL_MS
          );
        }
      }

      if (!hasDeliveryCoords) {
        quickStatus = {
          checked: false,
          available: false,
          reason: 'Tap ⚡ Quick Delivery or pin your location on the map to check Same-Day delivery'
        };
      } else {
        quickStatus = {
          checked: true,
          available: Boolean(quickVal?.available && quickVal.courier),
          reason: quickTimedOut
            ? 'Hyperlocal riders did not respond in time'
            : (quickVal?.reason || (quickErrored ? 'Quick serviceability unavailable' : null))
        };
      }

      const shiprocketCodAllowed = !codMaxBlocked && (!isCod || config.codRules.enabled !== false);
      if (isCod && !shiprocketCodAllowed && (!localSelfOption || lz.mode === 'shiprocket_live')) {
        codInfo.allowed = Boolean(localSelfOption && (lz.mode === 'both_self_and_quick' || lz.fallbackToSelfWhenQuickOffline));
        if (!codInfo.allowed) {
          codInfo.blockedReason = codInfo.blockedReason || 'Cash on Delivery is disabled.';
        }
      }

      if (lz.mode === 'both_self_and_quick' && localSelfOption) {
        options.push(localSelfOption);
      }

      if (quickStatus.available && (!isCod || shiprocketCodAllowed)) {
        const q = quickVal.courier;
        const qRate = q.liveTotalRate ?? q.shippingCharge ?? 0;
        options.push(
          makeOptionPayload({
            id: 'shiprocket_quick',
            mode: 'quick',
            transportMode: 'quick',
            badge: 'QUICK',
            label: 'Local Fast Delivery (Same-Day)',
            courierId: q.courierId,
            courierName: q.courierName || 'Shiprocket Quick',
            eta: q.estimatedDelivery || 'Same-Day',
            rate: qRate,
            originalRate: qRate,
            isFree: qRate === 0,
            baseRate: q.liveBaseFreight ?? qRate,
            codExtraFee: q.codCharges || 0,
            bypassShiprocket: false,
            distanceKm: q.distanceKm ?? distanceKm
          })
        );
      }

      const cheapestSurface = dualVal?.cheapestSurface || null;
      const cheapestAir = dualVal?.cheapestAir || null;

      if (config.allIndiaCouriers.enableSurface && cheapestSurface && (!isCod || shiprocketCodAllowed)) {
        const sRate = cheapestSurface.liveTotalRate;
        options.push(
          makeOptionPayload({
            id: 'shiprocket_surface',
            mode: 'standard',
            transportMode: 'surface',
            badge: 'SURFACE',
            label: config.allIndiaCouriers.surfaceLabel || 'Standard Delivery (Surface)',
            courierId: cheapestSurface.courierId,
            courierName: cheapestSurface.courierName,
            eta: cheapestSurface.estimatedDelivery,
            rate: sRate,
            originalRate: sRate,
            isFree: sRate === 0,
            baseRate: cheapestSurface.liveBaseFreight,
            codExtraFee: cheapestSurface.codCharges || 0,
            bypassShiprocket: false
          })
        );
      }

      if (
        config.allIndiaCouriers.enableAir &&
        cheapestAir &&
        (!isCod || (shiprocketCodAllowed && config.codRules.allowCodOnAir))
      ) {
        const aRate = cheapestAir.liveTotalRate;
        options.push(
          makeOptionPayload({
            id: 'shiprocket_air',
            mode: 'standard',
            transportMode: 'air',
            badge: 'AIR',
            label: config.allIndiaCouriers.airLabel || 'Express Delivery (Air)',
            courierId: cheapestAir.courierId,
            courierName: cheapestAir.courierName,
            eta: cheapestAir.estimatedDelivery,
            rate: aRate,
            originalRate: aRate,
            isFree: aRate === 0,
            baseRate: cheapestAir.liveBaseFreight,
            codExtraFee: cheapestAir.codCharges || 0,
            bypassShiprocket: false
          })
        );
      }

      // Safety net: if Quick riders are offline/timed out, offer Local Self-Delivery fallback when enabled
      const hasQuick = options.some((o) => o.id === 'shiprocket_quick');
      const hasSurface = options.some((o) => o.id === 'shiprocket_surface');
      const hasLocalSelf = options.some((o) => o.id === 'local_self');

      if (!hasQuick && !hasLocalSelf && lz.fallbackToSelfWhenQuickOffline && localSelfOption && (!hasSurface || quickStatus.checked)) {
        const fallbackLocal = {
          ...localSelfOption,
          note: quickTimedOut
            ? 'Hyperlocal riders did not respond in time — Local Self-Delivery available!'
            : 'Quick riders currently offline — Local Self-Delivery available!'
        };
        if (!hasSurface) {
          options.unshift(fallbackLocal);
        } else {
          options.push(fallbackLocal);
        }
      }

      if (options.length === 0 && !shiprocketReachable && (!isCod || shiprocketCodAllowed)) {
        const fbRate = Number(config.fallbackStandardFee ?? 59) + (isCod ? Number(config.codRules.fixedCodFee ?? 45) : 0);
        options.push(
          makeOptionPayload({
            id: 'shiprocket_surface',
            mode: 'standard',
            transportMode: 'surface',
            badge: 'SURFACE',
            label: config.allIndiaCouriers.surfaceLabel || 'Standard Delivery (Surface)',
            courierName: 'Standard Courier',
            eta: '2–5 Days',
            rate: fbRate,
            originalRate: fbRate,
            isFree: fbRate === 0,
            isFallback: true
          })
        );
      }

      // Choose smart default for Local Zone
      if (lz.mode === 'both_self_and_quick') {
        const localOpt = options.find((o) => o.id === 'local_self');
        const quickOpt = options.find((o) => o.id === 'shiprocket_quick');
        if (localOpt && quickOpt) {
          defaultOptionId = localOpt.rate <= quickOpt.rate ? 'local_self' : 'shiprocket_quick';
        } else {
          defaultOptionId = options[0]?.id || null;
        }
      } else {
        if (hasQuick) defaultOptionId = 'shiprocket_quick';
        else if (hasSurface) defaultOptionId = 'shiprocket_surface';
        else if (options.some((o) => o.id === 'local_self')) defaultOptionId = 'local_self';
        else defaultOptionId = options[0]?.id || null;
      }

      if (options.some((o) => o.id === 'local_self') && sd.freeDeliveryEnabled) {
        freeDeliveryBanner = buildFreeDeliveryBanner({
          enabled: true,
          threshold: sd.freeDeliveryThreshold,
          subtotal: numericSubtotal,
          showPromoMessage: true,
          promoMessage: sd.freeDeliveryMessage,
          unlockedMessage: sd.freeDeliveryUnlockedMessage
        });
      } else if (config.allIndiaFreeDelivery.enabled && config.allIndiaFreeDelivery.showPromoMessage) {
        freeDeliveryBanner = buildFreeDeliveryBanner({
          enabled: true,
          threshold: config.allIndiaFreeDelivery.threshold,
          subtotal: numericSubtotal,
          showPromoMessage: true,
          promoMessage: config.allIndiaFreeDelivery.promoMessage,
          unlockedMessage: config.allIndiaFreeDelivery.unlockedMessage
        });
      }
    }
  } else {
    // ============================================================================
    // CASE B: CUSTOM ZONE RULE OR ALL-INDIA DEFAULT
    // ============================================================================
    const allowSelfInZone = Boolean(matchedZoneRule?.deliveryModes?.allowSelfDelivery);
    const allowSurfaceInZone =
      config.allIndiaCouriers.enableSurface &&
      (!matchedZoneRule || matchedZoneRule.deliveryModes?.allowSurface !== false);
    const allowAirInZone =
      config.allIndiaCouriers.enableAir &&
      (!matchedZoneRule || matchedZoneRule.deliveryModes?.allowAir !== false);

    const codBlocked = isCod && !codInfo.allowed;

    let dualVal = prefetchedDualDone ? prefetchedDualResult : null;
    let shiprocketReachable = prefetchedDualDone ? prefetchedDualSuccess : false;
    if (!codBlocked && (allowSurfaceInZone || allowAirInZone) && !prefetchedDualDone) {
      try {
        dualVal = await runWithDeadline(
          srClient.getDualServiceability({
            deliveryPincode: cleanPin,
            weight: parcel.billableWeightKg,
            length: parcel.length,
            breadth: parcel.breadth,
            height: parcel.height,
            isCod,
            declaredValue: numericSubtotal,
            timeoutMs: STANDARD_LIVE_TIMEOUT_MS
          }),
          STANDARD_LIVE_TIMEOUT_MS,
          'Standard serviceability timed out'
        );
        shiprocketReachable = true;
        if (canUseQuoteCache) {
          setLruCache(
            LIVE_SR_CACHE,
            srCacheKey,
            { dualResult: dualVal, shiprocketReachable: true },
            QUOTE_CACHE_MAX_ENTRIES,
            QUOTE_CACHE_TTL_MS
          );
        }
      } catch (err) {
        console.warn('[ShippingEngine] Shiprocket serviceability fallback:', err.message);
        shiprocketReachable = false;
      }
    }

    // Determine effective Free Delivery rule for this zone
    let freeRule = {
      enabled: Boolean(config.allIndiaFreeDelivery.enabled),
      threshold: Number(config.allIndiaFreeDelivery.threshold || 0),
      applyToSurfaceOnly: config.allIndiaFreeDelivery.applyToSurfaceOnly !== false,
      showPromoMessage: config.allIndiaFreeDelivery.showPromoMessage !== false,
      promoMessage: config.allIndiaFreeDelivery.promoMessage,
      unlockedMessage: config.allIndiaFreeDelivery.unlockedMessage
    };

    if (matchedZoneRule && matchedZoneRule.freeDeliveryEnabled === true) {
      freeRule = {
        ...freeRule,
        enabled: true,
        threshold: Number(matchedZoneRule.freeDeliveryThreshold || 0),
        showPromoMessage: true
      };
    } else if (matchedZoneRule && matchedZoneRule.freeDeliveryEnabled === false) {
      freeRule = { ...freeRule, enabled: false, showPromoMessage: false };
    }

    const freeThresholdUnlocked =
      Boolean(freeRule.enabled && (freeRule.threshold === 0 || numericSubtotal >= freeRule.threshold));

    // Optional Zone Self-Delivery
    if (allowSelfInZone && !codBlocked) {
      const zCharge = Number(matchedZoneRule.selfDeliveryCharge ?? 40);
      const zRate = freeThresholdUnlocked ? 0 : zCharge;
      options.push(
        makeOptionPayload({
          id: 'local_self',
          mode: 'local',
          transportMode: 'local_self',
          badge: 'LOCAL',
          label: `${matchedZoneRule.name} Local Delivery`,
          courierName: `${matchedZoneRule.name} Delivery`,
          eta: matchedZoneRule.selfDeliveryEta || '1-2 Days',
          rate: zRate,
          originalRate: zCharge,
          isFree: zRate === 0,
          bypassShiprocket: true
        })
      );
    }

    const cheapestSurface = dualVal?.cheapestSurface || null;
    const cheapestAir = dualVal?.cheapestAir || null;

    // Surface Option
    const canOfferSurfaceFallback =
      !shiprocketReachable ||
      !cheapestAir ||
      (matchedZoneRule && ['fixed_rate', 'free'].includes(matchedZoneRule.pricingOverrideMode));

    if (allowSurfaceInZone && !codBlocked && (cheapestSurface || canOfferSurfaceFallback)) {
      const prepaidBaseRate = computePrepaidSurfaceRate({
        billableWeightKg: parcel.billableWeightKg,
        config,
        matchedZoneRule,
        cheapestSurface
      });
      const isForceFreeZone = matchedZoneRule?.pricingOverrideMode === 'free';
      const surfaceFree = Boolean(freeThresholdUnlocked || isForceFreeZone);

      let finalRate;
      let originalRate;
      let codExtraFee = 0;
      let baseRate = prepaidBaseRate;

      if (!isCod) {
        originalRate = Math.ceil(prepaidBaseRate);
        finalRate = surfaceFree ? 0 : originalRate;
      } else {
        const effCodMode =
          matchedZoneRule?.codPricingMode && matchedZoneRule.codPricingMode !== 'use_global'
            ? matchedZoneRule.codPricingMode
            : config.codRules.pricingMode;
        const effCodFee =
          matchedZoneRule?.codPricingMode === 'shipping_plus_fixed_fee'
            ? Number(matchedZoneRule.codFixedFee ?? 45)
            : Number(config.codRules.fixedCodFee ?? 45);

        if (effCodMode === 'live_cod') {
          const liveTotal = cheapestSurface
            ? cheapestSurface.liveTotalRate
            : Number(config.fallbackStandardFee ?? 59) + effCodFee;
          const liveBase = cheapestSurface
            ? cheapestSurface.liveBaseFreight
            : Number(config.fallbackStandardFee ?? 59);
          const liveCodOnly = Math.max(0, liveTotal - liveBase);
          baseRate = liveBase;
          codExtraFee = liveCodOnly;
          originalRate = liveTotal;
          finalRate = surfaceFree ? liveCodOnly : liveTotal;
        } else {
          // shipping_plus_fixed_fee
          const usesLiveBase =
            (!matchedZoneRule || matchedZoneRule.pricingOverrideMode === 'use_global') &&
            ((parcel.billableWeightKg <= 0.5 && config.prepaidSlabs.slab0To05.pricingMode === 'live') ||
              (parcel.billableWeightKg > 0.5 && parcel.billableWeightKg <= 1 && config.prepaidSlabs.slab05To1.pricingMode === 'live') ||
              (parcel.billableWeightKg > 1 && config.prepaidSlabs.slabAbove1.pricingMode === 'live'));
          const effectiveShippingBase =
            usesLiveBase && cheapestSurface ? cheapestSurface.liveBaseFreight : prepaidBaseRate;
          baseRate = effectiveShippingBase;
          codExtraFee = effCodFee;
          originalRate = Math.ceil(effectiveShippingBase + effCodFee);
          finalRate = Math.ceil((surfaceFree ? 0 : effectiveShippingBase) + effCodFee);
        }
      }

      options.push(
        makeOptionPayload({
          id: 'shiprocket_surface',
          mode: 'standard',
          transportMode: 'surface',
          badge: 'SURFACE',
          label: config.allIndiaCouriers.surfaceLabel || 'Standard Delivery (Surface)',
          courierId: cheapestSurface?.courierId || null,
          courierName: cheapestSurface?.courierName || 'Standard Courier',
          eta: cheapestSurface?.estimatedDelivery || '3–6 Days',
          rate: finalRate,
          originalRate,
          isFree: finalRate === 0,
          baseRate,
          codExtraFee,
          bypassShiprocket: false,
          isFallback: !cheapestSurface
        })
      );
    }

    // Express Air Option
    if (
      allowAirInZone &&
      cheapestAir &&
      !codBlocked &&
      (!isCod || config.codRules.allowCodOnAir === true)
    ) {
      const airRate = cheapestAir.liveTotalRate;
      const airFree = Boolean(
        (freeRule.enabled &&
          freeRule.applyToSurfaceOnly === false &&
          numericSubtotal >= freeRule.threshold) ||
          matchedZoneRule?.pricingOverrideMode === 'free'
      );
      options.push(
        makeOptionPayload({
          id: 'shiprocket_air',
          mode: 'standard',
          transportMode: 'air',
          badge: 'AIR',
          label: config.allIndiaCouriers.airLabel || 'Express Delivery (Air)',
          courierId: cheapestAir.courierId,
          courierName: cheapestAir.courierName,
          eta: cheapestAir.estimatedDelivery || '1–3 Days',
          rate: airFree ? 0 : airRate,
          originalRate: airRate,
          isFree: airFree || airRate === 0,
          baseRate: cheapestAir.liveBaseFreight,
          codExtraFee: cheapestAir.codCharges || 0,
          bypassShiprocket: false
        })
      );
    }

    if (options.length > 0) {
      if (config.allIndiaCouriers.defaultSelected === 'air' && options.some((o) => o.id === 'shiprocket_air')) {
        defaultOptionId = 'shiprocket_air';
      } else if (options.some((o) => o.id === 'shiprocket_surface')) {
        defaultOptionId = 'shiprocket_surface';
      } else {
        defaultOptionId = options[0].id;
      }
    }

    if (freeRule.enabled) {
      freeDeliveryBanner = buildFreeDeliveryBanner({
        enabled: true,
        threshold: freeRule.threshold,
        subtotal: numericSubtotal,
        showPromoMessage: freeRule.showPromoMessage,
        promoMessage: freeRule.promoMessage,
        unlockedMessage: freeRule.unlockedMessage
      });
    }
  }

  const selectedOption =
    options.find((o) => o.id === defaultOptionId) || options[0] || null;

  const quotePayload = {
    success: true,
    deliveryPincode: cleanPin,
    paymentMethod: isCod ? 'COD' : 'PREPAID',
    itemsPrice: numericSubtotal,
    zoneMatched,
    parcel,
    packageSpecs: parcel,
    mov,
    freeDeliveryBanner,
    codInfo,
    quickStatus,
    options,
    defaultOptionId: selectedOption ? selectedOption.id : null,
    selectedOption,
    recommendedMode: selectedOption ? selectedOption.mode : 'standard',
    publicRules: buildPublicShippingRules(config, siteConfig?.checkoutRules || {})
  };

  const hasNonFallbackOption = options.some((o) => !o.isFallback);
  const canCacheThisQuote =
    canUseQuoteCache &&
    (hasNonFallbackOption || (codInfo && codInfo.allowed === false));

  if (canCacheThisQuote) {
    setLruCache(
      QUOTE_CACHE,
      fullQuoteCacheKey,
      quotePayload,
      QUOTE_CACHE_MAX_ENTRIES,
      QUOTE_CACHE_TTL_MS
    );
  }

  return quotePayload;
}

module.exports = {
  normalizeCityName,
  normalizeStateName,
  normalizeCountryName,
  resolveGeoContext,
  matchBestZoneRule,
  calculateQuote,
  invalidateQuoteCache
};
