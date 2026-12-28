const { calculateParcelSpecs } = require('./parcelCalculator');
const { appendStatusHistory, computeExpectedDeliveryText } = require('./orderAutomation');

const SHIPROCKET_BASE_URL = 'https://apiv2.shiprocket.in/v1/external';
const DEFAULT_LOCAL_RADIUS_KM = 15;
const DEFAULT_LOCAL_STORE_RADIUS_KM = 8;
const DEFAULT_LOCAL_DELIVERY_FEE = 40;
const REQUEST_TIMEOUT_MS = 15000;
const STANDARD_SERVICEABILITY_TIMEOUT_MS = 5000;
const HYPERLOCAL_SERVICEABILITY_TIMEOUT_MS = 8000;
const PROACTIVE_TOKEN_REFRESH_MS = 60 * 60 * 1000;
const PICKUP_COORDS_CACHE_TTL_MS = 30 * 60 * 1000;
const SERVICEABILITY_TIMEOUT_MS = STANDARD_SERVICEABILITY_TIMEOUT_MS;

// In-memory token & pickup coordinate caches
let cachedToken = null;
let cachedTokenExpiry = 0;
let inFlightAuthPromise = null;
let cachedPickupCoords = null;
let cachedPickupCoordsExpiry = 0;
let inFlightPickupCoordsPromise = null;

/**
 * Read Shiprocket configuration from environment variables.
 */
function getShiprocketConfig() {
  const pickupPincode = String(
    process.env.SHIPROCKET_PICKUP_PINCODE ||
      process.env.SHIPROCKET_PICKUP_POSTCODE ||
      ''
  ).trim();

  const pickupLat = parseCoordinate(process.env.SHIPROCKET_PICKUP_LAT);
  const pickupLng = parseCoordinate(process.env.SHIPROCKET_PICKUP_LNG);

  const parsedRadius = Number(process.env.SHIPROCKET_LOCAL_RADIUS_KM);
  const localRadiusKm =
    Number.isFinite(parsedRadius) && parsedRadius > 0
      ? parsedRadius
      : DEFAULT_LOCAL_RADIUS_KM;

  const parsedLocalStoreRadius = Number(process.env.LOCAL_DELIVERY_RADIUS_KM);
  const localStoreRadiusKm =
    Number.isFinite(parsedLocalStoreRadius) && parsedLocalStoreRadius > 0
      ? parsedLocalStoreRadius
      : DEFAULT_LOCAL_STORE_RADIUS_KM;

  const parsedLocalFee = Number(process.env.LOCAL_DELIVERY_FEE);
  const localDeliveryFee =
    Number.isFinite(parsedLocalFee) && parsedLocalFee >= 0
      ? parsedLocalFee
      : DEFAULT_LOCAL_DELIVERY_FEE;

  const localPincodes = String(process.env.SHIPROCKET_LOCAL_PINCODES || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  return {
    email: process.env.SHIPROCKET_EMAIL || '',
    password: process.env.SHIPROCKET_PASSWORD || '',
    pickupPincode,
    pickupLocation: (process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary').trim(),
    pickupLat,
    pickupLng,
    localRadiusKm,
    localStoreRadiusKm,
    localDeliveryFee,
    localPincodes,
    webhookToken: process.env.SHIPROCKET_WEBHOOK_TOKEN || ''
  };
}

function parseCoordinate(val) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function isValidCoordinatePair(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (lat === 0 && lng === 0) return false;
  return true;
}

/**
 * Great-circle Haversine distance in kilometers between two GPS points.
 */
function calculateDistanceKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

/**
 * Decode JWT expiry timestamp (ms) minus a 5-minute safety margin.
 */
function decodeJwtExpiryMs(jwtToken) {
  try {
    const parts = jwtToken.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
    if (payload && typeof payload.exp === 'number') {
      return payload.exp * 1000 - 5 * 60 * 1000;
    }
  } catch (_) {
    // Fallback to fixed TTL below
  }
  return null;
}

function invalidateShiprocketToken() {
  cachedToken = null;
  cachedTokenExpiry = 0;
}

function invalidatePickupCoordsCache() {
  cachedPickupCoords = null;
  cachedPickupCoordsExpiry = 0;
}

/**
 * Authenticate with Shiprocket and cache token in memory.
 * Deduplicates concurrent login calls and supports forced refresh.
 */
async function getShiprocketToken(forceRefresh = false, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!forceRefresh && cachedToken && Date.now() < cachedTokenExpiry) {
    // Proactively refresh token in the background when close to expiry so live quotes never wait on auth login
    if (cachedTokenExpiry - Date.now() < PROACTIVE_TOKEN_REFRESH_MS && !inFlightAuthPromise) {
      getShiprocketToken(true, REQUEST_TIMEOUT_MS).catch(() => {});
    }
    return cachedToken;
  }

  if (inFlightAuthPromise && !forceRefresh) {
    return inFlightAuthPromise;
  }

  const { email, password } = getShiprocketConfig();
  if (!email || !password) {
    throw new Error('Shiprocket credentials (SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD) are not configured');
  }

  const boundedTimeoutMs = Math.max(1000, Number(timeoutMs) || REQUEST_TIMEOUT_MS);

  inFlightAuthPromise = (async () => {
    const response = await fetch(`${SHIPROCKET_BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(boundedTimeoutMs)
    });

    const data = await safeJson(response);
    if (!response.ok || !data?.token) {
      invalidateShiprocketToken();
      throw new Error(extractShiprocketError(data, response.status, 'Shiprocket authentication failed'));
    }

    cachedToken = data.token;
    const jwtExp = decodeJwtExpiryMs(data.token);
    const fallbackExp = Date.now() + 9 * 24 * 60 * 60 * 1000; // 9 days
    cachedTokenExpiry = jwtExp && jwtExp > Date.now() ? jwtExp : fallbackExp;
    return cachedToken;
  })();

  try {
    return await inFlightAuthPromise;
  } finally {
    inFlightAuthPromise = null;
  }
}

async function safeJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    return { raw: text };
  }
}

function extractShiprocketError(data, httpStatus, defaultMessage = 'Shiprocket API error') {
  if (!data) return `${defaultMessage} (HTTP ${httpStatus})`;
  if (typeof data === 'string') return data;

  const awbErr =
    data.response?.data?.awb_assign_error ||
    data.response?.awb_assign_error ||
    data.data?.awb_assign_error ||
    data.awb_assign_error;
  if (awbErr) return String(awbErr);

  if (data.errors && typeof data.errors === 'object') {
    const flatErrors = Object.entries(data.errors)
      .map(([field, msg]) => `${field}: ${Array.isArray(msg) ? msg.join(', ') : msg}`)
      .join('; ');
    if (flatErrors) return flatErrors;
  }

  return (
    data.message ||
    data.error ||
    data.data?.message ||
    (data.raw ? String(data.raw).slice(0, 200) : `${defaultMessage} (HTTP ${httpStatus})`)
  );
}

function extractPickupLocationEntries(data) {
  if (!data || typeof data !== 'object') return [];
  const candidates = [
    data?.data?.shipping_address,
    data?.shipping_address,
    data?.data?.pickup_locations,
    data?.data
  ];
  for (const list of candidates) {
    if (Array.isArray(list)) return list;
  }
  return [];
}

async function fetchPickupCoordsFromShiprocketApi(timeoutMs = 3500) {
  const now = Date.now();
  if (cachedPickupCoords && now < cachedPickupCoordsExpiry) {
    return cachedPickupCoords;
  }
  if (inFlightPickupCoordsPromise) {
    return inFlightPickupCoordsPromise;
  }

  const config = getShiprocketConfig();
  if (!config.email || !config.password) {
    return null;
  }

  inFlightPickupCoordsPromise = (async () => {
    try {
      const data = await shiprocketRequest('/settings/company/pickup', {
        method: 'GET',
        timeoutMs: Math.max(1500, Number(timeoutMs) || 3500)
      });
      const entries = extractPickupLocationEntries(data);
      if (entries.length === 0) return null;

      const targetLocName = String(config.pickupLocation || '').trim().toLowerCase();
      const targetPin = String(config.pickupPincode || '').trim();
      const scored = entries
        .map((entry) => {
          const lat = parseCoordinate(entry.lat ?? entry.latitude);
          const lng = parseCoordinate(entry.long ?? entry.lng ?? entry.longitude);
          if (!isValidCoordinatePair(lat, lng)) return null;
          let score = 0;
          const locName = String(entry.pickup_location || entry.name || '').trim().toLowerCase();
          const pin = String(entry.pin_code || entry.pincode || '').trim();
          if (targetLocName && locName === targetLocName) score += 10;
          if (targetPin && pin === targetPin) score += 5;
          if (entry.is_primary_location === 1 || entry.is_primary_location === true) score += 3;
          if (entry.status === 1 || entry.status === true) score += 1;
          return { lat, lng, score, pickupLocation: entry.pickup_location || config.pickupLocation, pincode: pin };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score);

      if (scored.length === 0) return null;
      cachedPickupCoords = {
        lat: scored[0].lat,
        lng: scored[0].lng,
        source: 'shiprocket_api',
        pickupLocation: scored[0].pickupLocation || config.pickupLocation,
        pincode: scored[0].pincode || config.pickupPincode
      };
      cachedPickupCoordsExpiry = Date.now() + PICKUP_COORDS_CACHE_TTL_MS;
      return cachedPickupCoords;
    } catch (err) {
      console.warn('[Shiprocket Pickup Lookup] Failed:', err.message);
      return null;
    }
  })();

  try {
    return await inFlightPickupCoordsPromise;
  } finally {
    inFlightPickupCoordsPromise = null;
  }
}

/**
 * Resolve pickup coordinates cleanly in order:
 * 1) Explicit Admin config override
 * 2) Environment variables (SHIPROCKET_PICKUP_LAT / SHIPROCKET_PICKUP_LNG)
 * 3) Shiprocket Pickup Locations API fallback
 */
async function resolvePickupCoordinates({
  pickupLatOverride = null,
  pickupLngOverride = null,
  allowApiLookup = true,
  timeoutMs = 3500
} = {}) {
  const config = getShiprocketConfig();
  const overrideLat = parseCoordinate(pickupLatOverride);
  const overrideLng = parseCoordinate(pickupLngOverride);
  if (isValidCoordinatePair(overrideLat, overrideLng)) {
    return {
      lat: overrideLat,
      lng: overrideLng,
      source: 'admin',
      pickupPincode: config.pickupPincode,
      pickupLocation: config.pickupLocation
    };
  }

  if (isValidCoordinatePair(config.pickupLat, config.pickupLng)) {
    return {
      lat: config.pickupLat,
      lng: config.pickupLng,
      source: 'env',
      pickupPincode: config.pickupPincode,
      pickupLocation: config.pickupLocation
    };
  }

  if (allowApiLookup) {
    const apiCoords = await fetchPickupCoordsFromShiprocketApi(timeoutMs);
    if (apiCoords && isValidCoordinatePair(apiCoords.lat, apiCoords.lng)) {
      return apiCoords;
    }
  }

  return {
    lat: null,
    lng: null,
    source: 'none',
    pickupPincode: config.pickupPincode,
    pickupLocation: config.pickupLocation
  };
}

/**
 * Execute an authenticated Shiprocket API request with automatic 401 refresh & retry.
 */
async function shiprocketRequest(path, options = {}, retryOn401 = true) {
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || REQUEST_TIMEOUT_MS);
  const { timeoutMs: _ignoredTimeout, ...fetchOptions } = options;
  const token = await getShiprocketToken(false, timeoutMs);
  const url = `${SHIPROCKET_BASE_URL}${path}`;

  const response = await fetch(url, {
    ...fetchOptions,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(fetchOptions.headers || {})
    },
    signal: fetchOptions.signal || AbortSignal.timeout(timeoutMs)
  });

  const data = await safeJson(response);

  const isUnauthorized =
    response.status === 401 ||
    data?.status_code === 401 ||
    data?.status === 401;

  if (isUnauthorized && retryOn401) {
    invalidateShiprocketToken();
    const freshToken = await getShiprocketToken(true, timeoutMs);
    const retryResponse = await fetch(url, {
      ...fetchOptions,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${freshToken}`,
        ...(fetchOptions.headers || {})
      },
      signal: fetchOptions.signal || AbortSignal.timeout(timeoutMs)
    });
    const retryData = await safeJson(retryResponse);
    if (!retryResponse.ok || (retryData?.status_code && retryData.status_code >= 400)) {
      throw new Error(extractShiprocketError(retryData, retryResponse.status));
    }
    return retryData;
  }

  if (!response.ok || (data?.status_code && data.status_code >= 400)) {
    throw new Error(extractShiprocketError(data, response.status));
  }

  return data;
}

/**
 * Determine whether a delivery target qualifies for Local Fast (hyperlocal) lookup.
 */
function checkLocalQuickEligibility({
  deliveryPincode,
  deliveryLat,
  deliveryLng,
  pickupLatOverride = null,
  pickupLngOverride = null,
  localPincodesOverride = null,
  localRadiusKmOverride = null
}) {
  const config = getShiprocketConfig();
  const lat = parseCoordinate(deliveryLat);
  const lng = parseCoordinate(deliveryLng);
  const hasDeliveryCoords = isValidCoordinatePair(lat, lng);
  const pLatOv = parseCoordinate(pickupLatOverride);
  const pLngOv = parseCoordinate(pickupLngOverride);
  const effectivePickupLat = isValidCoordinatePair(pLatOv, pLngOv) ? pLatOv : config.pickupLat;
  const effectivePickupLng = isValidCoordinatePair(pLatOv, pLngOv) ? pLngOv : config.pickupLng;
  const hasPickupCoords = isValidCoordinatePair(effectivePickupLat, effectivePickupLng);
  const effectiveLocalPincodes = Array.isArray(localPincodesOverride)
    ? localPincodesOverride
    : config.localPincodes;
  const effectiveRadiusKm =
    Number.isFinite(Number(localRadiusKmOverride)) && Number(localRadiusKmOverride) > 0
      ? Number(localRadiusKmOverride)
      : config.localRadiusKm;
  const pincodeMatch = effectiveLocalPincodes.includes(String(deliveryPincode || '').trim());

  let distanceKm = null;
  if (hasDeliveryCoords && hasPickupCoords) {
    distanceKm = calculateDistanceKm(effectivePickupLat, effectivePickupLng, lat, lng);
    const withinRadius = distanceKm <= effectiveRadiusKm;
    return {
      eligible: withinRadius || pincodeMatch,
      distanceKm: Number(distanceKm.toFixed(2)),
      radiusKm: effectiveRadiusKm,
      hasDeliveryCoords,
      hasPickupCoords,
      debugReason: withinRadius || pincodeMatch ? null : 'OUTSIDE_HYPERLOCAL_RADIUS',
      reason: withinRadius || pincodeMatch
        ? null
        : `Outside ${effectiveRadiusKm} km local delivery radius (${distanceKm.toFixed(1)} km away)`
    };
  }

  if (pincodeMatch && hasDeliveryCoords) {
    return {
      eligible: true,
      distanceKm: null,
      radiusKm: effectiveRadiusKm,
      hasDeliveryCoords,
      hasPickupCoords,
      debugReason: hasPickupCoords ? null : 'MISSING_PICKUP_COORDINATES',
      reason: null
    };
  }

  return {
    eligible: false,
    distanceKm: null,
    radiusKm: effectiveRadiusKm,
    hasDeliveryCoords,
    hasPickupCoords,
    debugReason: !hasDeliveryCoords
      ? 'MISSING_DROP_COORDINATES'
      : !hasPickupCoords
        ? 'MISSING_PICKUP_COORDINATES'
        : 'OUTSIDE_HYPERLOCAL_RADIUS',
    reason: !hasDeliveryCoords
      ? 'Pin exact location on map for live Quick Rider rates'
      : !hasPickupCoords
        ? 'Pickup coordinates not configured on server'
        : 'Tap ⚡ Quick Delivery or pin your location on the map to check Same-Day delivery'
  };
}

function getCourierName(courier) {
  return String(
    courier?.courier_name || courier?.courier_company_name || courier?.name || ''
  ).trim();
}

function parseFiniteNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function isHyperlocalCourier(courier) {
  if (!courier || typeof courier !== 'object') return false;
  if (courier.__fromDedicatedHyperlocalArray) return true;
  if (
    courier.is_hyperlocal === 1 ||
    courier.is_hyperlocal === true ||
    String(courier.is_hyperlocal).trim().toLowerCase() === 'true' ||
    String(courier.is_hyperlocal).trim() === '1'
  ) {
    return true;
  }
  if (
    courier.is_new_hyperlocal === 1 ||
    courier.is_new_hyperlocal === true ||
    String(courier.is_new_hyperlocal).trim().toLowerCase() === 'true' ||
    String(courier.is_new_hyperlocal).trim() === '1'
  ) {
    return true;
  }
  const explicitlyNotHyperlocal =
    courier.is_hyperlocal === 0 ||
    courier.is_hyperlocal === false ||
    String(courier.is_hyperlocal).trim() === '0' ||
    String(courier.is_hyperlocal).trim().toLowerCase() === 'false';
  const explicitlySurface =
    courier.is_surface === 1 ||
    courier.is_surface === true ||
    String(courier.is_surface).trim() === '1' ||
    String(courier.is_surface).trim().toLowerCase() === 'true';
  if (explicitlyNotHyperlocal && explicitlySurface) {
    return false;
  }

  const mode = String(courier.mode || courier.courier_type || '').trim().toLowerCase();
  if (mode === 'hyperlocal' || mode === 'quick') return true;
  const name = getCourierName(courier);
  if (
    /\b(porter|borzo|shadowfax\s*(?:local|quick|hyperlocal)|dunzo|ola|uber|loadshare|mover|flash|wefast|pidge|zypp|shiprocket\s*quick|rapido)\b/i.test(
      name
    )
  ) {
    return true;
  }
  if (
    !explicitlyNotHyperlocal &&
    !explicitlySurface &&
    /\b\d+\s*(?:mins?|minutes?|hrs?|hours?)\b/i.test(String(courier.etd || ''))
  ) {
    return true;
  }
  return false;
}

function isAirCourier(courier) {
  if (!courier || typeof courier !== 'object') return false;
  const name = getCourierName(courier);
  const modeStr = String(courier.mode ?? '').trim().toLowerCase();

  if (/\bair\b/i.test(name)) {
    return true;
  }
  if (modeStr === '1' || modeStr === 'air') {
    return true;
  }
  if (/\bsurface\b/i.test(name) || modeStr === '0' || modeStr === 'surface') {
    return false;
  }
  if (
    courier.is_surface === true ||
    courier.is_surface === 1 ||
    String(courier.is_surface).trim().toLowerCase() === 'true' ||
    String(courier.is_surface).trim() === '1'
  ) {
    return false;
  }
  if (
    (parseFiniteNumber(courier.surface_max_weight) ?? 0) > 0 &&
    (parseFiniteNumber(courier.air_max_weight) ?? 0) <= 0
  ) {
    return false;
  }
  if (
    courier.is_surface === false ||
    courier.is_surface === 0 ||
    String(courier.is_surface).trim().toLowerCase() === 'false' ||
    String(courier.is_surface).trim() === '0'
  ) {
    return true;
  }
  return false;
}

function roundMoney2(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Number(Math.max(0, num).toFixed(2));
}

function parseEstimatedDeliveryMinutes(courier) {
  const direct = parseFiniteNumber(
    courier?.estimated_delivery_minutes ?? courier?.etd_minutes ?? courier?.delivery_minutes
  );
  if (direct !== null && direct > 0) return Math.round(direct);

  const etdStr = String(courier?.etd || '').trim();
  if (!etdStr) return null;

  const minRange = etdStr.match(/(\d+(?:\.\d+)?)\s*[-–to]+\s*(\d+(?:\.\d+)?)\s*(?:mins?|minutes?)/i);
  if (minRange) {
    return Math.round(Number(minRange[2]));
  }
  const singleMin = etdStr.match(/(\d+(?:\.\d+)?)\s*(?:mins?|minutes?)/i);
  if (singleMin) {
    return Math.round(Number(singleMin[1]));
  }
  const hrRange = etdStr.match(/(\d+(?:\.\d+)?)\s*[-–to]+\s*(\d+(?:\.\d+)?)\s*(?:hrs?|hours?)/i);
  if (hrRange) {
    return Math.round(Number(hrRange[2]) * 60);
  }
  const singleHr = etdStr.match(/(\d+(?:\.\d+)?)\s*(?:hrs?|hours?)/i);
  if (singleHr) {
    return Math.round(Number(singleHr[1]) * 60);
  }
  return null;
}

function extractCourierRateParts(courier, isCod = false) {
  if (!courier || typeof courier !== 'object') return null;
  const freightRaw = parseFiniteNumber(courier.freight_charge);
  const altFreight = parseFiniteNumber(
    courier.shipping_charge ?? courier.estimated_rate ?? courier.total_charge
  );
  const freight = freightRaw !== null ? Math.max(0, freightRaw) : (altFreight !== null ? Math.max(0, altFreight) : 0);
  const codRaw = parseFiniteNumber(courier.cod_charges);
  const codCharges = isCod && codRaw !== null ? Math.max(0, codRaw) : 0;
  const rawRateVal = parseFiniteNumber(courier.rate);
  const rawRate = rawRateVal !== null ? Math.max(0, rawRateVal) : 0;

  if (rawRateVal === null && freightRaw === null && altFreight === null) {
    return null;
  }

  // In Shiprocket API, `rate` ALREADY includes `freight + codCharges` when cod=1.
  // Never double-add `codCharges` on top of `rate` and never apply hidden markups.
  const exactTotal = rawRate > 0 ? rawRate : (freight + codCharges);
  const exactFreight = freight > 0 ? freight : Math.max(0, exactTotal - codCharges);

  return {
    liveTotalRate: roundMoney2(exactTotal),
    liveBaseFreight: roundMoney2(exactFreight),
    codCharges: roundMoney2(codCharges)
  };
}

function computeCourierTotalCost(courier, isCod = false) {
  const parts = extractCourierRateParts(courier, isCod);
  return parts ? parts.liveTotalRate : null;
}

function classifyAndSummarizeCouriers(couriers = [], isCod = false, distanceKm = null) {
  const valid = (Array.isArray(couriers) ? couriers : []).filter((c) => isUnblockedValidCourier(c, isCod));
  const hyperlocalPool = valid.filter((c) => isHyperlocalCourier(c));
  const nonHyperlocal = valid.filter((c) => !isHyperlocalCourier(c));
  const airPool = nonHyperlocal.filter((c) => isAirCourier(c));
  const surfacePool = nonHyperlocal.filter((c) => !isAirCourier(c));

  const sortedQuick = sortCouriersByCostAndQuality(hyperlocalPool, isCod);
  const sortedSurface = sortCouriersByCostAndQuality(surfacePool, isCod);
  const sortedAir = sortCouriersByCostAndQuality(airPool, isCod);

  const normalizeEntry = (courier, transportMode) => {
    if (!courier) return null;
    const parts = extractCourierRateParts(courier, isCod);
    const courierId = courier.courier_company_id ?? courier.id ?? null;
    const courierName = getCourierName(courier) || 'Shiprocket Courier';
    const etdRaw = courier.etd || '';
    const days = courier.estimated_delivery_days;
    let estimatedDelivery;
    if (transportMode === 'quick') {
      estimatedDelivery = etdRaw ? `Same-Day (${etdRaw})` : 'Same-Day Delivery';
    } else if (days && etdRaw) {
      estimatedDelivery = `${days} Days (${etdRaw})`;
    } else if (etdRaw) {
      estimatedDelivery = String(etdRaw);
    } else if (days) {
      estimatedDelivery = `${days} Days`;
    } else {
      estimatedDelivery = transportMode === 'air' ? '1–3 Days' : '3–6 Days';
    }

    return {
      available: true,
      mode: transportMode === 'quick' ? 'quick' : 'standard',
      transportMode,
      isSurface: transportMode === 'surface',
      courierId,
      courierName,
      liveTotalRate: parts.liveTotalRate,
      liveBaseFreight: parts.liveBaseFreight,
      codCharges: parts.codCharges,
      shippingCharge: parts.liveTotalRate,
      estimatedDelivery,
      etd: etdRaw || estimatedDelivery,
      rating: parseFiniteNumber(courier.rating) ?? 0,
      ...(distanceKm !== null ? { distanceKm } : {})
    };
  };

  return {
    cheapestQuick: sortedQuick.length > 0 ? normalizeEntry(sortedQuick[0], 'quick') : null,
    cheapestSurface: sortedSurface.length > 0 ? normalizeEntry(sortedSurface[0], 'surface') : null,
    cheapestAir: sortedAir.length > 0 ? normalizeEntry(sortedAir[0], 'air') : null,
    quickCount: sortedQuick.length,
    surfaceCount: sortedSurface.length,
    airCount: sortedAir.length,
    totalValidCount: valid.length
  };
}

function isUnblockedValidCourier(courier, isCod = false) {
  if (!courier || typeof courier !== 'object') return false;
  if (
    courier.blocked === 1 ||
    courier.blocked === true ||
    String(courier.blocked).trim() === '1' ||
    courier.is_disabled === 1 ||
    courier.is_disabled === true ||
    courier.status === 0
  ) {
    return false;
  }
  return computeCourierTotalCost(courier, isCod) !== null;
}

function sortCouriersByCostAndQuality(pool, isCod = false) {
  return [...pool].sort((a, b) => {
    const costA = computeCourierTotalCost(a, isCod) ?? Number.POSITIVE_INFINITY;
    const costB = computeCourierTotalCost(b, isCod) ?? Number.POSITIVE_INFINITY;
    const rateDiff = costA - costB;
    if (rateDiff !== 0) return rateDiff;

    const minsA = parseEstimatedDeliveryMinutes(a) ?? Number.POSITIVE_INFINITY;
    const minsB = parseEstimatedDeliveryMinutes(b) ?? Number.POSITIVE_INFINITY;
    if (minsA !== minsB) return minsA - minsB;

    const etdDaysA = parseFiniteNumber(a.estimated_delivery_days) ?? 99;
    const etdDaysB = parseFiniteNumber(b.estimated_delivery_days) ?? 99;
    if (etdDaysA !== etdDaysB) return etdDaysA - etdDaysB;

    return (parseFiniteNumber(b.rating) ?? 0) - (parseFiniteNumber(a.rating) ?? 0);
  });
}

function formatHyperlocalRider(courier, isCod = false, distanceKm = null) {
  const parts = extractCourierRateParts(courier, isCod);
  const realRate = parts ? parts.liveTotalRate : 0;
  const courierId = courier.courier_company_id ?? courier.id ?? null;
  const courierName = getCourierName(courier) || 'Shiprocket Quick';
  const etdRaw = String(courier.etd || '').trim();
  const estimatedDeliveryMinutes = parseEstimatedDeliveryMinutes(courier);
  const etdDisplay = etdRaw || (estimatedDeliveryMinutes ? `${estimatedDeliveryMinutes} mins` : '30–60 mins');
  const estimatedDelivery = etdRaw ? `Same-Day (${etdRaw})` : (estimatedDeliveryMinutes ? `Same-Day (${estimatedDeliveryMinutes} mins)` : 'Same-Day Delivery');
  const codSupported = isCod
    ? true
    : (courier.cod === undefined
        ? true
        : (courier.cod === 1 || courier.cod === true || String(courier.cod).trim() === '1'));

  return {
    courier_company_id: courierId,
    courierId,
    courier_name: courierName,
    courierName,
    realRate,
    rate: realRate,
    shippingCharge: realRate,
    freightCharge: parts ? parts.liveBaseFreight : realRate,
    codCharges: parts ? parts.codCharges : 0,
    estimatedDeliveryMinutes,
    etd: etdDisplay,
    estimatedDelivery,
    codSupported,
    rating: parseFiniteNumber(courier.rating) ?? 0,
    ...(distanceKm !== null && distanceKm !== undefined ? { distanceKm } : {})
  };
}

function extractHyperlocalCouriersFromResponse(data, isCod = false) {
  const dedicatedArrays = [
    data?.data?.hyperlocal_couriers,
    data?.data?.quick_couriers,
    data?.hyperlocal_couriers,
    data?.quick_couriers
  ];
  const generalArrays = [
    data?.data?.available_courier_companies,
    data?.available_courier_companies,
    data?.data?.couriers
  ];

  const merged = [];
  const seen = new Set();

  const pushUnique = (item, fromDedicated) => {
    if (!item || typeof item !== 'object') return;
    const candidate = fromDedicated ? { ...item, __fromDedicatedHyperlocalArray: true } : item;
    if (!isUnblockedValidCourier(candidate, isCod)) return;
    if (!fromDedicated && !isHyperlocalCourier(candidate)) return;
    const key = `${candidate.courier_company_id ?? candidate.id ?? ''}|${getCourierName(candidate)}|${computeCourierTotalCost(candidate, isCod)}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(candidate);
  };

  for (const arr of dedicatedArrays) {
    if (!Array.isArray(arr)) continue;
    arr.forEach((item) => pushUnique(item, true));
  }
  for (const arr of generalArrays) {
    if (!Array.isArray(arr)) continue;
    arr.forEach((item) => pushUnique(item, false));
  }

  return merged;
}

function selectBestCourier(couriers, { preferHyperlocal = false, isCod = false } = {}) {
  if (!Array.isArray(couriers) || couriers.length === 0) return null;

  const valid = couriers.filter((c) => isUnblockedValidCourier(c, isCod));
  if (valid.length === 0) return null;

  if (preferHyperlocal) {
    const hyperlocalOnly = valid.filter((c) => isHyperlocalCourier(c));
    if (hyperlocalOnly.length === 0) return null;
    return sortCouriersByCostAndQuality(hyperlocalOnly, isCod)[0];
  }

  const nonHyperlocal = valid.filter((c) => !isHyperlocalCourier(c));
  if (nonHyperlocal.length === 0) return null;

  const surfaceCouriers = nonHyperlocal.filter((c) => !isAirCourier(c));
  const pool = surfaceCouriers.length > 0 ? surfaceCouriers : nonHyperlocal;
  return sortCouriersByCostAndQuality(pool, isCod)[0];
}

function formatCourierOption(courier, mode = 'standard', distanceKm = null, isCod = false) {
  const parts = extractCourierRateParts(courier, isCod);
  const rate = parts ? parts.liveTotalRate : roundMoney2(courier.rate || 0);
  const courierId = courier.courier_company_id ?? courier.id;
  const courierName = getCourierName(courier) || 'Shiprocket Courier';
  const etdRaw = courier.etd || '';
  const days = courier.estimated_delivery_days;
  const isSurface = mode === 'quick' ? false : !isAirCourier(courier);

  let estimatedDelivery;
  if (mode === 'quick') {
    estimatedDelivery = etdRaw ? `Same-Day (${etdRaw})` : 'Same-Day Delivery';
  } else if (days && etdRaw) {
    estimatedDelivery = `${days} Days (${etdRaw})`;
  } else if (etdRaw) {
    estimatedDelivery = String(etdRaw);
  } else if (days) {
    estimatedDelivery = `${days} Days`;
  } else {
    estimatedDelivery = '2–6 Days';
  }

  return {
    available: true,
    mode,
    ...(mode === 'standard'
      ? {
          isSurface,
          transportMode: isSurface ? 'surface' : 'air'
        }
      : {
          courier_company_id: courierId,
          courier_name: courierName,
          realRate: rate,
          estimatedDeliveryMinutes: parseEstimatedDeliveryMinutes(courier)
        }),
    label:
      mode === 'quick'
        ? courierName || 'Local Fast Delivery (Same-Day)'
        : isSurface
          ? 'Standard Delivery (Surface)'
          : 'Standard Delivery (Air)',
    courierId,
    courierName,
    liveTotalRate: rate,
    liveBaseFreight: parts ? parts.liveBaseFreight : rate,
    codCharges: parts ? parts.codCharges : 0,
    shippingCharge: rate,
    estimatedDelivery,
    etd: etdRaw || estimatedDelivery,
    ...(distanceKm !== null ? { distanceKm } : {})
  };
}

/**
 * Query Shiprocket standard All-India courier serviceability returning BOTH cheapest Surface and cheapest Air.
 */
async function getDualServiceability({
  deliveryPincode,
  weight = 0.5,
  length = 10,
  breadth = 10,
  height = 5,
  isCod = false,
  declaredValue = null,
  timeoutMs = STANDARD_SERVICEABILITY_TIMEOUT_MS
}) {
  const config = getShiprocketConfig();
  if (!config.pickupPincode) {
    throw new Error('SHIPROCKET_PICKUP_PINCODE is not configured');
  }

  const parcelWeight = Math.max(0.5, Number(Number(weight || 0.5).toFixed(2)));
  const params = new URLSearchParams({
    pickup_postcode: config.pickupPincode,
    delivery_postcode: String(deliveryPincode).trim(),
    weight: String(parcelWeight),
    cod: isCod ? '1' : '0',
    length: String(Math.max(1, Number(length) || 10)),
    breadth: String(Math.max(1, Number(breadth) || 10)),
    height: String(Math.max(1, Number(height) || 5))
  });
  if (Number.isFinite(Number(declaredValue)) && Number(declaredValue) > 0) {
    params.set('declared_value', String(Math.round(Number(declaredValue))));
  }

  const effectiveTimeoutMs = Math.max(1000, Number(timeoutMs) || STANDARD_SERVICEABILITY_TIMEOUT_MS);
  const data = await shiprocketRequest(`/courier/serviceability/?${params.toString()}`, {
    method: 'GET',
    timeoutMs: effectiveTimeoutMs
  });

  const couriers = data?.data?.available_courier_companies || [];
  const summary = classifyAndSummarizeCouriers(couriers, isCod, null);

  console.log(
    `[Shiprocket Quote] pickup=${config.pickupPincode} delivery=${String(deliveryPincode).trim()} weightKg=${parcelWeight} cod=${isCod ? 1 : 0} totalCouriers=${couriers.length} surfaceCount=${summary.surfaceCount} airCount=${summary.airCount} cheapestSurface=${summary.cheapestSurface?.liveTotalRate ?? 'none'} cheapestAir=${summary.cheapestAir?.liveTotalRate ?? 'none'}`
  );

  return {
    available: Boolean(summary.cheapestSurface || summary.cheapestAir || summary.cheapestQuick),
    ...summary
  };
}

/**
 * Query Shiprocket standard All-India courier serviceability (Surface preferred over Air).
 */
async function getStandardServiceability({
  deliveryPincode,
  weight = 0.5,
  length = 15,
  breadth = 15,
  height = 10,
  isCod = false,
  declaredValue = null
}) {
  const dual = await getDualServiceability({
    deliveryPincode,
    weight,
    length,
    breadth,
    height,
    isCod,
    declaredValue
  });

  const best = dual.cheapestSurface || dual.cheapestAir;
  if (!best) {
    return {
      available: false,
      courier: null,
      couriersCount: 0,
      surfaceCount: 0,
      airCount: 0
    };
  }

  return {
    available: true,
    courier: {
      ...best,
      label: best.isSurface ? 'Standard Delivery (Surface)' : 'Standard Delivery (Air)'
    },
    couriersCount: dual.surfaceCount + dual.airCount,
    surfaceCount: dual.surfaceCount,
    airCount: dual.airCount
  };
}

function isHyperlocalOrder(order) {
  if (!order || typeof order !== 'object') return false;
  return (
    order.shippingType === 'shiprocket_hyperlocal' ||
    order.deliveryType === 'shiprocket_quick' ||
    order.deliveryType === 'shiprocket_hyperlocal' ||
    order.shippingMode === 'shiprocket_quick' ||
    order.shippingMode === 'shiprocket_hyperlocal' ||
    order.deliveryMode === 'quick'
  );
}

function formatReadableShiprocketError(rawMsg) {
  const msg = String(rawMsg || '').trim();
  if (!msg) return 'Shiprocket API error';
  if (/insufficient|low\s*balance|wallet|recharge/i.test(msg)) {
    return `Shiprocket wallet balance too low: ${msg}`;
  }
  return msg;
}

/**
 * Query Shiprocket Hyperlocal / Quick serviceability with pickup coordinate fallback,
 * realistic cart weight, sorted live rider list, and structured debugReason diagnostics.
 */
async function getHyperlocalServiceability({
  deliveryPincode,
  deliveryLat,
  deliveryLng,
  pickupLatOverride = null,
  pickupLngOverride = null,
  weight = null,
  length = 10,
  breadth = 10,
  height = 5,
  isCod = false,
  declaredValue = null,
  localPincodesOverride = null,
  localRadiusKmOverride = null,
  ignoreRadiusCheck = false,
  timeoutMs = HYPERLOCAL_SERVICEABILITY_TIMEOUT_MS
}) {
  const dropLat = parseCoordinate(deliveryLat);
  const dropLng = parseCoordinate(deliveryLng);
  if (!isValidCoordinatePair(dropLat, dropLng)) {
    const eligibility = checkLocalQuickEligibility({
      deliveryPincode,
      deliveryLat,
      deliveryLng,
      pickupLatOverride,
      pickupLngOverride,
      localPincodesOverride,
      localRadiusKmOverride
    });
    console.warn('[Shiprocket Hyperlocal] MISSING_DROP_COORDINATES for pincode:', String(deliveryPincode || '').trim());
    return {
      available: false,
      codRestricted: false,
      debugReason: 'MISSING_DROP_COORDINATES',
      eligibility,
      riders: [],
      courier: null,
      couriersCount: 0,
      reason: 'Pin exact location on map for live Quick Rider rates'
    };
  }

  const config = getShiprocketConfig();
  if (!config.pickupPincode) {
    return {
      available: false,
      codRestricted: false,
      debugReason: 'MISSING_PICKUP_PINCODE',
      eligibility: checkLocalQuickEligibility({
        deliveryPincode,
        deliveryLat: dropLat,
        deliveryLng: dropLng,
        pickupLatOverride,
        pickupLngOverride,
        localPincodesOverride,
        localRadiusKmOverride
      }),
      riders: [],
      courier: null,
      couriersCount: 0,
      reason: 'Pickup pincode not configured'
    };
  }

  const boundedTimeoutMs = Math.max(1500, Number(timeoutMs) || HYPERLOCAL_SERVICEABILITY_TIMEOUT_MS);
  const deadline = Date.now() + boundedTimeoutMs;

  const pickupCoords = await resolvePickupCoordinates({
    pickupLatOverride,
    pickupLngOverride,
    allowApiLookup: true,
    timeoutMs: Math.min(3500, Math.max(1500, deadline - Date.now()))
  });

  if (!isValidCoordinatePair(pickupCoords.lat, pickupCoords.lng)) {
    console.warn('[Shiprocket Hyperlocal] MISSING_PICKUP_COORDINATES (env, admin config, and Shiprocket pickup API all missing)');
    return {
      available: false,
      codRestricted: false,
      debugReason: 'MISSING_PICKUP_COORDINATES',
      eligibility: checkLocalQuickEligibility({
        deliveryPincode,
        deliveryLat: dropLat,
        deliveryLng: dropLng,
        pickupLatOverride: null,
        pickupLngOverride: null,
        localPincodesOverride,
        localRadiusKmOverride
      }),
      riders: [],
      courier: null,
      couriersCount: 0,
      reason: 'Pickup coordinates not configured on server'
    };
  }

  const eligibility = checkLocalQuickEligibility({
    deliveryPincode,
    deliveryLat: dropLat,
    deliveryLng: dropLng,
    pickupLatOverride: pickupCoords.lat,
    pickupLngOverride: pickupCoords.lng,
    localPincodesOverride,
    localRadiusKmOverride
  });

  if (!ignoreRadiusCheck && !eligibility.eligible) {
    console.log(
      `[Shiprocket Hyperlocal] OUTSIDE_HYPERLOCAL_RADIUS distanceKm=${eligibility.distanceKm} radiusKm=${eligibility.radiusKm} pincode=${String(deliveryPincode || '').trim()}`
    );
    return {
      available: false,
      codRestricted: false,
      debugReason: eligibility.debugReason || 'OUTSIDE_HYPERLOCAL_RADIUS',
      eligibility,
      pickupCoords,
      riders: [],
      courier: null,
      couriersCount: 0,
      reason: eligibility.reason
    };
  }

  const parsedWeight = Number(weight);
  const resolvedWeight =
    Number.isFinite(parsedWeight) && parsedWeight > 0
      ? Number(parsedWeight.toFixed(2))
      : 0.5;

  const buildParams = (codFlag, { includeNewHyperlocal = true } = {}) => {
    const params = new URLSearchParams({
      pickup_postcode: config.pickupPincode,
      delivery_postcode: String(deliveryPincode).trim(),
      lat_from: String(pickupCoords.lat),
      long_from: String(pickupCoords.lng),
      lat_to: String(dropLat),
      long_to: String(dropLng),
      weight: String(resolvedWeight),
      cod: codFlag ? '1' : '0',
      is_hyperlocal: '1',
      length: String(Math.max(1, Number(length) || 10)),
      breadth: String(Math.max(1, Number(breadth) || 10)),
      height: String(Math.max(1, Number(height) || 5))
    });
    if (includeNewHyperlocal) {
      params.set('is_new_hyperlocal', '1');
    }
    if (Number.isFinite(Number(declaredValue)) && Number(declaredValue) > 0) {
      params.set('declared_value', String(Math.round(Number(declaredValue))));
    }
    return params;
  };

  try {
    const remainingMs = Math.max(1500, deadline - Date.now());
    let data;
    try {
      data = await shiprocketRequest(`/courier/serviceability/?${buildParams(isCod).toString()}`, {
        method: 'GET',
        timeoutMs: remainingMs
      });
    } catch (primaryErr) {
      const msgLower = String(primaryErr?.message || '').toLowerCase();
      if (msgLower.includes('is_new_hyperlocal') && deadline - Date.now() >= 1500) {
        data = await shiprocketRequest(
          `/courier/serviceability/?${buildParams(isCod, { includeNewHyperlocal: false }).toString()}`,
          { method: 'GET', timeoutMs: Math.max(1500, deadline - Date.now()) }
        );
      } else {
        throw primaryErr;
      }
    }

    const rawAvailable = Array.isArray(data?.data?.available_courier_companies)
      ? data.data.available_courier_companies
      : [];
    const hyperlocalCouriers = sortCouriersByCostAndQuality(
      extractHyperlocalCouriersFromResponse(data, isCod),
      isCod
    );
    const riders = hyperlocalCouriers.map((c) => formatHyperlocalRider(c, isCod, eligibility.distanceKm));

    console.log(
      `[Shiprocket Hyperlocal] pickup=${config.pickupPincode}(${pickupCoords.lat},${pickupCoords.lng},${pickupCoords.source}) drop=${String(deliveryPincode).trim()}(${dropLat},${dropLng}) weightKg=${resolvedWeight} cod=${isCod ? 1 : 0} rawCouriers=${rawAvailable.length} hyperlocalRiders=${riders.length} cheapest=${riders[0]?.realRate ?? 'none'}`
    );

    if (riders.length === 0) {
      if (isCod && deadline - Date.now() >= 1500) {
        try {
          const prepaidData = await shiprocketRequest(
            `/courier/serviceability/?${buildParams(false).toString()}`,
            {
              method: 'GET',
              timeoutMs: Math.max(1500, deadline - Date.now())
            }
          );
          const prepaidHyperlocal = sortCouriersByCostAndQuality(
            extractHyperlocalCouriersFromResponse(prepaidData, false),
            false
          );
          if (prepaidHyperlocal.length > 0) {
            const prepaidRiders = prepaidHyperlocal.map((c) =>
              formatHyperlocalRider(c, false, eligibility.distanceKm)
            );
            return {
              available: false,
              codRestricted: true,
              debugReason: 'COD_NOT_SUPPORTED_HYPERLOCAL',
              eligibility,
              pickupCoords,
              riders: [],
              prepaidRidersPreview: prepaidRiders,
              cheapestPrepaidRate: prepaidRiders[0].realRate,
              courier: null,
              couriersCount: 0,
              reason: `Quick Riders available for Prepaid from ₹${prepaidRiders[0].realRate} (switch payment to Online / UPI)`
            };
          }
        } catch (prepaidErr) {
          console.warn('[Shiprocket Hyperlocal] Prepaid check failed:', prepaidErr.message);
        }
      }

      const rawApiMsg = String(data?.message || data?.data?.message || '').trim();
      console.warn('[Shiprocket Hyperlocal] NO_LIVE_RIDERS_IN_AREA', {
        pickupPincode: config.pickupPincode,
        deliveryPincode: String(deliveryPincode).trim(),
        rawApiMsg: rawApiMsg || 'No hyperlocal couriers returned'
      });

      return {
        available: false,
        codRestricted: false,
        debugReason: 'NO_LIVE_RIDERS_IN_AREA',
        rawError: rawApiMsg || undefined,
        eligibility,
        pickupCoords,
        riders: [],
        courier: null,
        couriersCount: 0,
        reason: 'No hyperlocal riders online right now in your area'
      };
    }

    const bestQuickRaw = hyperlocalCouriers[0];
    const cheapestRider = riders[0];
    const prepaidCheaperNotice =
      isCod && cheapestRider.codCharges > 0
        ? `Pay Online (Prepaid) to save ₹${cheapestRider.codCharges} COD fee`
        : null;

    return {
      available: true,
      codRestricted: false,
      debugReason: null,
      eligibility: { ...eligibility, eligible: true },
      pickupCoords,
      riders,
      courier: formatCourierOption(bestQuickRaw, 'quick', eligibility.distanceKm, isCod),
      couriersCount: riders.length,
      prepaidCheaperNotice,
      reason: null
    };
  } catch (error) {
    const rawMsg = String(error?.message || 'Shiprocket hyperlocal error').slice(0, 240);
    console.warn('[Shiprocket Hyperlocal] Unavailable raw error:', rawMsg);
    const lowerErr = rawMsg.toLowerCase();
    let debugReason = 'SHIPROCKET_API_ERROR';
    let reason = 'No hyperlocal riders online right now in your area';

    if (lowerErr.includes('timeout') || lowerErr.includes('abort')) {
      debugReason = 'SHIPROCKET_TIMEOUT';
      reason = 'Hyperlocal riders did not respond in time';
    } else if (lowerErr.includes('credential') || lowerErr.includes('auth') || lowerErr.includes('unauthorized')) {
      debugReason = 'SHIPROCKET_AUTH_ERROR';
      reason = 'Shiprocket authentication unavailable';
    } else if (lowerErr.includes('radius') || lowerErr.includes('distance') || lowerErr.includes('outside')) {
      debugReason = 'OUTSIDE_HYPERLOCAL_RADIUS';
      reason = 'Outside hyperlocal delivery radius';
    }

    return {
      available: false,
      codRestricted: false,
      debugReason,
      rawError: rawMsg,
      eligibility,
      pickupCoords,
      riders: [],
      courier: null,
      couriersCount: 0,
      reason
    };
  }
}

/**
 * Legacy helper alias preserved for compatibility.
 */
async function getShippingRates(deliveryPostcode, weight, isCod) {
  const result = await getStandardServiceability({
    deliveryPincode: deliveryPostcode,
    weight,
    isCod
  });
  return result.available ? [result.courier] : [];
}

function formatOrderDateIST(dateInput) {
  const date = dateInput ? new Date(dateInput) : new Date();
  const istMs = date.getTime() + 330 * 60 * 1000;
  const ist = new Date(istMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())} ${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}`;
}

function normalizeIndianPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return digits || '9999999999';
}

function splitCustomerName(fullName) {
  const cleaned = String(fullName || 'Customer').trim().replace(/\s+/g, ' ');
  const parts = cleaned.split(' ');
  const firstName = parts[0] || 'Customer';
  const lastName = parts.slice(1).join(' ') || '.';
  return { firstName, lastName };
}

/**
 * Step 1: Create adhoc order in Shiprocket.
 */
async function createShiprocketAdhocOrder(order, packageSpecs, { pickupLatOverride = null, pickupLngOverride = null } = {}) {
  const config = getShiprocketConfig();
  const { firstName, lastName } = splitCustomerName(order.user?.name);
  const pincode = String(order.deliveryPincode || order.shippingAddress?.zipCode || '').trim();
  const hyperlocal = isHyperlocalOrder(order);

  const payload = {
    order_id: order._id.toString(),
    order_date: formatOrderDateIST(order.createdAt),
    pickup_location: config.pickupLocation,
    billing_customer_name: firstName,
    billing_last_name: lastName,
    billing_address: order.shippingAddress?.street || 'Address',
    billing_city: order.shippingAddress?.city || '',
    billing_pincode: pincode,
    billing_state: order.shippingAddress?.state || '',
    billing_country: order.shippingAddress?.country || 'India',
    billing_email: order.user?.email || 'customer@zionbazaar.in',
    billing_phone: normalizeIndianPhone(order.shippingAddress?.phone || order.user?.phone),
    shipping_is_billing: true,
    order_items: order.orderItems.map((item) => ({
      name: String(item.name || 'Product').slice(0, 180),
      sku: item.product?._id ? item.product._id.toString() : String(item.product || item._id),
      units: Math.max(1, Number(item.quantity) || 1),
      selling_price: Number(item.price) || 0,
      discount: 0,
      tax: 0
    })),
    payment_method: order.paymentMethod === 'COD' ? 'COD' : 'Prepaid',
    shipping_charges: Number(order.shippingCharge ?? order.shippingPrice ?? 0),
    sub_total: Number(order.itemsPrice) || 0,
    length: packageSpecs.length,
    breadth: packageSpecs.breadth,
    height: packageSpecs.height,
    weight: packageSpecs.weight
  };

  if (hyperlocal) {
    const pickupCoords = await resolvePickupCoordinates({
      pickupLatOverride,
      pickupLngOverride,
      allowApiLookup: true
    });
    if (!isValidCoordinatePair(pickupCoords.lat, pickupCoords.lng)) {
      throw new Error('Pickup coordinates (SHIPROCKET_PICKUP_LAT / SHIPROCKET_PICKUP_LNG) are missing for hyperlocal order');
    }
    const dropLat = parseCoordinate(order.deliveryLat);
    const dropLng = parseCoordinate(order.deliveryLng);
    if (!isValidCoordinatePair(dropLat, dropLng)) {
      throw new Error('Customer drop coordinates (deliveryLat / deliveryLng) are missing for hyperlocal order');
    }

    payload.is_hyperlocal = 1;
    payload.is_new_hyperlocal = 1;
    payload.lat_from = String(pickupCoords.lat);
    payload.long_from = String(pickupCoords.lng);
    payload.lat_to = String(dropLat);
    payload.long_to = String(dropLng);
    payload.latitude = dropLat;
    payload.longitude = dropLng;
  }

  return shiprocketRequest('/orders/create/adhoc', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/**
 * Step 2: Assign Courier AWB to a Shiprocket shipment.
 */
async function assignShiprocketAwb(shipmentId, courierId, { isHyperlocal = false } = {}) {
  const numericShipmentId = Number(shipmentId) || shipmentId;
  const payload = { shipment_id: numericShipmentId };
  if (courierId !== undefined && courierId !== null && courierId !== '') {
    const parsedCourierId = Number(courierId);
    if (Number.isFinite(parsedCourierId) && parsedCourierId > 0) {
      payload.courier_id = parsedCourierId;
    }
  }

  try {
    const res = await shiprocketRequest('/courier/assign/awb', {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    if (res?.awb_assign_status === 0) {
      throw new Error(extractShiprocketError(res, 200, 'Preferred courier AWB failed'));
    }
    return res;
  } catch (err) {
    const msg = String(err.message || '');
    const isWalletOrCriticalError = /insufficient|low\s*balance|wallet|recharge|unauthorized|unpaid|cancel|not\s*found/i.test(
      msg
    );
    // Never silently mask wallet/balance failures or jump off a customer-selected hyperlocal partner on critical errors
    if (payload.courier_id && !isWalletOrCriticalError && !isHyperlocal) {
      console.warn(
        `[Shiprocket AWB] Courier ${payload.courier_id} assignment failed (${msg}); retrying auto-assign...`
      );
      return shiprocketRequest('/courier/assign/awb', {
        method: 'POST',
        body: JSON.stringify({ shipment_id: numericShipmentId })
      });
    }
    throw err;
  }
}

/**
 * Step 3: Schedule doorstep courier pickup in Shiprocket.
 */
async function generateShiprocketPickup(shipmentId) {
  const numericShipmentId = Number(shipmentId) || shipmentId;
  return shiprocketRequest('/courier/generate/pickup', {
    method: 'POST',
    body: JSON.stringify({ shipment_id: [numericShipmentId] })
  });
}

const DEFAULT_FALLBACK_ITEM_WEIGHT_KG = 0.25;
const PRODUCT_SCHEMA_DEFAULT_WEIGHT_KG = 0.5;
const WEIGHT_UNIT_FACTORS_TO_KG = {
  kg: 1,
  kgs: 1,
  kilogram: 1,
  kilograms: 1,
  g: 0.001,
  gm: 0.001,
  gms: 0.001,
  gram: 0.001,
  grams: 0.001,
  ml: 0.001,
  milliliter: 0.001,
  milliliters: 0.001,
  millilitre: 0.001,
  millilitres: 0.001,
  l: 1,
  ltr: 1,
  ltrs: 1,
  liter: 1,
  liters: 1,
  litre: 1,
  litres: 1
};

function convertUnitValueToKg(rawValue, rawUnit) {
  const num = Number(rawValue);
  const unitKey = String(rawUnit || '').trim().toLowerCase();
  const factor = WEIGHT_UNIT_FACTORS_TO_KG[unitKey];
  if (!Number.isFinite(num) || num <= 0 || !factor) return null;
  const kg = num * factor;
  if (!Number.isFinite(kg) || kg <= 0 || kg > 500) return null;
  return Number(kg.toFixed(4));
}

function parseWeightKgFromString(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const unitAlternation =
    '(kg|kgs|kilograms?|gm|gms|grams?|g|ml|milliliters?|millilitres?|ltr|ltrs|liters?|litres?|l)';

  // 1. Multipack formats like "4 x 70 g", "3×130g", "130g x 3", "Pack of 3 (130 g)"
  const multiPrefixRe = new RegExp(`\\b(\\d{1,3})\\s*[x×*]\\s*(\\d+(?:\\.\\d+)?)\\s*${unitAlternation}\\b`, 'i');
  const multiPrefixMatch = text.match(multiPrefixRe);
  if (multiPrefixMatch) {
    const count = Number(multiPrefixMatch[1]);
    const perUnitKg = convertUnitValueToKg(multiPrefixMatch[2], multiPrefixMatch[3]);
    if (count > 0 && count <= 100 && perUnitKg !== null) {
      return Number((count * perUnitKg).toFixed(4));
    }
  }

  const multiSuffixRe = new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${unitAlternation}\\s*[x×*]\\s*(\\d{1,3})\\b`, 'i');
  const multiSuffixMatch = text.match(multiSuffixRe);
  if (multiSuffixMatch) {
    const perUnitKg = convertUnitValueToKg(multiSuffixMatch[1], multiSuffixMatch[2]);
    const count = Number(multiSuffixMatch[3]);
    if (count > 0 && count <= 100 && perUnitKg !== null) {
      return Number((count * perUnitKg).toFixed(4));
    }
  }

  const packOfRe = new RegExp(`\\bpack\\s+of\\s+(\\d{1,3})\\s*[-–—:,(]*\\s*(\\d+(?:\\.\\d+)?)\\s*${unitAlternation}\\b`, 'i');
  const packOfMatch = text.match(packOfRe);
  if (packOfMatch) {
    const count = Number(packOfMatch[1]);
    const perUnitKg = convertUnitValueToKg(packOfMatch[2], packOfMatch[3]);
    if (count > 0 && count <= 100 && perUnitKg !== null) {
      return Number((count * perUnitKg).toFixed(4));
    }
  }

  // 2. Single weight/volume tokens like "(130 g)", "250g", "500 ml", "1 kg", "500gm"
  const singleRe = new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*${unitAlternation}\\b`, 'gi');
  let match;
  while ((match = singleRe.exec(text)) !== null) {
    const fullMatch = match[0];
    const numStr = match[1];
    const unitStr = match[2];
    // Guard against mobile generations ("5G", "4G", "3G", "2G")
    if (/^[2-5]G$/.test(fullMatch)) {
      continue;
    }
    const kg = convertUnitValueToKg(numStr, unitStr);
    if (kg !== null) {
      return kg;
    }
  }

  return null;
}

function extractProductWeightKgFromMetadata(product) {
  if (!product || typeof product !== 'object') return null;

  const netQty = String(product.netQuantity || '').trim();
  const unit = String(product.unit || '').trim();
  const combinedNetQty =
    netQty && unit && /^\d+(?:\.\d+)?$/.test(netQty) ? `${netQty} ${unit}` : netQty;

  const primaryCandidates = [
    combinedNetQty,
    product.name,
    product.size,
    unit
  ];

  for (const candidate of primaryCandidates) {
    const kg = parseWeightKgFromString(candidate);
    if (kg !== null) return kg;
  }

  const weightKeyRegex = /(?:net\s*(?:weight|wt|qty|quantity|volume)|weight|quantity|pack\s*size)/i;
  if (Array.isArray(product.specHighlights)) {
    for (const h of product.specHighlights) {
      if (h && weightKeyRegex.test(String(h.label || ''))) {
        const kg = parseWeightKgFromString(h.value);
        if (kg !== null) return kg;
      }
    }
  }
  if (Array.isArray(product.specGroups)) {
    for (const g of product.specGroups) {
      for (const item of g?.items || []) {
        if (item && weightKeyRegex.test(String(item.key || ''))) {
          const kg = parseWeightKgFromString(item.value);
          if (kg !== null) return kg;
        }
      }
    }
  }
  if (product.specifications && typeof product.specifications === 'object' && !Array.isArray(product.specifications)) {
    for (const [k, v] of Object.entries(product.specifications)) {
      if (weightKeyRegex.test(String(k))) {
        const kg = parseWeightKgFromString(v);
        if (kg !== null) return kg;
      }
    }
  }

  return null;
}

function resolveItemWeightKg(product) {
  const dbWeight = parseFiniteNumber(product?.weight);
  const parsedKg = extractProductWeightKgFromMetadata(product);

  if (parsedKg !== null && parsedKg > 0) {
    if (dbWeight === null || dbWeight <= 0) {
      return parsedKg;
    }
    // Mongoose Product schema and Admin form default new products to 0.5 kg even for
    // small items like 130g soap bars or heavier 1kg packs. Prefer parsed label weight.
    if (Math.abs(dbWeight - PRODUCT_SCHEMA_DEFAULT_WEIGHT_KG) < 0.0001) {
      return parsedKg;
    }
    // Guard against grams/ml entered directly into the kg field (e.g. weight: 130 for 130 g)
    if (dbWeight >= 10 && Math.abs(dbWeight / 1000 - parsedKg) <= Math.max(0.05, parsedKg * 0.25)) {
      return parsedKg;
    }
    // Guard against implausibly inflated or understated DB weight relative to product title/unit
    if (dbWeight > Math.max(parsedKg * 2.5, parsedKg + 0.3) || dbWeight < parsedKg * 0.5) {
      return parsedKg;
    }
    return dbWeight;
  }

  if (dbWeight !== null && dbWeight > 0) {
    const unitLower = String(product?.unit || '').trim().toLowerCase();
    if (/^(?:g|gm|gms|grams?|ml)$/.test(unitLower) && dbWeight >= 10) {
      return Number((dbWeight / 1000).toFixed(4));
    }
    return dbWeight;
  }

  return DEFAULT_FALLBACK_ITEM_WEIGHT_KG;
}

function getCompactParcelDimensionsForWeight(weightKg) {
  const w = Number(weightKg) || 0.5;
  if (w <= 1) return { length: 15, breadth: 12, height: 10 };
  if (w <= 2) return { length: 20, breadth: 15, height: 12 };
  if (w <= 5) return { length: 25, breadth: 20, height: 15 };
  if (w <= 10) return { length: 30, breadth: 25, height: 20 };
  return { length: 35, breadth: 30, height: 25 };
}

function getExplicitCustomItemDimensions(product) {
  if (!product || typeof product !== 'object') return null;
  const l = parseFiniteNumber(product.length ?? product.dimensions?.length);
  const b = parseFiniteNumber(product.breadth ?? product.width ?? product.dimensions?.breadth ?? product.dimensions?.width);
  const h = parseFiniteNumber(product.height ?? product.dimensions?.height);
  if (l === null || b === null || h === null || l <= 0 || b <= 0 || h <= 0) {
    return null;
  }
  // Ignore Product schema's placeholder default 15x15x10 so small items do not inflate volumetric weight
  if (Math.abs(l - 15) < 0.01 && Math.abs(b - 15) < 0.01 && Math.abs(h - 10) < 0.01) {
    return null;
  }
  return { length: l, breadth: b, height: h };
}

/**
 * Compute aggregate package specs (weight & realistic compact dimensions) from order items.
 * Ensures Shiprocket's 0.5kg minimum billable slab while preventing default 0.5kg/unit and
 * stacked-height volumetric inflation.
 */
function calculatePackageSpecsFromItems(items = []) {
  return calculateParcelSpecs(items);
}

/**
 * Idempotent end-to-end Shiprocket fulfillment pipeline:
 * 1. Create adhoc order (if not yet created)
 * 2. Assign AWB / dispatch quick rider (if not yet assigned)
 * 3. Schedule doorstep pickup (or confirm immediate dispatch for hyperlocal)
 * Fault tolerant: catches all errors, saves PENDING_RETRY state on order, never throws.
 */
async function fulfillOrderWithShiprocket(order, { pickupLatOverride = null, pickupLngOverride = null } = {}) {
  if (!order) {
    return { success: false, error: 'Order document is required' };
  }

  const config = getShiprocketConfig();
  const hyperlocal = isHyperlocalOrder(order);
  const hasSavedParcel =
    order.parcelSpecs &&
    Number(order.parcelSpecs.actualWeightKg || order.parcelSpecs.billableWeightKg) > 0 &&
    Number(order.parcelSpecs.length) > 0 &&
    Number(order.parcelSpecs.breadth) > 0 &&
    Number(order.parcelSpecs.height) > 0;
  const packageSpecs = hasSavedParcel
    ? {
        weight: Number(order.parcelSpecs.actualWeightKg || order.parcelSpecs.billableWeightKg),
        length: Number(order.parcelSpecs.length),
        breadth: Number(order.parcelSpecs.breadth),
        height: Number(order.parcelSpecs.height)
      }
    : calculatePackageSpecsFromItems(order.orderItems);
  const preferredCourierId = order.selectedCourierId || order.courierId;

  const applyRiderAndTrackingFields = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    if (payload.awb_code) {
      order.awbCode = String(payload.awb_code);
      order.trackingNumber = order.awbCode;
    }
    if (payload.courier_name) {
      order.courierName = payload.courier_name;
      order.trackingProvider = payload.courier_name;
    }
    if (payload.courier_company_id) {
      order.courierId = payload.courier_company_id;
    }
    if (payload.tracking_url) {
      order.trackingUrl = String(payload.tracking_url);
    } else if (order.awbCode && !order.trackingUrl) {
      order.trackingUrl = `https://shiprocket.co/tracking/${order.awbCode}`;
    }
    const rName = String(
      payload.rider_name ||
        payload.executive_name ||
        payload.delivery_boy_name ||
        payload.rider?.name ||
        ''
    ).trim();
    const rPhone = String(
      payload.rider_phone ||
        payload.rider_contact ||
        payload.executive_phone ||
        payload.delivery_boy_phone ||
        payload.rider?.phone ||
        ''
    ).trim();
    if (rName) order.riderName = rName;
    if (rPhone) order.riderPhone = rPhone;
  };

  try {
    // 1. Create Shiprocket Adhoc Order
    if (!order.shiprocketOrderId || !order.shipmentId) {
      const createRes = await createShiprocketAdhocOrder(order, packageSpecs, {
        pickupLatOverride,
        pickupLngOverride
      });
      const srOrderId = createRes?.order_id || createRes?.data?.order_id;
      const srShipmentId = createRes?.shipment_id || createRes?.data?.shipment_id;

      if (!srOrderId || !srShipmentId) {
        throw new Error(
          extractShiprocketError(createRes, 200, 'Shiprocket order creation did not return order_id/shipment_id')
        );
      }

      order.shiprocketOrderId = String(srOrderId);
      order.shipmentId = String(srShipmentId);
      order.shippingStatus = 'Order Created';

      // Some hyperlocal/auto-configured accounts return AWB/rider directly on create
      applyRiderAndTrackingFields(createRes?.data || createRes);

      appendStatusHistory(order, {
        status: 'Order Created',
        label: hyperlocal ? 'Hyperlocal Order Created' : 'Shiprocket Order Created',
        note: `Shiprocket Order #${order.shiprocketOrderId} (Shipment #${order.shipmentId}) created.`,
        updatedBy: 'shiprocket'
      });

      await order.save();
    }

    // 2. Assign AWB / Dispatch Hyperlocal Rider
    if (!order.awbCode) {
      const awbRes = await assignShiprocketAwb(order.shipmentId, preferredCourierId, {
        isHyperlocal: hyperlocal
      });
      const awbData = awbRes?.response?.data || awbRes?.data || awbRes;

      if (awbRes?.awb_assign_status === 0 || !awbData?.awb_code) {
        throw new Error(
          awbData?.awb_assign_error ||
            extractShiprocketError(awbRes, 200, 'Failed to assign Shiprocket AWB / Quick Rider')
        );
      }

      applyRiderAndTrackingFields(awbData);
      if (!order.courierName) {
        order.courierName = order.selectedCourierName || 'Shiprocket';
        order.trackingProvider = order.courierName;
      }
      order.shippingStatus = hyperlocal ? 'Quick Rider Assigned' : 'AWB Assigned';

      appendStatusHistory(order, {
        status: hyperlocal ? 'Rider Assigned' : 'AWB Assigned',
        label: hyperlocal ? 'Quick Rider Dispatched' : 'AWB Assigned',
        note: `AWB ${order.awbCode} via ${order.courierName}${order.riderName ? ` (Rider: ${order.riderName})` : ''}.`,
        updatedBy: 'shiprocket'
      });

      await order.save();
    } else if (!order.trackingUrl) {
      order.trackingUrl = `https://shiprocket.co/tracking/${order.awbCode}`;
    }

    // 3. Generate Doorstep Pickup (hyperlocal AWB assignment often auto-dispatches rider)
    if (!order.pickupScheduled) {
      let pickupRes;
      try {
        pickupRes = await generateShiprocketPickup(order.shipmentId);
      } catch (pickupErr) {
        const msg = String(pickupErr.message || '').toLowerCase();
        if (
          (msg.includes('already') && msg.includes('scheduled')) ||
          (hyperlocal && (msg.includes('hyperlocal') || msg.includes('not required') || msg.includes('not applicable') || msg.includes('auto')))
        ) {
          pickupRes = { pickup_status: 1, response: { pickup_scheduled_date: '' } };
        } else {
          throw pickupErr;
        }
      }

      const scheduledOk =
        pickupRes?.pickup_status === 1 ||
        pickupRes?.pickup_status === '1' ||
        Boolean(pickupRes?.response?.pickup_scheduled_date) ||
        Boolean(pickupRes?.response?.data?.scheduled?.length);

      if (!scheduledOk && pickupRes?.pickup_status === 0) {
        if (hyperlocal) {
          pickupRes = { pickup_status: 1, response: { pickup_scheduled_date: '' } };
        } else {
          throw new Error(
            extractShiprocketError(pickupRes, 200, 'Shiprocket pickup scheduling failed')
          );
        }
      }

      const scheduledDate =
        pickupRes?.response?.pickup_scheduled_date ||
        pickupRes?.response?.pickup_Scheduled_date ||
        pickupRes?.response?.data?.scheduled?.[0]?.pickup_scheduled_date ||
        '';

      order.pickupScheduled = true;
      if (scheduledDate) {
        order.pickupScheduledDate = String(scheduledDate);
      }
      order.shippingStatus = hyperlocal ? 'Quick Rider Dispatched' : 'Pickup Scheduled';
      order.shippingSyncStatus = 'SYNCED';
      order.shiprocketBooked = true;
      order.shippingSyncError = '';

      if (order.orderStatus === 'Processing') {
        order.orderStatus = 'Confirmed';
      }
      if (!order.expectedDeliveryText) {
        order.expectedDeliveryText = computeExpectedDeliveryText(order);
      }

      const alreadyLogged = (order.trackingHistory || []).some(
        (entry) => entry.status === 'Pickup Scheduled' || entry.status === 'Quick Rider Dispatched'
      );
      if (!alreadyLogged) {
        order.trackingHistory.push({
          status: order.shippingStatus,
          activity: `AWB ${order.awbCode} assigned via ${order.courierName || 'Courier'}${order.riderName ? ` (Rider: ${order.riderName})` : ''}.`,
          location: config.pickupLocation,
          timestamp: new Date()
        });
      }
      appendStatusHistory(order, {
        status: 'Packed',
        label: hyperlocal ? 'Quick Rider Dispatched' : 'Packed & Pickup Scheduled',
        note: `AWB ${order.awbCode} assigned via ${order.courierName || 'Courier'}${order.riderName ? ` (Rider: ${order.riderName})` : ''}.`,
        updatedBy: 'shiprocket'
      });

      await order.save();
    } else {
      order.shippingSyncStatus = 'SYNCED';
      order.shiprocketBooked = Boolean(order.shiprocketOrderId || order.awbCode);
      order.shippingSyncError = '';
      await order.save();
    }

    return { success: true, order };
  } catch (error) {
    const readableErr = formatReadableShiprocketError(error?.message);
    console.error(`[Shiprocket Sync Error] Order ${order._id}:`, readableErr);
    order.shippingSyncStatus = 'PENDING_RETRY';
    order.shippingSyncError = readableErr;
    if (!order.awbCode && !order.shiprocketOrderId) {
      order.shippingStatus = 'Sync Pending';
    } else if (!order.awbCode) {
      order.shippingStatus = 'AWB Pending';
    } else if (!order.pickupScheduled) {
      order.shippingStatus = 'Pickup Pending';
    }
    try {
      await order.save();
    } catch (saveErr) {
      console.error(`[Shiprocket Sync] Failed saving PENDING_RETRY state for ${order._id}:`, saveErr.message);
    }
    return { success: false, error: readableErr, rawError: error?.message, order };
  }
}

/**
 * Normalize Shiprocket webhook statuses into consistent display & Order statuses.
 */
function mapShiprocketWebhookStatus(rawStatus) {
  const s = String(rawStatus || '').trim();
  const lower = s.toLowerCase();

  if (!s) {
    return { shippingStatus: null, orderStatus: null, delivered: false };
  }
  if (lower.includes('rto delivered')) {
    return { shippingStatus: 'RTO Delivered', orderStatus: 'RTO', delivered: false };
  }
  if (lower.includes('rto')) {
    return { shippingStatus: 'Cancelled / RTO', orderStatus: 'RTO', delivered: false };
  }
  if (lower.includes('cancel')) {
    return { shippingStatus: 'Cancelled', orderStatus: 'Cancelled', delivered: false };
  }
  if (lower === 'delivered' || lower.includes('shipment delivered')) {
    return { shippingStatus: 'Delivered', orderStatus: 'Delivered', delivered: true };
  }
  if (lower.includes('out for delivery') || lower.includes('ofd')) {
    return { shippingStatus: 'Out for Delivery', orderStatus: 'Shipped', delivered: false };
  }
  if (
    lower.includes('in transit') ||
    lower.includes('in-transit') ||
    lower.includes('reached') ||
    lower.includes('dispatched') ||
    lower.includes('shipped')
  ) {
    return { shippingStatus: 'In Transit', orderStatus: 'Shipped', delivered: false };
  }
  if (lower.includes('picked up')) {
    return { shippingStatus: 'Picked Up', orderStatus: 'Shipped', delivered: false };
  }
  if (
    lower.includes('pickup scheduled') ||
    lower.includes('pickup queued') ||
    lower.includes('pickup generated') ||
    lower.includes('awb assigned') ||
    lower.includes('ready to ship')
  ) {
    return { shippingStatus: 'Pickup Scheduled', orderStatus: 'Confirmed', delivered: false };
  }

  return { shippingStatus: s, orderStatus: null, delivered: false };
}

module.exports = {
  getShiprocketConfig,
  getShiprocketToken,
  invalidateShiprocketToken,
  invalidatePickupCoordsCache,
  resolvePickupCoordinates,
  parseCoordinate,
  isValidCoordinatePair,
  calculateDistanceKm,
  checkLocalQuickEligibility,
  getDualServiceability,
  getStandardServiceability,
  getHyperlocalServiceability,
  getShippingRates,
  calculatePackageSpecsFromItems,
  fulfillOrderWithShiprocket,
  mapShiprocketWebhookStatus,
  _testHelpers: {
    getCourierName,
    isHyperlocalCourier,
    isHyperlocalOrder,
    isAirCourier,
    parseEstimatedDeliveryMinutes,
    extractCourierRateParts,
    formatHyperlocalRider,
    classifyAndSummarizeCouriers,
    computeCourierTotalCost,
    selectBestCourier,
    extractHyperlocalCouriersFromResponse,
    formatCourierOption,
    parseWeightKgFromString,
    resolveItemWeightKg,
    getCompactParcelDimensionsForWeight
  }
};
