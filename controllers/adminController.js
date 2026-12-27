const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const { fulfillOrderWithShiprocket } = require('../utils/shiprocket');
const { logAdminAction } = require('../utils/auditLogger');
const responseCache = require('../utils/responseCache');
const { processReferralFirstOrderDeliveredReward } = require('../utils/referralService');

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

// @desc    Get all orders (admin)
// @route   GET /api/admin/orders
// @access  Private/Admin
exports.getOrders = async (req, res, next) => {
    try {
        res.set('Cache-Control', 'private, no-store');
        const orders = await Order.find({})
            .populate('user', 'name email phone')
            .sort({ createdAt: -1 })
            .lean();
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

    order.codConfirmationStatus = 'confirmed';
    order.codConfirmedAt = new Date();
    order.codConfirmedBy = req.user._id || req.user.id;
    if (order.orderStatus === 'Processing') {
      order.orderStatus = 'Confirmed';
    }
    await order.save();

    const result = await fulfillOrderWithShiprocket(order);
    if (result.success && result.order) {
      result.order.shiprocketBooked = true;
      await result.order.save();
    }

    await logAdminAction(req, {
      action: 'confirm_and_ship',
      module: 'orders',
      targetKey: String(order._id),
      summary: result.success
        ? `Confirmed COD & booked Shiprocket (AWB: ${result.order?.awbCode || 'pending'})`
        : `Confirmed COD; Shiprocket sync pending (${result.error})`
    });

    return res.status(result.success ? 200 : 502).json({
      success: result.success,
      message: result.success
        ? 'Order confirmed & booked on Shiprocket successfully!'
        : `Order confirmed, but Shiprocket booking failed: ${result.error}`,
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

// @desc    Update order status (admin)
// @route   PUT /api/admin/orders/:id
// @access  Private/Admin
exports.updateOrderStatus = async (req, res, next) => {
    try {
        const { orderStatus } = req.body;
        let order = await Order.findById(req.params.id);

        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        order.orderStatus = orderStatus;

        if (orderStatus === 'Delivered') {
            order.isDelivered = true;
            order.deliveredAt = Date.now();
        }

        order = await order.save();
        if (orderStatus === 'Delivered') {
            try {
                await processReferralFirstOrderDeliveredReward(order);
            } catch (refErr) {
                console.warn('[ReferralDeliveredAdmin] Non-blocking referral reward error:', refErr.message);
            }
        }
        if (orderStatus === 'Cancelled' || orderStatus === 'RTO') {
            responseCache.invalidateProductCaches();
        }

        res.status(200).json({ success: true, message: 'Order status updated', order });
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
        order.trackingHistory.push({
            status: 'In Transit',
            activity: `Manual tracking updated (${trackingProvider}: ${trackingNumber})`,
            location: '',
            timestamp: new Date()
        });

        order = await order.save();

        res.status(200).json({ success: true, message: 'Tracking information added', order });
    } catch (error) {
        next(error);
    }
};
