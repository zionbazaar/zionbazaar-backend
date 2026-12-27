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
const { backfillUserPhoneIfMissing } = require('../utils/phone');
const { saveFirstOrderAddressIfEmpty } = require('../utils/address');
const {
  prepareWalletRedemption,
  deductWalletBalanceAtomically,
  rollbackWalletDeduction
} = require('../utils/referralService');

exports.createOrder = async (req, res, next) => {
  try {
    const {
      shippingAddress,
      paymentMethod = 'COD',
      orderItems,
      paymentInfo,
      deliveryMode = 'standard',
      selectedDeliveryOptionId = '',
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

    const addressErr = validateShippingAddress(shippingAddress, deliveryPincode);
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
        deliveryMode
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
        order: finalOrder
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
    res.set('Cache-Control', 'private, no-store');
    const orders = await Order.find({ user: req.user.id })
      .sort({ createdAt: -1 })
      .populate('orderItems.product', 'name images')
      .lean();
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

    res.json({ success: true, order });
  } catch (error) {
    next(error);
  }
};
