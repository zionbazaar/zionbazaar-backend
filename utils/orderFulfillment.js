const Cart = require('../models/Cart');
const Product = require('../models/Product');
const Order = require('../models/Order');
const sendEmail = require('./sendEmail');
const { fulfillOrderWithShiprocket } = require('./shiprocket');
const { getCachedComplianceState } = require('./productCompliance');
const { getEffectiveShippingConfig } = require('./shippingConfig');
const responseCache = require('./responseCache');
const {
  appendStatusHistory,
  computeExpectedDeliveryText,
  ensureLocalDeliveryOtpIfNeeded
} = require('./orderAutomation');

/**
 * Decrement product stock, increment sold counts, and clear user's cart.
 */
async function finalizeInventoryAndCart(orderItems, userId) {
  await Promise.all([
    Cart.findOneAndUpdate({ user: userId }, { items: [], totalAmount: 0 }),
    ...orderItems.map((item) => {
      const productId = item.product?._id || item.product;
      return Product.findByIdAndUpdate(productId, {
        $inc: { stock: -item.quantity, sold: item.quantity }
      });
    })
  ]);
  responseCache.invalidateProductCaches();
}

/**
 * Send HTML order confirmation email; swallows email errors so checkout never fails.
 */
async function sendOrderConfirmationEmail(order, user) {
  if (!user?.email) return;

  try {
    const itemsHtml = order.orderItems
      .map(
        (item) => `
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #eee;">${item.name}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: center;">${item.quantity}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;">₹${Number(item.price).toFixed(2)}</td>
        </tr>
      `
      )
      .join('');

    const shippingCharge = Number(order.shippingCharge ?? order.shippingPrice ?? 0);
    const normalizedPayMethod = String(order.paymentMethod || '').trim().toUpperCase();
    const displayPaymentMethod = ['RAZORPAY', 'PREPAID', 'ONLINE'].includes(normalizedPayMethod)
      ? 'Online (UPI / Card)'
      : normalizedPayMethod === 'COD'
        ? 'Cash on Delivery (COD)'
        : (order.paymentMethod || 'Online');
    const deliveryLabel =
      order.deliveryMode === 'quick'
        ? 'Local Fast Delivery (Same-Day)'
        : order.deliveryMode === 'local'
          ? 'Local Delivery (Same-Day)'
          : 'Standard Delivery (All-India)';

    const emailMessage = `
      <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: auto; border: 1px solid #eee; padding: 20px; border-radius: 10px;">
        <h2 style="color: #0047ab; text-align: center;">Order Confirmed!</h2>
        <p>Hi ${user.name || 'Customer'},</p>
        <p>Thank you for shopping with <strong>ZionBazaar</strong>. Your order has been placed successfully and is being processed.</p>

        <div style="background: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0;">
          <p style="margin: 0;"><strong>Order ID:</strong> #${order._id.toString().slice(-8).toUpperCase()}</p>
          <p style="margin: 5px 0 0 0;"><strong>Payment Method:</strong> ${displayPaymentMethod}</p>
          <p style="margin: 5px 0 0 0;"><strong>Delivery Speed:</strong> ${deliveryLabel}</p>
          ${order.estimatedDelivery ? `<p style="margin: 5px 0 0 0;"><strong>Estimated Delivery:</strong> ${order.estimatedDelivery}</p>` : ''}
          ${order.awbCode ? `<p style="margin: 5px 0 0 0;"><strong>AWB Tracking:</strong> ${order.awbCode} (${order.courierName || 'Shiprocket'})</p>` : ''}
        </div>

        <h3>Order Summary</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <thead>
            <tr>
              <th style="text-align: left; padding: 10px; background: #eee;">Item</th>
              <th style="text-align: center; padding: 10px; background: #eee;">Qty</th>
              <th style="text-align: right; padding: 10px; background: #eee;">Price</th>
            </tr>
          </thead>
          <tbody>
            ${itemsHtml}
          </tbody>
        </table>

        <div style="text-align: right; margin-top: 20px;">
          <p><strong>Subtotal:</strong> ₹${Number(order.itemsPrice).toFixed(2)}</p>
          <p><strong>Shipping:</strong> ${shippingCharge === 0 ? 'FREE' : `₹${shippingCharge.toFixed(2)}`}</p>
          ${Number(order.walletDiscount || 0) > 0 ? `<p style="color:#16a34a;"><strong>Cashback Wallet Used:</strong> -₹${Number(order.walletDiscount).toFixed(2)}</p>` : ''}
          <p style="font-size: 18px; color: #0047ab;"><strong>Total: ₹${Number(order.totalPrice).toFixed(2)}</strong></p>
          <p style="font-size: 10px; color: #999;">*Inclusive of all taxes</p>
        </div>

        <div style="margin-top: 30px; border-top: 1px solid #eee; padding-top: 20px; font-size: 13px; color: #666;">
          <p><strong>Shipping Address:</strong><br>
          ${order.shippingAddress?.street || ''}, ${order.shippingAddress?.city || ''}, ${order.shippingAddress?.state || ''} - ${order.shippingAddress?.zipCode || ''}</p>
        </div>

        <p style="text-align: center; margin-top: 40px; font-size: 12px; color: #999;">
          © 2026 ZionBazaar. All rights reserved.
        </p>
      </div>
    `;

    await sendEmail({
      email: user.email,
      subject: `Order Confirmation - #${order._id.toString().slice(-8).toUpperCase()}`,
      message: emailMessage
    });
  } catch (emailError) {
    console.error('Email could not be sent:', emailError.message);
  }
}

/**
 * Push a confirmed order (COD or verified Razorpay) to Shiprocket
 * with user & product fields populated. Never throws.
 */
async function dispatchOrderToShiprocket(orderId) {
  try {
    const populatedOrder = await Order.findById(orderId)
      .populate('user', 'name email phone')
      .populate('orderItems.product');

    if (!populatedOrder) return null;

    if (
      populatedOrder.deliveryType === 'local_self' ||
      populatedOrder.shippingMode === 'local_self' ||
      populatedOrder.deliveryMode === 'local'
    ) {
      populatedOrder.courierName = populatedOrder.courierName || populatedOrder.selectedCourierName || 'Local Self-Delivery';
      populatedOrder.trackingProvider = populatedOrder.courierName;
      populatedOrder.estimatedDelivery =
        populatedOrder.estimatedDelivery || 'Same-Day / 2-4 hrs';
      populatedOrder.expectedDeliveryText =
        populatedOrder.expectedDeliveryText || computeExpectedDeliveryText(populatedOrder);
      populatedOrder.shippingStatus = 'Local Delivery Scheduled';
      populatedOrder.shippingSyncStatus = 'SYNCED';
      populatedOrder.shiprocketBooked = false;
      populatedOrder.shippingSyncError = '';
      await ensureLocalDeliveryOtpIfNeeded(populatedOrder);
      const hasLocalEntry = (populatedOrder.trackingHistory || []).some(
        (entry) => entry.status === 'Local Delivery Scheduled'
      );
      if (!hasLocalEntry) {
        populatedOrder.trackingHistory.push({
          status: 'Local Delivery Scheduled',
          activity: 'Order assigned to ZionBazaar Local Self-Delivery (Shiprocket bypassed).',
          location: 'Local Store Dispatch',
          timestamp: new Date()
        });
      }
      appendStatusHistory(populatedOrder, {
        status: 'Local Delivery Scheduled',
        label: 'Local Delivery Scheduled',
        note: 'Assigned to ZionBazaar Local Self-Delivery.',
        updatedBy: 'system'
      });
      await populatedOrder.save();
      return populatedOrder;
    }

    if (
      populatedOrder.paymentMethod === 'COD' &&
      populatedOrder.codConfirmationStatus === 'pending_confirmation'
    ) {
      return populatedOrder;
    }

    let pickupLatOverride = null;
    let pickupLngOverride = null;
    try {
      const complianceState = await getCachedComplianceState();
      const shippingCfg = getEffectiveShippingConfig(complianceState?.siteConfig);
      pickupLatOverride = shippingCfg.pickupLat;
      pickupLngOverride = shippingCfg.pickupLng;
    } catch (_) {}

    await fulfillOrderWithShiprocket(populatedOrder, {
      pickupLatOverride,
      pickupLngOverride
    });
    return populatedOrder;
  } catch (err) {
    console.error(`[Dispatch Error] Order ${orderId}:`, err.message);
    return null;
  }
}

module.exports = {
  finalizeInventoryAndCart,
  sendOrderConfirmationEmail,
  dispatchOrderToShiprocket
};
