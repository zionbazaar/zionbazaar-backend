const Razorpay = require('razorpay');
const crypto = require('crypto');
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

// @desc    Create verified Razorpay Order (+ pending DB Order)
// @route   POST /api/payment/checkout
// @access  Private
exports.checkout = async (req, res, next) => {
  try {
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
      taxPrice: 0,
      totalPrice,
      deliveryMode: selectedOption.mode,
      courierId: selectedOption.courierId,
      courierName: selectedOption.courierName || '',
      estimatedDelivery: selectedOption.estimatedDelivery || '',
      deliveryPincode: pincode,
      deliveryLat: Number.isFinite(Number(deliveryLat)) ? Number(deliveryLat) : undefined,
      deliveryLng: Number.isFinite(Number(deliveryLng)) ? Number(deliveryLng) : undefined,
      shippingStatus: 'Awaiting Payment',
      isPaid: false,
      orderNotes
    });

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
    await finalizeInventoryAndCart(claimedOrder.orderItems, claimedOrder.user);
    const syncedOrder = (await dispatchOrderToShiprocket(claimedOrder._id)) || claimedOrder;

    const orderUser = await User.findById(claimedOrder.user);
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
