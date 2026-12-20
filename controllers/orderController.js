const Order = require('../models/Order');
const {
  resolveVerifiedItems,
  computeShippingQuote,
  pickVerifiedDeliveryOption
} = require('../utils/shippingQuote');
const {
  finalizeInventoryAndCart,
  sendOrderConfirmationEmail,
  dispatchOrderToShiprocket
} = require('../utils/orderFulfillment');
const {
  normalizeCheckoutMethod,
  enforceCheckoutPolicy
} = require('../utils/checkoutPolicy');
const { backfillUserPhoneIfMissing } = require('../utils/phone');
const { saveFirstOrderAddressIfEmpty } = require('../utils/address');

const DUPLICATE_ORDER_WINDOW_MS = 15000;
const activeUserOrderLocks = new Map();

/**
 * Serialize concurrent createOrder calls per user to prevent race duplicates
 * across async item verification and shipping rate lookups.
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

  const recentCandidates = await Order.find({
    orderStatus: { $ne: 'Cancelled' },
    createdAt: { $gte: windowStart },
    paymentMethod,
    itemsPrice,
    $or: identityFilters
  })
    .sort({ createdAt: -1 })
    .select('_id orderItems');

  const targetSignature = normalizeOrderItemsSignature(verifiedItems);

  return (
    recentCandidates.find(
      (candidate) => normalizeOrderItemsSignature(candidate.orderItems) === targetSignature
    ) || null
  );
}

function validateShippingAddress(shippingAddress) {
  if (!shippingAddress || typeof shippingAddress !== 'object') {
    return 'Shipping address is required';
  }
  const { street, city, state, zipCode, phone } = shippingAddress;
  if (!street || !city || !state || !zipCode || !phone) {
    return 'Street, city, state, pincode, and phone are required';
  }
  if (!/^\d{6}$/.test(String(zipCode).trim())) {
    return 'Please provide a valid 6-digit pincode';
  }
  return null;
}

exports.createOrder = async (req, res, next) => {
  try {
    const {
      shippingAddress,
      paymentMethod = 'COD',
      orderItems,
      paymentInfo,
      deliveryMode = 'standard',
      deliveryPincode,
      deliveryLat,
      deliveryLng,
      orderNotes,
      idempotencyKey
    } = req.body;

    const normalizedMethod = normalizeCheckoutMethod(paymentMethod);
    await enforceCheckoutPolicy({
      user: req.user,
      paymentMethod: normalizedMethod
    });

    const addressErr = validateShippingAddress(shippingAddress);
    if (addressErr) {
      return res.status(400).json({ success: false, message: addressErr });
    }

    const pincode = String(deliveryPincode || shippingAddress.zipCode).trim();
    const normalizedPhone = String(shippingAddress.phone || '').trim();
    const normalizedIdempotencyKey =
      typeof idempotencyKey === 'string' && idempotencyKey.trim()
        ? idempotencyKey.trim()
        : null;

    const findExistingByIdempotencyKey = async () => {
      if (!normalizedIdempotencyKey) return null;
      const existingByKey = await Order.findOne({
        user: req.user.id,
        idempotencyKey: normalizedIdempotencyKey
      });
      return existingByKey ? { type: 'existing', order: existingByKey } : null;
    };

    const findDuplicateWithinWindow = async (verifiedItemsForCheck, itemsPriceForCheck) => {
      const recentDuplicate = await findRecentDuplicateOrder({
        userId: req.user.id,
        phone: normalizedPhone,
        deliveryPincode: pincode,
        paymentMethod: normalizedMethod,
        itemsPrice: itemsPriceForCheck,
        verifiedItems: verifiedItemsForCheck
      });
      return recentDuplicate ? { type: 'duplicate', existingOrderId: recentDuplicate._id } : null;
    };

    const outcome = await withUserOrderLock(req.user.id, async () => {
      // 1. Idempotency check before checking stock, saving, or calling Shiprocket
      const idempotentMatch = await findExistingByIdempotencyKey();
      if (idempotentMatch) {
        return idempotentMatch;
      }

      // Always verify product prices, stock, and package specs from database
      const { verifiedItems, itemsPrice, packageSpecs } = await resolveVerifiedItems(
        orderItems,
        req.user.id,
        { checkStock: true }
      );

      // Enforce checkout rules (minOrderAmount, maxCodAmount) and authoritative COD fee
      const { codFee } = await enforceCheckoutPolicy({
        user: req.user,
        paymentMethod: normalizedMethod,
        itemsPrice
      });

      // 2. Enforce 15-second duplicate order guard before shipping rate lookup & persistence
      const preQuoteDuplicate = await findDuplicateWithinWindow(verifiedItems, itemsPrice);
      if (preQuoteDuplicate) {
        return preQuoteDuplicate;
      }

      // Always re-verify live shipping charge on the backend
      const quote = await computeShippingQuote({
        deliveryPincode: pincode,
        deliveryLat,
        deliveryLng,
        paymentMethod: normalizedMethod === 'COD' ? 'COD' : 'PREPAID',
        itemsPrice,
        packageSpecs
      });
      const selectedOption = pickVerifiedDeliveryOption(quote, deliveryMode);

      // Re-check guards right before persisting in case of cross-user phone+pincode or multi-instance race
      const postQuoteMatch =
        (await findExistingByIdempotencyKey()) ||
        (await findDuplicateWithinWindow(verifiedItems, itemsPrice));
      if (postQuoteMatch) {
        return postQuoteMatch;
      }

      const shippingCharge = Number(selectedOption.shippingCharge || 0);
      const totalPrice = Number((itemsPrice + shippingCharge + codFee).toFixed(2));

      const order = await Order.create({
        user: req.user.id,
        orderItems: verifiedItems.map(({ product, name, quantity, price, image }) => ({
          product,
          name,
          quantity,
          price,
          image
        })),
        shippingAddress: {
          street: String(shippingAddress.street).trim(),
          city: String(shippingAddress.city).trim(),
          state: String(shippingAddress.state).trim(),
          zipCode: pincode,
          country: shippingAddress.country || 'India',
          phone: normalizedPhone
        },
        paymentMethod: normalizedMethod,
        paymentInfo: normalizedMethod === 'RAZORPAY' ? paymentInfo : undefined,
        itemsPrice,
        shippingPrice: shippingCharge,
        shippingCharge,
        codFee,
        taxPrice: 0,
        totalPrice,
        deliveryMode: selectedOption.mode,
        courierId: selectedOption.courierId,
        courierName: selectedOption.courierName || '',
        estimatedDelivery: selectedOption.estimatedDelivery || '',
        deliveryPincode: pincode,
        deliveryLat:
          deliveryLat !== null && deliveryLat !== undefined && String(deliveryLat).trim() !== '' && Number.isFinite(Number(deliveryLat))
            ? Number(deliveryLat)
            : undefined,
        deliveryLng:
          deliveryLng !== null && deliveryLng !== undefined && String(deliveryLng).trim() !== '' && Number.isFinite(Number(deliveryLng))
            ? Number(deliveryLng)
            : undefined,
        shippingStatus: normalizedMethod === 'COD' ? 'Sync Pending' : 'Awaiting Payment',
        isPaid: false,
        orderNotes,
        idempotencyKey: normalizedIdempotencyKey || undefined
      });

      if (normalizedMethod === 'COD') {
        await finalizeInventoryAndCart(verifiedItems, req.user.id);
      }

      return { type: 'created', order };
    });

    if (outcome.type === 'existing') {
      return res.status(200).json({
        success: true,
        message: 'Order already placed',
        duplicatePrevented: true,
        order: outcome.order
      });
    }

    if (outcome.type === 'duplicate') {
      return res.status(409).json({
        success: false,
        message: 'Your order is already being placed. Please check My Orders.',
        existingOrderId: outcome.existingOrderId
      });
    }

    const createdOrder = outcome.order;

    await backfillUserPhoneIfMissing(req.user?._id || req.user?.id, normalizedPhone);
    await saveFirstOrderAddressIfEmpty(
      req.user?._id || req.user?.id,
      createdOrder.shippingAddress,
      req.user?.name
    );

    if (normalizedMethod === 'COD') {
      const syncedOrder = (await dispatchOrderToShiprocket(createdOrder._id)) || createdOrder;
      await sendOrderConfirmationEmail(syncedOrder, req.user);

      return res.status(201).json({
        success: true,
        message: 'Order placed',
        order: syncedOrder
      });
    }

    // For RAZORPAY pending orders, cart/stock/Shiprocket run after signature verification
    return res.status(201).json({
      success: true,
      message: 'Pending Razorpay order created',
      order: createdOrder
    });
  } catch (error) {
    next(error);
  }
};

exports.getUserOrders = async (req, res, next) => {
  try {
    const orders = await Order.find({ user: req.user.id })
      .sort({ createdAt: -1 })
      .populate('orderItems.product', 'name images');
    res.json({ success: true, count: orders.length, orders });
  } catch (error) {
    next(error);
  }
};

exports.getOrder = async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate('user', 'name email')
      .populate('orderItems.product', 'name images');

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.user._id.toString() !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    res.json({ success: true, order });
  } catch (error) {
    next(error);
  }
};
