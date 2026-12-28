'use strict';

const assert = require('assert');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.ZB_SKIP_DB_CONNECT = '1';
process.env.JWT_SECRET = 'test-jwt-secret-for-hyperlocal-suite';
process.env.SHIPROCKET_EMAIL = 'test@zionbazaar.in';
process.env.SHIPROCKET_PASSWORD = 'test-password';
process.env.SHIPROCKET_PICKUP_PINCODE = '421302';
process.env.SHIPROCKET_PICKUP_LOCATION = 'Primary';
process.env.SHIPROCKET_LOCAL_PINCODES = '421302,421308';
process.env.SHIPROCKET_LOCAL_RADIUS_KM = '15';
// Intentionally start with env pickup coords unset to verify Shiprocket pickup API fallback
delete process.env.SHIPROCKET_PICKUP_LAT;
delete process.env.SHIPROCKET_PICKUP_LNG;

// ---------------------------------------------------------------------------
// Minimal In-Memory Mongoose Store (reused cleanly for local mocked tests)
// ---------------------------------------------------------------------------
function clone(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (obj instanceof Date) return new Date(obj.getTime());
  if (obj instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(obj.toString());
  if (Array.isArray(obj)) return obj.map(clone);
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = clone(v);
  return out;
}

function getByPath(doc, path) {
  if (!doc || !path) return undefined;
  const parts = String(path).split('.');
  let cur = doc;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(p) ? cur[Number(p)] : cur[p];
  }
  return cur;
}

function setByPath(doc, path, value) {
  const parts = String(path).split('.');
  let cur = doc;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = clone(value);
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a instanceof mongoose.Types.ObjectId || b instanceof mongoose.Types.ObjectId) {
    return String(a) === String(b);
  }
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return String(a) === String(b) && typeof a === typeof b;
}

function matchesCondition(doc, cond) {
  if (!cond || typeof cond !== 'object') return true;
  for (const [key, expected] of Object.entries(cond)) {
    if (key === '$or') {
      if (!expected.some((sub) => matchesCondition(doc, sub))) return false;
      continue;
    }
    if (key === '$and') {
      if (!expected.every((sub) => matchesCondition(doc, sub))) return false;
      continue;
    }
    const actual = getByPath(doc, key);
    if (
      expected &&
      typeof expected === 'object' &&
      !(expected instanceof mongoose.Types.ObjectId) &&
      !(expected instanceof Date) &&
      !Array.isArray(expected)
    ) {
      if ('$ne' in expected) {
        if (expected.$ne === null ? actual == null : valuesEqual(actual, expected.$ne)) return false;
      }
      if ('$gte' in expected && !(Number(actual) >= Number(expected.$gte))) return false;
      if ('$in' in expected && !expected.$in.some((item) => valuesEqual(actual, item))) return false;
    } else if (expected === null) {
      if (actual !== null && actual !== undefined) return false;
    } else if (!valuesEqual(actual, expected)) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc, update) {
  if (!update || typeof update !== 'object') return doc;
  if (update.$setOnInsert && doc.__isNewInsert) {
    for (const [k, v] of Object.entries(update.$setOnInsert)) setByPath(doc, k, v);
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) setByPath(doc, k, v);
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      setByPath(doc, k, Number(getByPath(doc, k) || 0) + Number(delta));
    }
  }
  if (update.$push) {
    for (const [k, entry] of Object.entries(update.$push)) {
      const arr = Array.isArray(getByPath(doc, k)) ? getByPath(doc, k) : [];
      arr.push(clone(entry));
      setByPath(doc, k, arr);
    }
  }
  for (const k of Object.keys(update).filter((k) => !k.startsWith('$'))) {
    setByPath(doc, k, update[k]);
  }
  doc.updatedAt = new Date();
  return doc;
}

function makeQuery(resultFn) {
  const q = {
    _sort: null,
    _select: null,
    select(spec) { q._select = spec; return q; },
    populate() { return q; },
    sort(spec) { q._sort = spec; return q; },
    limit() { return q; },
    lean() { return q; },
    then(resolve, reject) {
      return Promise.resolve().then(() => resultFn(q)).then(resolve, reject);
    },
    catch(reject) { return q.then(undefined, reject); },
  };
  return q;
}

function createCollectionMock(store, defaultsFn) {
  const wrapDoc = (raw) => {
    if (!raw) return null;
    const doc = clone(raw);
    doc.save = async () => {
      const idx = store.findIndex((d) => String(d._id) === String(doc._id));
      const clean = clone(doc);
      delete clean.save;
      delete clean.toObject;
      delete clean.markModified;
      clean.updatedAt = new Date();
      if (idx >= 0) store[idx] = clean;
      else store.push(clean);
      return wrapDoc(clean);
    };
    doc.toObject = () => {
      const clean = clone(doc);
      delete clean.save;
      delete clean.toObject;
      delete clean.markModified;
      return clean;
    };
    doc.markModified = () => {};
    return doc;
  };

  return {
    findOne(cond = {}) {
      return makeQuery(() => {
        const hit = store.find((d) => matchesCondition(d, cond));
        return hit ? wrapDoc(hit) : null;
      });
    },
    findById(id) {
      return makeQuery(() => {
        const hit = store.find((d) => String(d._id) === String(id));
        return hit ? wrapDoc(hit) : null;
      });
    },
    find(cond = {}) {
      return makeQuery(() => store.filter((d) => matchesCondition(d, cond)).map(wrapDoc));
    },
    async countDocuments(cond = {}) {
      return store.filter((d) => matchesCondition(d, cond)).length;
    },
    async deleteMany(cond = {}) {
      const remaining = store.filter((d) => !matchesCondition(d, cond));
      const deletedCount = store.length - remaining.length;
      store.length = 0;
      store.push(...remaining);
      return { deletedCount };
    },
    async create(payload) {
      const base = defaultsFn(payload);
      store.push(base);
      return wrapDoc(base);
    },
    findOneAndUpdate(cond = {}, update = {}, opts = {}) {
      return makeQuery(() => {
        const idx = store.findIndex((d) => matchesCondition(d, cond));
        if (idx === -1) {
          if (!opts.upsert) return null;
          const inserted = defaultsFn({ __isNewInsert: true });
          applyUpdate(inserted, update);
          delete inserted.__isNewInsert;
          store.push(inserted);
          return wrapDoc(inserted);
        }
        const updated = clone(store[idx]);
        applyUpdate(updated, update);
        store[idx] = updated;
        return wrapDoc(updated);
      });
    },
    findByIdAndUpdate(id, update = {}, opts = {}) {
      return this.findOneAndUpdate({ _id: id }, update, opts);
    },
    async updateOne(cond = {}, update = {}) {
      const idx = store.findIndex((d) => matchesCondition(d, cond));
      if (idx === -1) return { modifiedCount: 0 };
      const updated = clone(store[idx]);
      applyUpdate(updated, update);
      store[idx] = updated;
      return { modifiedCount: 1 };
    },
  };
}

const User = require('../models/User');
const Order = require('../models/Order');
const Product = require('../models/Product');
const Cart = require('../models/Cart');
const SiteConfig = require('../models/SiteConfig');
const OrderAutomationSettings = require('../models/OrderAutomationSettings');
const AdminAuditLog = require('../models/AdminAuditLog');
const ReferralSettings = require('../models/ReferralSettings');

const db = {
  users: [],
  orders: [],
  products: [],
  carts: [],
  siteConfigs: [],
  orderAutomationSettings: [],
  auditLogs: [],
  referralSettings: [],
};

function bindCollectionMock(model, store, defaultsFn) {
  const mock = createCollectionMock(store, defaultsFn);
  for (const [k, v] of Object.entries(mock)) {
    model[k] = typeof v === 'function' ? v.bind(mock) : v;
  }
}

bindCollectionMock(User, db.users, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  name: p.name || '',
  email: String(p.email || '').toLowerCase(),
  phone: p.phone || '',
  role: p.role || 'user',
  addresses: p.addresses || [],
  walletBalance: Number(p.walletBalance || 0),
  walletTransactions: [],
  createdAt: new Date(),
  updatedAt: new Date(),
}));
bindCollectionMock(Order, db.orders, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  statusHistory: [],
  trackingHistory: [],
  createdAt: new Date(),
  updatedAt: new Date(),
  ...p,
}));
bindCollectionMock(Product, db.products, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  name: p.name || 'Item',
  price: Number(p.price || 199),
  stock: Number(p.stock ?? 20),
  sold: 0,
  images: [{ url: 'https://example.com/p.jpg' }],
  isActive: true,
  isHidden: false,
  ...p,
}));
bindCollectionMock(Cart, db.carts, (p = {}) => ({ _id: new mongoose.Types.ObjectId(), items: [], ...p }));
bindCollectionMock(SiteConfig, db.siteConfigs, (p = {}) => ({ _id: new mongoose.Types.ObjectId(), key: 'default', ...p }));
bindCollectionMock(OrderAutomationSettings, db.orderAutomationSettings, (p = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  key: 'default',
  allowCustomerCancel: true,
  allowReturnRequests: true,
  returnWindowDays: 7,
  autoRestoreStockOnCancel: true,
  autoRefundWalletOnCancel: true,
  enableLocalDeliveryOtp: true,
  supportWhatsAppNumber: '918530483318',
  ...p,
}));
bindCollectionMock(AdminAuditLog, db.auditLogs, (p = {}) => ({ _id: new mongoose.Types.ObjectId(), ...p }));
AdminAuditLog.deleteMany = async () => ({ deletedCount: 0 });
AdminAuditLog.countDocuments = async () => db.auditLogs.length;
bindCollectionMock(ReferralSettings, db.referralSettings, (p = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  key: 'default',
  showCashbackProgram: false,
  autoCreditEnabled: false,
  allowCheckoutRedemption: false,
  ...p,
}));

const productCompliance = require('../utils/productCompliance');
const { getDefaultShippingEngineConfig } = require('../utils/shippingConfig');
const defaultEngine = getDefaultShippingEngineConfig();
defaultEngine.minOrderValueEnabled = false;
defaultEngine.minOrderValue = 0;

productCompliance.getCachedComplianceState = async () => ({
  siteConfig: {
    key: 'default',
    maintenanceMode: { enabled: false },
    checkoutRules: { codEnabled: true, onlineEnabled: true, minOrderAmount: 0, maxCodAmount: 0, freeShippingThreshold: 0 },
    shippingEngine: defaultEngine,
    blockedKeywords: [],
  },
});
productCompliance.isProductAllowedByConfig = () => true;

const orderFulfillment = require('../utils/orderFulfillment');
orderFulfillment.sendOrderConfirmationEmail = async () => {};

// ---------------------------------------------------------------------------
// Mock Shiprocket HTTP Fetch Layer
// ---------------------------------------------------------------------------
const shiprocketCallLog = [];
let mockHyperlocalScenario = 'normal'; // 'normal' | 'offline' | 'cod_restricted' | 'low_wallet'

function makeFetchRes(status, jsonBody) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(jsonBody);
    },
    async json() {
      return jsonBody;
    },
  };
}

global.fetch = async (url, options = {}) => {
  const urlStr = String(url);
  const method = String(options.method || 'GET').toUpperCase();
  const parsedBody = options.body ? JSON.parse(options.body) : null;
  shiprocketCallLog.push({ url: urlStr, method, body: parsedBody });

  if (urlStr.endsWith('/auth/login')) {
    return makeFetchRes(200, { token: 'mock_sr_jwt_token' });
  }

  if (urlStr.includes('/settings/company/pickup')) {
    return makeFetchRes(200, {
      data: {
        shipping_address: [
          {
            pickup_location: 'Primary',
            pin_code: '421302',
            lat: '19.2956308',
            long: '73.0715978',
            is_primary_location: 1,
            status: 1,
          },
        ],
      },
    });
  }

  if (urlStr.includes('/courier/serviceability/')) {
    const parsedUrl = new URL(urlStr);
    const params = parsedUrl.searchParams;
    const isHyperQuery = params.get('is_hyperlocal') === '1' || params.get('is_new_hyperlocal') === '1';
    const isCod = params.get('cod') === '1';

    if (!isHyperQuery) {
      return makeFetchRes(200, {
        data: {
          available_courier_companies: [
            {
              courier_company_id: 10,
              courier_name: 'Delhivery Surface',
              is_surface: 1,
              is_hyperlocal: 0,
              freight_charge: 45,
              cod_charges: isCod ? 35 : 0,
              rate: isCod ? 80 : 45,
              estimated_delivery_days: '3',
              etd: '3-5 Days',
              rating: 4.5,
            },
          ],
        },
      });
    }

    if (mockHyperlocalScenario === 'offline') {
      return makeFetchRes(200, { data: { available_courier_companies: [] } });
    }

    if (mockHyperlocalScenario === 'cod_restricted') {
      if (isCod) {
        return makeFetchRes(200, { data: { available_courier_companies: [] } });
      }
      return makeFetchRes(200, {
        data: {
          available_courier_companies: [
            {
              courier_company_id: 217,
              courier_name: 'Shadowfax Local',
              is_hyperlocal: 1,
              freight_charge: 35,
              cod_charges: 0,
              rate: 35,
              etd: '30-45 mins',
              rating: 4.7,
            },
          ],
        },
      });
    }

    // Normal hyperlocal response with mixed couriers (unsorted) + 1 standard surface courier that must be filtered out
    return makeFetchRes(200, {
      data: {
        available_courier_companies: [
          {
            courier_company_id: 301,
            courier_name: 'Ola',
            is_hyperlocal: 1,
            freight_charge: isCod ? 48 : 48,
            cod_charges: isCod ? 6 : 0,
            rate: isCod ? 54 : 48, // Note: rate ALREADY includes cod_charges!
            etd: '45-60 mins',
            cod: 1,
            rating: 4.4,
          },
          {
            courier_company_id: 10,
            courier_name: 'Delhivery Surface',
            is_surface: 1,
            is_hyperlocal: 0,
            rate: 32,
            etd: '3-5 Days',
          },
          {
            courier_company_id: 219,
            courier_name: 'Borzo',
            is_hyperlocal: 1,
            freight_charge: 40,
            cod_charges: isCod ? 6 : 0,
            rate: isCod ? 46 : 40,
            etd: '35-50 mins',
            cod: 1,
            rating: 4.6,
          },
          {
            courier_company_id: 217,
            courier_name: 'Shadowfax Local',
            is_hyperlocal: 1,
            freight_charge: 34,
            cod_charges: isCod ? 4 : 0,
            rate: isCod ? 38 : 34,
            etd: '25-40 mins',
            cod: 1,
            rating: 4.8,
          },
          {
            courier_company_id: 225,
            courier_name: 'Mover',
            is_hyperlocal: 1,
            freight_charge: 38,
            cod_charges: isCod ? 4 : 0,
            rate: isCod ? 42 : 38,
            etd: '40-55 mins',
            cod: 1,
            rating: 4.5,
          },
        ],
      },
    });
  }

  if (urlStr.endsWith('/orders/create/adhoc')) {
    return makeFetchRes(200, {
      order_id: 987654,
      shipment_id: 554433,
      status: 'NEW',
    });
  }

  if (urlStr.endsWith('/courier/assign/awb')) {
    if (mockHyperlocalScenario === 'low_wallet') {
      return makeFetchRes(400, {
        status_code: 400,
        message: 'Insufficient wallet balance. Please recharge your Shiprocket wallet.',
      });
    }
    return makeFetchRes(200, {
      awb_assign_status: 1,
      response: {
        data: {
          awb_code: 'HYP-AWB-778899',
          courier_company_id: parsedBody?.courier_id || 219,
          courier_name: 'Borzo',
          rider_name: 'Imran Quick Rider',
          rider_phone: '9876501234',
          tracking_url: 'https://shiprocket.co/tracking/HYP-AWB-778899',
        },
      },
    });
  }

  if (urlStr.endsWith('/courier/generate/pickup')) {
    return makeFetchRes(200, {
      pickup_status: 1,
      response: { pickup_scheduled_date: '2026-12-29 14:00:00' },
    });
  }

  return makeFetchRes(404, { message: `Unhandled mock url: ${urlStr}` });
};

// Load modules AFTER global.fetch & models are wired
const shiprocket = require('../utils/shiprocket');
const { calculateParcelSpecs } = require('../utils/parcelCalculator');
const { calculateQuote, invalidateQuoteCache } = require('../utils/shippingEngine');
const orderController = require('../controllers/orderController');
const adminController = require('../controllers/adminController');
const shippingController = require('../controllers/shippingController');

function invokeHandler(handler, { body = {}, query = {}, params = {}, headers = {}, user = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = { body, query, params, headers, user };
    const res = {
      statusCode: 200,
      headers: {},
      set(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    Promise.resolve(
      handler(req, res, (err) => {
        if (err) resolve({ status: err.statusCode || 500, body: { success: false, message: err.message } });
      })
    ).catch(reject);
  });
}

async function runTests() {
  // -------------------------------------------------------------------------
  // TEST 1: Parcel weight accuracy (real weight, 0.5 only when missing)
  // -------------------------------------------------------------------------
  const lightSpecs = calculateParcelSpecs([
    { product: { name: 'Natural Soap 130g', weight: 0.5, length: 10, breadth: 10, height: 5 }, quantity: 1 },
  ]);
  assert.strictEqual(lightSpecs.actualWeightKg, 0.13, 'Must use actual 0.13kg weight, not 0.5kg floor');
  assert.strictEqual(lightSpecs.billableWeightKg, 0.13);

  const twoLightSpecs = calculateParcelSpecs([
    { product: { name: 'Herb Pack 100g', weight: 0.1, length: 10, breadth: 10, height: 5 }, quantity: 2 },
  ]);
  assert.strictEqual(twoLightSpecs.actualWeightKg, 0.2, 'Two 100g items must be 0.2kg, not inflated to 0.5kg');

  const missingWeightSpecs = calculateParcelSpecs([
    { product: { name: 'Mystery Gift Box' }, quantity: 1 },
  ]);
  assert.strictEqual(missingWeightSpecs.actualWeightKg, 0.5, 'Missing weight must fallback to 0.5kg');
  console.log('✓ Test 1 passed: Realistic parcel weight without artificial inflation');

  // -------------------------------------------------------------------------
  // TEST 2: Hyperlocal serviceability params, pickup API fallback, real rates & cheapest-first sorting
  // -------------------------------------------------------------------------
  shiprocketCallLog.length = 0;
  shiprocket.invalidatePickupCoordsCache();
  mockHyperlocalScenario = 'normal';

  const svcRes = await shiprocket.getHyperlocalServiceability({
    deliveryPincode: '421302',
    deliveryLat: 19.2813,
    deliveryLng: 73.0483,
    weight: 0.25,
    isCod: true,
    declaredValue: 499,
  });

  assert.strictEqual(svcRes.available, true);
  assert.strictEqual(svcRes.pickupCoords.source, 'shiprocket_api', 'Must fall back to Shiprocket pickup API when env unset');
  assert.strictEqual(svcRes.riders.length, 4, 'Must filter only hyperlocal partners (4) and exclude Delhivery Surface');
  assert.deepStrictEqual(
    svcRes.riders.map((r) => [r.courier_name, r.realRate]),
    [
      ['Shadowfax Local', 38],
      ['Mover', 42],
      ['Borzo', 46],
      ['Ola', 54],
    ],
    'Must sort cheapest-first and NEVER double-add COD charges onto Shiprocket rate'
  );
  assert.strictEqual(svcRes.riders[0].estimatedDeliveryMinutes, 40);
  assert.strictEqual(svcRes.riders[0].codSupported, true);

  const hyperCall = shiprocketCallLog.find(
    (c) => c.url.includes('/courier/serviceability/') && c.url.includes('is_hyperlocal=1')
  );
  assert.ok(hyperCall, 'Must send serviceability request with is_hyperlocal=1');
  const hyperParams = new URL(hyperCall.url).searchParams;
  assert.strictEqual(hyperParams.get('is_new_hyperlocal'), '1');
  assert.strictEqual(hyperParams.get('lat_from'), '19.2956308');
  assert.strictEqual(hyperParams.get('long_from'), '73.0715978');
  assert.strictEqual(hyperParams.get('lat_to'), '19.2813');
  assert.strictEqual(hyperParams.get('long_to'), '73.0483');
  assert.strictEqual(hyperParams.get('weight'), '0.25');
  assert.strictEqual(hyperParams.get('cod'), '1');

  // Missing drop coords -> explicit debugReason
  const missingDrop = await shiprocket.getHyperlocalServiceability({
    deliveryPincode: '421302',
    deliveryLat: null,
    deliveryLng: null,
  });
  assert.strictEqual(missingDrop.available, false);
  assert.strictEqual(missingDrop.debugReason, 'MISSING_DROP_COORDINATES');

  // COD restricted -> explicit debugReason + prepaid preview
  mockHyperlocalScenario = 'cod_restricted';
  const codRestrictedRes = await shiprocket.getHyperlocalServiceability({
    deliveryPincode: '421302',
    deliveryLat: 19.2813,
    deliveryLng: 73.0483,
    weight: 0.5,
    isCod: true,
  });
  assert.strictEqual(codRestrictedRes.available, false);
  assert.strictEqual(codRestrictedRes.codRestricted, true);
  assert.strictEqual(codRestrictedRes.debugReason, 'COD_NOT_SUPPORTED_HYPERLOCAL');
  assert.strictEqual(codRestrictedRes.cheapestPrepaidRate, 35);

  // Offline -> explicit debugReason
  mockHyperlocalScenario = 'offline';
  const offlineRes = await shiprocket.getHyperlocalServiceability({
    deliveryPincode: '421302',
    deliveryLat: 19.2813,
    deliveryLng: 73.0483,
    weight: 0.5,
    isCod: false,
  });
  assert.strictEqual(offlineRes.available, false);
  assert.strictEqual(offlineRes.debugReason, 'NO_LIVE_RIDERS_IN_AREA');
  console.log('✓ Test 2 passed: Hyperlocal params, pickup API fallback, real rates, sorting & debugReasons');

  // -------------------------------------------------------------------------
  // TEST 3: Shipping Engine quote keeps live riders first + Local Self-Delivery separate/fallback
  // -------------------------------------------------------------------------
  invalidateQuoteCache();
  mockHyperlocalScenario = 'normal';
  const liveQuote = await calculateQuote({
    deliveryPincode: '421302',
    city: 'Bhiwandi',
    state: 'Maharashtra',
    deliveryLat: 19.2813,
    deliveryLng: 73.0483,
    weightKg: 0.25,
    subtotal: 299,
    paymentMethod: 'PREPAID',
  });
  assert.strictEqual(liveQuote.defaultOptionId, 'shiprocket_quick');
  assert.strictEqual(liveQuote.quickRiders.length, 4);
  assert.strictEqual(liveQuote.options[0].courierName, 'Shadowfax Local');
  assert.strictEqual(liveQuote.options[0].rate, 34);
  const localSelfOpt = liveQuote.options.find((o) => o.id === 'local_self');
  assert.ok(localSelfOpt, 'Local Self-Delivery must be kept separately for customer choice in Bhiwandi');
  assert.strictEqual(localSelfOpt.rate, 30);

  invalidateQuoteCache();
  mockHyperlocalScenario = 'offline';
  const offlineQuote = await calculateQuote({
    deliveryPincode: '421302',
    city: 'Bhiwandi',
    state: 'Maharashtra',
    deliveryLat: 19.2813,
    deliveryLng: 73.0483,
    weightKg: 0.25,
    subtotal: 299,
    paymentMethod: 'PREPAID',
  });
  assert.strictEqual(offlineQuote.defaultOptionId, 'local_self', 'Local Self-Delivery must act as clean fallback when 0 Quick riders online');
  assert.strictEqual(offlineQuote.quickStatus.debugReason, 'NO_LIVE_RIDERS_IN_AREA');
  console.log('✓ Test 3 passed: ShippingEngine live rider ordering & Local Self-Delivery fallback');

  // -------------------------------------------------------------------------
  // TEST 4: Order Creation stores shippingType=shiprocket_hyperlocal + selectedCourierId + coords,
  //         and Admin Booking dispatches hyperlocal adhoc order + courier_id + handles low wallet error
  // -------------------------------------------------------------------------
  invalidateQuoteCache();
  mockHyperlocalScenario = 'normal';
  const prod = await Product.create({ name: 'Organic Ghee 250g', weight: 0.25, price: 320, stock: 30 });
  const buyer = await User.create({ name: 'Tariq Khan', email: 'tariq@test.com', phone: '9820012345' });
  const adminUser = { _id: new mongoose.Types.ObjectId(), id: 'adm_1', email: 'admin@zionbazaar.in', role: 'admin' };

  const orderRes = await invokeHandler(orderController.createOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      deliveryMode: 'quick',
      selectedDeliveryOptionId: 'shiprocket_quick_219',
      selectedCourierId: 219, // Selecting Borzo (2nd cheapest @ ₹46)
      orderItems: [{ productId: prod._id, quantity: 1 }],
      shippingAddress: {
        street: 'Dhamankar Naka',
        city: 'Bhiwandi',
        state: 'Maharashtra',
        zipCode: '421302',
        phone: '9820012345',
      },
      deliveryPincode: '421302',
      deliveryLat: 19.2813,
      deliveryLng: 73.0483,
    },
  });

  assert.strictEqual(orderRes.status, 201);
  const created = orderRes.body.order;
  assert.strictEqual(created.shippingType, 'shiprocket_hyperlocal');
  assert.strictEqual(created.selectedCourierId, 219);
  assert.strictEqual(created.selectedCourierName, 'Borzo');
  assert.strictEqual(created.quotedShiprocketRate, 46);
  assert.strictEqual(created.deliveryLat, 19.2813);
  assert.strictEqual(created.deliveryLng, 73.0483);

  // Admin books live Quick Rider
  shiprocketCallLog.length = 0;
  const bookRes = await invokeHandler(adminController.confirmAndShipOrder, {
    user: adminUser,
    params: { orderId: String(created._id) },
  });
  assert.strictEqual(bookRes.status, 200);
  assert.strictEqual(bookRes.body.success, true);
  assert.strictEqual(bookRes.body.order.shiprocketOrderId, '987654');
  assert.strictEqual(bookRes.body.order.shipmentId, '554433');
  assert.strictEqual(bookRes.body.order.awbCode, 'HYP-AWB-778899');
  assert.strictEqual(bookRes.body.order.riderName, 'Imran Quick Rider');
  assert.strictEqual(bookRes.body.order.trackingUrl, 'https://shiprocket.co/tracking/HYP-AWB-778899');
  assert.ok(bookRes.body.order.statusHistory.some((h) => h.status === 'Rider Assigned'));

  const adhocCall = shiprocketCallLog.find((c) => c.url.endsWith('/orders/create/adhoc'));
  assert.strictEqual(adhocCall.body.is_hyperlocal, 1);
  assert.strictEqual(adhocCall.body.lat_from, '19.2956308');
  assert.strictEqual(adhocCall.body.long_from, '73.0715978');
  assert.strictEqual(adhocCall.body.lat_to, '19.2813');
  assert.strictEqual(adhocCall.body.long_to, '73.0483');
  assert.strictEqual(adhocCall.body.weight, 0.25);

  const awbCall = shiprocketCallLog.find((c) => c.url.endsWith('/courier/assign/awb'));
  assert.strictEqual(awbCall.body.courier_id, 219);

  // Low wallet balance on a new hyperlocal order surfaces readable error cleanly (HTTP 502, no crash)
  const orderRes2 = await invokeHandler(orderController.createOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      deliveryMode: 'quick',
      selectedDeliveryOptionId: 'shiprocket_quick',
      orderItems: [{ productId: prod._id, quantity: 2 }],
      shippingAddress: {
        street: 'Kalyan Naka',
        city: 'Bhiwandi',
        state: 'Maharashtra',
        zipCode: '421302',
        phone: '9820012345',
      },
      deliveryPincode: '421302',
      deliveryLat: 19.285,
      deliveryLng: 73.052,
    },
  });
  assert.strictEqual(orderRes2.status, 201);
  mockHyperlocalScenario = 'low_wallet';
  const lowWalletBookRes = await invokeHandler(adminController.confirmAndShipOrder, {
    user: adminUser,
    params: { orderId: String(orderRes2.body.order._id) },
  });
  assert.strictEqual(lowWalletBookRes.status, 502);
  assert.strictEqual(lowWalletBookRes.body.success, false);
  assert.ok(
    /wallet balance/i.test(lowWalletBookRes.body.message),
    `Expected readable wallet balance error, got: ${lowWalletBookRes.body.message}`
  );
  assert.strictEqual(lowWalletBookRes.body.order.shippingSyncStatus, 'PENDING_RETRY');

  // Admin test-hyperlocal endpoint returns sorted riders cleanly
  mockHyperlocalScenario = 'normal';
  const adminTestRes = await invokeHandler(shippingController.testAdminHyperlocalQuick, {
    user: adminUser,
    body: { pincode: '421302', dropLat: 19.2813, dropLng: 73.0483, weightKg: 0.5, paymentMethod: 'PREPAID' },
  });
  assert.strictEqual(adminTestRes.status, 200);
  assert.strictEqual(adminTestRes.body.testResult.available, true);
  assert.strictEqual(adminTestRes.body.testResult.riders[0].courier_name, 'Shadowfax Local');

  // Frontend helper check (without DOM)
  const frontendScript = require('../../frontend/script.js');
  const parsedOpts = frontendScript.getQuoteOptionsList(liveQuote);
  assert.strictEqual(parsedOpts.filter((o) => o.mode === 'quick').length, 4);
  const adminScript = require('../../frontend/admin.js');
  assert.strictEqual(
    adminScript.matchesAdminOrderPipelineTab(
      { shippingType: 'shiprocket_hyperlocal', deliveryType: 'shiprocket_quick', orderStatus: 'Confirmed' },
      'shiprocket'
    ),
    true
  );

  // Paid Razorpay hyperlocal order booked via Admin retains codConfirmationStatus=not_required
  const rzpPaidHyper = await Order.create({
    user: buyer._id,
    orderItems: [{ product: prod._id, name: prod.name, quantity: 1, price: 320 }],
    shippingAddress: { street: 'Bazar Peth', city: 'Bhiwandi', state: 'Maharashtra', zipCode: '421302', phone: '9820012345' },
    paymentMethod: 'RAZORPAY',
    isPaid: true,
    paymentStatus: 'paid',
    itemsPrice: 320,
    shippingPrice: 34,
    shippingCharge: 34,
    shippingFee: 34,
    totalPrice: 354,
    deliveryMode: 'quick',
    shippingType: 'shiprocket_hyperlocal',
    deliveryType: 'shiprocket_quick',
    shippingMode: 'shiprocket_quick',
    selectedCourierId: 217,
    selectedCourierName: 'Shadowfax Local',
    quotedShiprocketRate: 34,
    codConfirmationStatus: 'not_required',
    deliveryPincode: '421302',
    deliveryLat: 19.2813,
    deliveryLng: 73.0483,
  });
  const rzpBookRes = await invokeHandler(adminController.confirmAndShipOrder, {
    user: adminUser,
    params: { orderId: String(rzpPaidHyper._id) },
  });
  assert.strictEqual(rzpBookRes.status, 200);
  assert.strictEqual(rzpBookRes.body.order.codConfirmationStatus, 'not_required');
  assert.strictEqual(rzpBookRes.body.order.shiprocketBooked, true);
  assert.strictEqual(rzpBookRes.body.order.awbCode, 'HYP-AWB-778899');
  console.log('✓ Test 4 passed: Hyperlocal order storage, Shiprocket Quick booking, low-wallet error surfacing & Admin tester');
  console.log('\nALL HYPERLOCAL SHIPROCKET VERIFICATION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('HYPERLOCAL TEST FAILURE:', err);
  process.exit(1);
});
