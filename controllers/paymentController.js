const Razorpay = require('razorpay');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const User = require('../models/User');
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
const { enforceCheckoutPolicy } = require('../utils/checkoutPolicy');
const { backfillUserPhoneIfMissing } = require('../utils/phone');
const { saveFirstOrderAddressIfEmpty } = require('../utils/address');

// @desc    Create verified Razorpay Order (+ pending DB Order)
// @route   POST /api/payment/checkout
// @access  Private
exports.checkout = async (req, res, next) => {
  try {
    await enforceCheckoutPolicy({ user: req.user, paymentMethod: 'RAZORPAY' });

    const {
      orderItems,
      shippingAddress,
      deliveryMode = 'standard',
      deliveryPincode,
      deliveryLat,
      deliveryLng,
      orderNotes
    } = req.body;

    if (
      !shippingAddress ||
      !shippingAddress.street ||
      !shippingAddress.city ||
      !shippingAddress.state ||
      !(deliveryPincode || shippingAddress.zipCode) ||
      !shippingAddress.phone
    ) {
      return res.status(400).json({
        success: false,
        message: 'Complete shipping address is required before creating payment order'
      });
    }

    const pincode = String(deliveryPincode || shippingAddress.zipCode).trim();
    if (!/^\d{6}$/.test(pincode)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 6-digit pincode'
      });
    }

    // Recompute items price & package specs strictly from database
    const { verifiedItems, itemsPrice, packageSpecs } = await resolveVerifiedItems(
      orderItems,
      req.user.id,
      { checkStock: true }
    );

    await enforceCheckoutPolicy({
      user: req.user,
      paymentMethod: 'RAZORPAY',
      itemsPrice
    });

    // Re-verify live shipping charge on backend so totals cannot be tampered with
    const quote = await computeShippingQuote({
      deliveryPincode: pincode,
      deliveryLat,
      deliveryLng,
      paymentMethod: 'PREPAID',
      itemsPrice,
      packageSpecs
    });
    const selectedOption = pickVerifiedDeliveryOption(quote, deliveryMode);

    const shippingCharge = Number(selectedOption.shippingCharge || 0);
    const totalPrice = Number((itemsPrice + shippingCharge).toFixed(2));
    const amountInPaise = Math.round(totalPrice * 100);

    if (!Number.isFinite(amountInPaise) || amountInPaise < 100) {
      return res.status(400).json({
        success: false,
        message: 'Order amount must be at least ₹1.00 for online payment'
      });
    }

    const instance = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET
    });

    const rzpOrder = await instance.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      notes: {
        userId: String(req.user.id),
        deliveryMode: selectedOption.mode,
        deliveryPincode: pincode
      }
    });

    if (!rzpOrder) {
      return res.status(500).json({
        success: false,
        message: 'Razorpay order creation failed'
      });
    }

    const dbOrder = await Order.create({
      user: req.user.id,
      orderItems: verifiedItems.map(({ product, name, quantity, price, image }) => ({
        product,
        name,
        quantity,
        price,
        image
      })),
      shippingAddress: {
        street: shippingAddress.street,
        city: shippingAddress.city,
        state: shippingAddress.state,
        zipCode: pincode,
        country: shippingAddress.country || 'India',
        phone: shippingAddress.phone
      },
      paymentMethod: 'RAZORPAY',
      paymentInfo: {
        razorpay_order_id: rzpOrder.id
      },
      itemsPrice,
      shippingPrice: shippingCharge,
      shippingCharge,
      codFee: 0,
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
      shippingStatus: 'Awaiting Payment',
      isPaid: false,
      orderNotes
    });

    await backfillUserPhoneIfMissing(req.user?._id || req.user?.id, shippingAddress.phone);
    await saveFirstOrderAddressIfEmpty(
      req.user?._id || req.user?.id,
      dbOrder.shippingAddress,
      req.user?.name
    );

    res.status(200).json({
      success: true,
      order: rzpOrder,
      dbOrderId: dbOrder._id,
      key_id: process.env.RAZORPAY_KEY_ID,
      pricing: {
        itemsPrice,
        shippingCharge,
        totalPrice,
        deliveryMode: selectedOption.mode,
        courierName: selectedOption.courierName,
        estimatedDelivery: selectedOption.estimatedDelivery
      }
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify Razorpay Payment & trigger Shiprocket fulfillment
// @route   POST /api/payment/verification
// @access  Private
exports.paymentVerification = async (req, res, next) => {
  try {
    const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!orderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: 'Missing required payment verification fields'
      });
    }

    const existingOrder = await Order.findById(orderId);
    if (!existingOrder) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (
      existingOrder.user.toString() !== req.user.id &&
      req.user.role !== 'admin'
    ) {
      return res.status(403).json({ success: false, message: 'Not authorized for this order' });
    }

    if (
      existingOrder.paymentInfo?.razorpay_order_id &&
      existingOrder.paymentInfo.razorpay_order_id !== razorpay_order_id
    ) {
      return res.status(400).json({
        success: false,
        message: 'Razorpay order ID mismatch'
      });
    }

    // Verify Razorpay HMAC SHA256 signature
    const body = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(body)
      .digest('hex');

    const sigA = Buffer.from(expectedSignature, 'utf8');
    const sigB = Buffer.from(String(razorpay_signature), 'utf8');
    const isAuthentic = sigA.length === sigB.length && crypto.timingSafeEqual(sigA, sigB);

    if (!isAuthentic) {
      return res.status(400).json({
        success: false,
        message: 'Payment verification failed'
      });
    }

    // Idempotent check if already verified earlier
    if (existingOrder.isPaid) {
      return res.status(200).json({
        success: true,
        message: 'Payment already verified',
        orderId: existingOrder._id,
        paymentId: existingOrder.paymentInfo?.razorpay_payment_id || razorpay_payment_id,
        order: existingOrder
      });
    }

    // Atomically claim transition from isPaid:false -> isPaid:true
    const claimedOrder = await Order.findOneAndUpdate(
      { _id: orderId, isPaid: false },
      {
        $set: {
          'paymentInfo.razorpay_order_id': razorpay_order_id,
          'paymentInfo.razorpay_payment_id': razorpay_payment_id,
          'paymentInfo.razorpay_signature': razorpay_signature,
          'paymentInfo.status': 'captured',
          paymentStatus: 'paid',
          isPaid: true,
          paidAt: new Date(),
          orderStatus: 'Confirmed',
          shippingStatus: 'Sync Pending'
        }
      },
      { new: true }
    );

    if (!claimedOrder) {
      const latest = await Order.findById(orderId);
      return res.status(200).json({
        success: true,
        message: 'Payment already verified',
        orderId: latest._id,
        paymentId: latest.paymentInfo?.razorpay_payment_id || razorpay_payment_id,
        order: latest
      });
    }

    // Finalize inventory & cart, then push order to Shiprocket (fault-tolerant)
    await backfillUserPhoneIfMissing(claimedOrder.user, claimedOrder.shippingAddress?.phone);
    const orderUser = await User.findById(claimedOrder.user);
    await saveFirstOrderAddressIfEmpty(
      claimedOrder.user,
      claimedOrder.shippingAddress,
      orderUser?.name || req.user?.name
    );
    await finalizeInventoryAndCart(claimedOrder.orderItems, claimedOrder.user);
    const syncedOrder = (await dispatchOrderToShiprocket(claimedOrder._id)) || claimedOrder;

    await sendOrderConfirmationEmail(syncedOrder, orderUser || req.user);

    return res.status(200).json({
      success: true,
      message: 'Payment successful',
      orderId: syncedOrder._id,
      paymentId: razorpay_payment_id,
      order: syncedOrder
    });
  } catch (error) {
    next(error);
  }
};

function getWebhookRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  return null;
}

function verifyRazorpayWebhookSignature(rawBody, signatureHeader, webhookSecret) {
  if (!rawBody || !Buffer.isBuffer(rawBody) || !signatureHeader || !webhookSecret) {
    return false;
  }

  const receivedSignature = String(signatureHeader).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(receivedSignature)) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex');

  const sigA = Buffer.from(expectedSignature, 'utf8');
  const sigB = Buffer.from(receivedSignature, 'utf8');
  return sigA.length === sigB.length && crypto.timingSafeEqual(sigA, sigB);
}

function extractWebhookNotes(paymentEntity, orderEntity) {
  const orderNotes =
    orderEntity?.notes && !Array.isArray(orderEntity.notes) && typeof orderEntity.notes === 'object'
      ? orderEntity.notes
      : null;
  const paymentNotes =
    paymentEntity?.notes && !Array.isArray(paymentEntity.notes) && typeof paymentEntity.notes === 'object'
      ? paymentEntity.notes
      : null;
  return { ...(orderNotes || {}), ...(paymentNotes || {}) };
}

async function findOrderForRazorpayWebhook({ razorpayOrderId, notes }) {
  if (razorpayOrderId) {
    const byRzpOrderId = await Order.findOne({
      'paymentInfo.razorpay_order_id': String(razorpayOrderId)
    });
    if (byRzpOrderId) return byRzpOrderId;
  }

  const noteOrderId = notes?.dbOrderId || notes?.orderId || notes?.order_id;
  if (noteOrderId && mongoose.Types.ObjectId.isValid(String(noteOrderId))) {
    const byNoteId = await Order.findOne({
      _id: String(noteOrderId),
      paymentMethod: 'RAZORPAY'
    });
    if (
      byNoteId &&
      (!byNoteId.paymentInfo?.razorpay_order_id ||
        !razorpayOrderId ||
        byNoteId.paymentInfo.razorpay_order_id === String(razorpayOrderId))
    ) {
      return byNoteId;
    }
  }

  return null;
}

function scheduleWebhookFulfillment(claimedOrder) {
  if (!claimedOrder || !claimedOrder._id) return;
  setImmediate(async () => {
    try {
      await backfillUserPhoneIfMissing(claimedOrder.user, claimedOrder.shippingAddress?.phone);
      const orderUser = await User.findById(claimedOrder.user);
      await saveFirstOrderAddressIfEmpty(
        claimedOrder.user,
        claimedOrder.shippingAddress,
        orderUser?.name
      );
      await finalizeInventoryAndCart(claimedOrder.orderItems, claimedOrder.user);
      const syncedOrder = (await dispatchOrderToShiprocket(claimedOrder._id)) || claimedOrder;
      await sendOrderConfirmationEmail(syncedOrder, orderUser);
    } catch (err) {
      console.error(`[Razorpay Webhook Fulfillment Error] Order ${claimedOrder._id}:`, err.message);
    }
  });
}

// @desc    Razorpay Webhook Receiver (HMAC-SHA256 verified, idempotent)
// @route   POST /api/payment/razorpay-webhook
// @access  Webhook Signature Protected (x-razorpay-signature)
exports.razorpayWebhook = async (req, res) => {
  try {
    const webhookSecret = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
      console.error('[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET is not configured');
      return res.status(500).json({
        success: false,
        message: 'Razorpay webhook secret is not configured'
      });
    }

    const rawBody = getWebhookRawBody(req);
    const signatureHeader = req.headers?.['x-razorpay-signature'];

    if (!verifyRazorpayWebhookSignature(rawBody, signatureHeader, webhookSecret)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid webhook signature'
      });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (_) {
      return res.status(400).json({
        success: false,
        message: 'Invalid JSON payload'
      });
    }

    const eventName = String(payload?.event || '').trim();
    const paymentEntity = payload?.payload?.payment?.entity || null;
    const orderEntity = payload?.payload?.order?.entity || null;
    const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id || '';
    const razorpayPaymentId = paymentEntity?.id || '';
    const notes = extractWebhookNotes(paymentEntity, orderEntity);

    if (eventName === 'payment.captured' || eventName === 'order.paid') {
      if (!razorpayOrderId && !notes.dbOrderId && !notes.orderId && !notes.order_id) {
        return res.status(200).json({
          success: true,
          received: true,
          ignored: true,
          message: 'Missing order reference in webhook payload'
        });
      }

      const order = await findOrderForRazorpayWebhook({ razorpayOrderId, notes });
      if (!order) {
        console.warn('[Razorpay Webhook] Matching order not found:', {
          event: eventName,
          razorpayOrderId,
          razorpayPaymentId
        });
        return res.status(200).json({
          success: true,
          received: true,
          matched: false,
          message: 'Matching order not found'
        });
      }

      if (order.isPaid) {
        if (razorpayPaymentId && !order.paymentInfo?.razorpay_payment_id) {
          await Order.findOneAndUpdate(
            {
              _id: order._id,
              isPaid: true,
              $or: [
                { 'paymentInfo.razorpay_payment_id': { $exists: false } },
                { 'paymentInfo.razorpay_payment_id': null },
                { 'paymentInfo.razorpay_payment_id': '' }
              ]
            },
            {
              $set: {
                'paymentInfo.razorpay_payment_id': String(razorpayPaymentId)
              }
            }
          );
        }
        return res.status(200).json({
          success: true,
          received: true,
          duplicate: true,
          orderId: order._id,
          message: 'Order already marked paid'
        });
      }

      const expectedPaise = Math.round(Number(order.totalPrice || 0) * 100);
      const rawPaidAmount =
        eventName === 'order.paid'
          ? (orderEntity?.amount_paid ?? paymentEntity?.amount)
          : paymentEntity?.amount;
      const paidPaise = Number(rawPaidAmount);
      if (
        expectedPaise > 0 &&
        rawPaidAmount !== undefined &&
        rawPaidAmount !== null &&
        Number.isFinite(paidPaise) &&
        paidPaise < expectedPaise
      ) {
        console.warn('[Razorpay Webhook] Paid amount lower than order total:', {
          orderId: order._id,
          expectedPaise,
          paidPaise,
          event: eventName
        });
        return res.status(200).json({
          success: true,
          received: true,
          ignored: true,
          orderId: order._id,
          message: 'Paid amount does not cover order total'
        });
      }

      const targetPaymentStatus = eventName === 'payment.captured' ? 'captured' : 'paid';
      const claimedOrder = await Order.findOneAndUpdate(
        { _id: order._id, isPaid: false },
        {
          $set: {
            ...(razorpayOrderId ? { 'paymentInfo.razorpay_order_id': String(razorpayOrderId) } : {}),
            ...(razorpayPaymentId ? { 'paymentInfo.razorpay_payment_id': String(razorpayPaymentId) } : {}),
            'paymentInfo.status': paymentEntity?.status || targetPaymentStatus,
            'paymentInfo.failureReason': '',
            'paymentInfo.webhookEvent': eventName,
            'paymentInfo.webhookProcessedAt': new Date(),
            paymentStatus: targetPaymentStatus,
            isPaid: true,
            paidAt: new Date(),
            orderStatus: 'Confirmed',
            shippingStatus: 'Sync Pending'
          }
        },
        { new: true }
      );

      if (!claimedOrder) {
        return res.status(200).json({
          success: true,
          received: true,
          duplicate: true,
          orderId: order._id,
          message: 'Order already marked paid'
        });
      }

      scheduleWebhookFulfillment(claimedOrder);

      return res.status(200).json({
        success: true,
        received: true,
        orderId: claimedOrder._id,
        paymentStatus: claimedOrder.paymentStatus
      });
    }

    if (eventName === 'payment.failed') {
      const order = await findOrderForRazorpayWebhook({ razorpayOrderId, notes });
      if (!order) {
        return res.status(200).json({
          success: true,
          received: true,
          matched: false,
          message: 'Matching order not found'
        });
      }

      if (order.isPaid) {
        return res.status(200).json({
          success: true,
          received: true,
          ignored: true,
          orderId: order._id,
          message: 'Order already paid; ignoring payment.failed'
        });
      }

      const failureReason =
        paymentEntity?.error_description ||
        paymentEntity?.error_reason ||
        paymentEntity?.error_code ||
        'Payment failed';

      const updatedOrder = await Order.findOneAndUpdate(
        { _id: order._id, isPaid: false },
        {
          $set: {
            ...(razorpayPaymentId ? { 'paymentInfo.razorpay_payment_id': String(razorpayPaymentId) } : {}),
            'paymentInfo.status': 'failed',
            'paymentInfo.failureReason': String(failureReason).slice(0, 500),
            'paymentInfo.webhookEvent': eventName,
            'paymentInfo.webhookProcessedAt': new Date(),
            paymentStatus: 'failed',
            shippingStatus: 'Payment Failed'
          }
        },
        { new: true }
      );

      if (!updatedOrder) {
        return res.status(200).json({
          success: true,
          received: true,
          ignored: true,
          orderId: order._id,
          message: 'Order already paid; ignoring payment.failed'
        });
      }

      return res.status(200).json({
        success: true,
        received: true,
        orderId: updatedOrder._id,
        paymentStatus: updatedOrder.paymentStatus
      });
    }

    return res.status(200).json({
      success: true,
      received: true,
      ignored: true,
      event: eventName || 'unknown'
    });
  } catch (error) {
    console.error('[Razorpay Webhook Error]:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to process Razorpay webhook'
    });
  }
};
