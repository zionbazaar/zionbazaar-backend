const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Settings = require('../models/Settings');
const {
  getShiprocketConfig,
  resolvePickupCoordinates,
  invalidatePickupCoordsCache,
  getHyperlocalServiceability,
  fulfillOrderWithShiprocket,
  mapShiprocketWebhookStatus
} = require('../utils/shiprocket');
const {
  resolveVerifiedItems,
  computeShippingQuote
} = require('../utils/shippingQuote');
const { calculateQuote, invalidateQuoteCache } = require('../utils/shippingEngine');
const {
  INDIAN_STATES_AND_CITIES,
  getEffectiveShippingConfig,
  validateAndNormalizeShippingConfig,
  buildPublicShippingRules
} = require('../utils/shippingConfig');
const { ensureSiteConfigSeeded } = require('../utils/cmsSeeder');
const {
  getCachedComplianceState,
  invalidateVisibilityCache
} = require('../utils/productCompliance');
const { withSiteConfigDefaults } = require('../utils/cmsDefaults');
const { logAdminAction } = require('../utils/auditLogger');
const responseCache = require('../utils/responseCache');
const { processReferralFirstOrderDeliveredReward } = require('../utils/referralService');
const {
  appendStatusHistory,
  computeExpectedDeliveryText,
  getStatusLabel
} = require('../utils/orderAutomation');

const PUBLIC_CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=120';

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

// @desc    Get live dynamic shipping rates (Local / Quick / Surface / Air + Zone Rules)
// @route   POST /api/shipping/quote (and /api/shipping/rates, /api/shipping/calculate)
// @access  Public / Optional Auth
exports.getShippingRates = async (req, res, next) => {
  try {
    const body = req.body || {};
    const deliveryPincode = body.deliveryPincode || body.pincode;
    const deliveryLat = body.deliveryLat ?? body.lat ?? body.lat_to;
    const deliveryLng =
      body.deliveryLng ?? body.lng ?? body.lon ?? body.long_to ?? body.lon_to;
    const {
      paymentMethod = 'PREPAID',
      city = '',
      state = '',
      country = 'India'
    } = body;
    const rawItems = body.items || body.orderItems;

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
      city,
      state,
      country,
      deliveryLat,
      deliveryLng,
      paymentMethod,
      itemsPrice,
      packageSpecs
    });

    const complianceState = await getCachedComplianceState();
    const rules = withSiteConfigDefaults(complianceState.siteConfig).checkoutRules || {};
    const publicRules = quote.publicRules || buildPublicShippingRules(complianceState.siteConfig, rules);
    const primaryOption = quote.selectedOption || (Array.isArray(quote.options) ? quote.options[0] : null);

    res.status(200).json({
      success: true,
      ...quote,
      codFee: 0,
      checkoutRules: {
        codEnabled: publicRules.codEnabled,
        onlineEnabled: publicRules.onlineEnabled,
        minOrderAmount: publicRules.minOrderValue,
        maxCodAmount: publicRules.codMaxOrderAmount,
        codFee: 0,
        freeShippingThreshold: publicRules.allIndiaFreeDelivery?.enabled
          ? Number(publicRules.allIndiaFreeDelivery.threshold || 0)
          : 0,
        checkoutNotice: rules.checkoutNotice || ''
      },
      // Backward-compatible top-level fields
      shippingPrice: primaryOption ? primaryOption.rate : 0,
      courier: primaryOption ? primaryOption.courierName : '',
      etd: primaryOption ? primaryOption.eta : ''
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get safe public shipping & checkout rules for Cart/Checkout UI
// @route   GET /api/shipping/public-rules
// @access  Public
exports.getPublicShippingRules = async (req, res, next) => {
  try {
    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    const cacheKey = `${responseCache.CACHE_PREFIXES.SHIPPING}public-rules`;
    const cached = responseCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const complianceState = await getCachedComplianceState();
    const siteConfig = withSiteConfigDefaults(complianceState.siteConfig);
    const rules = buildPublicShippingRules(siteConfig, siteConfig.checkoutRules || {});

    const responseBody = {
      success: true,
      rules
    };
    responseCache.set(cacheKey, responseBody, responseCache.CACHE_TTLS_MS.SHIPPING);

    res.status(200).json(responseBody);
  } catch (error) {
    next(error);
  }
};

// @desc    Get full dynamic Shipping Engine configuration + Indian states/cities list (Admin)
// @route   GET /api/admin/shipping-config
// @access  Private/Admin
exports.getAdminShippingConfig = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const siteConfigDoc = await ensureSiteConfigSeeded();
    const config = getEffectiveShippingConfig(siteConfigDoc);
    const srConfig = getShiprocketConfig();
    let effectivePickup = {
      lat: config.pickupLat ?? srConfig.pickupLat ?? null,
      lng: config.pickupLng ?? srConfig.pickupLng ?? null,
      source: config.pickupLat != null && config.pickupLng != null ? 'admin' : (srConfig.pickupLat != null && srConfig.pickupLng != null ? 'env' : 'none'),
      pickupPincode: srConfig.pickupPincode || '',
      pickupLocation: srConfig.pickupLocation || 'Primary'
    };
    if (effectivePickup.source === 'none') {
      try {
        const resolved = await resolvePickupCoordinates({
          pickupLatOverride: config.pickupLat,
          pickupLngOverride: config.pickupLng,
          allowApiLookup: true,
          timeoutMs: 3000
        });
        if (resolved && resolved.lat != null && resolved.lng != null) {
          effectivePickup = {
            ...effectivePickup,
            lat: resolved.lat,
            lng: resolved.lng,
            source: resolved.source
          };
        }
      } catch (_) {}
    }

    res.status(200).json({
      success: true,
      config,
      effectivePickup,
      indianStatesAndCities: INDIAN_STATES_AND_CITIES
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update dynamic Shipping Engine configuration (Admin)
// @route   PUT /api/admin/shipping-config
// @access  Private/Admin
exports.updateAdminShippingConfig = async (req, res, next) => {
  try {
    const siteConfig = await ensureSiteConfigSeeded();
    const current = getEffectiveShippingConfig(siteConfig);
    const nextEngineConfig = validateAndNormalizeShippingConfig(req.body || {}, current);

    siteConfig.shippingEngine = nextEngineConfig;

    // Keep SiteConfig.checkoutRules & Settings synchronized cleanly
    const currentCheckout = withSiteConfigDefaults(siteConfig).checkoutRules;
    currentCheckout.minOrderAmount = nextEngineConfig.minOrderValueEnabled
      ? Number(nextEngineConfig.minOrderValue || 0)
      : 0;
    currentCheckout.codEnabled = nextEngineConfig.codRules.enabled !== false;
    currentCheckout.maxCodAmount = Number(nextEngineConfig.codMaxOrderAmount || 0);
    currentCheckout.freeShippingThreshold = nextEngineConfig.allIndiaFreeDelivery.enabled
      ? Number(nextEngineConfig.allIndiaFreeDelivery.threshold || 0)
      : 0;
    siteConfig.checkoutRules = currentCheckout;

    siteConfig.configVersion = Number(siteConfig.configVersion || 1) + 1;
    siteConfig.markModified('shippingEngine');
    siteConfig.markModified('checkoutRules');
    await siteConfig.save();
    invalidateVisibilityCache();
    invalidateQuoteCache();
    invalidatePickupCoordsCache();
    responseCache.invalidateShippingCaches({ includeStorefront: true });

    // Sync Settings collection cleanly for fallback endpoints
    let settings = await Settings.findOne();
    if (!settings) {
      await Settings.create({
        freeShippingThreshold: currentCheckout.freeShippingThreshold,
        flatShippingRate: nextEngineConfig.fallbackStandardFee
      });
    } else {
      settings.freeShippingThreshold = currentCheckout.freeShippingThreshold;
      settings.flatShippingRate = nextEngineConfig.fallbackStandardFee;
      await settings.save();
    }

    await logAdminAction(req, {
      action: 'update',
      module: 'shipping_engine',
      targetKey: 'shippingEngine',
      summary: `Updated Shipping Engine (MOV=${nextEngineConfig.minOrderValueEnabled ? nextEngineConfig.minOrderValue : 'OFF'}, localMode=${nextEngineConfig.localZone.mode}, freeAllIndia=${nextEngineConfig.allIndiaFreeDelivery.enabled ? nextEngineConfig.allIndiaFreeDelivery.threshold : 'OFF'}, zones=${nextEngineConfig.zoneRules.length})`
    });

    res.status(200).json({
      success: true,
      message: 'Shipping configuration saved & applied live',
      config: nextEngineConfig,
      siteConfig: withSiteConfigDefaults(siteConfig)
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Simulate customer checkout shipping calculation (Admin Test Bench)
// @route   POST /api/admin/shipping-config/simulate
// @access  Private/Admin
exports.simulateAdminShippingConfig = async (req, res, next) => {
  try {
    const body = req.body || {};
    const pincode = String(body.pincode || body.deliveryPincode || '').trim();
    if (!/^\d{6}$/.test(pincode)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 6-digit pincode for simulation'
      });
    }

    const weightKg = Number(body.weightKg ?? 0.5);
    if (!Number.isFinite(weightKg) || weightKg <= 0 || weightKg > 500) {
      return res.status(400).json({
        success: false,
        message: 'Weight (kg) must be between 0.01 and 500'
      });
    }

    const subtotal = Number(body.subtotal ?? 499);
    if (!Number.isFinite(subtotal) || subtotal < 0) {
      return res.status(400).json({
        success: false,
        message: 'Subtotal must be a non-negative number'
      });
    }

    const siteConfig = await ensureSiteConfigSeeded();
    const configOverride = body.configOverride
      ? validateAndNormalizeShippingConfig(body.configOverride, getEffectiveShippingConfig(siteConfig))
      : getEffectiveShippingConfig(siteConfig);

    const quote = await calculateQuote({
      deliveryPincode: pincode,
      city: body.city || '',
      state: body.state || '',
      country: body.country || 'India',
      deliveryLat: body.lat ?? body.deliveryLat,
      deliveryLng: body.lng ?? body.deliveryLng,
      weightKg,
      subtotal,
      paymentMethod: body.paymentMethod || 'PREPAID',
      configOverride
    });

    res.status(200).json({
      success: true,
      simulation: quote
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Test live Shiprocket Quick (Hyperlocal) riders & rates directly from Admin Panel
// @route   POST /api/admin/shipping-config/test-hyperlocal
// @access  Private/Admin
exports.testAdminHyperlocalQuick = async (req, res, next) => {
  try {
    const body = req.body || {};
    const siteConfig = await ensureSiteConfigSeeded();
    const effectiveConfig = getEffectiveShippingConfig(siteConfig);

    const dropPincode = String(body.pincode || body.deliveryPincode || '421302').trim();
    const dropLat = body.dropLat ?? body.lat ?? body.deliveryLat ?? 19.2813;
    const dropLng = body.dropLng ?? body.lng ?? body.deliveryLng ?? 73.0483;
    const pickupLatOverride =
      body.pickupLat !== undefined && body.pickupLat !== null && String(body.pickupLat).trim() !== ''
        ? Number(body.pickupLat)
        : effectiveConfig.pickupLat;
    const pickupLngOverride =
      body.pickupLng !== undefined && body.pickupLng !== null && String(body.pickupLng).trim() !== ''
        ? Number(body.pickupLng)
        : effectiveConfig.pickupLng;

    const weightKg = Number(body.weightKg ?? body.weight ?? 0.5);
    const isCod = String(body.paymentMethod || 'PREPAID').trim().toUpperCase() === 'COD';
    const declaredValue = Number(body.subtotal ?? 499);

    const result = await getHyperlocalServiceability({
      deliveryPincode: dropPincode,
      deliveryLat: dropLat,
      deliveryLng: dropLng,
      pickupLatOverride,
      pickupLngOverride,
      weight: Number.isFinite(weightKg) && weightKg > 0 ? weightKg : 0.5,
      isCod,
      declaredValue: Number.isFinite(declaredValue) && declaredValue > 0 ? declaredValue : 499,
      localPincodesOverride: effectiveConfig.localZone?.pincodes,
      localRadiusKmOverride: effectiveConfig.localZone?.radiusKm,
      ignoreRadiusCheck: Boolean(body.ignoreRadiusCheck),
      timeoutMs: 9000
    });

    res.status(200).json({
      success: true,
      testResult: {
        available: Boolean(result.available),
        codRestricted: Boolean(result.codRestricted),
        debugReason: result.debugReason || null,
        reason: result.reason || null,
        rawError: result.rawError || null,
        pickupCoords: result.pickupCoords || null,
        dropCoords: {
          lat: Number(dropLat),
          lng: Number(dropLng),
          pincode: dropPincode
        },
        distanceKm: result.eligibility?.distanceKm ?? null,
        riders: Array.isArray(result.riders) ? result.riders : [],
        prepaidRidersPreview: Array.isArray(result.prepaidRidersPreview)
          ? result.prepaidRidersPreview
          : [],
        cheapestPrepaidRate: result.cheapestPrepaidRate ?? null,
        prepaidCheaperNotice: result.prepaidCheaperNotice ?? null
      }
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

    let pickupLatOverride = null;
    let pickupLngOverride = null;
    try {
      const complianceState = await getCachedComplianceState();
      const shippingCfg = getEffectiveShippingConfig(complianceState?.siteConfig);
      pickupLatOverride = shippingCfg.pickupLat;
      pickupLngOverride = shippingCfg.pickupLng;
    } catch (_) {}

    const result = await fulfillOrderWithShiprocket(order, {
      pickupLatOverride,
      pickupLngOverride
    });

    res.status(result.success ? 200 : 502).json({
      success: result.success,
      message: result.success
        ? 'Shiprocket shipment synced and pickup scheduled successfully'
        : `Shiprocket retry failed: ${result.error}`,
      shiprocketError: result.success ? null : result.error,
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
      order.expectedDeliveryText = computeExpectedDeliveryText(order);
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
      order.expectedDeliveryText = computeExpectedDeliveryText(order);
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
        const resolvedStatus = scanStatus.shippingStatus || scan.status || rawStatus || 'Update';
        const resolvedTime = scan.date || scan.timestamp || new Date();
        addHistoryEntry({
          status: resolvedStatus,
          activity: scan.activity || scan.status || rawStatus || '',
          location: scan.location || '',
          timestamp: resolvedTime
        });
        appendStatusHistory(order, {
          status: scanStatus.orderStatus || resolvedStatus,
          label: getStatusLabel(scanStatus.shippingStatus || scanStatus.orderStatus || resolvedStatus),
          note: [scan.activity || scan.status || rawStatus, scan.location].filter(Boolean).join(' — '),
          updatedBy: 'shiprocket',
          timestamp: resolvedTime
        });
      }
    } else if (rawStatus) {
      const latest = order.trackingHistory[order.trackingHistory.length - 1];
      const latestStatus = latest?.status || '';
      const targetStatus = mapped.shippingStatus || rawStatus;
      const eventTime = payload.current_timestamp || new Date();
      if (latestStatus !== targetStatus) {
        addHistoryEntry({
          status: targetStatus,
          activity: rawStatus,
          location: payload.current_location || payload.location || '',
          timestamp: eventTime
        });
      }
      appendStatusHistory(order, {
        status: mapped.orderStatus || targetStatus,
        label: getStatusLabel(mapped.shippingStatus || mapped.orderStatus || targetStatus),
        note: [rawStatus, payload.current_location || payload.location].filter(Boolean).join(' — '),
        updatedBy: 'shiprocket',
        timestamp: eventTime
      });
    }

    await order.save();
    if (order.orderStatus === 'Delivered' || order.isDelivered === true) {
      try {
        await processReferralFirstOrderDeliveredReward(order);
      } catch (refErr) {
        console.warn('[ReferralDeliveredWebhook] Non-blocking referral reward error:', refErr.message);
      }
    }
    if (mapped.orderStatus === 'Cancelled' || mapped.orderStatus === 'RTO') {
      responseCache.invalidateProductCaches();
    }

    return res.status(200).json({
      success: true,
      message: 'Tracking updated'
    });
  } catch (error) {
    next(error);
  }
};
