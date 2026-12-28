'use strict';

const assert = require('assert');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.ZB_SKIP_DB_CONNECT = '1';
process.env.JWT_SECRET = 'test-jwt-secret-for-checkout-validation-retry';
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
process.env.SITE_URL = 'https://zionbazaar.netlify.app';

// ---------------------------------------------------------------------------
// Minimal In-Memory Mongoose Store & Query Helper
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
        if (
          expected.$ne === null
            ? actual === null || actual === undefined
            : valuesEqual(actual, expected.$ne)
        ) {
          return false;
        }
      }
      if ('$gt' in expected && !(Number(actual) > Number(expected.$gt))) return false;
      if ('$gte' in expected && !(Number(actual) >= Number(expected.$gte))) return false;
      if ('$in' in expected && !expected.$in.some((item) => valuesEqual(actual, item))) return false;
      if ('$exists' in expected) {
        const exists = actual !== undefined;
        if (Boolean(expected.$exists) !== exists) return false;
      }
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
      const arr = getByPath(doc, k);
      const nextArr = Array.isArray(arr) ? arr : [];
      const item = clone(entry);
      if (item && typeof item === 'object' && !item._id && k === 'walletTransactions') {
        item._id = new mongoose.Types.ObjectId();
      }
      nextArr.push(item);
      setByPath(doc, k, nextArr);
    }
  }
  const topKeys = Object.keys(update).filter((k) => !k.startsWith('$'));
  for (const k of topKeys) setByPath(doc, k, update[k]);
  doc.updatedAt = new Date();
  return doc;
}

function makeQuery(resultFn) {
  const q = {
    _sort: null,
    _limit: null,
    _select: null,
    select(spec) { q._select = spec; return q; },
    populate() { return q; },
    sort(spec) { q._sort = spec; return q; },
    limit(n) { q._limit = n; return q; },
    lean() { return q; },
    then(resolve, reject) {
      return Promise.resolve().then(() => resultFn(q)).then(resolve, reject);
    },
    catch(reject) {
      return q.then(undefined, reject);
    },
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
      clean.updatedAt = new Date();
      if (idx >= 0) store[idx] = clean;
      else store.push(clean);
      return wrapDoc(clean);
    };
    doc.toObject = () => {
      const clean = clone(doc);
      delete clean.save;
      delete clean.toObject;
      return clean;
    };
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
      return makeQuery((q) => {
        let rows = store.filter((d) => matchesCondition(d, cond));
        if (q._sort && typeof q._sort === 'object') {
          const entries = Object.entries(q._sort);
          rows = [...rows].sort((a, b) => {
            for (const [field, dir] of entries) {
              const av = getByPath(a, field);
              const bv = getByPath(b, field);
              const cmp =
                (av instanceof Date ? av.getTime() : Number(av || 0)) -
                (bv instanceof Date ? bv.getTime() : Number(bv || 0));
              if (cmp !== 0) return dir < 0 ? -cmp : cmp;
            }
            return 0;
          });
        }
        if (q._limit !== null) rows = rows.slice(0, q._limit);
        return rows.map((r) => wrapDoc(r));
      });
    },
    async exists(cond = {}) {
      const hit = store.find((d) => matchesCondition(d, cond));
      return hit ? { _id: hit._id } : null;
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

// Load Models & Patch with In-Memory Store
const User = require('../models/User');
const Order = require('../models/Order');
const ReferralSettings = require('../models/ReferralSettings');
const OrderAutomationSettings = require('../models/OrderAutomationSettings');
const AdminAuditLog = require('../models/AdminAuditLog');
const Product = require('../models/Product');
const Cart = require('../models/Cart');
const SiteConfig = require('../models/SiteConfig');

const db = {
  users: [],
  orders: [],
  referralSettings: [],
  orderAutomationSettings: [],
  auditLogs: [],
  products: [],
  carts: [],
  siteConfigs: [],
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
  addresses: Array.isArray(p.addresses) ? p.addresses : [],
  walletBalance: Number(p.walletBalance || 0),
  walletRedemptionAllowed: p.walletRedemptionAllowed !== undefined ? Boolean(p.walletRedemptionAllowed) : true,
  walletTransactions: Array.isArray(p.walletTransactions) ? p.walletTransactions : [],
  createdAt: new Date(),
  updatedAt: new Date(),
}));

bindCollectionMock(Order, db.orders, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  user: p.user,
  orderItems: Array.isArray(p.orderItems) ? p.orderItems : [],
  shippingAddress: p.shippingAddress || {},
  paymentMethod: p.paymentMethod || 'COD',
  paymentStatus: p.paymentStatus || 'pending',
  paymentInfo: p.paymentInfo || {},
  itemsPrice: Number(p.itemsPrice || 0),
  shippingPrice: Number(p.shippingPrice || 0),
  shippingCharge: Number(p.shippingCharge || 0),
  walletDiscount: Number(p.walletDiscount || 0),
  totalPrice: Number(p.totalPrice || 0),
  deliveryMode: p.deliveryMode || 'standard',
  deliveryPincode: p.deliveryPincode || p.shippingAddress?.zipCode || '',
  orderStatus: p.orderStatus || 'Processing',
  statusHistory: Array.isArray(p.statusHistory) ? p.statusHistory : [],
  cancellation: p.cancellation || {},
  isPaid: Boolean(p.isPaid),
  idempotencyKey: p.idempotencyKey || undefined,
  stockAdjusted: Boolean(p.stockAdjusted),
  createdAt: p.createdAt || new Date(),
  updatedAt: new Date(),
}));

bindCollectionMock(ReferralSettings, db.referralSettings, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  key: p.key || 'default',
  referralEnabled: p.referralEnabled !== undefined ? Boolean(p.referralEnabled) : true,
  maxWalletUsePerOrder: p.maxWalletUsePerOrder ?? 100,
  minOrderAmountForWalletUse: p.minOrderAmountForWalletUse ?? 199,
}));

bindCollectionMock(OrderAutomationSettings, db.orderAutomationSettings, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  key: p.key || 'default',
  customerCancelEnabled: true,
}));

bindCollectionMock(AdminAuditLog, db.auditLogs, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  ...p,
  createdAt: new Date(),
}));

bindCollectionMock(Product, db.products, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  name: p.name || 'Test Product',
  price: Number(p.price || 0),
  stock: Number(p.stock ?? 10),
  isActive: true,
}));

bindCollectionMock(Cart, db.carts, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  user: p.user,
  items: p.items || [],
}));

bindCollectionMock(SiteConfig, db.siteConfigs, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  key: p.key || 'default',
}));

// Stub external compliance, shipping quote & Razorpay HTTP SDK
const productCompliance = require('../utils/productCompliance');
productCompliance.getCachedComplianceState = async () => ({
  siteConfig: {
    key: 'default',
    maintenanceMode: { enabled: false },
    checkoutRules: { codEnabled: true, onlineEnabled: true, minOrderAmount: 0, maxCodAmount: 0 },
    shippingEngine: {
      minOrderValueEnabled: false,
      codRules: { enabled: true },
      localZone: { enabled: true },
    },
    blockedKeywords: [],
  },
});
productCompliance.isProductAllowedByConfig = () => true;

const shippingQuote = require('../utils/shippingQuote');
shippingQuote.computeShippingQuote = async () => ({
  deliveryPincode: '400001',
  paymentMethod: 'PREPAID',
  defaultOptionId: 'shiprocket_surface',
  codInfo: { allowed: true },
  options: [
    {
      id: 'shiprocket_surface',
      mode: 'standard',
      rate: 40,
      shippingCharge: 40,
      courierName: 'Delhivery Surface',
      eta: '3-5 Days',
    },
  ],
  parcel: { billableWeightKg: 0.5, length: 15, breadth: 10, height: 10 },
});

const orderFulfillment = require('../utils/orderFulfillment');
orderFulfillment.sendOrderConfirmationEmail = async () => {};
orderFulfillment.dispatchOrderToShiprocket = async (id) => Order.findById(id);

let razorpayOrderSeq = 0;
require('razorpay');
require.cache[require.resolve('razorpay')].exports = function MockRazorpay() {
  return {
    orders: {
      create: async (opts) => {
        razorpayOrderSeq += 1;
        return {
          id: `order_rzp_mock_${razorpayOrderSeq}`,
          amount: opts.amount,
          currency: opts.currency || 'INR',
          notes: opts.notes || {},
        };
      },
    },
  };
};

const { validateIndianMobile: backendValidateIndianMobile } = require('../utils/phone');
const orderController = require('../controllers/orderController');
const paymentController = require('../controllers/paymentController');
const frontendScript = require('../../frontend/script.js');

function invokeHandler(handler, { body = {}, query = {}, params = {}, headers = {}, user = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = { body, query, params, headers, user };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    Promise.resolve(
      handler(req, res, (err) => {
        if (err) {
          resolve({ status: err.statusCode || 500, body: { success: false, message: err.message } });
        }
      })
    ).catch(reject);
  });
}

function resetDb() {
  db.users.length = 0;
  db.orders.length = 0;
  db.referralSettings.length = 0;
  db.orderAutomationSettings.length = 0;
  db.auditLogs.length = 0;
  db.products.length = 0;
  db.carts.length = 0;
  db.siteConfigs.length = 0;
  razorpayOrderSeq = 0;
}

async function runTests() {
  // -------------------------------------------------------------------------
  // TEST 1: Strict 10-digit Indian Mobile Validation (Backend + Frontend)
  // -------------------------------------------------------------------------
  const invalidPhones = [
    '',
    '123456789',
    '898324',
    '9876543',
    '8888888888',
    '9999999999',
    '9876543210',
    '6789012345',
    '7890123456',
    '88888888888888',
    '5123456789',
  ];
  for (const sample of invalidPhones) {
    const be = backendValidateIndianMobile(sample);
    const fe = frontendScript.validateIndianMobile(sample);
    assert.strictEqual(be.valid, false, `Backend must reject invalid phone "${sample}"`);
    assert.strictEqual(fe.valid, false, `Frontend must reject invalid phone "${sample}"`);
  }

  const validPhones = [
    { input: '9820112233', expected: '9820112233' },
    { input: '6001234567', expected: '6001234567' },
    { input: '7021556677', expected: '7021556677' },
    { input: '8123450987', expected: '8123450987' },
    { input: '+91 98201 12233', expected: '9820112233' },
    { input: '919820112233', expected: '9820112233' },
    { input: '09820112233', expected: '9820112233' },
  ];
  for (const { input, expected } of validPhones) {
    const be = backendValidateIndianMobile(input);
    const fe = frontendScript.validateIndianMobile(input);
    assert.strictEqual(be.valid, true, `Backend must accept "${input}"`);
    assert.strictEqual(be.phone, expected, `Backend normalized phone mismatch for "${input}"`);
    assert.strictEqual(fe.valid, true, `Frontend must accept "${input}"`);
    assert.strictEqual(fe.digits, expected, `Frontend normalized phone mismatch for "${input}"`);
  }

  assert.strictEqual(frontendScript.normalizeIndianMobileInput('+91 98201-12233'), '9820112233');
  assert.strictEqual(frontendScript.normalizeIndianMobileInput('88888888888888').length, 10);
  console.log('✓ Test 1 passed: Shared frontend & backend strict 10-digit Indian mobile validation');

  // -------------------------------------------------------------------------
  // TEST 2: Backend COD & Razorpay Endpoints Reject Invalid Mobile (400 Bad Request)
  // -------------------------------------------------------------------------
  resetDb();
  const prod = await Product.create({ name: 'Wireless Earbuds', price: 500, stock: 20 });
  const buyer = await User.create({
    name: 'Zaid Khan',
    email: 'zaid@test.com',
    phone: '',
    walletBalance: 50,
    walletRedemptionAllowed: true,
  });

  for (const badPhone of ['898324', '8888888888', '9876543210', '88888888888888', '5123456789', '']) {
    const codRes = await invokeHandler(orderController.createOrder, {
      user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
      body: {
        paymentMethod: 'COD',
        orderItems: [{ productId: prod._id, quantity: 1 }],
        shippingAddress: {
          street: '14 MG Road, Camp',
          city: 'Mumbai',
          state: 'Maharashtra',
          zipCode: '400001',
          phone: badPhone,
        },
        deliveryPincode: '400001',
      },
    });
    assert.strictEqual(codRes.status, 400, `COD endpoint must reject "${badPhone}" with 400`);
    assert.strictEqual(codRes.body.message, 'Please enter a valid 10-digit Indian mobile number');

    const rzpRes = await invokeHandler(paymentController.checkout, {
      user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
      body: {
        orderItems: [{ productId: prod._id, quantity: 1 }],
        shippingAddress: {
          street: '14 MG Road, Camp',
          city: 'Mumbai',
          state: 'Maharashtra',
          zipCode: '400001',
          phone: badPhone,
        },
        deliveryPincode: '400001',
      },
    });
    assert.strictEqual(rzpRes.status, 400, `Razorpay checkout endpoint must reject "${badPhone}" with 400`);
    assert.strictEqual(rzpRes.body.message, 'Please enter a valid 10-digit Indian mobile number');
  }
  assert.strictEqual(db.orders.length, 0, 'No DB order should be created for invalid phone numbers');
  console.log('✓ Test 2 passed: COD and Razorpay endpoints enforce strict 10-digit Indian mobile validation');

  // -------------------------------------------------------------------------
  // TEST 3: Frontend Field-Specific Checkout Form Validator Messages
  // -------------------------------------------------------------------------
  const baseValidForm = {
    street: 'Flat 402, Noor Residency',
    city: 'Bhiwandi',
    state: 'Maharashtra',
    zipCode: '421302',
    phone: '9820112233',
    paymentMethod: 'RAZORPAY',
    deliverySpeed: 'standard',
  };

  const missingCity = frontendScript.validateCheckoutFormFields({ ...baseValidForm, city: '' });
  assert.strictEqual(missingCity.valid, false);
  assert.strictEqual(missingCity.issues.length, 1);
  assert.strictEqual(missingCity.issues[0].fieldId, 'shipping-city');
  assert.strictEqual(missingCity.toastMessage, 'Please enter your City');

  const missingPhone = frontendScript.validateCheckoutFormFields({ ...baseValidForm, phone: '' });
  assert.strictEqual(missingPhone.valid, false);
  assert.strictEqual(missingPhone.issues.length, 1);
  assert.strictEqual(missingPhone.issues[0].fieldId, 'shipping-phone');
  assert.strictEqual(missingPhone.toastMessage, 'Please enter your Mobile Number');

  const invalidPhone = frontendScript.validateCheckoutFormFields({ ...baseValidForm, phone: '8888888888' });
  assert.strictEqual(invalidPhone.valid, false);
  assert.strictEqual(invalidPhone.issues.length, 1);
  assert.strictEqual(invalidPhone.toastMessage, 'Please enter a valid 10-digit Mobile Number');

  const missingCityAndPhone = frontendScript.validateCheckoutFormFields({
    ...baseValidForm,
    city: '',
    phone: '',
  });
  assert.strictEqual(missingCityAndPhone.valid, false);
  assert.strictEqual(missingCityAndPhone.issues.length, 2);
  assert.strictEqual(missingCityAndPhone.toastMessage, 'Please fill in: City, Mobile Number');

  const validWithPrefix = frontendScript.validateCheckoutFormFields({
    ...baseValidForm,
    phone: '+91 98201 12233',
  });
  assert.strictEqual(validWithPrefix.valid, true);
  assert.strictEqual(validWithPrefix.normalizedPhone, '9820112233');
  console.log('✓ Test 3 passed: Exact field-specific Checkout validator messages (single vs multi-field)');

  // -------------------------------------------------------------------------
  // TEST 4: Razorpay Cancel -> Immediate Retry Never Blocked + Wallet Integrity
  // -------------------------------------------------------------------------
  resetDb();
  const item = await Product.create({ name: 'Power Bank', price: 500, stock: 10 });
  const rzpBuyer = await User.create({
    name: 'Imran',
    email: 'imran@test.com',
    phone: '9820112233',
    walletBalance: 50,
    walletRedemptionAllowed: true,
  });

  // Step A: Customer clicks Place Order (Razorpay) -> creates DB order #1 & deducts ₹50 wallet
  const attempt1 = await invokeHandler(paymentController.checkout, {
    user: { _id: rzpBuyer._id, id: String(rzpBuyer._id), role: 'user' },
    body: {
      orderItems: [{ productId: item._id, quantity: 1 }],
      shippingAddress: {
        street: '14 MG Road, Camp',
        city: 'Mumbai',
        state: 'Maharashtra',
        zipCode: '400001',
        phone: '9820112233',
      },
      deliveryPincode: '400001',
      useWalletBalance: true,
      idempotencyKey: 'idem-attempt-1',
    },
  });
  assert.strictEqual(attempt1.status, 200);
  const order1Id = attempt1.body.dbOrderId;
  assert.strictEqual((await User.findById(rzpBuyer._id)).walletBalance, 0, 'Wallet ₹50 deducted during pending checkout');

  // Step B: Customer dismisses Razorpay popup -> frontend fires cancel-attempt
  const cancelRes = await invokeHandler(paymentController.cancelPaymentAttempt, {
    user: { _id: rzpBuyer._id, id: String(rzpBuyer._id), role: 'user' },
    body: { orderId: order1Id, reason: 'modal_dismissed' },
  });
  assert.strictEqual(cancelRes.status, 200);
  assert.strictEqual(cancelRes.body.cancelled, true);
  assert.strictEqual(cancelRes.body.walletRefunded, true);
  assert.strictEqual((await Order.findById(order1Id)).orderStatus, 'Cancelled');
  assert.strictEqual((await User.findById(rzpBuyer._id)).walletBalance, 50, 'Wallet ₹50 refunded when Razorpay cancelled');

  // Step C: Customer retries immediately (even with edited phone & fresh key OR same key!)
  const attempt2 = await invokeHandler(paymentController.checkout, {
    user: { _id: rzpBuyer._id, id: String(rzpBuyer._id), role: 'user' },
    body: {
      orderItems: [{ productId: item._id, quantity: 1 }],
      shippingAddress: {
        street: '14 MG Road, Camp',
        city: 'Mumbai',
        state: 'Maharashtra',
        zipCode: '400001',
        phone: '9820112244',
      },
      deliveryPincode: '400001',
      useWalletBalance: true,
      idempotencyKey: 'idem-attempt-2',
    },
  });
  assert.strictEqual(attempt2.status, 200, 'Retry after Razorpay cancel must NEVER fail with 409');
  assert.notStrictEqual(String(attempt2.body.dbOrderId), String(order1Id));
  assert.strictEqual((await User.findById(rzpBuyer._id)).walletBalance, 0, 'Wallet re-applied cleanly to attempt 2');

  // Step D: Even if /cancel-attempt did NOT reach server for attempt2 (network drop/page close),
  // retrying again with a new idempotencyKey automatically supersedes unpaid attempt2 without 409!
  const attempt3 = await invokeHandler(paymentController.checkout, {
    user: { _id: rzpBuyer._id, id: String(rzpBuyer._id), role: 'user' },
    body: {
      orderItems: [{ productId: item._id, quantity: 1 }],
      shippingAddress: {
        street: '14 MG Road, Camp',
        city: 'Mumbai',
        state: 'Maharashtra',
        zipCode: '400001',
        phone: '9820112244',
      },
      deliveryPincode: '400001',
      useWalletBalance: true,
      idempotencyKey: 'idem-attempt-3',
    },
  });
  assert.strictEqual(attempt3.status, 200, 'Abandoned unpaid Razorpay attempt must be cleanly superseded without 409');
  const order2Doc = await Order.findById(attempt2.body.dbOrderId);
  assert.strictEqual(order2Doc.orderStatus, 'Cancelled', 'Abandoned unpaid attempt 2 marked Cancelled');
  assert.strictEqual((await User.findById(rzpBuyer._id)).walletBalance, 0, 'Wallet held once (refunded attempt2 before attempt3 deduction)');

  // Step E: Genuine paid order duplicate within 45s MUST still block double-charge with 409!
  const order3Id = attempt3.body.dbOrderId;
  await Order.findByIdAndUpdate(order3Id, {
    $set: { isPaid: true, paymentStatus: 'paid', orderStatus: 'Processing' },
  });
  const paidDuplicateAttempt = await invokeHandler(paymentController.checkout, {
    user: { _id: rzpBuyer._id, id: String(rzpBuyer._id), role: 'user' },
    body: {
      orderItems: [{ productId: item._id, quantity: 1 }],
      shippingAddress: {
        street: '14 MG Road, Camp',
        city: 'Mumbai',
        state: 'Maharashtra',
        zipCode: '400001',
        phone: '9820112244',
      },
      deliveryPincode: '400001',
      idempotencyKey: 'idem-attempt-4-after-paid',
    },
  });
  assert.strictEqual(paidDuplicateAttempt.status, 409, 'Already-paid Razorpay order within 45s must still guard against accidental double charge');
  console.log('✓ Test 4 passed: Razorpay cancel/retry flow, unpaid attempt superseding, wallet integrity & paid-duplicate guard');
}

runTests()
  .then(() => {
    console.log('\nAll Checkout Validation & Razorpay Retry verification tests passed.');
    process.exit(0);
  })
  .catch((err) => {
    console.error('\nTest failure:', err);
    process.exit(1);
  });
