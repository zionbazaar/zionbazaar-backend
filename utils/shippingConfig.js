/**
 * Dynamic Shipping Engine Configuration Schema Defaults, Deep Merge,
 * Strict Admin Validation, and Indian States/UTs + Cities Reference.
 */

const VALID_LOCAL_MODES = new Set(['shiprocket_live', 'self_delivery_only', 'both_self_and_quick']);
const VALID_COURIER_DEFAULTS = new Set(['surface', 'air']);
const VALID_SLAB_MODES_SIMPLE = new Set(['live', 'fixed']);
const VALID_SLAB_MODES_HEAVY = new Set(['live', 'fixed_plus_per_kg']);
const VALID_COD_MODES = new Set(['live_cod', 'shipping_plus_fixed_fee']);
const VALID_ZONE_CITY_SCOPES = new Set(['all_cities', 'specific']);
const VALID_ZONE_PRICING_MODES = new Set(['use_global', 'fixed_rate', 'live_rate', 'free']);
const VALID_ZONE_COD_MODES = new Set(['use_global', 'live_cod', 'shipping_plus_fixed_fee']);

const INDIAN_STATES_AND_CITIES = [
  // 28 States
  { state: 'Andhra Pradesh', type: 'State', cities: ['Visakhapatnam', 'Vijayawada', 'Guntur', 'Tirupati', 'Nellore', 'Kakinada', 'Rajahmundry'] },
  { state: 'Arunachal Pradesh', type: 'State', cities: ['Itanagar', 'Naharlagun', 'Pasighat', 'Tawang'] },
  { state: 'Assam', type: 'State', cities: ['Guwahati', 'Silchar', 'Dibrugarh', 'Jorhat', 'Tezpur', 'Nagaon'] },
  { state: 'Bihar', type: 'State', cities: ['Patna', 'Gaya', 'Bhagalpur', 'Muzaffarpur', 'Purnia', 'Darbhanga'] },
  { state: 'Chhattisgarh', type: 'State', cities: ['Raipur', 'Bhilai', 'Bilaspur', 'Korba', 'Durg'] },
  { state: 'Goa', type: 'State', cities: ['Panaji', 'Margao', 'Vasco da Gama', 'Mapusa', 'Ponda'] },
  { state: 'Gujarat', type: 'State', cities: ['Ahmedabad', 'Surat', 'Vadodara', 'Rajkot', 'Bhavnagar', 'Jamnagar', 'Gandhinagar'] },
  { state: 'Haryana', type: 'State', cities: ['Gurgaon', 'Gurugram', 'Faridabad', 'Panipat', 'Ambala', 'Karnal', 'Hisar', 'Rohtak'] },
  { state: 'Himachal Pradesh', type: 'State', cities: ['Shimla', 'Dharamshala', 'Mandi', 'Solan', 'Kullu', 'Manali'] },
  { state: 'Jharkhand', type: 'State', cities: ['Ranchi', 'Jamshedpur', 'Dhanbad', 'Bokaro', 'Hazaribagh', 'Deoghar'] },
  { state: 'Karnataka', type: 'State', cities: ['Bengaluru', 'Bangalore', 'Mysuru', 'Mangaluru', 'Hubballi', 'Belagavi', 'Kalaburagi'] },
  { state: 'Kerala', type: 'State', cities: ['Kochi', 'Thiruvananthapuram', 'Kozhikode', 'Thrissur', 'Kollam', 'Kannur'] },
  { state: 'Madhya Pradesh', type: 'State', cities: ['Indore', 'Bhopal', 'Jabalpur', 'Gwalior', 'Ujjain', 'Sagar'] },
  { state: 'Maharashtra', type: 'State', cities: ['Mumbai', 'Navi Mumbai', 'Thane', 'Bhiwandi', 'Pune', 'Nagpur', 'Nashik', 'Aurangabad', 'Kalyan', 'Solapur'] },
  { state: 'Manipur', type: 'State', cities: ['Imphal', 'Thoubal', 'Bishnupur'] },
  { state: 'Meghalaya', type: 'State', cities: ['Shillong', 'Tura', 'Jowai'] },
  { state: 'Mizoram', type: 'State', cities: ['Aizawl', 'Lunglei', 'Champhai'] },
  { state: 'Nagaland', type: 'State', cities: ['Kohima', 'Dimapur', 'Mokokchung'] },
  { state: 'Odisha', type: 'State', cities: ['Bhubaneswar', 'Cuttack', 'Rourkela', 'Berhampur', 'Sambalpur', 'Puri'] },
  { state: 'Punjab', type: 'State', cities: ['Ludhiana', 'Amritsar', 'Jalandhar', 'Patiala', 'Bathinda', 'Mohali'] },
  { state: 'Rajasthan', type: 'State', cities: ['Jaipur', 'Jodhpur', 'Udaipur', 'Kota', 'Bikaner', 'Ajmer'] },
  { state: 'Sikkim', type: 'State', cities: ['Gangtok', 'Namchi', 'Gyalshing'] },
  { state: 'Tamil Nadu', type: 'State', cities: ['Chennai', 'Coimbatore', 'Madurai', 'Tiruchirappalli', 'Salem', 'Tirunelveli', 'Vellore'] },
  { state: 'Telangana', type: 'State', cities: ['Hyderabad', 'Warangal', 'Nizamabad', 'Khammam', 'Karimnagar'] },
  { state: 'Tripura', type: 'State', cities: ['Agartala', 'Udaipur', 'Dharmanagar'] },
  { state: 'Uttar Pradesh', type: 'State', cities: ['Lucknow', 'Noida', 'Greater Noida', 'Ghaziabad', 'Kanpur', 'Varanasi', 'Agra', 'Prayagraj', 'Meerut'] },
  { state: 'Uttarakhand', type: 'State', cities: ['Dehradun', 'Haridwar', 'Roorkee', 'Haldwani', 'Rishikesh', 'Nainital'] },
  { state: 'West Bengal', type: 'State', cities: ['Kolkata', 'Howrah', 'Siliguri', 'Durgapur', 'Asansol'] },
  // 8 Union Territories
  { state: 'Andaman and Nicobar Islands', type: 'UT', cities: ['Port Blair', 'Sri Vijaya Puram'] },
  { state: 'Chandigarh', type: 'UT', cities: ['Chandigarh'] },
  { state: 'Dadra and Nagar Haveli and Daman and Diu', type: 'UT', cities: ['Daman', 'Diu', 'Silvassa'] },
  { state: 'Delhi', type: 'UT', cities: ['Delhi', 'New Delhi', 'Dwarka', 'Rohini', 'Saket'] },
  { state: 'Jammu and Kashmir', type: 'UT', cities: ['Srinagar', 'Jammu', 'Anantnag', 'Udhampur'] },
  { state: 'Ladakh', type: 'UT', cities: ['Leh', 'Kargil'] },
  { state: 'Lakshadweep', type: 'UT', cities: ['Kavaratti', 'Agatti'] },
  { state: 'Puducherry', type: 'UT', cities: ['Puducherry', 'Karaikal', 'Mahe', 'Yanam'] }
];

function getDefaultShippingEngineConfig() {
  return {
    minOrderValueEnabled: true,
    minOrderValue: 149,
    requireAdminCodConfirmation: true,
    codMaxOrderAmount: 0,
    fallbackStandardFee: 59,
    pickupLat: null,
    pickupLng: null,
    localZone: {
      enabled: true,
      name: 'Local Bhiwandi',
      pincodes: ['421302', '421305', '421308'],
      radiusKm: 15,
      mode: 'shiprocket_live',
      fallbackToSelfWhenQuickOffline: true,
      selfDelivery: {
        label: 'Local Delivery (Bhiwandi)',
        etaText: 'Same-Day / 2-4 hrs',
        charge: 30,
        appliesToCod: true,
        codExtraFee: 0,
        freeDeliveryEnabled: true,
        freeDeliveryThreshold: 499,
        freeDeliveryMessage: 'Add ₹{remaining} more for FREE Same-Day Local Delivery in Bhiwandi!',
        freeDeliveryUnlockedMessage: 'FREE Same-Day Local Delivery unlocked!'
      }
    },
    allIndiaCouriers: {
      enableSurface: true,
      enableAir: true,
      defaultSelected: 'surface',
      surfaceLabel: 'Standard Delivery (Surface)',
      airLabel: 'Express Delivery (Air)',
      surfaceBaseRate: 0,
      surfaceMaxCap: 0
    },
    prepaidSlabs: {
      slab0To05: {
        pricingMode: 'live',
        fixedRate: 49
      },
      slab05To1: {
        pricingMode: 'live',
        fixedRate: 69
      },
      slabAbove1: {
        pricingMode: 'live',
        fixedBaseRate: 99,
        perExtraKgRate: 40,
        markupPercent: 0,
        maxCap: 0
      }
    },
    allIndiaFreeDelivery: {
      enabled: false,
      threshold: 999,
      applyToSurfaceOnly: true,
      applyToCod: true,
      showPromoMessage: true,
      promoMessage: 'Order ₹{threshold}+ for FREE Standard Delivery! Add ₹{remaining} more.',
      unlockedMessage: 'FREE Standard Delivery unlocked on your order!'
    },
    codRules: {
      enabled: true,
      pricingMode: 'live_cod',
      fixedCodFee: 45,
      allowCodOnAir: false,
      showCodNotice: true,
      codNoticeText: 'Note: Shiprocket COD par ₹40–₹50 extra + GST leta hai. UPI/Card (Prepaid) chunne par delivery sasti padti hai.'
    },
    zoneRules: []
  };
}

function toPlainObject(val) {
  if (!val) return {};
  if (typeof val.toObject === 'function') return val.toObject();
  return typeof val === 'object' ? { ...val } : {};
}

function normalizeZoneRule(rawRule = {}, index = 0) {
  const defaults = {
    id: rawRule.id ? String(rawRule.id).trim() : `zone-${index + 1}`,
    name: String(rawRule.name || `Zone Rule ${index + 1}`).trim(),
    enabled: rawRule.enabled !== false,
    country: String(rawRule.country || 'India').trim() || 'India',
    state: String(rawRule.state || 'ALL').trim() || 'ALL',
    cityScope: VALID_ZONE_CITY_SCOPES.has(rawRule.cityScope) ? rawRule.cityScope : 'all_cities',
    cities: Array.isArray(rawRule.cities)
      ? rawRule.cities.map((c) => String(c || '').trim()).filter(Boolean)
      : [],
    pincodes: Array.isArray(rawRule.pincodes)
      ? rawRule.pincodes.map((p) => String(p || '').trim()).filter(Boolean)
      : [],
    deliveryModes: {
      allowSelfDelivery: Boolean(rawRule.deliveryModes?.allowSelfDelivery),
      allowQuickHyperlocal: rawRule.deliveryModes?.allowQuickHyperlocal !== false,
      allowSurface: rawRule.deliveryModes?.allowSurface !== false,
      allowAir: rawRule.deliveryModes?.allowAir !== false
    },
    selfDeliveryCharge: Number.isFinite(Number(rawRule.selfDeliveryCharge))
      ? Math.max(0, Number(rawRule.selfDeliveryCharge))
      : 40,
    selfDeliveryEta: String(rawRule.selfDeliveryEta || '1-2 Days').trim(),
    pricingOverrideMode: VALID_ZONE_PRICING_MODES.has(rawRule.pricingOverrideMode)
      ? rawRule.pricingOverrideMode
      : 'use_global',
    fixedPrepaidRate: Number.isFinite(Number(rawRule.fixedPrepaidRate))
      ? Math.max(0, Number(rawRule.fixedPrepaidRate))
      : 0,
    freeDeliveryEnabled:
      typeof rawRule.freeDeliveryEnabled === 'boolean' ? rawRule.freeDeliveryEnabled : null,
    freeDeliveryThreshold: Number.isFinite(Number(rawRule.freeDeliveryThreshold))
      ? Math.max(0, Number(rawRule.freeDeliveryThreshold))
      : 0,
    codEnabled:
      typeof rawRule.codEnabled === 'boolean' ? rawRule.codEnabled : null,
    codPricingMode: VALID_ZONE_COD_MODES.has(rawRule.codPricingMode)
      ? rawRule.codPricingMode
      : 'use_global',
    codFixedFee: Number.isFinite(Number(rawRule.codFixedFee))
      ? Math.max(0, Number(rawRule.codFixedFee))
      : 45,
    priority: Number.isFinite(Number(rawRule.priority)) ? Number(rawRule.priority) : 0
  };
  return defaults;
}

/**
 * Safely deep-merge any stored config / SiteConfig doc with complete defaults
 * so missing nested fields never throw or turn undefined.
 */
function getEffectiveShippingConfig(source) {
  const defaults = getDefaultShippingEngineConfig();
  const plainSource = toPlainObject(source);
  const raw = plainSource.shippingEngine !== undefined
    ? toPlainObject(plainSource.shippingEngine)
    : plainSource;

  const rawLocal = toPlainObject(raw.localZone);
  const rawSelf = toPlainObject(rawLocal.selfDelivery);
  const rawCouriers = toPlainObject(raw.allIndiaCouriers);
  const rawSlabs = toPlainObject(raw.prepaidSlabs);
  const rawFree = toPlainObject(raw.allIndiaFreeDelivery);
  const rawCod = toPlainObject(raw.codRules);

  const parseOptionalCoord = (val, min, max) => {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) && num >= min && num <= max ? num : null;
  };
  const parsedPickupLat = parseOptionalCoord(raw.pickupLat, -90, 90);
  const parsedPickupLng = parseOptionalCoord(raw.pickupLng, -180, 180);
  const hasValidPickupPair =
    parsedPickupLat !== null &&
    parsedPickupLng !== null &&
    !(parsedPickupLat === 0 && parsedPickupLng === 0);

  const merged = {
    minOrderValueEnabled:
      typeof raw.minOrderValueEnabled === 'boolean'
        ? raw.minOrderValueEnabled
        : defaults.minOrderValueEnabled,
    minOrderValue:
      Number.isFinite(Number(raw.minOrderValue)) && Number(raw.minOrderValue) >= 0
        ? Number(raw.minOrderValue)
        : defaults.minOrderValue,
    requireAdminCodConfirmation:
      typeof raw.requireAdminCodConfirmation === 'boolean'
        ? raw.requireAdminCodConfirmation
        : defaults.requireAdminCodConfirmation,
    codMaxOrderAmount:
      Number.isFinite(Number(raw.codMaxOrderAmount)) && Number(raw.codMaxOrderAmount) >= 0
        ? Number(raw.codMaxOrderAmount)
        : defaults.codMaxOrderAmount,
    fallbackStandardFee:
      Number.isFinite(Number(raw.fallbackStandardFee)) && Number(raw.fallbackStandardFee) >= 0
        ? Number(raw.fallbackStandardFee)
        : defaults.fallbackStandardFee,
    pickupLat: hasValidPickupPair ? parsedPickupLat : null,
    pickupLng: hasValidPickupPair ? parsedPickupLng : null,
    localZone: {
      ...defaults.localZone,
      ...rawLocal,
      pincodes: Array.isArray(rawLocal.pincodes)
        ? rawLocal.pincodes.map((p) => String(p || '').trim()).filter(Boolean)
        : [...defaults.localZone.pincodes],
      radiusKm:
        Number.isFinite(Number(rawLocal.radiusKm)) && Number(rawLocal.radiusKm) > 0
          ? Number(rawLocal.radiusKm)
          : defaults.localZone.radiusKm,
      mode: VALID_LOCAL_MODES.has(rawLocal.mode) ? rawLocal.mode : defaults.localZone.mode,
      fallbackToSelfWhenQuickOffline:
        typeof rawLocal.fallbackToSelfWhenQuickOffline === 'boolean'
          ? rawLocal.fallbackToSelfWhenQuickOffline
          : defaults.localZone.fallbackToSelfWhenQuickOffline,
      selfDelivery: {
        ...defaults.localZone.selfDelivery,
        ...rawSelf,
        label:
          rawSelf.label && rawSelf.label !== 'Local Self-Delivery (Bhiwandi)'
            ? String(rawSelf.label)
            : defaults.localZone.selfDelivery.label,
        charge:
          Number.isFinite(Number(rawSelf.charge)) && Number(rawSelf.charge) >= 0
            ? Number(rawSelf.charge)
            : defaults.localZone.selfDelivery.charge,
        codExtraFee:
          Number.isFinite(Number(rawSelf.codExtraFee)) && Number(rawSelf.codExtraFee) >= 0
            ? Number(rawSelf.codExtraFee)
            : defaults.localZone.selfDelivery.codExtraFee,
        freeDeliveryThreshold:
          Number.isFinite(Number(rawSelf.freeDeliveryThreshold)) && Number(rawSelf.freeDeliveryThreshold) >= 0
            ? Number(rawSelf.freeDeliveryThreshold)
            : defaults.localZone.selfDelivery.freeDeliveryThreshold
      }
    },
    allIndiaCouriers: {
      ...defaults.allIndiaCouriers,
      ...rawCouriers,
      defaultSelected: VALID_COURIER_DEFAULTS.has(rawCouriers.defaultSelected)
        ? rawCouriers.defaultSelected
        : defaults.allIndiaCouriers.defaultSelected,
      surfaceBaseRate:
        Number.isFinite(Number(rawCouriers.surfaceBaseRate)) && Number(rawCouriers.surfaceBaseRate) >= 0
          ? Number(rawCouriers.surfaceBaseRate)
          : defaults.allIndiaCouriers.surfaceBaseRate,
      surfaceMaxCap:
        Number.isFinite(Number(rawCouriers.surfaceMaxCap)) && Number(rawCouriers.surfaceMaxCap) >= 0
          ? Number(rawCouriers.surfaceMaxCap)
          : defaults.allIndiaCouriers.surfaceMaxCap
    },
    prepaidSlabs: {
      slab0To05: {
        ...defaults.prepaidSlabs.slab0To05,
        ...toPlainObject(rawSlabs.slab0To05),
        pricingMode: VALID_SLAB_MODES_SIMPLE.has(rawSlabs.slab0To05?.pricingMode)
          ? rawSlabs.slab0To05.pricingMode
          : defaults.prepaidSlabs.slab0To05.pricingMode,
        fixedRate:
          Number.isFinite(Number(rawSlabs.slab0To05?.fixedRate)) && Number(rawSlabs.slab0To05?.fixedRate) >= 0
            ? Number(rawSlabs.slab0To05.fixedRate)
            : defaults.prepaidSlabs.slab0To05.fixedRate
      },
      slab05To1: {
        ...defaults.prepaidSlabs.slab05To1,
        ...toPlainObject(rawSlabs.slab05To1),
        pricingMode: VALID_SLAB_MODES_SIMPLE.has(rawSlabs.slab05To1?.pricingMode)
          ? rawSlabs.slab05To1.pricingMode
          : defaults.prepaidSlabs.slab05To1.pricingMode,
        fixedRate:
          Number.isFinite(Number(rawSlabs.slab05To1?.fixedRate)) && Number(rawSlabs.slab05To1?.fixedRate) >= 0
            ? Number(rawSlabs.slab05To1.fixedRate)
            : defaults.prepaidSlabs.slab05To1.fixedRate
      },
      slabAbove1: {
        ...defaults.prepaidSlabs.slabAbove1,
        ...toPlainObject(rawSlabs.slabAbove1),
        pricingMode: VALID_SLAB_MODES_HEAVY.has(rawSlabs.slabAbove1?.pricingMode)
          ? rawSlabs.slabAbove1.pricingMode
          : defaults.prepaidSlabs.slabAbove1.pricingMode,
        fixedBaseRate:
          Number.isFinite(Number(rawSlabs.slabAbove1?.fixedBaseRate)) && Number(rawSlabs.slabAbove1?.fixedBaseRate) >= 0
            ? Number(rawSlabs.slabAbove1.fixedBaseRate)
            : defaults.prepaidSlabs.slabAbove1.fixedBaseRate,
        perExtraKgRate:
          Number.isFinite(Number(rawSlabs.slabAbove1?.perExtraKgRate)) && Number(rawSlabs.slabAbove1?.perExtraKgRate) >= 0
            ? Number(rawSlabs.slabAbove1.perExtraKgRate)
            : defaults.prepaidSlabs.slabAbove1.perExtraKgRate,
        markupPercent:
          Number.isFinite(Number(rawSlabs.slabAbove1?.markupPercent))
            ? Number(rawSlabs.slabAbove1.markupPercent)
            : defaults.prepaidSlabs.slabAbove1.markupPercent,
        maxCap:
          Number.isFinite(Number(rawSlabs.slabAbove1?.maxCap)) && Number(rawSlabs.slabAbove1?.maxCap) >= 0
            ? Number(rawSlabs.slabAbove1.maxCap)
            : defaults.prepaidSlabs.slabAbove1.maxCap
      }
    },
    allIndiaFreeDelivery: {
      ...defaults.allIndiaFreeDelivery,
      ...rawFree,
      applyToCod:
        typeof rawFree.applyToCod === 'boolean'
          ? rawFree.applyToCod
          : defaults.allIndiaFreeDelivery.applyToCod,
      threshold:
        Number.isFinite(Number(rawFree.threshold)) && Number(rawFree.threshold) >= 0
          ? Number(rawFree.threshold)
          : defaults.allIndiaFreeDelivery.threshold
    },
    codRules: {
      ...defaults.codRules,
      ...rawCod,
      pricingMode: VALID_COD_MODES.has(rawCod.pricingMode)
        ? rawCod.pricingMode
        : defaults.codRules.pricingMode,
      fixedCodFee:
        Number.isFinite(Number(rawCod.fixedCodFee)) && Number(rawCod.fixedCodFee) >= 0
          ? Number(rawCod.fixedCodFee)
          : defaults.codRules.fixedCodFee
    },
    zoneRules: Array.isArray(raw.zoneRules)
      ? raw.zoneRules.map((r, i) => normalizeZoneRule(r, i))
      : []
  };

  return merged;
}

function createValidationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function assertNonNegativeNumber(val, fieldName) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) {
    throw createValidationError(`${fieldName} must be a non-negative number`);
  }
  return Number(num.toFixed(2));
}

function parseBool(val, fallback) {
  if (typeof val === 'boolean') return val;
  if (val === 'true') return true;
  if (val === 'false') return false;
  return fallback;
}

function parseStringArray(val, { pincodeMode = false, fieldName = 'list' } = {}) {
  let items = [];
  if (Array.isArray(val)) {
    items = val.map((v) => String(v || '').trim()).filter(Boolean);
  } else if (typeof val === 'string') {
    items = val.split(/[\n,;]+/).map((v) => v.trim()).filter(Boolean);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (pincodeMode && !/^\d{6}$/.test(item)) {
      throw createValidationError(`Invalid 6-digit pincode "${item}" in ${fieldName}`);
    }
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function validateAndNormalizeShippingConfig(input = {}, baseConfig = null) {
  const current = getEffectiveShippingConfig(baseConfig || {});
  const body = toPlainObject(input);

  const parseValidatedCoord = (val, min, max, fieldName) => {
    if (val === undefined) return undefined;
    if (val === null || String(val).trim() === '') return null;
    const num = Number(val);
    if (!Number.isFinite(num) || num < min || num > max) {
      throw createValidationError(`${fieldName} must be a valid coordinate between ${min} and ${max}`);
    }
    return Number(num.toFixed(7));
  };

  const nextPickupLat = parseValidatedCoord(body.pickupLat, -90, 90, 'pickupLat');
  const nextPickupLng = parseValidatedCoord(body.pickupLng, -180, 180, 'pickupLng');
  const resolvedPickupLat = nextPickupLat !== undefined ? nextPickupLat : current.pickupLat;
  const resolvedPickupLng = nextPickupLng !== undefined ? nextPickupLng : current.pickupLng;
  if ((resolvedPickupLat === null) !== (resolvedPickupLng === null)) {
    throw createValidationError('Both pickupLat and pickupLng must be provided together');
  }
  if (resolvedPickupLat === 0 && resolvedPickupLng === 0) {
    throw createValidationError('pickupLat and pickupLng cannot both be 0');
  }

  const next = {
    minOrderValueEnabled: parseBool(body.minOrderValueEnabled, current.minOrderValueEnabled),
    minOrderValue:
      body.minOrderValue !== undefined
        ? assertNonNegativeNumber(body.minOrderValue, 'minOrderValue')
        : current.minOrderValue,
    requireAdminCodConfirmation: parseBool(
      body.requireAdminCodConfirmation,
      current.requireAdminCodConfirmation
    ),
    codMaxOrderAmount:
      body.codMaxOrderAmount !== undefined
        ? assertNonNegativeNumber(body.codMaxOrderAmount, 'codMaxOrderAmount')
        : current.codMaxOrderAmount,
    fallbackStandardFee:
      body.fallbackStandardFee !== undefined
        ? assertNonNegativeNumber(body.fallbackStandardFee, 'fallbackStandardFee')
        : current.fallbackStandardFee,
    pickupLat: resolvedPickupLat,
    pickupLng: resolvedPickupLng
  };

  // Local Zone
  const lzIn = body.localZone !== undefined ? toPlainObject(body.localZone) : {};
  const lzCur = current.localZone;
  const lzMode = lzIn.mode !== undefined ? String(lzIn.mode).trim() : lzCur.mode;
  if (!VALID_LOCAL_MODES.has(lzMode)) {
    throw createValidationError('localZone.mode must be shiprocket_live, self_delivery_only, or both_self_and_quick');
  }
  const lzRadius =
    lzIn.radiusKm !== undefined
      ? assertNonNegativeNumber(lzIn.radiusKm, 'localZone.radiusKm')
      : lzCur.radiusKm;
  if (lzRadius <= 0) {
    throw createValidationError('localZone.radiusKm must be greater than 0');
  }
  const sdIn = lzIn.selfDelivery !== undefined ? toPlainObject(lzIn.selfDelivery) : {};
  const sdCur = lzCur.selfDelivery;

  next.localZone = {
    enabled: parseBool(lzIn.enabled, lzCur.enabled),
    name: lzIn.name !== undefined ? String(lzIn.name || '').trim() || 'Local Zone' : lzCur.name,
    pincodes:
      lzIn.pincodes !== undefined
        ? parseStringArray(lzIn.pincodes, { pincodeMode: true, fieldName: 'localZone.pincodes' })
        : lzCur.pincodes,
    radiusKm: lzRadius,
    mode: lzMode,
    fallbackToSelfWhenQuickOffline: parseBool(
      lzIn.fallbackToSelfWhenQuickOffline,
      lzCur.fallbackToSelfWhenQuickOffline
    ),
    selfDelivery: {
      label:
        sdIn.label !== undefined
          ? String(sdIn.label || '').trim() || sdCur.label
          : sdCur.label,
      etaText:
        sdIn.etaText !== undefined
          ? String(sdIn.etaText || '').trim() || sdCur.etaText
          : sdCur.etaText,
      charge:
        sdIn.charge !== undefined
          ? assertNonNegativeNumber(sdIn.charge, 'localZone.selfDelivery.charge')
          : sdCur.charge,
      appliesToCod: parseBool(sdIn.appliesToCod, sdCur.appliesToCod),
      codExtraFee:
        sdIn.codExtraFee !== undefined
          ? assertNonNegativeNumber(sdIn.codExtraFee, 'localZone.selfDelivery.codExtraFee')
          : sdCur.codExtraFee,
      freeDeliveryEnabled: parseBool(sdIn.freeDeliveryEnabled, sdCur.freeDeliveryEnabled),
      freeDeliveryThreshold:
        sdIn.freeDeliveryThreshold !== undefined
          ? assertNonNegativeNumber(
              sdIn.freeDeliveryThreshold,
              'localZone.selfDelivery.freeDeliveryThreshold'
            )
          : sdCur.freeDeliveryThreshold,
      freeDeliveryMessage:
        sdIn.freeDeliveryMessage !== undefined
          ? String(sdIn.freeDeliveryMessage || '').trim()
          : sdCur.freeDeliveryMessage,
      freeDeliveryUnlockedMessage:
        sdIn.freeDeliveryUnlockedMessage !== undefined
          ? String(sdIn.freeDeliveryUnlockedMessage || '').trim()
          : sdCur.freeDeliveryUnlockedMessage
    }
  };

  // All-India Couriers
  const acIn = body.allIndiaCouriers !== undefined ? toPlainObject(body.allIndiaCouriers) : {};
  const acCur = current.allIndiaCouriers;
  const defSel =
    acIn.defaultSelected !== undefined
      ? String(acIn.defaultSelected).trim()
      : acCur.defaultSelected;
  if (!VALID_COURIER_DEFAULTS.has(defSel)) {
    throw createValidationError('allIndiaCouriers.defaultSelected must be surface or air');
  }
  next.allIndiaCouriers = {
    enableSurface: parseBool(acIn.enableSurface, acCur.enableSurface),
    enableAir: parseBool(acIn.enableAir, acCur.enableAir),
    defaultSelected: defSel,
    surfaceLabel:
      acIn.surfaceLabel !== undefined
        ? String(acIn.surfaceLabel || '').trim() || acCur.surfaceLabel
        : acCur.surfaceLabel,
    airLabel:
      acIn.airLabel !== undefined
        ? String(acIn.airLabel || '').trim() || acCur.airLabel
        : acCur.airLabel,
    surfaceBaseRate:
      acIn.surfaceBaseRate !== undefined
        ? assertNonNegativeNumber(acIn.surfaceBaseRate, 'allIndiaCouriers.surfaceBaseRate')
        : acCur.surfaceBaseRate,
    surfaceMaxCap:
      acIn.surfaceMaxCap !== undefined
        ? assertNonNegativeNumber(acIn.surfaceMaxCap, 'allIndiaCouriers.surfaceMaxCap')
        : acCur.surfaceMaxCap
  };

  // Prepaid Weight Slabs
  const psIn = body.prepaidSlabs !== undefined ? toPlainObject(body.prepaidSlabs) : {};
  const psCur = current.prepaidSlabs;
  const s05In = psIn.slab0To05 !== undefined ? toPlainObject(psIn.slab0To05) : {};
  const s1In = psIn.slab05To1 !== undefined ? toPlainObject(psIn.slab05To1) : {};
  const sPlusIn = psIn.slabAbove1 !== undefined ? toPlainObject(psIn.slabAbove1) : {};

  const s05Mode =
    s05In.pricingMode !== undefined
      ? String(s05In.pricingMode).trim()
      : psCur.slab0To05.pricingMode;
  if (!VALID_SLAB_MODES_SIMPLE.has(s05Mode)) {
    throw createValidationError('prepaidSlabs.slab0To05.pricingMode must be live or fixed');
  }
  const s1Mode =
    s1In.pricingMode !== undefined
      ? String(s1In.pricingMode).trim()
      : psCur.slab05To1.pricingMode;
  if (!VALID_SLAB_MODES_SIMPLE.has(s1Mode)) {
    throw createValidationError('prepaidSlabs.slab05To1.pricingMode must be live or fixed');
  }
  const sPlusMode =
    sPlusIn.pricingMode !== undefined
      ? String(sPlusIn.pricingMode).trim()
      : psCur.slabAbove1.pricingMode;
  if (!VALID_SLAB_MODES_HEAVY.has(sPlusMode)) {
    throw createValidationError('prepaidSlabs.slabAbove1.pricingMode must be live or fixed_plus_per_kg');
  }

  let markupPercent = psCur.slabAbove1.markupPercent;
  if (sPlusIn.markupPercent !== undefined) {
    const mp = Number(sPlusIn.markupPercent);
    if (!Number.isFinite(mp) || mp < -90 || mp > 500) {
      throw createValidationError('prepaidSlabs.slabAbove1.markupPercent must be between -90 and 500');
    }
    markupPercent = Number(mp.toFixed(2));
  }

  next.prepaidSlabs = {
    slab0To05: {
      pricingMode: s05Mode,
      fixedRate:
        s05In.fixedRate !== undefined
          ? assertNonNegativeNumber(s05In.fixedRate, 'slab0To05.fixedRate')
          : psCur.slab0To05.fixedRate
    },
    slab05To1: {
      pricingMode: s1Mode,
      fixedRate:
        s1In.fixedRate !== undefined
          ? assertNonNegativeNumber(s1In.fixedRate, 'slab05To1.fixedRate')
          : psCur.slab05To1.fixedRate
    },
    slabAbove1: {
      pricingMode: sPlusMode,
      fixedBaseRate:
        sPlusIn.fixedBaseRate !== undefined
          ? assertNonNegativeNumber(sPlusIn.fixedBaseRate, 'slabAbove1.fixedBaseRate')
          : psCur.slabAbove1.fixedBaseRate,
      perExtraKgRate:
        sPlusIn.perExtraKgRate !== undefined
          ? assertNonNegativeNumber(sPlusIn.perExtraKgRate, 'slabAbove1.perExtraKgRate')
          : psCur.slabAbove1.perExtraKgRate,
      markupPercent,
      maxCap:
        sPlusIn.maxCap !== undefined
          ? assertNonNegativeNumber(sPlusIn.maxCap, 'slabAbove1.maxCap')
          : psCur.slabAbove1.maxCap
    }
  };

  // All-India Free Delivery
  const afIn = body.allIndiaFreeDelivery !== undefined ? toPlainObject(body.allIndiaFreeDelivery) : {};
  const afCur = current.allIndiaFreeDelivery;
  next.allIndiaFreeDelivery = {
    enabled: parseBool(afIn.enabled, afCur.enabled),
    threshold:
      afIn.threshold !== undefined
        ? assertNonNegativeNumber(afIn.threshold, 'allIndiaFreeDelivery.threshold')
        : afCur.threshold,
    applyToSurfaceOnly: parseBool(afIn.applyToSurfaceOnly, afCur.applyToSurfaceOnly),
    applyToCod: parseBool(afIn.applyToCod, afCur.applyToCod),
    showPromoMessage: parseBool(afIn.showPromoMessage, afCur.showPromoMessage),
    promoMessage:
      afIn.promoMessage !== undefined
        ? String(afIn.promoMessage || '').trim()
        : afCur.promoMessage,
    unlockedMessage:
      afIn.unlockedMessage !== undefined
        ? String(afIn.unlockedMessage || '').trim()
        : afCur.unlockedMessage
  };

  // COD Rules
  const codIn = body.codRules !== undefined ? toPlainObject(body.codRules) : {};
  const codCur = current.codRules;
  const codMode =
    codIn.pricingMode !== undefined ? String(codIn.pricingMode).trim() : codCur.pricingMode;
  if (!VALID_COD_MODES.has(codMode)) {
    throw createValidationError('codRules.pricingMode must be live_cod or shipping_plus_fixed_fee');
  }
  next.codRules = {
    enabled: parseBool(codIn.enabled, codCur.enabled),
    pricingMode: codMode,
    fixedCodFee:
      codIn.fixedCodFee !== undefined
        ? assertNonNegativeNumber(codIn.fixedCodFee, 'codRules.fixedCodFee')
        : codCur.fixedCodFee,
    allowCodOnAir: parseBool(codIn.allowCodOnAir, codCur.allowCodOnAir),
    showCodNotice: parseBool(codIn.showCodNotice, codCur.showCodNotice),
    codNoticeText:
      codIn.codNoticeText !== undefined
        ? String(codIn.codNoticeText || '').trim()
        : codCur.codNoticeText
  };

  // Zone Rules
  if (body.zoneRules !== undefined) {
    if (!Array.isArray(body.zoneRules)) {
      throw createValidationError('zoneRules must be an array');
    }
    const seenIds = new Set();
    next.zoneRules = body.zoneRules.map((rawRule, idx) => {
      if (!rawRule || typeof rawRule !== 'object') {
        throw createValidationError(`Invalid zone rule at index ${idx}`);
      }
      const name = String(rawRule.name || '').trim();
      if (!name) {
        throw createValidationError(`Zone rule #${idx + 1} requires a name`);
      }
      let id = String(rawRule.id || '').trim() || `zone-${Date.now()}-${idx + 1}`;
      if (seenIds.has(id)) {
        id = `${id}-${idx + 1}`;
      }
      seenIds.add(id);

      const cityScope = VALID_ZONE_CITY_SCOPES.has(rawRule.cityScope)
        ? rawRule.cityScope
        : 'all_cities';
      const pricingOverrideMode = VALID_ZONE_PRICING_MODES.has(rawRule.pricingOverrideMode)
        ? rawRule.pricingOverrideMode
        : 'use_global';
      const codPricingMode = VALID_ZONE_COD_MODES.has(rawRule.codPricingMode)
        ? rawRule.codPricingMode
        : 'use_global';

      const cities = parseStringArray(rawRule.cities, { pincodeMode: false, fieldName: `${name} cities` });
      const pincodes = parseStringArray(rawRule.pincodes, { pincodeMode: true, fieldName: `${name} pincodes` });
      const dm = toPlainObject(rawRule.deliveryModes);

      return {
        id,
        name,
        enabled: parseBool(rawRule.enabled, true),
        country: String(rawRule.country || 'India').trim() || 'India',
        state: String(rawRule.state || 'ALL').trim() || 'ALL',
        cityScope,
        cities,
        pincodes,
        deliveryModes: {
          allowSelfDelivery: parseBool(dm.allowSelfDelivery, false),
          allowQuickHyperlocal: parseBool(dm.allowQuickHyperlocal, true),
          allowSurface: parseBool(dm.allowSurface, true),
          allowAir: parseBool(dm.allowAir, true)
        },
        selfDeliveryCharge:
          rawRule.selfDeliveryCharge !== undefined
            ? assertNonNegativeNumber(rawRule.selfDeliveryCharge, `${name}.selfDeliveryCharge`)
            : 40,
        selfDeliveryEta: String(rawRule.selfDeliveryEta || '1-2 Days').trim(),
        pricingOverrideMode,
        fixedPrepaidRate:
          rawRule.fixedPrepaidRate !== undefined
            ? assertNonNegativeNumber(rawRule.fixedPrepaidRate, `${name}.fixedPrepaidRate`)
            : 0,
        freeDeliveryEnabled:
          rawRule.freeDeliveryEnabled === null || rawRule.freeDeliveryEnabled === undefined || rawRule.freeDeliveryEnabled === ''
            ? null
            : parseBool(rawRule.freeDeliveryEnabled, false),
        freeDeliveryThreshold:
          rawRule.freeDeliveryThreshold !== undefined
            ? assertNonNegativeNumber(rawRule.freeDeliveryThreshold, `${name}.freeDeliveryThreshold`)
            : 0,
        codEnabled:
          rawRule.codEnabled === null || rawRule.codEnabled === undefined || rawRule.codEnabled === ''
            ? null
            : parseBool(rawRule.codEnabled, true),
        codPricingMode,
        codFixedFee:
          rawRule.codFixedFee !== undefined
            ? assertNonNegativeNumber(rawRule.codFixedFee, `${name}.codFixedFee`)
            : 45,
        priority: Number.isFinite(Number(rawRule.priority)) ? Number(rawRule.priority) : 0
      };
    });
  } else {
    next.zoneRules = current.zoneRules;
  }

  return next;
}

function buildPublicShippingRules(sourceConfig, checkoutRules = {}) {
  const cfg = getEffectiveShippingConfig(sourceConfig);
  const effectiveMovEnabled = cfg.minOrderValueEnabled !== false && cfg.minOrderValue > 0;
  const effectiveMov = effectiveMovEnabled ? cfg.minOrderValue : Number(checkoutRules?.minOrderAmount || 0);
  const effectiveCodEnabled = cfg.codRules.enabled !== false && checkoutRules?.codEnabled !== false;
  const effectiveOnlineEnabled = checkoutRules?.onlineEnabled !== false;
  const effectiveMaxCod = cfg.codMaxOrderAmount > 0 ? cfg.codMaxOrderAmount : Number(checkoutRules?.maxCodAmount || 0);

  return {
    minOrderValueEnabled: effectiveMovEnabled,
    minOrderValue: effectiveMov,
    codEnabled: effectiveCodEnabled,
    onlineEnabled: effectiveOnlineEnabled,
    codMaxOrderAmount: effectiveMaxCod,
    requireAdminCodConfirmation: Boolean(cfg.requireAdminCodConfirmation),
    localZone: {
      enabled: Boolean(cfg.localZone.enabled),
      name: cfg.localZone.name,
      pincodes: cfg.localZone.pincodes,
      mode: cfg.localZone.mode,
      selfDelivery: {
        label: cfg.localZone.selfDelivery.label,
        etaText: cfg.localZone.selfDelivery.etaText,
        charge: cfg.localZone.selfDelivery.charge,
        freeDeliveryEnabled: cfg.localZone.selfDelivery.freeDeliveryEnabled,
        freeDeliveryThreshold: cfg.localZone.selfDelivery.freeDeliveryThreshold,
        freeDeliveryMessage: cfg.localZone.selfDelivery.freeDeliveryMessage,
        freeDeliveryUnlockedMessage: cfg.localZone.selfDelivery.freeDeliveryUnlockedMessage
      }
    },
    allIndiaCouriers: {
      enableSurface: cfg.allIndiaCouriers.enableSurface,
      enableAir: cfg.allIndiaCouriers.enableAir,
      defaultSelected: cfg.allIndiaCouriers.defaultSelected
    },
    allIndiaFreeDelivery: {
      enabled: Boolean(cfg.allIndiaFreeDelivery.enabled),
      threshold: cfg.allIndiaFreeDelivery.threshold,
      applyToSurfaceOnly: cfg.allIndiaFreeDelivery.applyToSurfaceOnly,
      applyToCod: cfg.allIndiaFreeDelivery.applyToCod !== false,
      showPromoMessage: cfg.allIndiaFreeDelivery.showPromoMessage,
      promoMessage: cfg.allIndiaFreeDelivery.promoMessage,
      unlockedMessage: cfg.allIndiaFreeDelivery.unlockedMessage
    },
    codRules: {
      enabled: effectiveCodEnabled,
      allowCodOnAir: cfg.codRules.allowCodOnAir,
      showCodNotice: cfg.codRules.showCodNotice,
      codNoticeText: cfg.codRules.codNoticeText
    }
  };
}

module.exports = {
  INDIAN_STATES_AND_CITIES,
  getDefaultShippingEngineConfig,
  getEffectiveShippingConfig,
  validateAndNormalizeShippingConfig,
  buildPublicShippingRules
};
