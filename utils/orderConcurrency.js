const Order = require('../models/Order');
const { validateIndianMobile } = require('./phone');

const DUPLICATE_ORDER_WINDOW_MS = 45000;
const activeUserOrderLocks = new Map();

/**
 * Serialize concurrent order mutations per user to prevent race duplicates
 * across async item verification and live shipping rate lookups.
 */
async function withUserOrderLock(userId, fn) {
  const key = String(userId);
  const previous = activeUserOrderLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current, () => current);
  activeUserOrderLocks.set(key, chained);

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (activeUserOrderLocks.get(key) === chained) {
      activeUserOrderLocks.delete(key);
    }
  }
}

function normalizeOrderItemsSignature(items) {
  if (!Array.isArray(items)) return '';
  const qtyByProduct = new Map();
  for (const item of items) {
    const productId = String(item?.product?._id || item?.product || item?.productId || '').trim();
    const quantity = Number(item?.quantity || 0);
    if (!productId || !Number.isFinite(quantity)) continue;
    qtyByProduct.set(productId, (qtyByProduct.get(productId) || 0) + quantity);
  }
  return Array.from(qtyByProduct.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([productId, quantity]) => `${productId}:${quantity}`)
    .join('|');
}

async function findRecentDuplicateOrder({
  userId,
  phone,
  deliveryPincode,
  paymentMethod,
  itemsPrice,
  verifiedItems
}) {
  const windowStart = new Date(Date.now() - DUPLICATE_ORDER_WINDOW_MS);
  const identityFilters = [{ user: userId }];

  if (phone && deliveryPincode) {
    identityFilters.push({
      'shippingAddress.phone': phone,
      deliveryPincode
    });
  }

  const filter = {
    orderStatus: { $ne: 'Cancelled' },
    createdAt: { $gte: windowStart },
    paymentMethod,
    itemsPrice,
    $or: identityFilters
  };
  // Never block retrying Razorpay because of an unpaid/cancelled payment attempt
  if (String(paymentMethod || '').toUpperCase() === 'RAZORPAY') {
    filter.isPaid = true;
  }

  const recentCandidates = await Order.find(filter)
    .sort({ createdAt: -1 })
    .select('_id orderItems paymentMethod isPaid');

  const targetSignature = normalizeOrderItemsSignature(verifiedItems);

  return (
    recentCandidates.find((candidate) => {
      if (String(candidate.paymentMethod || '').toUpperCase() === 'RAZORPAY' && candidate.isPaid !== true) {
        return false;
      }
      return normalizeOrderItemsSignature(candidate.orderItems) === targetSignature;
    }) || null
  );
}

function validateShippingAddress(shippingAddress, fallbackPincode = '', fallbackPhone = '') {
  if (!shippingAddress || typeof shippingAddress !== 'object') {
    return 'Shipping address is required';
  }
  const { street, city, state } = shippingAddress;
  const rawPhone = shippingAddress.phone ?? fallbackPhone ?? '';
  const zipCode = shippingAddress.zipCode || fallbackPincode;
  if (!String(street || '').trim() || !String(city || '').trim() || !String(state || '').trim() || !String(zipCode || '').trim()) {
    return 'Street, city, state, pincode, and phone are required';
  }
  if (!/^[1-9]\d{5}$/.test(String(zipCode).trim())) {
    return 'Please provide a valid 6-digit pincode';
  }
  const phoneCheck = validateIndianMobile(rawPhone);
  if (!phoneCheck.valid) {
    return phoneCheck.error;
  }
  return null;
}

function buildAuthoritativeOrderShippingFields({
  selectedOption,
  quote,
  normalizedMethod,
  requireAdminCodConfirmation
}) {
  const shippingFee = Number(selectedOption.rate ?? selectedOption.shippingCharge ?? 0);
  const isLocalBypass = Boolean(selectedOption.bypassShiprocket || selectedOption.id === 'local_self');
  const isHyperlocal =
    selectedOption.mode === 'quick' ||
    selectedOption.shippingType === 'shiprocket_hyperlocal' ||
    String(selectedOption.id || '').startsWith('shiprocket_quick');
  const isCod = normalizedMethod === 'COD';
  const needsAdminCodConfirm = isCod && !isLocalBypass && Boolean(requireAdminCodConfirmation);

  let codConfirmationStatus = 'not_required';
  let shippingStatus = 'Awaiting Payment';
  if (isCod) {
    if (isLocalBypass) {
      codConfirmationStatus = 'not_required';
      shippingStatus = 'Local Delivery Scheduled';
    } else if (needsAdminCodConfirm) {
      codConfirmationStatus = 'pending_confirmation';
      shippingStatus = 'Pending COD Confirmation';
    } else {
      codConfirmationStatus = 'not_required';
      shippingStatus = 'Sync Pending';
    }
  }

  const normalizedDeliveryType = isHyperlocal
    ? 'shiprocket_quick'
    : (selectedOption.id || 'shiprocket_surface');
  const normalizedShippingType = isHyperlocal
    ? 'shiprocket_hyperlocal'
    : (selectedOption.id || 'shiprocket_surface');

  return {
    shippingFee,
    shippingPrice: shippingFee,
    shippingCharge: shippingFee,
    codFee: 0,
    deliveryMode: isHyperlocal ? 'quick' : (selectedOption.mode || 'standard'),
    shippingType: normalizedShippingType,
    deliveryType: normalizedDeliveryType,
    shippingMode: normalizedDeliveryType,
    selectedDeliveryOptionId: selectedOption.id || normalizedDeliveryType,
    courierId: selectedOption.courierId ?? null,
    selectedCourierId: selectedOption.courierId ?? null,
    courierName: selectedOption.courierName || '',
    selectedCourierName: selectedOption.courierName || '',
    quotedShiprocketRate: !isLocalBypass ? shippingFee : null,
    estimatedDelivery: selectedOption.eta || selectedOption.estimatedDelivery || '',
    codConfirmationStatus,
    shiprocketBooked: false,
    shippingStatus,
    parcelSpecs: quote?.parcel || undefined,
    zoneMatched: quote?.zoneMatched
      ? {
          name: quote.zoneMatched.name || '',
          zoneType: quote.zoneMatched.type || quote.zoneMatched.zoneType || '',
          country: quote.zoneMatched.country || 'India',
          state: quote.zoneMatched.state || '',
          city: quote.zoneMatched.city || '',
          pincode: quote.zoneMatched.pincode || ''
        }
      : undefined
  };
}

module.exports = {
  DUPLICATE_ORDER_WINDOW_MS,
  withUserOrderLock,
  normalizeOrderItemsSignature,
  findRecentDuplicateOrder,
  validateShippingAddress,
  buildAuthoritativeOrderShippingFields
};
