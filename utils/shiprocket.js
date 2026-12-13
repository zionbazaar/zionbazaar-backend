const SHIPROCKET_BASE_URL = 'https://apiv2.shiprocket.in/v1/external';
const DEFAULT_LOCAL_RADIUS_KM = 15;
const REQUEST_TIMEOUT_MS = 15000;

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
async function getShiprocketToken(forceRefresh = false) {
  if (!forceRefresh && cachedToken && Date.now() < cachedTokenExpiry) {
    return cachedToken;
  }

  if (inFlightAuthPromise && !forceRefresh) {
    return inFlightAuthPromise;
  }

  const { email, password } = getShiprocketConfig();
  if (!email || !password) {
    throw new Error('Shiprocket credentials (SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD) are not configured');
  }

  inFlightAuthPromise = (async () => {
    const response = await fetch(`${SHIPROCKET_BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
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
  const token = await getShiprocketToken(false);
  const url = `${SHIPROCKET_BASE_URL}${path}`;

  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    },
    signal: options.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  const data = await safeJson(response);

  const isUnauthorized =
    response.status === 401 ||
    data?.status_code === 401 ||
    data?.status === 401;

  if (isUnauthorized && retryOn401) {
    invalidateShiprocketToken();
    const freshToken = await getShiprocketToken(true);
    const retryResponse = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${freshToken}`,
        ...(options.headers || {})
      },
      signal: options.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS)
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
function checkLocalQuickEligibility({ deliveryPincode, deliveryLat, deliveryLng }) {
  const config = getShiprocketConfig();
  const lat = parseCoordinate(deliveryLat);
  const lng = parseCoordinate(deliveryLng);
  const hasDeliveryCoords = isValidCoordinatePair(lat, lng);
  const hasPickupCoords = isValidCoordinatePair(config.pickupLat, config.pickupLng);
  const pincodeMatch = config.localPincodes.includes(String(deliveryPincode || '').trim());

  let distanceKm = null;
  if (hasDeliveryCoords && hasPickupCoords) {
    distanceKm = calculateDistanceKm(config.pickupLat, config.pickupLng, lat, lng);
    const withinRadius = distanceKm <= config.localRadiusKm;
    return {
      eligible: withinRadius || pincodeMatch,
      distanceKm: Number(distanceKm.toFixed(2)),
      radiusKm: config.localRadiusKm,
      hasDeliveryCoords,
      hasPickupCoords,
      reason: withinRadius || pincodeMatch
        ? null
        : `Outside ${config.localRadiusKm} km local delivery radius (${distanceKm.toFixed(1)} km away)`
    };
  }

  if (pincodeMatch) {
    return {
      eligible: true,
      distanceKm: null,
      radiusKm: config.localRadiusKm,
      hasDeliveryCoords,
      hasPickupCoords,
      reason: null
    };
  }

  return {
    eligible: false,
    distanceKm: null,
    radiusKm: config.localRadiusKm,
    hasDeliveryCoords,
    hasPickupCoords,
    reason: !hasPickupCoords
      ? 'Pickup coordinates not configured for local fast delivery'
      : 'Share current location to check Same-Day local delivery availability'
  };
}

function selectBestCourier(couriers, { preferHyperlocal = false } = {}) {
  if (!Array.isArray(couriers) || couriers.length === 0) return null;

  const valid = couriers.filter((c) => {
    const rate = Number(c?.rate);
    return c && c.blocked !== 1 && Number.isFinite(rate) && rate >= 0;
  });
  if (valid.length === 0) return null;

  const filtered = preferHyperlocal
    ? valid.filter((c) => c.is_hyperlocal === 1 || c.is_hyperlocal === true)
    : valid.filter((c) => !c.is_hyperlocal);

  const pool = filtered.length > 0 ? filtered : valid;

  pool.sort((a, b) => {
    const rateDiff = Number(a.rate) - Number(b.rate);
    if (rateDiff !== 0) return rateDiff;

    const etdDaysA = Number(a.estimated_delivery_days) || 99;
    const etdDaysB = Number(b.estimated_delivery_days) || 99;
    if (etdDaysA !== etdDaysB) return etdDaysA - etdDaysB;

    return (Number(b.rating) || 0) - (Number(a.rating) || 0);
  });

  return pool[0];
}

function formatCourierOption(courier, mode = 'standard', distanceKm = null) {
  const rate = Number(Number(courier.rate).toFixed(2));
  const courierId = courier.courier_company_id ?? courier.id;
  const courierName = courier.courier_name || courier.courier_company_name || 'Shiprocket Courier';
  const etdRaw = courier.etd || '';
  const days = courier.estimated_delivery_days;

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
    label:
      mode === 'quick'
        ? 'Local Fast Delivery (Same-Day)'
        : 'Standard Delivery (All-India, 2–6 Days)',
    courierId,
    courierName,
    shippingCharge: rate,
    estimatedDelivery,
    etd: etdRaw || estimatedDelivery,
    ...(distanceKm !== null ? { distanceKm } : {})
  };
}

/**
 * Query Shiprocket standard All-India courier serviceability.
 */
async function getStandardServiceability({
  deliveryPincode,
  weight = 0.5,
  length = 15,
  breadth = 15,
  height = 10,
  isCod = false
}) {
  const config = getShiprocketConfig();
  if (!config.pickupPincode) {
    throw new Error('SHIPROCKET_PICKUP_PINCODE is not configured');
  }

  const params = new URLSearchParams({
    pickup_postcode: config.pickupPincode,
    delivery_postcode: String(deliveryPincode).trim(),
    weight: String(Math.max(0.1, Number(weight) || 0.5)),
    cod: isCod ? '1' : '0',
    length: String(Math.max(1, Number(length) || 15)),
    breadth: String(Math.max(1, Number(breadth) || 15)),
    height: String(Math.max(1, Number(height) || 10))
  });

  const data = await shiprocketRequest(`/courier/serviceability/?${params.toString()}`, {
    method: 'GET'
  });

  const couriers = data?.data?.available_courier_companies || [];
  const best = selectBestCourier(couriers, { preferHyperlocal: false });
  if (!best) {
    return { available: false, courier: null, couriersCount: 0 };
  }

  return {
    available: true,
    courier: formatCourierOption(best, 'standard'),
    couriersCount: couriers.length
  };
}

/**
 * Query Shiprocket Hyperlocal / Quick serviceability with graceful failure handling.
 */
async function getHyperlocalServiceability({
  deliveryPincode,
  deliveryLat,
  deliveryLng,
  weight = 0.5,
  length = 15,
  breadth = 15,
  height = 10,
  isCod = false
}) {
  const eligibility = checkLocalQuickEligibility({
    deliveryPincode,
    deliveryLat,
    deliveryLng
  });

  if (!eligibility.eligible) {
    return {
      available: false,
      eligibility,
      courier: null,
      reason: eligibility.reason
    };
  }

  const config = getShiprocketConfig();
  if (!config.pickupPincode) {
    return {
      available: false,
      eligibility,
      courier: null,
      reason: 'Pickup pincode not configured'
    };
  }

  try {
    const params = new URLSearchParams({
      pickup_postcode: config.pickupPincode,
      delivery_postcode: String(deliveryPincode).trim(),
      weight: String(Math.max(0.1, Number(weight) || 0.5)),
      cod: isCod ? '1' : '0',
      is_hyperlocal: '1',
      is_new_hyperlocal: '1',
      length: String(Math.max(1, Number(length) || 15)),
      breadth: String(Math.max(1, Number(breadth) || 15)),
      height: String(Math.max(1, Number(height) || 10))
    });

    if (isValidCoordinatePair(config.pickupLat, config.pickupLng)) {
      params.set('lat_from', String(config.pickupLat));
      params.set('lon_from', String(config.pickupLng));
    }
    const lat = parseCoordinate(deliveryLat);
    const lng = parseCoordinate(deliveryLng);
    if (isValidCoordinatePair(lat, lng)) {
      params.set('lat_to', String(lat));
      params.set('lon_to', String(lng));
    }

    const data = await shiprocketRequest(`/courier/serviceability/?${params.toString()}`, {
      method: 'GET'
    });

    const couriers = data?.data?.available_courier_companies || [];
    const bestQuick = selectBestCourier(couriers, { preferHyperlocal: true });

    if (!bestQuick) {
      return {
        available: false,
        eligibility,
        courier: null,
        reason: 'No Same-Day hyperlocal riders available for this address right now'
      };
    }

    return {
      available: true,
      eligibility: { ...eligibility, eligible: true },
      courier: formatCourierOption(bestQuick, 'quick', eligibility.distanceKm),
      reason: null
    };
  } catch (error) {
    // Graceful fallback: never break standard checkout if hyperlocal isn't enabled yet
    console.warn('[Shiprocket Hyperlocal] Unavailable:', error.message);
    return {
      available: false,
      eligibility,
      courier: null,
      reason: 'Local Fast Delivery is currently unavailable for this Shiprocket account or route'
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
      payload.lon_from = String(config.pickupLng);
    }
    if (isValidCoordinatePair(order.deliveryLat, order.deliveryLng)) {
      payload.lat_to = String(order.deliveryLat);
      payload.lon_to = String(order.deliveryLng);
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

/**
 * Compute aggregate package specs (weight & dimensions) from order items.
 * Safely defaults missing fields: weight=0.5kg, length=15cm, breadth=15cm, height=10cm.
 */
function calculatePackageSpecsFromItems(items = []) {
  let totalWeight = 0;
  let maxLength = 0;
  let maxBreadth = 0;
  let totalHeight = 0;

  for (const item of items) {
    const product = item.product && typeof item.product === 'object' ? item.product : {};
    const qty = Math.max(1, Number(item.quantity) || 1);

    const w = Number(product.weight) > 0 ? Number(product.weight) : 0.5;
    const l = Number(product.length || product.dimensions?.length) > 0
      ? Number(product.length || product.dimensions?.length)
      : 15;
    const b = Number(product.breadth || product.dimensions?.breadth || product.dimensions?.width) > 0
      ? Number(product.breadth || product.dimensions?.breadth || product.dimensions?.width)
      : 15;
    const h = Number(product.height || product.dimensions?.height) > 0
      ? Number(product.height || product.dimensions?.height)
      : 10;

    totalWeight += w * qty;
    maxLength = Math.max(maxLength, l);
    maxBreadth = Math.max(maxBreadth, b);
    totalHeight += h * qty;
  }

  return {
    weight: Math.max(0.1, Number(totalWeight.toFixed(3))),
    length: Math.max(1, Number((maxLength || 15).toFixed(2))),
    breadth: Math.max(1, Number((maxBreadth || 15).toFixed(2))),
    height: Math.max(1, Number((totalHeight || 10).toFixed(2)))
  };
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
  const packageSpecs = calculatePackageSpecsFromItems(order.orderItems);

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
      const awbRes = await assignShiprocketAwb(order.shipmentId, order.courierId);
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
  checkLocalQuickEligibility,
  getStandardServiceability,
  getHyperlocalServiceability,
  getShippingRates,
  calculatePackageSpecsFromItems,
  fulfillOrderWithShiprocket,
  mapShiprocketWebhookStatus
};
