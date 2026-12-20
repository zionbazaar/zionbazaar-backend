const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const {
  getShiprocketConfig,
  fulfillOrderWithShiprocket,
  mapShiprocketWebhookStatus
} = require('../utils/shiprocket');
const {
  resolveVerifiedItems,
  computeShippingQuote
} = require('../utils/shippingQuote');
const { getCachedComplianceState } = require('../utils/productCompliance');
const { withSiteConfigDefaults } = require('../utils/cmsDefaults');

/**
 * Constant-time string comparison for webhook secret verification.
 */
function timingSafeMatch(received, expected) {
  if (!received || !expected) return false;
  const bufA = Buffer.from(String(received), 'utf8');
  const bufB = Buffer.from(String(expected), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// @desc    Get live Shiprocket shipping rates (Standard + Local Fast/Quick)
// @route   POST /api/shipping/rates (and /api/shipping/calculate)
// @access  Public / Optional Auth
exports.getShippingRates = async (req, res, next) => {
  try {
    const deliveryPincode = req.body.deliveryPincode || req.body.pincode;
    const deliveryLat = req.body.deliveryLat ?? req.body.lat ?? req.body.lat_to;
    const deliveryLng =
      req.body.deliveryLng ?? req.body.lng ?? req.body.lon ?? req.body.long_to ?? req.body.lon_to;
    const { paymentMethod = 'PREPAID' } = req.body;
    const rawItems = req.body.items || req.body.orderItems;

    if (!deliveryPincode) {
      return res.status(400).json({
        success: false,
        message: 'deliveryPincode is required'
      });
    }

    const { itemsPrice, packageSpecs } = await resolveVerifiedItems(
      rawItems,
      req.user?._id || req.user?.id || null,
      { checkStock: false }
    );

    const quote = await computeShippingQuote({
      deliveryPincode,
      deliveryLat,
      deliveryLng,
      paymentMethod,
      itemsPrice,
      packageSpecs
    });

    const std = quote.options.standard;
    const primaryOption = quote.options[quote.recommendedMode] || std;
    const complianceState = await getCachedComplianceState();
    const rules = withSiteConfigDefaults(complianceState.siteConfig).checkoutRules || {};
    const isCodMethod = String(paymentMethod || '').trim().toUpperCase() === 'COD';
    const codFee =
      isCodMethod && Number(rules.codFee || 0) > 0
        ? Number(Number(rules.codFee).toFixed(2))
        : 0;

    res.status(200).json({
      success: true,
      ...quote,
      codFee,
      checkoutRules: {
        codEnabled: rules.codEnabled !== false,
        onlineEnabled: rules.onlineEnabled !== false,
        minOrderAmount: Number(rules.minOrderAmount || 0),
        maxCodAmount: Number(rules.maxCodAmount || 0),
        codFee: Number(rules.codFee || 0),
        freeShippingThreshold: Number(rules.freeShippingThreshold || 0)
      },
      // Backward-compatible top-level fields
      shippingPrice: primaryOption.shippingCharge,
      courier: primaryOption.courierName,
      etd: primaryOption.estimatedDelivery
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Retry Shiprocket order creation, AWB assignment & pickup scheduling (Admin)
// @route   POST /api/shipping/retry/:orderId
// @access  Private/Admin
exports.retryShiprocketOrder = async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.orderId)
      .populate('user', 'name email phone')
      .populate('orderItems.product');

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (order.paymentMethod === 'RAZORPAY' && !order.isPaid) {
      return res.status(400).json({
        success: false,
        message: 'Cannot sync an unpaid Razorpay order to Shiprocket'
      });
    }

    const result = await fulfillOrderWithShiprocket(order);

    res.status(result.success ? 200 : 502).json({
      success: result.success,
      message: result.success
        ? 'Shiprocket shipment synced and pickup scheduled successfully'
        : `Shiprocket retry failed: ${result.error}`,
      order: result.order
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Shiprocket Live Tracking Webhook
// @route   POST /api/shipping/webhook
// @access  Webhook Token Protected (x-api-key)
exports.shiprocketWebhook = async (req, res, next) => {
  try {
    const { webhookToken } = getShiprocketConfig();
    const receivedToken =
      req.headers['x-api-key'] ||
      req.headers['x-webhook-token'] ||
      '';

    if (!webhookToken || !timingSafeMatch(receivedToken, webhookToken)) {
      return res.status(401).json({
        success: false,
        message: 'Invalid webhook token'
      });
    }

    const payload = req.body || {};
    const awb = payload.awb || payload.awb_code || '';
    const shipmentId = payload.shipment_id || '';
    const srOrderId = payload.order_id || payload.sr_order_id || '';
    const channelOrderId = payload.channel_order_id || '';

    const lookupConditions = [];
    if (awb) {
      lookupConditions.push({ awbCode: String(awb) }, { trackingNumber: String(awb) });
    }
    if (shipmentId) {
      lookupConditions.push({ shipmentId: String(shipmentId) });
    }
    if (srOrderId) {
      lookupConditions.push({ shiprocketOrderId: String(srOrderId) });
      if (mongoose.Types.ObjectId.isValid(String(srOrderId))) {
        lookupConditions.push({ _id: String(srOrderId) });
      }
    }
    if (channelOrderId && mongoose.Types.ObjectId.isValid(String(channelOrderId))) {
      lookupConditions.push({ _id: String(channelOrderId) });
    }

    if (lookupConditions.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'Webhook verified (test or empty payload)'
      });
    }

    const order = await Order.findOne({ $or: lookupConditions });
    if (!order) {
      console.warn('[Shiprocket Webhook] Matching order not found for payload:', {
        awb,
        shipmentId,
        srOrderId,
        channelOrderId
      });
      return res.status(200).json({
        success: true,
        message: 'Webhook received (no matching order)'
      });
    }

    if (awb && !order.awbCode) {
      order.awbCode = String(awb);
      order.trackingNumber = String(awb);
    }
    if (payload.courier_name) {
      order.courierName = payload.courier_name;
      order.trackingProvider = payload.courier_name;
    }
    if (payload.tracking_url) {
      order.trackingUrl = payload.tracking_url;
    } else if (order.awbCode && !order.trackingUrl) {
      order.trackingUrl = `https://shiprocket.co/tracking/${order.awbCode}`;
    }
    if (payload.edd) {
      order.estimatedDelivery = String(payload.edd);
    }

    const rawStatus =
      payload.current_status ||
      payload.shipment_status ||
      payload.status ||
      '';
    const mapped = mapShiprocketWebhookStatus(rawStatus);

    if (mapped.shippingStatus) {
      order.shippingStatus = mapped.shippingStatus;
      if (mapped.shippingStatus === 'Pickup Scheduled') {
        order.pickupScheduled = true;
      }
    }

    if (mapped.orderStatus && order.orderStatus !== 'Delivered') {
      order.orderStatus = mapped.orderStatus;
    }

    if (mapped.delivered) {
      order.isDelivered = true;
      order.deliveredAt = order.deliveredAt || new Date();
    }

    order.shippingSyncStatus = 'SYNCED';
    order.shippingSyncError = '';

    // Append deduplicated tracking history entries
    const existingKeys = new Set(
      (order.trackingHistory || []).map(
        (h) => `${h.status}|${h.activity}|${h.location}|${new Date(h.timestamp).toISOString()}`
      )
    );

    const addHistoryEntry = (entry) => {
      const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
      const validTs = Number.isNaN(ts.getTime()) ? new Date() : ts;
      const key = `${entry.status}|${entry.activity}|${entry.location}|${validTs.toISOString()}`;
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        order.trackingHistory.push({
          status: entry.status || '',
          activity: entry.activity || '',
          location: entry.location || '',
          timestamp: validTs
        });
      }
    };

    if (Array.isArray(payload.scans) && payload.scans.length > 0) {
      for (const scan of payload.scans) {
        const scanStatus = mapShiprocketWebhookStatus(scan.status || scan['sr-status-label'] || rawStatus);
        addHistoryEntry({
          status: scanStatus.shippingStatus || scan.status || rawStatus || 'Update',
          activity: scan.activity || scan.status || rawStatus || '',
          location: scan.location || '',
          timestamp: scan.date || scan.timestamp || new Date()
        });
      }
    } else if (rawStatus) {
      const latest = order.trackingHistory[order.trackingHistory.length - 1];
      const latestStatus = latest?.status || '';
      const targetStatus = mapped.shippingStatus || rawStatus;
      if (latestStatus !== targetStatus) {
        addHistoryEntry({
          status: targetStatus,
          activity: rawStatus,
          location: payload.current_location || payload.location || '',
          timestamp: payload.current_timestamp || new Date()
        });
      }
    }

    await order.save();

    return res.status(200).json({
      success: true,
      message: 'Tracking updated'
    });
  } catch (error) {
    next(error);
  }
};
