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
      orderNotes
    } = req.body;

    const addressErr = validateShippingAddress(shippingAddress);
    if (addressErr) {
      return res.status(400).json({ success: false, message: addressErr });
    }

    const normalizedMethod =
      String(paymentMethod || 'COD').toUpperCase() === 'RAZORPAY' ? 'RAZORPAY' : 'COD';
    const pincode = String(deliveryPincode || shippingAddress.zipCode).trim();

    // Always verify product prices, stock, and package specs from database
    const { verifiedItems, itemsPrice, packageSpecs } = await resolveVerifiedItems(
      orderItems,
      req.user.id,
      { checkStock: true }
    );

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

    const shippingCharge = Number(selectedOption.shippingCharge || 0);
    const totalPrice = Number((itemsPrice + shippingCharge).toFixed(2));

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
        street: shippingAddress.street,
        city: shippingAddress.city,
        state: shippingAddress.state,
        zipCode: pincode,
        country: shippingAddress.country || 'India',
        phone: shippingAddress.phone
      },
      paymentMethod: normalizedMethod,
      paymentInfo: normalizedMethod === 'RAZORPAY' ? paymentInfo : undefined,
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
      shippingStatus: normalizedMethod === 'COD' ? 'Sync Pending' : 'Awaiting Payment',
      isPaid: false,
      orderNotes
    });

    if (normalizedMethod === 'COD') {
      await finalizeInventoryAndCart(verifiedItems, req.user.id);
      const syncedOrder = (await dispatchOrderToShiprocket(order._id)) || order;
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
      order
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
