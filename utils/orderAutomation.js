const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const SiteConfig = require('../models/SiteConfig');
const OrderAutomationSettings = require('../models/OrderAutomationSettings');
const { DEFAULT_ORDER_AUTOMATION_SETTINGS } = require('../models/OrderAutomationSettings');
const responseCache = require('./responseCache');

const PRE_DISPATCH_ORDER_STATUSES = new Set([
  'Processing',
  'Pending',
  'Pending COD Confirmation',
  'Confirmed',
  'Packed',
  'Local Delivery Scheduled'
]);

const POST_DISPATCH_OR_TERMINAL_STATUSES = new Set([
  'Shipped',
  'Out for Delivery',
  'Delivered',
  'Cancelled',
  'RTO'
]);

const VALID_ADMIN_QUICK_STATUSES = new Set([
  'Processing',
  'Confirmed',
  'Packed',
  'Out for Delivery',
  'Shipped',
  'Delivered',
  'Cancelled',
  'RTO'
]);

const STATUS_LABELS = Object.freeze({
  Processing: 'Order Placed',
  Pending: 'Order Placed',
  'Order Placed': 'Order Placed',
  'Pending COD Confirmation': 'Order Placed',
  'Local Delivery Scheduled': 'Local Delivery Scheduled',
  Confirmed: 'Order Confirmed',
  Packed: 'Order Packed',
  Shipped: 'Shipped',
  'Picked Up': 'Picked Up by Courier',
  'In Transit': 'In Transit',
  'Out for Delivery': 'Out for Delivery',
  Delivered: 'Delivered',
  Cancelled: 'Order Cancelled',
  RTO: 'Returned to Origin (RTO)',
  'Return Requested': 'Return Requested',
  'Replacement Requested': 'Replacement Requested',
  'Return Approved': 'Return Approved',
  'Return Rejected': 'Return Rejected',
  'Return Refunded': 'Return Refunded to Wallet'
});

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseBooleanInput(raw, fallback) {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === '1' || raw === 1) return true;
  if (raw === 'false' || raw === '0' || raw === 0) return false;
  return fallback;
}

function normalizeWhatsAppNumber(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits.slice(0, 15);
}

function isLocalDeliveryOrder(order) {
  if (!order || typeof order !== 'object') return false;
  return (
    order.deliveryType === 'local_self' ||
    order.shippingMode === 'local_self' ||
    order.deliveryMode === 'local'
  );
}

function formatIstShortDate(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata'
  });
}

function computeExpectedDeliveryText(orderLike = {}, referenceDate = new Date()) {
  if (!orderLike || typeof orderLike !== 'object') return '';
  if (orderLike.orderStatus === 'Delivered' || orderLike.isDelivered === true) {
    const deliveredDate = formatIstShortDate(orderLike.deliveredAt || orderLike.updatedAt || referenceDate);
    return deliveredDate ? `Delivered on ${deliveredDate}` : 'Delivered';
  }
  if (orderLike.orderStatus === 'Cancelled' || orderLike.orderStatus === 'RTO') {
    return orderLike.orderStatus === 'RTO' ? 'Returned to Origin' : 'Order Cancelled';
  }
  if (isLocalDeliveryOrder(orderLike)) {
    return 'Arriving Today (2–4 hrs)';
  }
  if (orderLike.deliveryType === 'shiprocket_quick' || orderLike.deliveryMode === 'quick') {
    return 'Arriving Today (Same-Day)';
  }

  const baseTime = orderLike.createdAt ? new Date(orderLike.createdAt) : new Date(referenceDate);
  const validBase = Number.isNaN(baseTime.getTime()) ? new Date() : baseTime;
  const estRaw = String(orderLike.estimatedDelivery || '').trim();

  // Check if estimatedDelivery contains an explicit parseable date (e.g. "2027-01-02" or "02 Jan 2027")
  const isoMatch = estRaw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoMatch) {
    const parsed = new Date(isoMatch[1]);
    if (!Number.isNaN(parsed.getTime())) {
      return `Expected by ${formatIstShortDate(parsed)}`;
    }
  }
  const dmyMatch = estRaw.match(/\b(\d{1,2}\s+[A-Za-z]{3,9}(?:\s+\d{4})?)\b/);
  if (dmyMatch) {
    const candidate = /\d{4}/.test(dmyMatch[1])
      ? dmyMatch[1]
      : `${dmyMatch[1]} ${validBase.getUTCFullYear()}`;
    const parsed = new Date(candidate);
    if (!Number.isNaN(parsed.getTime())) {
      return `Expected by ${formatIstShortDate(parsed)}`;
    }
  }

  // Otherwise look for day ranges like "3-5 Days" or "2–6 Days"
  let targetDays = orderLike.deliveryType === 'shiprocket_air' ? 3 : 5;
  const rangeMatch = estRaw.match(/(\d{1,2})\s*[-–to]+\s*(\d{1,2})\s*days?/i);
  if (rangeMatch) {
    targetDays = Math.min(21, Math.max(1, Number(rangeMatch[2])));
  } else {
    const singleDayMatch = estRaw.match(/(\d{1,2})\s*days?/i);
    if (singleDayMatch) {
      targetDays = Math.min(21, Math.max(1, Number(singleDayMatch[1])));
    }
  }

  const etaDate = new Date(validBase.getTime() + targetDays * 24 * 60 * 60 * 1000);
  return `Expected by ${formatIstShortDate(etaDate)}`;
}

function generateLocalDeliveryOtp() {
  return String(crypto.randomInt(1000, 10000));
}

function getStatusLabel(status, fallback = '') {
  const key = String(status || '').trim();
  return STATUS_LABELS[key] || fallback || key || 'Order Update';
}

function appendStatusHistory(
  order,
  { status, label, note = '', updatedBy = 'system', timestamp = new Date() } = {}
) {
  if (!order || !status) return;
  if (!Array.isArray(order.statusHistory)) {
    order.statusHistory = [];
  }
  const cleanStatus = String(status).trim();
  const cleanLabel = String(label || getStatusLabel(cleanStatus)).trim();
  const cleanNote = String(note || '').trim();
  const validBy = ['system', 'customer', 'admin', 'shiprocket'].includes(updatedBy)
    ? updatedBy
    : 'system';
  const ts = timestamp instanceof Date ? timestamp : new Date(timestamp || Date.now());
  const validTs = Number.isNaN(ts.getTime()) ? new Date() : ts;

  const last = order.statusHistory[order.statusHistory.length - 1];
  if (
    last &&
    last.status === cleanStatus &&
    String(last.note || '') === cleanNote
  ) {
    return;
  }

  order.statusHistory.push({
    status: cleanStatus,
    label: cleanLabel,
    note: cleanNote,
    timestamp: validTs,
    updatedBy: validBy
  });
}

function formatOrderAutomationSettings(doc, fallbackWhatsapp = '') {
  const src = doc && typeof doc === 'object' ? doc : {};
  const parsedWindow = Number(src.returnWindowDays);
  const returnWindowDays = Number.isFinite(parsedWindow)
    ? Math.min(30, Math.max(0, Math.round(parsedWindow)))
    : DEFAULT_ORDER_AUTOMATION_SETTINGS.returnWindowDays;

  const rawWa = src.supportWhatsAppNumber !== undefined
    ? String(src.supportWhatsAppNumber || '').trim()
    : '';
  const resolvedWa = normalizeWhatsAppNumber(
    rawWa || fallbackWhatsapp || DEFAULT_ORDER_AUTOMATION_SETTINGS.supportWhatsAppNumber
  ) || DEFAULT_ORDER_AUTOMATION_SETTINGS.supportWhatsAppNumber;

  return {
    allowCustomerCancel:
      src.allowCustomerCancel !== undefined ? Boolean(src.allowCustomerCancel) : true,
    allowReturnRequests:
      src.allowReturnRequests !== undefined ? Boolean(src.allowReturnRequests) : true,
    returnWindowDays,
    autoRestoreStockOnCancel:
      src.autoRestoreStockOnCancel !== undefined ? Boolean(src.autoRestoreStockOnCancel) : true,
    autoRefundWalletOnCancel:
      src.autoRefundWalletOnCancel !== undefined ? Boolean(src.autoRefundWalletOnCancel) : true,
    enableLocalDeliveryOtp:
      src.enableLocalDeliveryOtp !== undefined ? Boolean(src.enableLocalDeliveryOtp) : true,
    supportWhatsAppNumber: resolvedWa
  };
}

async function resolveDefaultStoreWhatsAppNumber() {
  try {
    if (
      process.env.ZB_SKIP_DB_CONNECT === '1' &&
      mongoose.connection.readyState !== 1 &&
      SiteConfig.findOne === mongoose.Model.findOne
    ) {
      return DEFAULT_ORDER_AUTOMATION_SETTINGS.supportWhatsAppNumber;
    }
    const siteCfg = await SiteConfig.findOne({ key: 'default' })
      .select('storeIdentity.whatsappNumber')
      .lean();
    const wa = normalizeWhatsAppNumber(siteCfg?.storeIdentity?.whatsappNumber);
    return wa || DEFAULT_ORDER_AUTOMATION_SETTINGS.supportWhatsAppNumber;
  } catch (_) {
    return DEFAULT_ORDER_AUTOMATION_SETTINGS.supportWhatsAppNumber;
  }
}

async function getOrderAutomationSettings() {
  if (
    process.env.ZB_SKIP_DB_CONNECT === '1' &&
    mongoose.connection.readyState !== 1 &&
    OrderAutomationSettings.findOne === mongoose.Model.findOne
  ) {
    return formatOrderAutomationSettings(DEFAULT_ORDER_AUTOMATION_SETTINGS);
  }
  let doc = await OrderAutomationSettings.findOne({ key: 'default' }).lean();
  if (!doc) {
    const defaultWa = await resolveDefaultStoreWhatsAppNumber();
    try {
      doc = await OrderAutomationSettings.findOneAndUpdate(
        { key: 'default' },
        {
          $setOnInsert: {
            ...DEFAULT_ORDER_AUTOMATION_SETTINGS,
            supportWhatsAppNumber: defaultWa
          }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean();
    } catch (err) {
      if (err && err.code === 11000) {
        doc = await OrderAutomationSettings.findOne({ key: 'default' }).lean();
      } else {
        throw err;
      }
    }
    return formatOrderAutomationSettings(doc, defaultWa);
  }
  return formatOrderAutomationSettings(doc);
}

async function updateOrderAutomationSettings(updates = {}) {
  const current = await getOrderAutomationSettings();
  let returnWindowDays = current.returnWindowDays;
  if (updates.returnWindowDays !== undefined) {
    const parsed = Number(updates.returnWindowDays);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 30) {
      throw createHttpError(400, 'returnWindowDays must be a number between 0 and 30.');
    }
    returnWindowDays = Math.round(parsed);
  }

  let supportWhatsAppNumber = current.supportWhatsAppNumber;
  if (updates.supportWhatsAppNumber !== undefined) {
    const cleanedWa = normalizeWhatsAppNumber(updates.supportWhatsAppNumber);
    if (!cleanedWa || cleanedWa.length < 10) {
      throw createHttpError(400, 'Please enter a valid WhatsApp number (10–15 digits).');
    }
    supportWhatsAppNumber = cleanedWa;
  }

  const nextPayload = {
    key: 'default',
    allowCustomerCancel: parseBooleanInput(updates.allowCustomerCancel, current.allowCustomerCancel),
    allowReturnRequests: parseBooleanInput(updates.allowReturnRequests, current.allowReturnRequests),
    returnWindowDays,
    autoRestoreStockOnCancel: parseBooleanInput(
      updates.autoRestoreStockOnCancel,
      current.autoRestoreStockOnCancel
    ),
    autoRefundWalletOnCancel: parseBooleanInput(
      updates.autoRefundWalletOnCancel,
      current.autoRefundWalletOnCancel
    ),
    enableLocalDeliveryOtp: parseBooleanInput(
      updates.enableLocalDeliveryOtp,
      current.enableLocalDeliveryOtp
    ),
    supportWhatsAppNumber
  };

  const updated = await OrderAutomationSettings.findOneAndUpdate(
    { key: 'default' },
    { $set: nextPayload },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  ).lean();

  return formatOrderAutomationSettings(updated);
}

function getPublicPolicyPayload(settings) {
  return {
    allowCustomerCancel: Boolean(settings.allowCustomerCancel),
    allowReturnRequests: Boolean(settings.allowReturnRequests),
    returnWindowDays: Number(settings.returnWindowDays ?? 7),
    enableLocalDeliveryOtp: Boolean(settings.enableLocalDeliveryOtp),
    supportWhatsAppNumber:
      settings.supportWhatsAppNumber || DEFAULT_ORDER_AUTOMATION_SETTINGS.supportWhatsAppNumber
  };
}

/**
 * Compute initial Pro Max fields for newly created orders (timeline, ETA, Local OTP).
 */
async function buildInitialOrderProMaxFields(orderPayload = {}) {
  const settings = await getOrderAutomationSettings();
  const isLocal = isLocalDeliveryOrder(orderPayload);
  const expectedDeliveryText = computeExpectedDeliveryText(orderPayload, new Date());

  const initialNote =
    orderPayload.codConfirmationStatus === 'pending_confirmation'
      ? 'Order placed with Cash on Delivery. Awaiting confirmation.'
      : isLocal
        ? 'Order placed for fast Local Self-Delivery.'
        : orderPayload.paymentMethod === 'RAZORPAY'
          ? 'Order initiated. Awaiting online payment confirmation.'
          : 'Order placed successfully.';

  const statusHistory = [
    {
      status: 'Order Placed',
      label: 'Order Placed',
      note: initialNote,
      timestamp: new Date(),
      updatedBy: 'system'
    }
  ];

  const fields = {
    expectedDeliveryText,
    statusHistory
  };

  if (isLocal && settings.enableLocalDeliveryOtp !== false) {
    fields.localDelivery = {
      riderName: '',
      riderPhone: '',
      deliveryOtp: generateLocalDeliveryOtp(),
      otpVerified: false
    };
  }

  return fields;
}

/**
 * Ensure local delivery order gets a 4-digit OTP if enabled and missing.
 */
async function ensureLocalDeliveryOtpIfNeeded(order, settingsOverride = null) {
  if (!order || !isLocalDeliveryOrder(order)) return false;
  const settings = settingsOverride || (await getOrderAutomationSettings());
  if (settings.enableLocalDeliveryOtp === false) return false;
  if (!order.localDelivery || typeof order.localDelivery !== 'object') {
    order.localDelivery = {
      riderName: '',
      riderPhone: '',
      deliveryOtp: '',
      otpVerified: false
    };
  }
  if (!order.localDelivery.deliveryOtp) {
    order.localDelivery.deliveryOtp = generateLocalDeliveryOtp();
    order.localDelivery.otpVerified = Boolean(order.localDelivery.otpVerified);
    return true;
  }
  return false;
}

function isOrderCancellableByCustomer(order) {
  if (!order || typeof order !== 'object') return false;
  if (order.isDelivered === true) return false;
  const os = String(order.orderStatus || '').trim();
  if (POST_DISPATCH_OR_TERMINAL_STATUSES.has(os)) return false;
  if (os && !PRE_DISPATCH_ORDER_STATUSES.has(os)) return false;

  const ss = String(order.shippingStatus || '').trim().toLowerCase();
  if (/\b(shipped|in transit|out for delivery|picked up|delivered|cancelled|canceled|rto)\b/.test(ss)) {
    return false;
  }
  return true;
}

/**
 * Atomically restore order item stocks once (guarded by cancellation.stockRestored).
 */
async function restoreOrderStockIdempotent(order) {
  if (!order || !order._id) return { restored: false, reason: 'missing_order' };

  const payMethod = String(order.paymentMethod || '').trim().toUpperCase();
  const stockWasDeducted = payMethod !== 'RAZORPAY' || order.isPaid === true;
  if (!stockWasDeducted) {
    return { restored: false, reason: 'unpaid_razorpay_stock_not_deducted' };
  }

  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      'cancellation.stockRestored': { $ne: true }
    },
    {
      $set: { 'cancellation.stockRestored': true }
    },
    { new: true }
  );

  if (!claimed) {
    return { restored: false, reason: 'already_restored' };
  }

  const items = Array.isArray(order.orderItems) ? order.orderItems : [];
  try {
    await Promise.all(
      items.map((item) => {
        const productId = item?.product?._id || item?.product;
        const qty = Math.max(0, Math.floor(Number(item?.quantity || 0)));
        if (!productId || qty <= 0) return Promise.resolve();
        return Product.findByIdAndUpdate(productId, {
          $inc: { stock: qty }
        });
      })
    );
    responseCache.invalidateProductCaches();
    return { restored: true };
  } catch (err) {
    await Order.updateOne(
      { _id: order._id },
      { $set: { 'cancellation.stockRestored': false } }
    ).catch(() => {});
    throw err;
  }
}

/**
 * Atomically refund walletDiscount back to customer's walletBalance once
 * (guarded by cancellation.walletRefunded).
 */
async function refundOrderWalletIdempotent(order, reasonText = '') {
  if (!order || !order._id) return { refunded: false, amount: 0, reason: 'missing_order' };

  const refundAmount = Number(Number(order.walletDiscount || 0).toFixed(2));
  if (!(refundAmount > 0)) {
    return { refunded: false, amount: 0, reason: 'no_wallet_discount' };
  }

  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      'cancellation.walletRefunded': { $ne: true }
    },
    {
      $set: { 'cancellation.walletRefunded': true }
    },
    { new: true }
  );

  if (!claimed) {
    return { refunded: false, amount: 0, reason: 'already_refunded' };
  }

  const buyerId = order.user?._id || order.user;
  const shortId = String(order._id).slice(-8).toUpperCase();
  const txReason = String(
    reasonText || `Refund: Cancelled Order #${shortId}`
  ).trim();

  try {
    const updatedUser = await User.findByIdAndUpdate(
      buyerId,
      {
        $inc: { walletBalance: refundAmount },
        $push: {
          walletTransactions: {
            type: 'credit',
            amount: refundAmount,
            reason: txReason,
            status: 'completed',
            relatedOrderId: order._id,
            adminAction: false,
            createdAt: new Date()
          }
        }
      },
      { new: true }
    ).select('_id walletBalance');

    if (!updatedUser) {
      await Order.updateOne(
        { _id: order._id },
        { $set: { 'cancellation.walletRefunded': false } }
      ).catch(() => {});
      return { refunded: false, amount: 0, reason: 'user_not_found' };
    }

    return {
      refunded: true,
      amount: refundAmount,
      walletBalance: Number(updatedUser.walletBalance || 0)
    };
  } catch (err) {
    await Order.updateOne(
      { _id: order._id },
      { $set: { 'cancellation.walletRefunded': false } }
    ).catch(() => {});
    throw err;
  }
}

/**
 * Atomically credit a return refund to the customer's wallet (idempotent against double-refund).
 */
async function refundReturnToWalletIdempotent(order, requestedAmount, adminNote = '') {
  if (!order || !order._id) {
    throw createHttpError(404, 'Order not found');
  }

  const currentRetStatus = order.returnRequest?.status || 'None';
  if (currentRetStatus === 'None') {
    throw createHttpError(400, 'This order does not have an active return request.');
  }
  if (currentRetStatus === 'Rejected') {
    throw createHttpError(400, 'Cannot refund a rejected return request.');
  }
  if (currentRetStatus === 'Refunded') {
    throw createHttpError(400, 'Return refund has already been credited to customer wallet.');
  }

  const defaultRefund =
    Number(order.totalPrice || 0) > 0
      ? Number(order.totalPrice)
      : Number(order.walletDiscount || 0);
  const rawAmt =
    requestedAmount !== undefined && requestedAmount !== null && String(requestedAmount).trim() !== ''
      ? Number(requestedAmount)
      : defaultRefund;

  const maxAllowed = Number(
    (Number(order.totalPrice || 0) + Number(order.walletDiscount || 0)).toFixed(2)
  );
  if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
    throw createHttpError(400, 'Refund amount must be a positive number.');
  }
  if (maxAllowed > 0 && rawAmt > maxAllowed) {
    throw createHttpError(400, `Refund amount cannot exceed order value (₹${maxAllowed.toFixed(2)}).`);
  }

  const refundAmount = Number(rawAmt.toFixed(2));
  const cleanNote = String(adminNote || '').trim().slice(0, 500);
  const shortId = String(order._id).slice(-8).toUpperCase();
  const now = new Date();

  const claimedOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      'returnRequest.status': { $in: ['Requested', 'Approved'] }
    },
    {
      $set: {
        'returnRequest.status': 'Refunded',
        'returnRequest.refundedAmount': refundAmount,
        'returnRequest.resolvedAt': now,
        ...(cleanNote ? { 'returnRequest.adminNote': cleanNote } : {})
      }
    },
    { new: true }
  );

  if (!claimedOrder) {
    throw createHttpError(409, 'Return refund was already processed or status changed.');
  }

  const buyerId = claimedOrder.user?._id || claimedOrder.user;
  try {
    const updatedUser = await User.findByIdAndUpdate(
      buyerId,
      {
        $inc: { walletBalance: refundAmount },
        $push: {
          walletTransactions: {
            type: 'credit',
            amount: refundAmount,
            reason: `Order Return Refund #${shortId}`,
            status: 'completed',
            relatedOrderId: claimedOrder._id,
            adminAction: true,
            createdAt: now
          }
        }
      },
      { new: true }
    ).select('_id walletBalance');

    if (!updatedUser) {
      await Order.updateOne(
        { _id: claimedOrder._id },
        {
          $set: {
            'returnRequest.status': currentRetStatus,
            'returnRequest.refundedAmount': 0
          }
        }
      ).catch(() => {});
      throw createHttpError(404, 'Customer account not found for wallet refund.');
    }

    appendStatusHistory(claimedOrder, {
      status: 'Return Refunded',
      label: 'Return Refunded to Wallet',
      note: `₹${refundAmount.toFixed(2)} credited to Cashback Wallet${cleanNote ? ` (${cleanNote})` : ''}`,
      updatedBy: 'admin',
      timestamp: now
    });
    await claimedOrder.save();

    return {
      order: claimedOrder,
      refundedAmount: refundAmount,
      walletBalance: Number(updatedUser.walletBalance || 0)
    };
  } catch (err) {
    if (!err.statusCode) {
      await Order.updateOne(
        { _id: claimedOrder._id },
        {
          $set: {
            'returnRequest.status': currentRetStatus,
            'returnRequest.refundedAmount': 0
          }
        }
      ).catch(() => {});
    }
    throw err;
  }
}

/**
 * Strip admin-only private notes and ensure safe customer display fallbacks.
 */
function sanitizeOrderForCustomer(orderDoc) {
  if (!orderDoc) return orderDoc;
  const plain = typeof orderDoc.toObject === 'function' ? orderDoc.toObject() : { ...orderDoc };
  delete plain.adminPrivateNote;
  if (!plain.expectedDeliveryText) {
    plain.expectedDeliveryText = computeExpectedDeliveryText(plain);
  }
  return plain;
}

module.exports = {
  PRE_DISPATCH_ORDER_STATUSES,
  POST_DISPATCH_OR_TERMINAL_STATUSES,
  VALID_ADMIN_QUICK_STATUSES,
  createHttpError,
  normalizeWhatsAppNumber,
  isLocalDeliveryOrder,
  formatIstShortDate,
  computeExpectedDeliveryText,
  generateLocalDeliveryOtp,
  getStatusLabel,
  appendStatusHistory,
  getOrderAutomationSettings,
  updateOrderAutomationSettings,
  getPublicPolicyPayload,
  buildInitialOrderProMaxFields,
  ensureLocalDeliveryOtpIfNeeded,
  isOrderCancellableByCustomer,
  restoreOrderStockIdempotent,
  refundOrderWalletIdempotent,
  refundReturnToWalletIdempotent,
  sanitizeOrderForCustomer
};
