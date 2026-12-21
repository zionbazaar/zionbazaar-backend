const { calculateParcelSpecs } = require('./parcelCalculator');

const SHIPROCKET_BASE_URL = 'https://apiv2.shiprocket.in/v1/external';
const DEFAULT_LOCAL_RADIUS_KM = 15;
const DEFAULT_LOCAL_STORE_RADIUS_KM = 8;
const DEFAULT_LOCAL_DELIVERY_FEE = 40;
const REQUEST_TIMEOUT_MS = 15000;
const STANDARD_SERVICEABILITY_TIMEOUT_MS = 4500;
const HYPERLOCAL_SERVICEABILITY_TIMEOUT_MS = 4000;
const PROACTIVE_TOKEN_REFRESH_MS = 60 * 60 * 1000;
const SERVICEABILITY_TIMEOUT_MS = STANDARD_SERVICEABILITY_TIMEOUT_MS;

// In-memory token cache
let cachedToken = null;
let cachedTokenExpiry = 0;
let inFlightAuthPromise = null;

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

  if (data.errors && typeof data.errors === 'object') {
    const flatErrors = Object.entries(data.errors)
      .map(([field, msg]) => `${field}: ${Array.isArray(msg) ? msg.join(', ') : msg}`)
      .join('; ');
    if (flatErrors) return flatErrors;
  }

  return (
    data.message ||
    data.error ||
    data.response?.data?.awb_assign_error ||
    data.response?.awb_assign_error ||
    (data.raw ? String(data.raw).slice(0, 200) : `${defaultMessage} (HTTP ${httpStatus})`)
  );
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
  localPincodesOverride = null,
  localRadiusKmOverride = null
}) {
  const config = getShiprocketConfig();
  const lat = parseCoordinate(deliveryLat);
  const lng = parseCoordinate(deliveryLng);
  const hasDeliveryCoords = isValidCoordinatePair(lat, lng);
  const hasPickupCoords = isValidCoordinatePair(config.pickupLat, config.pickupLng);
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
    distanceKm = calculateDistanceKm(config.pickupLat, config.pickupLng, lat, lng);
    const withinRadius = distanceKm <= effectiveRadiusKm;
    return {
      eligible: withinRadius || pincodeMatch,
      distanceKm: Number(distanceKm.toFixed(2)),
      radiusKm: effectiveRadiusKm,
      hasDeliveryCoords,
      hasPickupCoords,
      reason: withinRadius || pincodeMatch
        ? null
        : `Outside ${effectiveRadiusKm} km local delivery radius (${distanceKm.toFixed(1)} km away)`
    };
  }

  if (pincodeMatch) {
    return {
      eligible: true,
      distanceKm: null,
      radiusKm: effectiveRadiusKm,
      hasDeliveryCoords,
      hasPickupCoords,
      reason: null
    };
  }

  return {
    eligible: false,
    distanceKm: null,
    radiusKm: effectiveRadiusKm,
    hasDeliveryCoords,
    hasPickupCoords,
    reason: !hasPickupCoords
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
  const mode = String(courier.mode || courier.courier_type || '').trim().toLowerCase();
  if (mode === 'hyperlocal' || mode === 'quick') return true;
  const name = getCourierName(courier);
  if (
    /\b(porter|borzo|shadowfax\s*local|dunzo|ola|uber|loadshare|wefast|pidge|zypp|shiprocket\s*quick|rapido)\b/i.test(
      name
    )
  ) {
    return true;
  }
  if (
    courier.is_hyperlocal !== false &&
    courier.is_hyperlocal !== 0 &&
    courier.is_surface !== true &&
    courier.is_surface !== 1 &&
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
  if (/\bsurface\b/i.test(name)) {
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
    courier.is_surface === false ||
    courier.is_surface === 0 ||
    String(courier.is_surface).trim().toLowerCase() === 'false' ||
    String(courier.is_surface).trim() === '0'
  ) {
    return true;
  }
  if (modeStr === '0' || modeStr === 'surface') {
    return false;
  }
  if ((parseFiniteNumber(courier.surface_max_weight) ?? 0) > 0) {
    return false;
  }
  return false;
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
  // Never add `rawRate + freight` or `rawRate + codCharges`.
  const liveTotalRate = rawRate > 0 ? Math.ceil(rawRate) : Math.ceil(freight + codCharges);
  const liveBaseFreight = freight > 0 ? Math.ceil(freight) : Math.max(0, Math.ceil(rawRate - codCharges));

  return {
    liveTotalRate,
    liveBaseFreight,
    codCharges: Math.ceil(codCharges)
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
    String(courier.blocked).trim() === '1'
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

    const etdDaysA = parseFiniteNumber(a.estimated_delivery_days) ?? 99;
    const etdDaysB = parseFiniteNumber(b.estimated_delivery_days) ?? 99;
    if (etdDaysA !== etdDaysB) return etdDaysA - etdDaysB;

    return (parseFiniteNumber(b.rating) ?? 0) - (parseFiniteNumber(a.rating) ?? 0);
  });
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
  const computedRate = computeCourierTotalCost(courier, isCod);
  const rate = Number((computedRate !== null ? computedRate : Number(courier.rate || 0)).toFixed(2));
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
      : {}),
    label:
      mode === 'quick'
        ? 'Local Fast Delivery (Same-Day)'
        : isSurface
          ? 'Standard Delivery (Surface)'
          : 'Standard Delivery (Air)',
    courierId,
    courierName,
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

/**
 * Query Shiprocket Hyperlocal / Quick serviceability with strict 4.0s deadline & graceful handling.
 */
async function getHyperlocalServiceability({
  deliveryPincode,
  deliveryLat,
  deliveryLng,
  weight = 0.5,
  length = 15,
  breadth = 15,
  height = 10,
  isCod = false,
  declaredValue = null,
  localPincodesOverride = null,
  localRadiusKmOverride = null,
  timeoutMs = HYPERLOCAL_SERVICEABILITY_TIMEOUT_MS
}) {
  const eligibility = checkLocalQuickEligibility({
    deliveryPincode,
    deliveryLat,
    deliveryLng,
    localPincodesOverride,
    localRadiusKmOverride
  });

  if (!eligibility.eligible) {
    return {
      available: false,
      codRestricted: false,
      eligibility,
      courier: null,
      couriersCount: 0,
      reason: eligibility.reason
    };
  }

  const config = getShiprocketConfig();
  if (!config.pickupPincode) {
    return {
      available: false,
      codRestricted: false,
      eligibility,
      courier: null,
      couriersCount: 0,
      reason: 'Pickup pincode not configured'
    };
  }

  const boundedTimeoutMs = Math.max(1000, Number(timeoutMs) || HYPERLOCAL_SERVICEABILITY_TIMEOUT_MS);
  const deadline = Date.now() + boundedTimeoutMs;
  const buildParams = (codFlag) => {
    const params = new URLSearchParams({
      pickup_postcode: config.pickupPincode,
      delivery_postcode: String(deliveryPincode).trim(),
      weight: String(Math.max(0.1, Number(weight) || 0.5)),
      cod: codFlag ? '1' : '0',
      is_new_hyperlocal: '1',
      length: String(Math.max(1, Number(length) || 10)),
      breadth: String(Math.max(1, Number(breadth) || 10)),
      height: String(Math.max(1, Number(height) || 5))
    });
    if (Number.isFinite(Number(declaredValue)) && Number(declaredValue) > 0) {
      params.set('declared_value', String(Math.round(Number(declaredValue))));
    }

    if (isValidCoordinatePair(config.pickupLat, config.pickupLng)) {
      params.set('lat_from', String(config.pickupLat));
      params.set('long_from', String(config.pickupLng));
    }
    const lat = parseCoordinate(deliveryLat);
    const lng = parseCoordinate(deliveryLng);
    if (isValidCoordinatePair(lat, lng)) {
      params.set('lat_to', String(lat));
      params.set('long_to', String(lng));
    }
    return params;
  };

  try {
    const remainingMs = Math.max(1000, deadline - Date.now());
    const data = await shiprocketRequest(`/courier/serviceability/?${buildParams(isCod).toString()}`, {
      method: 'GET',
      timeoutMs: remainingMs
    });

    const hyperlocalCouriers = extractHyperlocalCouriersFromResponse(data, isCod);
    const bestQuick = selectBestCourier(hyperlocalCouriers, { preferHyperlocal: true, isCod });

    if (!bestQuick) {
      if (isCod && deadline - Date.now() >= 1500) {
        try {
          const prepaidData = await shiprocketRequest(
            `/courier/serviceability/?${buildParams(false).toString()}`,
            {
              method: 'GET',
              timeoutMs: Math.max(1000, deadline - Date.now())
            }
          );
          const prepaidHyperlocal = extractHyperlocalCouriersFromResponse(prepaidData, false);
          if (prepaidHyperlocal.length > 0) {
            return {
              available: false,
              codRestricted: true,
              eligibility,
              courier: null,
              couriersCount: 0,
              reason: 'Available for Prepaid orders (switch payment to Razorpay for Same-Day Quick Delivery)'
            };
          }
        } catch (prepaidErr) {
          console.warn('[Shiprocket Hyperlocal] Prepaid check failed:', prepaidErr.message);
        }
      }

      return {
        available: false,
        codRestricted: false,
        eligibility,
        courier: null,
        couriersCount: 0,
        reason: 'No hyperlocal riders online right now (e.g. late night / area unavailable)'
      };
    }

    return {
      available: true,
      codRestricted: false,
      eligibility: { ...eligibility, eligible: true },
      courier: formatCourierOption(bestQuick, 'quick', eligibility.distanceKm, isCod),
      couriersCount: hyperlocalCouriers.length,
      reason: null
    };
  } catch (error) {
    // Graceful fallback: never break standard checkout if hyperlocal isn't enabled yet
    console.warn('[Shiprocket Hyperlocal] Unavailable:', error.message);
    const lowerErr = String(error.message || '').toLowerCase();
    let reason = 'No hyperlocal riders online right now (e.g. late night / area unavailable)';
    if (lowerErr.includes('timeout') || lowerErr.includes('abort')) {
      reason = 'Hyperlocal riders did not respond in time';
    } else if (lowerErr.includes('radius') || lowerErr.includes('distance') || lowerErr.includes('outside')) {
      reason = 'Outside hyperlocal delivery radius';
    }
    return {
      available: false,
      codRestricted: false,
      eligibility,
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
async function createShiprocketAdhocOrder(order, packageSpecs) {
  const config = getShiprocketConfig();
  const { firstName, lastName } = splitCustomerName(order.user?.name);
  const pincode = String(order.deliveryPincode || order.shippingAddress?.zipCode || '').trim();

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

  if (order.deliveryMode === 'quick') {
    payload.is_hyperlocal = 1;
    payload.is_new_hyperlocal = 1;
    if (isValidCoordinatePair(config.pickupLat, config.pickupLng)) {
      payload.lat_from = String(config.pickupLat);
      payload.long_from = String(config.pickupLng);
    }
    if (isValidCoordinatePair(order.deliveryLat, order.deliveryLng)) {
      payload.lat_to = String(order.deliveryLat);
      payload.long_to = String(order.deliveryLng);
    }
  }

  return shiprocketRequest('/orders/create/adhoc', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/**
 * Step 2: Assign Courier AWB to a Shiprocket shipment.
 */
async function assignShiprocketAwb(shipmentId, courierId) {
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

    if (res?.awb_assign_status === 0 && payload.courier_id) {
      throw new Error(extractShiprocketError(res, 200, 'Preferred courier AWB failed'));
    }
    return res;
  } catch (err) {
    // If specific preferred courier fails (e.g. out of quota/unserviceable), let Shiprocket auto-assign
    if (payload.courier_id) {
      console.warn(
        `[Shiprocket AWB] Courier ${payload.courier_id} assignment failed (${err.message}); retrying auto-assign...`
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
 * 2. Assign AWB (if not yet assigned)
 * 3. Schedule doorstep pickup (if not yet scheduled)
 * Fault tolerant: catches all errors, saves PENDING_RETRY state on order, never throws.
 */
async function fulfillOrderWithShiprocket(order) {
  if (!order) {
    return { success: false, error: 'Order document is required' };
  }

  const config = getShiprocketConfig();
  const hasSavedParcel =
    order.parcelSpecs &&
    Number(order.parcelSpecs.billableWeightKg) > 0 &&
    Number(order.parcelSpecs.length) > 0 &&
    Number(order.parcelSpecs.breadth) > 0 &&
    Number(order.parcelSpecs.height) > 0;
  const packageSpecs = hasSavedParcel
    ? {
        weight: Number(order.parcelSpecs.billableWeightKg),
        length: Number(order.parcelSpecs.length),
        breadth: Number(order.parcelSpecs.breadth),
        height: Number(order.parcelSpecs.height)
      }
    : calculatePackageSpecsFromItems(order.orderItems);
  const preferredCourierId = order.selectedCourierId || order.courierId;

  try {
    // 1. Create Shiprocket Adhoc Order
    if (!order.shiprocketOrderId || !order.shipmentId) {
      const createRes = await createShiprocketAdhocOrder(order, packageSpecs);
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

      // Some hyperlocal/auto-configured accounts return AWB directly on create
      if (createRes?.awb_code) {
        order.awbCode = String(createRes.awb_code);
        order.trackingNumber = order.awbCode;
      }
      if (createRes?.courier_name) {
        order.courierName = createRes.courier_name;
        order.trackingProvider = createRes.courier_name;
      }
      if (createRes?.courier_company_id) {
        order.courierId = createRes.courier_company_id;
      }

      await order.save();
    }

    // 2. Assign AWB
    if (!order.awbCode) {
      const awbRes = await assignShiprocketAwb(order.shipmentId, preferredCourierId);
      const awbData = awbRes?.response?.data || awbRes?.data || awbRes;

      if (awbRes?.awb_assign_status === 0 || !awbData?.awb_code) {
        throw new Error(
          awbData?.awb_assign_error ||
            extractShiprocketError(awbRes, 200, 'Failed to assign Shiprocket AWB')
        );
      }

      order.awbCode = String(awbData.awb_code);
      order.trackingNumber = order.awbCode;
      order.courierName = awbData.courier_name || order.courierName || 'Shiprocket';
      order.trackingProvider = order.courierName;
      if (awbData.courier_company_id) {
        order.courierId = awbData.courier_company_id;
      }
      order.trackingUrl = awbData.tracking_url || `https://shiprocket.co/tracking/${order.awbCode}`;
      order.shippingStatus = 'AWB Assigned';

      await order.save();
    } else if (!order.trackingUrl) {
      order.trackingUrl = `https://shiprocket.co/tracking/${order.awbCode}`;
    }

    // 3. Generate Doorstep Pickup
    if (!order.pickupScheduled) {
      let pickupRes;
      try {
        pickupRes = await generateShiprocketPickup(order.shipmentId);
      } catch (pickupErr) {
        const msg = String(pickupErr.message || '').toLowerCase();
        // If Shiprocket says pickup is already scheduled / in queue, treat as scheduled
        if (msg.includes('already') && msg.includes('scheduled')) {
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
        throw new Error(
          extractShiprocketError(pickupRes, 200, 'Shiprocket pickup scheduling failed')
        );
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
      order.shippingStatus = 'Pickup Scheduled';
      order.shippingSyncStatus = 'SYNCED';
      order.shiprocketBooked = true;
      order.shippingSyncError = '';

      if (order.orderStatus === 'Processing') {
        order.orderStatus = 'Confirmed';
      }

      const alreadyLogged = (order.trackingHistory || []).some(
        (entry) => entry.status === 'Pickup Scheduled'
      );
      if (!alreadyLogged) {
        order.trackingHistory.push({
          status: 'Pickup Scheduled',
          activity: `AWB ${order.awbCode} assigned via ${order.courierName || 'Courier'}. Doorstep pickup scheduled.`,
          location: config.pickupLocation,
          timestamp: new Date()
        });
      }

      await order.save();
    } else {
      order.shippingSyncStatus = 'SYNCED';
      order.shiprocketBooked = Boolean(order.shiprocketOrderId || order.awbCode);
      order.shippingSyncError = '';
      await order.save();
    }

    return { success: true, order };
  } catch (error) {
    console.error(`[Shiprocket Sync Error] Order ${order._id}:`, error.message);
    order.shippingSyncStatus = 'PENDING_RETRY';
    order.shippingSyncError = error.message || 'Shiprocket sync failed';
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
    return { success: false, error: error.message, order };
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
    isAirCourier,
    extractCourierRateParts,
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
