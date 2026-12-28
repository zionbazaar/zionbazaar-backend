const mongoose = require('mongoose');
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
const {
  withUserOrderLock,
  findRecentDuplicateOrder,
  validateShippingAddress,
  buildAuthoritativeOrderShippingFields
} = require('../utils/orderConcurrency');
const { backfillUserPhoneIfMissing, validateIndianMobile } = require('../utils/phone');
const { saveFirstOrderAddressIfEmpty } = require('../utils/address');
const {
  prepareWalletRedemption,
  deductWalletBalanceAtomically,
  rollbackWalletDeduction
} = require('../utils/referralService');
const {
  PRE_DISPATCH_ORDER_STATUSES,
  buildInitialOrderProMaxFields,
  getOrderAutomationSettings,
  getPublicPolicyPayload,
  isOrderCancellableByCustomer,
  restoreOrderStockIdempotent,
  refundOrderWalletIdempotent,
  sanitizeOrderForCustomer
} = require('../utils/orderAutomation');

exports.createOrder = async (req, res, next) => {
  try {
    const {
      shippingAddress,
      paymentMethod = 'COD',
      orderItems,
      paymentInfo,
      deliveryMode = 'standard',
      selectedDeliveryOptionId = '',
      selectedCourierId = null,
      deliveryPincode,
      deliveryLat,
      deliveryLng,
      orderNotes,
      idempotencyKey,
      useWalletBalance = false
    } = req.body;

    const normalizedMethod = normalizeCheckoutMethod(paymentMethod);
    await enforceCheckoutPolicy({
      user: req.user,
      paymentMethod: normalizedMethod
    });

    const addressErr = validateShippingAddress(shippingAddress, deliveryPincode, req.body?.phone);
    if (addressErr) {
      return res.status(400).json({ success: false, message: addressErr });
    }

    const pincode = String(deliveryPincode || shippingAddress.zipCode).trim();
    const phoneCheck = validateIndianMobile(shippingAddress.phone ?? req.body?.phone);
    const normalizedPhone = phoneCheck.valid ? phoneCheck.phone : '';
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

      // Enforce checkout rules (minOrderAmount, maxCodAmount)
      const { shippingEngine } = await enforceCheckoutPolicy({
        user: req.user,
        paymentMethod: normalizedMethod,
        itemsPrice
      });

      // 2. Enforce 45-second duplicate order guard before shipping rate lookup & persistence
      const preQuoteDuplicate = await findDuplicateWithinWindow(verifiedItems, itemsPrice);
      if (preQuoteDuplicate) {
        return preQuoteDuplicate;
      }

      // Always re-verify live shipping charge on the backend
      const quote = await computeShippingQuote({
        deliveryPincode: pincode,
        city: shippingAddress.city,
        state: shippingAddress.state,
        country: shippingAddress.country || 'India',
        deliveryLat,
        deliveryLng,
        paymentMethod: normalizedMethod === 'COD' ? 'COD' : 'PREPAID',
        itemsPrice,
        packageSpecs
      });
      const selectedOption = pickVerifiedDeliveryOption(quote, {
        selectedDeliveryOptionId,
        deliveryMode,
        selectedCourierId
      });

      // Re-check guards right before persisting in case of cross-user phone+pincode or multi-instance race
      const postQuoteMatch =
        (await findExistingByIdempotencyKey()) ||
        (await findDuplicateWithinWindow(verifiedItems, itemsPrice));
      if (postQuoteMatch) {
        return postQuoteMatch;
      }

      const shippingFields = buildAuthoritativeOrderShippingFields({
        selectedOption,
        quote,
        normalizedMethod,
        requireAdminCodConfirmation: shippingEngine?.requireAdminCodConfirmation !== false
      });
      const proMaxFields = await buildInitialOrderProMaxFields({
        ...shippingFields,
        paymentMethod: normalizedMethod,
        deliveryPincode: pincode,
        createdAt: new Date()
      });
      const orderPayableBeforeWallet = Number((itemsPrice + shippingFields.shippingFee).toFixed(2));
      const { walletDiscount, finalPayableAmount } = await prepareWalletRedemption({
        userId: req.user.id,
        useWalletBalance: Boolean(useWalletBalance),
        orderPayableAmount: orderPayableBeforeWallet,
        paymentMethod: normalizedMethod
      });
      const totalPrice = finalPayableAmount;
      const newOrderId = new mongoose.Types.ObjectId();

      if (walletDiscount > 0) {
        await deductWalletBalanceAtomically({
          userId: req.user.id,
          walletDiscount,
          orderId: newOrderId
        });
      }

      let order;
      try {
        order = await Order.create({
          _id: newOrderId,
          user: req.user.id,
          orderItems: verifiedItems.map(({ product, name, sku, quantity, price, image }) => ({
            product,
            name,
            sku: sku || '',
            quantity,
            price,
            image
          })),
          shippingAddress: {
            street: String(shippingAddress.street).trim(),
            city: String(shippingAddress.city).trim(),
            state: String(shippingAddress.state).trim(),
            zipCode: pincode,
            country: String(shippingAddress.country || 'India').trim() || 'India',
            phone: normalizedPhone
          },
          paymentMethod: normalizedMethod,
          paymentInfo: normalizedMethod === 'RAZORPAY' ? paymentInfo : undefined,
          itemsPrice,
          taxPrice: 0,
          walletDiscount,
          totalPrice,
          ...shippingFields,
          ...proMaxFields,
          deliveryPincode: pincode,
          deliveryLat:
            deliveryLat !== null && deliveryLat !== undefined && String(deliveryLat).trim() !== '' && Number.isFinite(Number(deliveryLat))
              ? Number(deliveryLat)
              : undefined,
          deliveryLng:
            deliveryLng !== null && deliveryLng !== undefined && String(deliveryLng).trim() !== '' && Number.isFinite(Number(deliveryLng))
              ? Number(deliveryLng)
              : undefined,
          isPaid: false,
          orderNotes,
          idempotencyKey: normalizedIdempotencyKey || undefined
        });

        if (normalizedMethod === 'COD') {
          await finalizeInventoryAndCart(verifiedItems, req.user.id);
        }
      } catch (persistErr) {
        if (walletDiscount > 0) {
          await rollbackWalletDeduction({
            userId: req.user.id,
            walletDiscount,
            orderId: newOrderId
          });
        }
        throw persistErr;
      }

      return { type: 'created', order };
    });

    if (outcome.type === 'existing') {
      return res.status(200).json({
        success: true,
        message: 'Order already placed',
        duplicatePrevented: true,
        order: sanitizeOrderForCustomer(outcome.order)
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
      let finalOrder = createdOrder;
      if (createdOrder.deliveryType === 'local_self' || createdOrder.codConfirmationStatus !== 'pending_confirmation') {
        finalOrder = (await dispatchOrderToShiprocket(createdOrder._id)) || createdOrder;
      }
      await sendOrderConfirmationEmail(finalOrder, req.user);

      return res.status(201).json({
        success: true,
        message:
          finalOrder.codConfirmationStatus === 'pending_confirmation'
            ? 'COD Order placed — awaiting admin confirmation before dispatch'
            : 'Order placed',
        order: sanitizeOrderForCustomer(finalOrder)
      });
    }

    // For RAZORPAY pending orders, cart/stock/Shiprocket run after signature verification
    return res.status(201).json({
      success: true,
      message: 'Pending Razorpay order created',
      order: sanitizeOrderForCustomer(createdOrder)
    });
  } catch (error) {
    next(error);
  }
};

exports.getPublicOrderPolicy = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const settings = await getOrderAutomationSettings();
    return res.status(200).json({
      success: true,
      ...getPublicPolicyPayload(settings)
    });
  } catch (error) {
    next(error);
  }
};

exports.getUserOrders = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const rawOrders = await Order.find({ user: req.user.id })
      .select('-adminPrivateNote')
      .sort({ createdAt: -1 })
      .populate('orderItems.product', 'name images')
      .lean();
    const orders = rawOrders.map(sanitizeOrderForCustomer);
    res.json({ success: true, count: orders.length, orders });
  } catch (error) {
    next(error);
  }
};

exports.getOrder = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const order = await Order.findById(req.params.id)
      .populate('user', 'name email')
      .populate('orderItems.product', 'name images')
      .lean();

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const ownerId = String(order.user?._id || order.user || '');
    if (ownerId !== String(req.user.id) && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    const safeOrder = req.user.role === 'admin' ? order : sanitizeOrderForCustomer(order);
    res.json({ success: true, order: safeOrder });
  } catch (error) {
    next(error);
  }
};

exports.cancelOrder = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const ownerId = String(order.user?._id || order.user || '');
    if (ownerId !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'Not authorized to cancel this order' });
    }

    const settings = await getOrderAutomationSettings();
    if (settings.allowCustomerCancel !== true) {
      return res.status(403).json({
        success: false,
        message: 'Self-service order cancellation is currently disabled. Please contact support.'
      });
    }

    if (!isOrderCancellableByCustomer(order)) {
      const msg =
        order.orderStatus === 'Cancelled'
          ? 'This order is already cancelled.'
          : 'Order cannot be cancelled after it has been shipped or delivered.';
      return res.status(400).json({ success: false, message: msg });
    }

    const cleanReason =
      String(req.body?.reason || 'Cancelled by customer').trim().slice(0, 300) ||
      'Cancelled by customer';
    const now = new Date();

    const cancelledOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        user: req.user.id,
        isDelivered: { $ne: true },
        orderStatus: { $in: Array.from(PRE_DISPATCH_ORDER_STATUSES) }
      },
      {
        $set: {
          orderStatus: 'Cancelled',
          shippingStatus: 'Cancelled',
          expectedDeliveryText: 'Order Cancelled',
          'cancellation.cancelledAt': now,
          'cancellation.cancelledBy': 'customer',
          'cancellation.reason': cleanReason
        },
        $push: {
          statusHistory: {
            status: 'Cancelled',
            label: 'Order Cancelled',
            note: `Cancelled by customer: ${cleanReason}`,
            timestamp: now,
            updatedBy: 'customer'
          }
        }
      },
      { new: true }
    );

    if (!cancelledOrder) {
      return res.status(400).json({
        success: false,
        message: 'Order cannot be cancelled because its shipping stage changed.'
      });
    }

    let stockResult = { restored: false };
    if (settings.autoRestoreStockOnCancel) {
      stockResult = await restoreOrderStockIdempotent(cancelledOrder);
    }

    let walletResult = { refunded: false, amount: 0 };
    const shortId = String(cancelledOrder._id).slice(-8).toUpperCase();
    if (settings.autoRefundWalletOnCancel) {
      walletResult = await refundOrderWalletIdempotent(
        cancelledOrder,
        `Refund: Cancelled Order #${shortId}`
      );
    }

    const latestOrder = await Order.findById(cancelledOrder._id)
      .select('-adminPrivateNote')
      .populate('orderItems.product', 'name images')
      .lean();

    return res.status(200).json({
      success: true,
      message: walletResult.refunded
        ? `Order cancelled & ₹${walletResult.amount.toFixed(2)} refunded to your wallet.`
        : 'Order cancelled successfully.',
      stockRestored: Boolean(stockResult.restored),
      walletRefunded: Boolean(walletResult.refunded),
      walletRefundAmount: Number(walletResult.amount || 0),
      order: sanitizeOrderForCustomer(latestOrder || cancelledOrder)
    });
  } catch (error) {
    next(error);
  }
};

exports.requestOrderReturn = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const ownerId = String(order.user?._id || order.user || '');
    if (ownerId !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'Not authorized for this order' });
    }

    const settings = await getOrderAutomationSettings();
    if (settings.allowReturnRequests !== true) {
      return res.status(403).json({
        success: false,
        message: 'Return and replacement requests are currently disabled.'
      });
    }

    if (order.orderStatus !== 'Delivered' && order.isDelivered !== true) {
      return res.status(400).json({
        success: false,
        message: 'Return requests can only be submitted after the order is delivered.'
      });
    }

    const currentRetStatus = order.returnRequest?.status || 'None';
    if (currentRetStatus !== 'None') {
      return res.status(400).json({
        success: false,
        message: 'A return or replacement request has already been submitted for this order.'
      });
    }

    const windowDays = Number(settings.returnWindowDays ?? 7);
    const anchorDate = order.deliveredAt || order.updatedAt || order.createdAt;
    const elapsedMs = Date.now() - new Date(anchorDate).getTime();
    const maxWindowMs = windowDays * 24 * 60 * 60 * 1000;
    if (windowDays <= 0 || !Number.isFinite(elapsedMs) || elapsedMs > maxWindowMs) {
      return res.status(400).json({
        success: false,
        message:
          windowDays <= 0
            ? 'Returns are currently not available.'
            : `The ${windowDays}-day return window for this order has expired.`
      });
    }

    const rawType = String(req.body?.type || 'Return').trim();
    const type = rawType === 'Replacement' ? 'Replacement' : 'Return';
    const reason = String(req.body?.reason || '').trim().slice(0, 240);
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (!reason) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a reason for your return or replacement request.'
      });
    }

    const now = new Date();
    const updatedOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        user: req.user.id,
        $or: [
          { 'returnRequest.status': 'None' },
          { 'returnRequest.status': { $exists: false } },
          { 'returnRequest.status': null }
        ]
      },
      {
        $set: {
          'returnRequest.status': 'Requested',
          'returnRequest.type': type,
          'returnRequest.reason': reason,
          'returnRequest.note': note,
          'returnRequest.requestedAt': now,
          'returnRequest.resolvedAt': null,
          'returnRequest.adminNote': '',
          'returnRequest.refundedAmount': 0
        },
        $push: {
          statusHistory: {
            status: type === 'Replacement' ? 'Replacement Requested' : 'Return Requested',
            label: `${type} Requested`,
            note: reason + (note ? ` — ${note}` : ''),
            timestamp: now,
            updatedBy: 'customer'
          }
        }
      },
      { new: true }
    )
      .select('-adminPrivateNote')
      .populate('orderItems.product', 'name images')
      .lean();

    if (!updatedOrder) {
      return res.status(400).json({
        success: false,
        message: 'Return request could not be saved because one already exists.'
      });
    }

    return res.status(200).json({
      success: true,
      message: `${type} request submitted successfully.`,
      order: sanitizeOrderForCustomer(updatedOrder)
    });
  } catch (error) {
    next(error);
  }
};
