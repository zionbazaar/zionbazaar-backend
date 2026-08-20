const Order = require('../models/Order');
const Cart = require('../models/Cart');
const Product = require('../models/Product');
const sendEmail = require('../utils/sendEmail');

exports.createOrder = async (req, res, next) => {
  try {
    const { shippingAddress, paymentMethod, orderItems, itemsPrice, shippingPrice, taxPrice, totalPrice, paymentInfo } = req.body;
    if (!orderItems || orderItems.length === 0) return res.status(400).json({ success: false, message: 'No order items' });

    const order = await Order.create({
      user: req.user.id,
      orderItems,
      shippingAddress,
      paymentMethod,
      itemsPrice,
      shippingPrice,
      taxPrice,
      totalPrice,
      paymentInfo: paymentMethod === 'RAZORPAY' ? paymentInfo : undefined,
      isPaid: false // isPaid is always false on creation, will be updated by verification
    });

    // Clear cart only after order is successfully created
    await Cart.findOneAndUpdate({ user: req.user.id }, { items: [], totalAmount: 0 });

    // Decrement stock
    for (const item of orderItems) {
      await Product.findByIdAndUpdate(item.product, { $inc: { stock: -item.quantity, sold: item.quantity } });
    }

    // Send Confirmation Email
    try {
      const itemsHtml = orderItems.map(item => `
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #eee;">${item.name}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: center;">${item.quantity}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;">₹${item.price.toFixed(2)}</td>
        </tr>
      `).join('');

      const emailMessage = `
        <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: auto; border: 1px solid #eee; padding: 20px; border-radius: 10px;">
          <h2 style="color: #0047ab; text-align: center;">Order Confirmed!</h2>
          <p>Hi ${req.user.name},</p>
          <p>Thank you for shopping with <strong>ZionBazaar</strong>. Your order has been placed successfully and is being processed.</p>
          
          <div style="background: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0;">
            <p style="margin: 0;"><strong>Order ID:</strong> #${order._id.toString().slice(-8).toUpperCase()}</p>
            <p style="margin: 5px 0 0 0;"><strong>Payment Method:</strong> ${paymentMethod}</p>
          </div>

          <h3>Order Summary</h3>
          <table style="width: 100%; border-collapse: collapse;">
            <thead>
              <th style="text-align: left; padding: 10px; background: #eee;">Item</th>
              <th style="text-align: center; padding: 10px; background: #eee;">Qty</th>
              <th style="text-align: right; padding: 10px; background: #eee;">Price</th>
            </thead>
            <tbody>
              ${itemsHtml}
            </tbody>
          </table>

          <div style="text-align: right; margin-top: 20px;">
            <p><strong>Subtotal:</strong> ₹${itemsPrice.toFixed(2)}</p>
            <p><strong>Shipping:</strong> ${shippingPrice === 0 ? 'FREE' : `₹${shippingPrice.toFixed(2)}`}</p>
            <p style="font-size: 18px; color: #0047ab;"><strong>Total: ₹${totalPrice.toFixed(2)}</strong></p>
            <p style="font-size: 10px; color: #999;">*Inclusive of all taxes</p>
          </div>

          <div style="margin-top: 30px; border-top: 1px solid #eee; padding-top: 20px; font-size: 13px; color: #666;">
            <p><strong>Shipping Address:</strong><br>
            ${shippingAddress.street}, ${shippingAddress.city}, ${shippingAddress.state} - ${shippingAddress.zipCode}</p>
          </div>

          <p style="text-align: center; margin-top: 40px; font-size: 12px; color: #999;">
            © 2026 ZionBazaar. All rights reserved.
          </p>
        </div>
      `;

      await sendEmail({
        email: req.user.email,
        subject: `Order Confirmation - #${order._id.toString().slice(-8).toUpperCase()}`,
        message: emailMessage,
      });
    } catch (emailError) {
      console.error("Email could not be sent:", emailError);
    }

    res.status(201).json({ success: true, message: 'Order placed', order });
  } catch (error) {
    next(error);
  }
};

exports.getUserOrders = async (req, res, next) => {
  try {
    const orders = await Order.find({ user: req.user.id }).sort({ createdAt: -1 }).populate('orderItems.product', 'name images');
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
    if (order.user._id.toString() !== req.user.id && req.user.role !== 'admin')
      return res.status(403).json({ success: false, message: 'Not authorized' });

    res.json({ success: true, order });
  } catch (error) {
    next(error);
  }
};
