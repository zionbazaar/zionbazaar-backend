const mongoose = require('mongoose');
const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const { getPrimaryOrderItemImage } = require('../utils/shippingQuote');
const { fulfillOrderWithShiprocket } = require('../utils/shiprocket');
const { getCachedComplianceState } = require('../utils/productCompliance');
const { getEffectiveShippingConfig } = require('../utils/shippingConfig');
const { logAdminAction } = require('../utils/auditLogger');
const responseCache = require('../utils/responseCache');
const { processReferralFirstOrderDeliveredReward } = require('../utils/referralService');
const {
  VALID_ADMIN_QUICK_STATUSES,
  isLocalDeliveryOrder,
  computeExpectedDeliveryText,
  generateLocalDeliveryOtp,
  getStatusLabel,
  appendStatusHistory,
  getOrderAutomationSettings,
  updateOrderAutomationSettings,
  ensureLocalDeliveryOtpIfNeeded,
  restoreOrderStockIdempotent,
  refundOrderWalletIdempotent,
  refundReturnToWalletIdempotent
} = require('../utils/orderAutomation');

// @desc    Get all products (admin)
// @route   GET /api/admin/products
// @access  Private/Admin
exports.getProducts = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const products = await Product.find({}).sort({ createdAt: -1 }).lean();
    res.status(200).json({ success: true, count: products.length, products });
  } catch (error) {
    next(error);
  }
};

function isPopulatedProductDoc(val) {
  return Boolean(
    val &&
      typeof val === 'object' &&
      !(val instanceof mongoose.Types.ObjectId) &&
      val._bsontype !== 'ObjectId' &&
      (val.name !== undefined || val.sku !== undefined || Array.isArray(val.images))
  );
}

/**
 * Normalize order items for admin display, looking up SKU/image from Product records
 * whenever missing on older orders.
 */
async function enrichAdminOrdersWithItems(orders = []) {
  if (!Array.isArray(orders) || orders.length === 0) return [];

  const missingProductIds = new Set();
  for (const order of orders) {
    const rawItems = Array.isArray(order?.orderItems) ? order.orderItems : [];
    for (const item of rawItems) {
      if (!item) continue;
      const prodObj = isPopulatedProductDoc(item.product) ? item.product : null;
      const rawId = String(prodObj?._id || item.product || '').trim();
      const needsLookup =
        Boolean(rawId) &&
        mongoose.Types.ObjectId.isValid(rawId) &&
        (!prodObj || (!item.sku && !prodObj.sku) || (!item.image && !getPrimaryOrderItemImage(prodObj)));
      if (needsLookup && !prodObj) {
        missingProductIds.add(rawId);
      }
    }
  }

  const productFallbackMap = new Map();
  if (missingProductIds.size > 0) {
    const fallbackProducts = await Product.find({
      _id: { $in: Array.from(missingProductIds) }
    })
      .select('name sku images price discountPrice')
      .lean();
    for (const prod of fallbackProducts) {
      productFallbackMap.set(String(prod._id), prod);
    }
  }

  return orders.map((order) => {
    const rawItems = Array.isArray(order?.orderItems) ? order.orderItems : [];
    const normalizedItems = rawItems.map((item) => {
      const prodObj = isPopulatedProductDoc(item?.product)
        ? item.product
        : productFallbackMap.get(String(item?.product || '').trim()) || null;
      const productId = String(prodObj?._id || item?.product || '').trim();
      const title = String(item?.title || item?.name || prodObj?.name || 'Product').trim();
      const image = String(item?.image || getPrimaryOrderItemImage(prodObj) || '').trim();
      const sku = String(item?.sku || prodObj?.sku || '').trim();
      const qty = Math.max(1, Number(item?.qty ?? item?.quantity ?? 1) || 1);
      const price = Number(
        item?.price ??
          (prodObj?.discountPrice > 0 && prodObj?.discountPrice < prodObj?.price
            ? prodObj.discountPrice
            : prodObj?.price) ??
          0
      );

      return {
        ...item,
        productId: productId || undefined,
        name: title,
        title,
        quantity: qty,
        qty,
        price,
        image,
        sku
      };
    });

    return {
      ...order,
      orderItems: normalizedItems,
      items: normalizedItems
    };
  });
}

// @desc    Get all orders (admin)
// @route   GET /api/admin/orders
// @access  Private/Admin
exports.getOrders = async (req, res, next) => {
    try {
        res.set('Cache-Control', 'private, no-store');
        const rawOrders = await Order.find({})
            .populate('user', 'name email phone')
            .populate('orderItems.product', 'name sku images price discountPrice')
            .sort({ createdAt: -1 })
            .lean();
        const orders = await enrichAdminOrdersWithItems(rawOrders);
        res.status(200).json({ success: true, count: orders.length, orders });
    } catch (error) {
        next(error);
    }
};

// @desc    Confirm pending COD order & book shipment on Shiprocket (1-Click Anti-RTO)
// @route   POST /api/admin/orders/:orderId/confirm-and-ship
// @access  Private/Admin
exports.confirmAndShipOrder = async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.orderId)
      .populate('user', 'name email phone')
      .populate('orderItems.product');

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (
      order.deliveryType === 'local_self' ||
      order.shippingMode === 'local_self' ||
      order.deliveryMode === 'local'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Local Self-Delivery orders bypass Shiprocket and cannot be booked on Shiprocket.'
      });
    }

    if (order.orderStatus === 'Cancelled' || order.orderStatus === 'RTO') {
      return res.status(400).json({
        success: false,
        message: `Cannot book Shiprocket for a ${order.orderStatus} order.`
      });
    }

    if (order.shiprocketBooked || (order.shiprocketOrderId && order.awbCode && order.pickupScheduled)) {
      return res.status(400).json({
        success: false,
        message: 'Shiprocket shipment is already booked for this order.'
      });
    }

    if (order.paymentMethod === 'RAZORPAY' && !order.isPaid) {
      return res.status(400).json({
        success: false,
        message: 'Cannot book Shiprocket for an unpaid Razorpay order.'
      });
    }

    if (order.paymentMethod === 'COD') {
      order.codConfirmationStatus = 'confirmed';
      order.codConfirmedAt = new Date();
      order.codConfirmedBy = req.user._id || req.user.id;
    }
    if (order.orderStatus === 'Processing' || order.orderStatus === 'Pending COD Confirmation') {
      order.orderStatus = 'Confirmed';
    }
    const isHyperlocal =
      order.shippingType === 'shiprocket_hyperlocal' ||
      order.deliveryType === 'shiprocket_quick' ||
      order.deliveryType === 'shiprocket_hyperlocal' ||
      order.deliveryMode === 'quick';
    appendStatusHistory(order, {
      status: 'Confirmed',
      label: isHyperlocal ? 'Quick Rider Booking Initiated' : 'Order Confirmed',
      note:
        order.paymentMethod === 'COD'
          ? `COD order confirmed by Admin for ${isHyperlocal ? 'Hyperlocal Quick' : 'Shiprocket'} dispatch.`
          : `Admin initiated ${isHyperlocal ? 'Hyperlocal Quick Rider' : 'Shiprocket'} booking.`,
      updatedBy: 'admin'
    });
    await order.save();

    let pickupLatOverride = null;
    let pickupLngOverride = null;
    try {
      const complianceState = await getCachedComplianceState();
      const shippingCfg = getEffectiveShippingConfig(complianceState?.siteConfig);
      pickupLatOverride = shippingCfg.pickupLat;
      pickupLngOverride = shippingCfg.pickupLng;
    } catch (_) {}

    const result = await fulfillOrderWithShiprocket(order, {
      pickupLatOverride,
      pickupLngOverride
    });
    if (result.success && result.order) {
      result.order.shiprocketBooked = true;
      await result.order.save();
    }

    await logAdminAction(req, {
      action: isHyperlocal ? 'book_hyperlocal_rider' : 'confirm_and_ship',
      module: 'orders',
      targetKey: String(order._id),
      summary: result.success
        ? `Booked ${isHyperlocal ? 'Quick Rider' : 'Shiprocket'} (AWB: ${result.order?.awbCode || 'pending'}${result.order?.courierName ? ` via ${result.order.courierName}` : ''})`
        : `${isHyperlocal ? 'Quick Rider' : 'Shiprocket'} booking failed (${result.error})`
    });

    return res.status(result.success ? 200 : 502).json({
      success: result.success,
      message: result.success
        ? (isHyperlocal
            ? `Live Quick Rider booked via ${result.order?.courierName || 'Shiprocket Quick'} (AWB: ${result.order?.awbCode || 'Assigned'})!`
            : 'Order confirmed & booked on Shiprocket successfully!')
        : `${isHyperlocal ? 'Quick Rider booking failed' : 'Order confirmed, but Shiprocket booking failed'}: ${result.error}`,
      shiprocketError: result.success ? null : result.error,
      order: result.order || order
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all users (admin)
// @route   GET /api/admin/users
// @access  Private/Admin
exports.getUsers = async (req, res, next) => {
    try {
        res.set('Cache-Control', 'private, no-store');
        const users = await User.find({})
            .select('-password -resetOtpHash -resetOtpExpires -resetOtpAttempts -resetOtpLastSentAt -avatarPublicId')
            .lean();
        res.status(200).json({ success: true, count: users.length, users });
    } catch (error) {
        next(error);
    }
};

async function applyAdminOrderStatusTransition(order, targetStatus, options = {}, req = null) {
  const settings = await getOrderAutomationSettings();
  const cleanNote = String(options.note || '').trim().slice(0, 400);
  const now = new Date();

  if (targetStatus === 'Delivered' && isLocalDeliveryOrder(order)) {
    const rawOtp = options.verifyOtp !== undefined && options.verifyOtp !== null && typeof options.verifyOtp !== 'boolean'
      ? String(options.verifyOtp).trim()
      : (options.otp !== undefined && options.otp !== null ? String(options.otp).trim() : '');
    if (rawOtp) {
      const expectedOtp = String(order.localDelivery?.deliveryOtp || '').trim();
      if (!expectedOtp || rawOtp !== expectedOtp) {
        const err = new Error('Invalid 4-digit delivery OTP. Please verify with the customer.');
        err.statusCode = 400;
        throw err;
      }
      if (!order.localDelivery) order.localDelivery = {};
      order.localDelivery.otpVerified = true;
    }
  }

  if (targetStatus === 'Out for Delivery') {
    await ensureLocalDeliveryOtpIfNeeded(order, settings);
    order.shippingStatus = 'Out for Delivery';
  } else if (targetStatus === 'Packed') {
    order.shippingStatus = 'Packed';
  } else if (targetStatus === 'Confirmed') {
    if (!order.shippingStatus || order.shippingStatus === 'Pending' || order.shippingStatus === 'Pending COD Confirmation' || order.shippingStatus === 'Awaiting Payment') {
      order.shippingStatus = 'Confirmed';
    }
  } else if (targetStatus === 'Shipped') {
    if (!order.shippingStatus || ['Pending', 'Confirmed', 'Packed', 'Local Delivery Scheduled'].includes(order.shippingStatus)) {
      order.shippingStatus = 'In Transit';
    }
  } else if (targetStatus === 'Delivered') {
    order.shippingStatus = 'Delivered';
    order.isDelivered = true;
    order.deliveredAt = order.deliveredAt || now;
    if (order.paymentMethod === 'COD' && !order.isPaid) {
      order.isPaid = true;
      order.paidAt = order.paidAt || now;
      order.paymentStatus = 'paid';
    }
  } else if (targetStatus === 'Cancelled') {
    order.shippingStatus = 'Cancelled';
    if (!order.cancellation || typeof order.cancellation !== 'object') {
      order.cancellation = {};
    }
    order.cancellation.cancelledAt = order.cancellation.cancelledAt || now;
    order.cancellation.cancelledBy = 'admin';
    order.cancellation.reason = cleanNote || order.cancellation.reason || 'Cancelled by Admin';
  } else if (targetStatus === 'RTO') {
    order.shippingStatus = 'Cancelled / RTO';
  }

  order.orderStatus = targetStatus;
  order.expectedDeliveryText = computeExpectedDeliveryText(order, now);

  appendStatusHistory(order, {
    status: targetStatus,
    label: getStatusLabel(targetStatus),
    note: cleanNote,
    updatedBy: 'admin',
    timestamp: now
  });

  order = await order.save();

  if (targetStatus === 'Delivered') {
    try {
      await processReferralFirstOrderDeliveredReward(order);
    } catch (refErr) {
      console.warn('[ReferralDeliveredAdmin] Non-blocking referral reward error:', refErr.message);
    }
  }

  let stockRestored = false;
  let walletRefunded = false;
  let walletRefundAmount = 0;

  if (targetStatus === 'Cancelled') {
    const shouldRestoreStock = options.restoreStock !== undefined
      ? Boolean(options.restoreStock)
      : settings.autoRestoreStockOnCancel;
    const shouldRefundWallet = options.refundWallet !== undefined
      ? Boolean(options.refundWallet)
      : settings.autoRefundWalletOnCancel;

    if (shouldRestoreStock) {
      const sRes = await restoreOrderStockIdempotent(order);
      stockRestored = Boolean(sRes.restored);
    }
    if (shouldRefundWallet) {
      const shortId = String(order._id).slice(-8).toUpperCase();
      const wRes = await refundOrderWalletIdempotent(order, `Refund: Cancelled Order #${shortId}`);
      walletRefunded = Boolean(wRes.refunded);
      walletRefundAmount = Number(wRes.amount || 0);
    }
    responseCache.invalidateProductCaches();
  } else if (targetStatus === 'RTO') {
    responseCache.invalidateProductCaches();
  }

  const latest = (await Order.findById(order._id)
    .populate('user', 'name email phone')
    .populate('orderItems.product', 'name sku images price discountPrice')
    .lean()) || order;

  if (req) {
    await logAdminAction(req, {
      action: 'status_update',
      module: 'orders',
      targetKey: String(order._id),
      summary: `Updated order #${String(order._id).slice(-8).toUpperCase()} to ${targetStatus}${cleanNote ? ` (${cleanNote})` : ''}`
    });
  }

  return { order: latest, stockRestored, walletRefunded, walletRefundAmount };
}

// @desc    Update order status (admin)
// @route   PUT /api/admin/orders/:id
// @access  Private/Admin
exports.updateOrderStatus = async (req, res, next) => {
    try {
        const { orderStatus, note, verifyOtp, restoreStock, refundWallet } = req.body || {};
        const order = await Order.findById(req.params.id);

        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        const targetStatus = String(orderStatus || '').trim();
        if (!VALID_ADMIN_QUICK_STATUSES.has(targetStatus)) {
            return res.status(400).json({ success: false, message: 'Invalid order status' });
        }

        const result = await applyAdminOrderStatusTransition(
          order,
          targetStatus,
          { note, verifyOtp, restoreStock, refundWallet },
          req
        );

        res.status(200).json({
          success: true,
          message: 'Order status updated',
          stockRestored: result.stockRestored,
          walletRefunded: result.walletRefunded,
          walletRefundAmount: result.walletRefundAmount,
          order: result.order
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Update order tracking (admin)
// @route   PUT /api/admin/orders/:id/track
// @access  Private/Admin
exports.updateOrderTracking = async (req, res, next) => {
    try {
        const { trackingNumber, trackingProvider } = req.body;
        let order = await Order.findById(req.params.id);

        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        order.trackingNumber = trackingNumber;
        order.trackingProvider = trackingProvider;
        order.awbCode = trackingNumber;
        order.courierName = trackingProvider;
        order.shippingStatus = 'In Transit';
        order.orderStatus = 'Shipped'; // Automatically update status to shipped
        if (!order.trackingUrl && trackingNumber) {
          order.trackingUrl = `https://shiprocket.co/tracking/${encodeURIComponent(trackingNumber)}`;
        }
        order.expectedDeliveryText = order.expectedDeliveryText || computeExpectedDeliveryText(order);
        order.trackingHistory.push({
            status: 'In Transit',
            activity: `Manual tracking updated (${trackingProvider}: ${trackingNumber})`,
            location: '',
            timestamp: new Date()
        });
        appendStatusHistory(order, {
            status: 'Shipped',
            label: 'Shipped',
            note: `Dispatched via ${trackingProvider} (AWB: ${trackingNumber})`,
            updatedBy: 'admin'
        });

        order = await order.save();

        res.status(200).json({ success: true, message: 'Tracking information added', order });
    } catch (error) {
        next(error);
    }
};

// ============================================================================
// Order Automation & Pro Max Controls (Admin)
// ============================================================================

// @desc    Get persistent Order Automation settings
// @route   GET /api/admin/orders/settings
// @access  Private/Admin
exports.getOrderAutomationSettingsAdmin = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const settings = await getOrderAutomationSettings();
    res.status(200).json({ success: true, settings });
  } catch (error) {
    next(error);
  }
};

// @desc    Update persistent Order Automation settings
// @route   PUT /api/admin/orders/settings
// @access  Private/Admin
exports.updateOrderAutomationSettingsAdmin = async (req, res, next) => {
  try {
    const settings = await updateOrderAutomationSettings(req.body || {});
    await logAdminAction(req, {
      action: 'update',
      module: 'order_settings',
      targetKey: 'default',
      summary: `Updated order rules (cancel=${settings.allowCustomerCancel}, returns=${settings.allowReturnRequests}/${settings.returnWindowDays}d, restoreStock=${settings.autoRestoreStockOnCancel}, refundWallet=${settings.autoRefundWalletOnCancel}, localOtp=${settings.enableLocalDeliveryOtp})`
    });
    res.status(200).json({
      success: true,
      message: 'Order automation rules saved',
      settings
    });
  } catch (error) {
    next(error);
  }
};

// @desc    1-Click order status transition with OTP / stock / wallet automation
// @route   PATCH /api/admin/orders/:orderId/quick-status
// @access  Private/Admin
exports.quickUpdateOrderStatus = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const body = req.body || {};
    const targetStatus = String(body.status || body.orderStatus || '').trim();
    if (!VALID_ADMIN_QUICK_STATUSES.has(targetStatus)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid target order status'
      });
    }

    const result = await applyAdminOrderStatusTransition(
      order,
      targetStatus,
      {
        note: body.note,
        verifyOtp: body.verifyOtp,
        otp: body.otp,
        restoreStock: body.restoreStock,
        refundWallet: body.refundWallet
      },
      req
    );

    res.status(200).json({
      success: true,
      message: `Order updated to ${targetStatus}`,
      stockRestored: result.stockRestored,
      walletRefunded: result.walletRefunded,
      walletRefundAmount: result.walletRefundAmount,
      order: result.order
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Assign Local Delivery Rider & OTP (+ optional Out for Delivery transition)
// @route   PATCH /api/admin/orders/:orderId/assign-rider
// @access  Private/Admin
exports.assignOrderRider = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const body = req.body || {};
    const riderName = String(body.riderName || '').trim().slice(0, 100);
    const riderPhoneRaw = String(body.riderPhone || '').trim();
    const riderPhoneDigits = riderPhoneRaw.replace(/\D/g, '');
    if (!riderName) {
      return res.status(400).json({ success: false, message: 'Rider name is required' });
    }
    if (riderPhoneRaw && (riderPhoneDigits.length < 7 || riderPhoneDigits.length > 15)) {
      return res.status(400).json({ success: false, message: 'Please provide a valid rider phone number' });
    }

    const settings = await getOrderAutomationSettings();
    if (!order.localDelivery || typeof order.localDelivery !== 'object') {
      order.localDelivery = {};
    }
    order.localDelivery.riderName = riderName;
    order.localDelivery.riderPhone = riderPhoneRaw;

    if (body.regenerateOtp === true) {
      order.localDelivery.deliveryOtp = generateLocalDeliveryOtp();
      order.localDelivery.otpVerified = false;
    } else if (body.deliveryOtp !== undefined && String(body.deliveryOtp).trim() !== '') {
      const cleanOtp = String(body.deliveryOtp).trim();
      if (!/^\d{4}$/.test(cleanOtp)) {
        return res.status(400).json({ success: false, message: 'Delivery OTP must be a 4-digit number' });
      }
      order.localDelivery.deliveryOtp = cleanOtp;
    } else if (!order.localDelivery.deliveryOtp && settings.enableLocalDeliveryOtp !== false) {
      order.localDelivery.deliveryOtp = generateLocalDeliveryOtp();
    }

    const shouldMarkOut = Boolean(body.markOutForDelivery);
    if (shouldMarkOut && order.orderStatus !== 'Delivered' && order.orderStatus !== 'Cancelled') {
      order.orderStatus = 'Out for Delivery';
      order.shippingStatus = 'Out for Delivery';
      order.expectedDeliveryText = computeExpectedDeliveryText(order);
      appendStatusHistory(order, {
        status: 'Out for Delivery',
        label: 'Out for Delivery',
        note: `Out for delivery with ${riderName}${riderPhoneRaw ? ` (${riderPhoneRaw})` : ''}.`,
        updatedBy: 'admin'
      });
    } else {
      appendStatusHistory(order, {
        status: order.orderStatus || 'Local Delivery Scheduled',
        label: 'Rider Assigned',
        note: `Rider assigned: ${riderName}${riderPhoneRaw ? ` (${riderPhoneRaw})` : ''}.`,
        updatedBy: 'admin'
      });
    }

    await order.save();
    const updatedOrder = (await Order.findById(order._id)
      .populate('user', 'name email phone')
      .populate('orderItems.product', 'name sku images price discountPrice')
      .lean()) || order;

    await logAdminAction(req, {
      action: 'assign_rider',
      module: 'orders',
      targetKey: String(order._id),
      summary: `Assigned rider ${riderName} to #${String(order._id).slice(-8).toUpperCase()}${shouldMarkOut ? ' (Out for Delivery)' : ''}`
    });

    res.status(200).json({
      success: true,
      message: shouldMarkOut ? 'Rider assigned & marked Out for Delivery' : 'Rider & OTP updated',
      order: updatedOrder
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Resolve customer return / replacement request (approve, reject, refund_to_wallet)
// @route   PATCH /api/admin/orders/:orderId/return-action
// @access  Private/Admin
exports.handleOrderReturnAction = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const body = req.body || {};
    const action = String(body.action || '').trim().toLowerCase();
    const cleanNote = String(body.adminNote || '').trim().slice(0, 500);

    if (!['approve', 'reject', 'refund_to_wallet'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'action must be approve, reject, or refund_to_wallet'
      });
    }

    const currentStatus = order.returnRequest?.status || 'None';
    if (currentStatus === 'None') {
      return res.status(400).json({
        success: false,
        message: 'No active return request exists on this order.'
      });
    }

    if (action === 'refund_to_wallet') {
      const result = await refundReturnToWalletIdempotent(order, body.refundedAmount, cleanNote);
      const updatedOrder = (await Order.findById(order._id)
        .populate('user', 'name email phone')
        .populate('orderItems.product', 'name sku images price discountPrice')
        .lean()) || result.order;

      await logAdminAction(req, {
        action: 'return_refund_wallet',
        module: 'orders',
        targetKey: String(order._id),
        summary: `Refunded ₹${result.refundedAmount.toFixed(2)} to wallet for Return #${String(order._id).slice(-8).toUpperCase()}`
      });

      return res.status(200).json({
        success: true,
        message: `₹${result.refundedAmount.toFixed(2)} refunded to customer wallet`,
        refundedAmount: result.refundedAmount,
        walletBalance: result.walletBalance,
        order: updatedOrder
      });
    }

    if (currentStatus === 'Refunded') {
      return res.status(400).json({
        success: false,
        message: 'This return has already been refunded to wallet.'
      });
    }

    const now = new Date();
    if (action === 'approve') {
      order.returnRequest.status = 'Approved';
      order.returnRequest.resolvedAt = now;
      if (cleanNote) order.returnRequest.adminNote = cleanNote;
      appendStatusHistory(order, {
        status: 'Return Approved',
        label: `${order.returnRequest.type || 'Return'} Approved`,
        note: cleanNote || 'Your request has been approved by ZionBazaar support.',
        updatedBy: 'admin',
        timestamp: now
      });
    } else if (action === 'reject') {
      order.returnRequest.status = 'Rejected';
      order.returnRequest.resolvedAt = now;
      if (cleanNote) order.returnRequest.adminNote = cleanNote;
      appendStatusHistory(order, {
        status: 'Return Rejected',
        label: `${order.returnRequest.type || 'Return'} Declined`,
        note: cleanNote || 'Your return request could not be approved.',
        updatedBy: 'admin',
        timestamp: now
      });
    }

    await order.save();
    const updatedOrder = (await Order.findById(order._id)
      .populate('user', 'name email phone')
      .populate('orderItems.product', 'name sku images price discountPrice')
      .lean()) || order;

    await logAdminAction(req, {
      action: `return_${action}`,
      module: 'orders',
      targetKey: String(order._id),
      summary: `${action === 'approve' ? 'Approved' : 'Rejected'} return request for #${String(order._id).slice(-8).toUpperCase()}`
    });

    res.status(200).json({
      success: true,
      message: action === 'approve' ? 'Return request approved' : 'Return request rejected',
      order: updatedOrder
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Save admin-only private note on an order (never sent to customers)
// @route   PATCH /api/admin/orders/:orderId/private-note
// @access  Private/Admin
exports.updateOrderPrivateNote = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const cleanNote = String(req.body?.note ?? req.body?.adminPrivateNote ?? '')
      .trim()
      .slice(0, 1000);
    order.adminPrivateNote = cleanNote;
    await order.save();

    await logAdminAction(req, {
      action: 'private_note',
      module: 'orders',
      targetKey: String(order._id),
      summary: `Updated private admin note on #${String(order._id).slice(-8).toUpperCase()}`
    });

    res.status(200).json({
      success: true,
      message: 'Private admin note saved',
      order
    });
  } catch (error) {
    next(error);
  }
};
