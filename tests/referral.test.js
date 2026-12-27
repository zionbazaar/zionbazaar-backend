'use strict';

const assert = require('assert');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.ZB_SKIP_DB_CONNECT = '1';
process.env.JWT_SECRET = 'test-jwt-secret-for-referral-unit-suite';
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
process.env.SHIPROCKET_WEBHOOK_TOKEN = 'sr_test_webhook_token';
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
    if (Array.isArray(cur) && /^\d+$/.test(p)) {
      cur = cur[Number(p)];
    } else {
      cur = cur[p];
    }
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
    if (expected && typeof expected === 'object' && !(expected instanceof mongoose.Types.ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
      if ('$ne' in expected) {
        if (expected.$ne === null ? (actual === null || actual === undefined) : valuesEqual(actual, expected.$ne)) return false;
      }
      if ('$gt' in expected) {
        if (!(Number(actual) > Number(expected.$gt))) return false;
      }
      if ('$gte' in expected) {
        if (!(Number(actual) >= Number(expected.$gte))) return false;
      }
      if ('$in' in expected) {
        if (!expected.$in.some((item) => valuesEqual(actual, item))) return false;
      }
      if ('$exists' in expected) {
        const exists = actual !== undefined;
        if (Boolean(expected.$exists) !== exists) return false;
      }
      if ('$regex' in expected) {
        const rx = new RegExp(expected.$regex, expected.$options || '');
        if (!rx.test(String(actual || ''))) return false;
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
  const target = doc;
  if (update.$setOnInsert && doc.__isNewInsert) {
    for (const [k, v] of Object.entries(update.$setOnInsert)) setByPath(target, k, v);
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) setByPath(target, k, v);
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      const cur = Number(getByPath(target, k) || 0);
      setByPath(target, k, cur + Number(delta));
    }
  }
  if (update.$push) {
    for (const [k, entry] of Object.entries(update.$push)) {
      const arr = getByPath(target, k);
      const nextArr = Array.isArray(arr) ? arr : [];
      const item = clone(entry);
      if (item && typeof item === 'object' && !item._id) item._id = new mongoose.Types.ObjectId();
      if (item && typeof item === 'object' && !item.createdAt) item.createdAt = new Date();
      nextArr.push(item);
      setByPath(target, k, nextArr);
    }
  }
  if (update.$pull) {
    for (const [k, pullCond] of Object.entries(update.$pull)) {
      const arr = getByPath(target, k);
      if (Array.isArray(arr)) {
        setByPath(
          target,
          k,
          arr.filter((el) => !matchesCondition(el, pullCond))
        );
      }
    }
  }
  const topKeys = Object.keys(update).filter((k) => !k.startsWith('$'));
  for (const k of topKeys) setByPath(target, k, update[k]);
  target.updatedAt = new Date();
  return target;
}

function makeQuery(resultFn) {
  const q = {
    _sort: null,
    _limit: null,
    select() { return q; },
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

function createCollectionMock(store, defaultsFn, attachMethodsFn = null) {
  const wrapDoc = (raw) => {
    if (!raw) return null;
    const doc = clone(raw);
    if (attachMethodsFn) attachMethodsFn(doc);
    doc.save = async () => {
      const idx = store.findIndex((d) => String(d._id) === String(doc._id));
      const clean = clone(doc);
      delete clean.save;
      delete clean.toObject;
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
              const cmp = (av instanceof Date ? av.getTime() : Number(av || 0)) - (bv instanceof Date ? bv.getTime() : Number(bv || 0));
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
    async countDocuments(cond = {}) {
      return store.filter((d) => matchesCondition(d, cond)).length;
    },
    async create(payload) {
      const base = defaultsFn(payload);
      if (base.referralCode && store.some((d) => d.referralCode && d.referralCode === base.referralCode)) {
        const err = new Error('Duplicate key');
        err.code = 11000;
        throw err;
      }
      store.push(base);
      return wrapDoc(base);
    },
    findOneAndUpdate(cond = {}, update = {}, opts = {}) {
      return makeQuery(() => {
        let idx = store.findIndex((d) => matchesCondition(d, cond));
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
const AdminAuditLog = require('../models/AdminAuditLog');
const Product = require('../models/Product');
const Cart = require('../models/Cart');
const SiteConfig = require('../models/SiteConfig');

const db = {
  users: [],
  orders: [],
  referralSettings: [],
  auditLogs: [],
  products: [],
  carts: [],
  siteConfigs: [],
};

function bindCollectionMock(model, store, defaultsFn, attachMethodsFn) {
  const mock = createCollectionMock(store, defaultsFn, attachMethodsFn);
  for (const [k, v] of Object.entries(mock)) {
    model[k] = typeof v === 'function' ? v.bind(mock) : v;
  }
}

bindCollectionMock(
  User,
  db.users,
  (p = {}) => ({
    _id: p._id || new mongoose.Types.ObjectId(),
    name: p.name || '',
    email: String(p.email || '').toLowerCase(),
    password: p.password || '',
    phone: p.phone || '',
    role: p.role || 'user',
    isBlocked: Boolean(p.isBlocked),
    blockReason: p.blockReason || '',
    googleId: p.googleId || undefined,
    authProvider: p.authProvider || 'local',
    avatar: p.avatar || '',
    emailVerified: Boolean(p.emailVerified),
    addresses: Array.isArray(p.addresses) ? p.addresses : [],
    referralCode: p.referralCode ? String(p.referralCode).toUpperCase() : undefined,
    referredBy: p.referredBy || null,
    referralSignupRewarded: Boolean(p.referralSignupRewarded),
    referralFirstOrderRewarded: Boolean(p.referralFirstOrderRewarded),
    walletBalance: Number(p.walletBalance || 0),
    walletRedemptionAllowed: p.walletRedemptionAllowed !== undefined ? Boolean(p.walletRedemptionAllowed) : true,
    walletFrozenReason: p.walletFrozenReason || '',
    walletTransactions: Array.isArray(p.walletTransactions) ? p.walletTransactions : [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...(p.__isNewInsert ? { __isNewInsert: true } : {}),
  }),
  (doc) => {
    doc.comparePassword = async (entered) => entered === doc.password;
  }
);

User.aggregate = async (pipeline = []) => {
  // Supports the two User.aggregate calls in referralController.getAdminReferralOverview
  const hasReferredMatch = pipeline.some((st) => st.$match && st.$match.referredBy);
  if (hasReferredMatch) {
    const counts = new Map();
    for (const u of db.users) {
      if (u.referredBy) {
        const key = String(u.referredBy);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    return Array.from(counts.entries()).map(([id, count]) => ({ _id: id, count }));
  }
  let activeWalletLiability = 0;
  let totalCashbackIssued = 0;
  let totalRedeemed = 0;
  let totalRevoked = 0;
  for (const u of db.users) {
    activeWalletLiability += Number(u.walletBalance || 0);
    for (const tx of u.walletTransactions || []) {
      const amt = Number(tx.amount || 0);
      if (tx.type === 'credit') totalCashbackIssued += amt;
      else if (tx.type === 'debit') totalRedeemed += amt;
      else if (tx.type === 'revoke') totalRevoked += amt;
    }
  }
  return [{ _id: null, activeWalletLiability, totalCashbackIssued, totalRedeemed, totalRevoked }];
};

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
  shippingFee: Number(p.shippingFee || 0),
  taxPrice: Number(p.taxPrice || 0),
  walletDiscount: Number(p.walletDiscount || 0),
  totalPrice: Number(p.totalPrice || 0),
  orderStatus: p.orderStatus || 'Processing',
  isPaid: Boolean(p.isPaid),
  isDelivered: Boolean(p.isDelivered),
  deliveredAt: p.deliveredAt || null,
  deliveryMode: p.deliveryMode || 'standard',
  deliveryType: p.deliveryType || 'shiprocket_surface',
  shippingMode: p.shippingMode || 'shiprocket_surface',
  codConfirmationStatus: p.codConfirmationStatus || 'not_required',
  awbCode: p.awbCode || '',
  trackingHistory: Array.isArray(p.trackingHistory) ? p.trackingHistory : [],
  idempotencyKey: p.idempotencyKey,
  createdAt: new Date(),
  updatedAt: new Date(),
}));

bindCollectionMock(ReferralSettings, db.referralSettings, (p = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  key: 'default',
  showCashbackProgram: true,
  autoCreditEnabled: true,
  allowCheckoutRedemption: true,
  signupBonus: 25,
  firstOrderBonus: 25,
  minFirstOrderAmount: 199,
  maxRedeemPerOrder: 50,
  ...p,
}));

bindCollectionMock(AdminAuditLog, db.auditLogs, (p = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  ...p,
  createdAt: new Date(),
}));
AdminAuditLog.deleteMany = async () => ({ deletedCount: 0 });

bindCollectionMock(Product, db.products, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  name: p.name || 'Test Product',
  price: Number(p.price || 300),
  discountPrice: p.discountPrice,
  stock: Number(p.stock ?? 50),
  sold: Number(p.sold || 0),
  images: [{ url: 'https://example.com/item.jpg' }],
  isHidden: false,
  ...p,
}));

bindCollectionMock(Cart, db.carts, (p = {}) => ({
  _id: p._id || new mongoose.Types.ObjectId(),
  user: p.user,
  items: p.items || [],
  totalAmount: Number(p.totalAmount || 0),
}));

// Stub SiteConfig & compliance & quote modules so order/payment tests don't call external Shiprocket/Razorpay HTTP
const productCompliance = require('../utils/productCompliance');
productCompliance.getCachedComplianceState = async () => ({
  siteConfig: {
    key: 'default',
    maintenanceMode: { enabled: false },
    checkoutRules: { codEnabled: true, onlineEnabled: true, minOrderAmount: 0, maxCodAmount: 0, freeShippingThreshold: 0 },
    shippingEngine: {
      minOrderValueEnabled: false,
      minOrderValue: 0,
      requireAdminCodConfirmation: false,
      codRules: { enabled: true },
      localZone: { enabled: false },
      allIndiaFreeDelivery: { enabled: false, threshold: 999 },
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

// Mock Razorpay SDK
const Razorpay = require('razorpay');
const origOrdersCreate = Razorpay.prototype;
require.cache[require.resolve('razorpay')].exports = function MockRazorpay() {
  return {
    orders: {
      create: async (opts) => ({
        id: `order_rzp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        amount: opts.amount,
        currency: opts.currency || 'INR',
        notes: opts.notes || {},
      }),
    },
  };
};

// Mock google-auth-library for Google Sign-In signup test
const { OAuth2Client } = require('google-auth-library');
let mockGooglePayload = null;
OAuth2Client.prototype.verifyIdToken = async () => ({
  getPayload: () => mockGooglePayload,
});

// Load Controllers & Services AFTER mocks are wired
const authController = require('../controllers/authController');
const referralController = require('../controllers/referralController');
const orderController = require('../controllers/orderController');
const paymentController = require('../controllers/paymentController');
const adminController = require('../controllers/adminController');
const shippingController = require('../controllers/shippingController');
const referralService = require('../utils/referralService');

function invokeHandler(handler, { body = {}, query = {}, params = {}, headers = {}, user = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = { body, query, params, headers, user };
    const res = {
      statusCode: 200,
      headers: {},
      set(k, v) { this.headers[k] = v; },
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    Promise.resolve(handler(req, res, (err) => {
      if (err) {
        resolve({ status: err.statusCode || 500, body: { success: false, message: err.message } });
      }
    })).catch(reject);
  });
}

function resetDb() {
  db.users.length = 0;
  db.orders.length = 0;
  db.referralSettings.length = 0;
  db.auditLogs.length = 0;
  db.products.length = 0;
  db.carts.length = 0;
}

async function runTests() {
  // -------------------------------------------------------------------------
  // TEST 1: Referral code generation, ₹25 signup credit & self-referral blocking
  // -------------------------------------------------------------------------
  resetDb();
  const r1 = await invokeHandler(authController.register, {
    body: {
      name: 'Referrer Alice',
      email: 'alice@example.com',
      password: 'password123',
      phone: '9876543210',
    },
  });
  assert.strictEqual(r1.status, 201);
  assert.ok(/^ZION[A-Z0-9]{6}$/.test(r1.body.user.referralCode), 'Referrer should get unique ZIONxxxxxx code');
  const aliceId = r1.body.user._id;
  const aliceCode = r1.body.user.referralCode;

  // Self-referral attempt (same phone formatted with +91) during signup -> must NOT credit Alice
  const selfPhoneSignup = await invokeHandler(authController.register, {
    body: {
      name: 'Alice Clone',
      email: 'alice.clone@example.com',
      password: 'password123',
      phone: '+91 98765 43210',
      referralCode: aliceCode,
    },
  });
  assert.strictEqual(selfPhoneSignup.status, 201);
  let aliceDoc = await User.findById(aliceId);
  assert.strictEqual(aliceDoc.walletBalance, 0, 'Self-referral by phone must not credit referrer');

  // Strict POST /api/referral/apply self-referral block by userId/email
  const selfApply = await invokeHandler(referralController.applyReferralCode, {
    user: { _id: aliceId, id: aliceId },
    body: { referralCode: aliceCode },
  });
  assert.strictEqual(selfApply.status, 400);
  assert.strictEqual(selfApply.body.code, 'SELF_REFERRAL');

  // Genuine friend Bob signs up with Alice's referral code -> +₹25 signup cashback
  const bobReg = await invokeHandler(authController.register, {
    body: {
      name: 'Friend Bob',
      email: 'bob@example.com',
      password: 'password123',
      phone: '9811112222',
      referralCode: aliceCode,
    },
  });
  assert.strictEqual(bobReg.status, 201);
  assert.strictEqual(bobReg.body.referralApplied, true);
  aliceDoc = await User.findById(aliceId);
  const bobDoc = await User.findById(bobReg.body.user._id);
  assert.strictEqual(String(bobDoc.referredBy), String(aliceId));
  assert.strictEqual(bobDoc.referralSignupRewarded, true);
  assert.strictEqual(aliceDoc.walletBalance, 25, 'Referrer should receive ₹25 on friend signup');
  assert.strictEqual(aliceDoc.walletTransactions[0].reason, 'Referral Signup Cashback (+₹25)');

  // Google Sign-In new user with referral code -> +₹25 signup cashback
  process.env.GOOGLE_CLIENT_ID = 'mock-google-client-id';
  mockGooglePayload = {
    sub: 'google-sub-charlie',
    email: 'charlie@example.com',
    email_verified: true,
    name: 'Google Charlie',
    picture: 'https://example.com/charlie.jpg',
  };
  const charlieGoogle = await invokeHandler(authController.googleAuth, {
    body: { credential: 'mock-id-token', referralCode: aliceCode },
  });
  assert.strictEqual(charlieGoogle.status, 200);
  aliceDoc = await User.findById(aliceId);
  assert.strictEqual(aliceDoc.walletBalance, 50, 'Google new-user signup with referralCode should credit +₹25');
  console.log('✓ Test 1 passed: Referral code generation, ₹25 signup credit (local & Google), and self-referral blocking');

  // -------------------------------------------------------------------------
  // TEST 2: ₹25 first-order-delivered credit (min ₹199) & double-credit idempotency
  // -------------------------------------------------------------------------
  resetDb();
  const alice = await User.create({
    name: 'Alice',
    email: 'alice@test.com',
    password: 'pw',
    phone: '9876543210',
    referralCode: 'ZIONALICE1',
  });
  const bob = await User.create({
    name: 'Bob',
    email: 'bob@test.com',
    password: 'pw',
    phone: '9123456789',
    referralCode: 'ZIONBOB123',
    referredBy: alice._id,
    referralSignupRewarded: true,
  });

  // Order 1: ₹100 (< ₹199 minFirstOrderAmount) delivered -> NO ₹25 credit
  const cheapOrder = await Order.create({
    user: bob._id,
    orderItems: [{ product: new mongoose.Types.ObjectId(), name: 'Cheap Item', quantity: 1, price: 100 }],
    itemsPrice: 100,
    shippingPrice: 40,
    totalPrice: 140,
    paymentMethod: 'COD',
    orderStatus: 'Shipped',
  });
  const cheapRes = await invokeHandler(adminController.updateOrderStatus, {
    params: { id: String(cheapOrder._id) },
    body: { orderStatus: 'Delivered' },
  });
  assert.strictEqual(cheapRes.status, 200);
  assert.strictEqual((await User.findById(alice._id)).walletBalance, 0, 'Orders below ₹199 must not unlock first-order bonus');

  // Order 2: ₹250 (>= ₹199) delivered via Admin + duplicate Shiprocket webhook retries -> credit ₹25 ONCE ONLY
  const validOrder = await Order.create({
    user: bob._id,
    orderItems: [{ product: new mongoose.Types.ObjectId(), name: 'Valid Item', quantity: 1, price: 250 }],
    itemsPrice: 250,
    shippingPrice: 0,
    totalPrice: 250,
    paymentMethod: 'COD',
    orderStatus: 'Shipped',
    awbCode: 'AWB12345',
  });

  // Simulate concurrent Admin Delivered + Shiprocket Webhook Delivered retries
  await Promise.all([
    invokeHandler(adminController.updateOrderStatus, {
      params: { id: String(validOrder._id) },
      body: { orderStatus: 'Delivered' },
    }),
    invokeHandler(shippingController.shiprocketWebhook, {
      headers: { 'x-api-key': process.env.SHIPROCKET_WEBHOOK_TOKEN },
      body: { awb: 'AWB12345', current_status: 'Delivered' },
    }),
    invokeHandler(shippingController.shiprocketWebhook, {
      headers: { 'x-api-key': process.env.SHIPROCKET_WEBHOOK_TOKEN },
      body: { awb: 'AWB12345', current_status: 'Delivered' },
    }),
  ]);

  const aliceAfterFirstOrder = await User.findById(alice._id);
  const bobAfterFirstOrder = await User.findById(bob._id);
  assert.strictEqual(aliceAfterFirstOrder.walletBalance, 25, 'Exactly ₹25 must be credited even under concurrent webhook/admin retries');
  assert.strictEqual(aliceAfterFirstOrder.walletTransactions.length, 1);
  assert.strictEqual(aliceAfterFirstOrder.walletTransactions[0].reason, 'Referral First Order Cashback (+₹25)');
  assert.strictEqual(bobAfterFirstOrder.referralFirstOrderRewarded, true);
  console.log('✓ Test 2 passed: ₹25 first-order-delivered credit (min ₹199) & atomic idempotency against double-credit');

  // -------------------------------------------------------------------------
  // TEST 3: Global Admin Toggles (showCashbackProgram, autoCreditEnabled, allowCheckoutRedemption)
  // -------------------------------------------------------------------------
  resetDb();
  const prod = await Product.create({ name: 'Headphones', price: 500, stock: 10 });
  const buyer = await User.create({
    name: 'Buyer',
    email: 'buyer@test.com',
    password: 'pw',
    phone: '9988776655',
    referralCode: 'ZIONBUYER1',
    walletBalance: 50,
    walletRedemptionAllowed: true,
  });

  // Turn OFF autoCreditEnabled -> signup with referral code links referredBy but gives ₹0
  const adminRoleUser = { _id: new mongoose.Types.ObjectId(), id: 'admin1', email: 'admin@test.com', role: 'admin' };
  await invokeHandler(referralController.updateAdminReferralSettings, {
    user: adminRoleUser,
    body: { autoCreditEnabled: false, allowCheckoutRedemption: false, showCashbackProgram: true },
  });

  const regWhenAutoOff = await invokeHandler(authController.register, {
    body: {
      name: 'New Friend',
      email: 'nf@test.com',
      password: 'password123',
      phone: '9777777777',
      referralCode: 'ZIONBUYER1',
    },
  });
  assert.strictEqual(regWhenAutoOff.status, 201);
  assert.strictEqual((await User.findById(buyer._id)).walletBalance, 50, 'autoCreditEnabled=false must skip automatic ₹25 credit');

  // Attempt checkout with useWalletBalance=true when allowCheckoutRedemption=false -> REJECTED!
  const blockedCheckoutRes = await invokeHandler(orderController.createOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      orderItems: [{ productId: prod._id, quantity: 1 }],
      shippingAddress: { street: 'MG Road', city: 'Mumbai', state: 'Maharashtra', zipCode: '400001', phone: '9988776655' },
      deliveryPincode: '400001',
      useWalletBalance: true,
    },
  });
  assert.strictEqual(blockedCheckoutRes.status, 400);
  assert.match(blockedCheckoutRes.body.message, /disabled/i);
  assert.strictEqual((await User.findById(buyer._id)).walletBalance, 50, 'Wallet balance must remain untouched when checkout redemption is OFF');

  // Public /api/referral/config reflects showCashbackProgram toggle
  await invokeHandler(referralController.updateAdminReferralSettings, {
    user: adminRoleUser,
    body: { showCashbackProgram: false, allowCheckoutRedemption: true },
  });
  const pubCfg = await invokeHandler(referralController.getReferralConfig);
  assert.strictEqual(pubCfg.body.showCashbackProgram, false);
  const blockedByShowOff = await invokeHandler(orderController.createOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      orderItems: [{ productId: prod._id, quantity: 1 }],
      shippingAddress: { street: 'MG Road', city: 'Mumbai', state: 'Maharashtra', zipCode: '400001', phone: '9988776655' },
      deliveryPincode: '400001',
      useWalletBalance: true,
    },
  });
  assert.strictEqual(blockedByShowOff.status, 400);
  console.log('✓ Test 3 passed: Global Admin toggles (showCashbackProgram, autoCreditEnabled, allowCheckoutRedemption)');

  // -------------------------------------------------------------------------
  // TEST 4: Per-user Admin block (walletRedemptionAllowed: false) & 1-click revoke -> ₹0
  // -------------------------------------------------------------------------
  await invokeHandler(referralController.updateAdminReferralSettings, {
    user: adminRoleUser,
    body: { showCashbackProgram: true, autoCreditEnabled: true, allowCheckoutRedemption: true },
  });

  const toggleRes = await invokeHandler(referralController.toggleUserWalletRedemption, {
    user: adminRoleUser,
    params: { userId: String(buyer._id) },
    body: { walletRedemptionAllowed: false, reason: 'Suspicious self-referrals' },
  });
  assert.strictEqual(toggleRes.status, 200);
  assert.strictEqual(toggleRes.body.user.walletRedemptionAllowed, false);

  const summaryBlocked = await invokeHandler(referralController.getReferralSummary, {
    user: { _id: buyer._id, id: String(buyer._id) },
  });
  assert.strictEqual(summaryBlocked.body.canRedeemNow, false);

  const userBlockedCheckout = await invokeHandler(orderController.createOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      orderItems: [{ productId: prod._id, quantity: 1 }],
      shippingAddress: { street: 'MG Road', city: 'Mumbai', state: 'Maharashtra', zipCode: '400001', phone: '9988776655' },
      deliveryPincode: '400001',
      useWalletBalance: true,
    },
  });
  assert.strictEqual(userBlockedCheckout.status, 403);

  // 1-click revoke resets wallet balance to ₹0 & logs revoke transaction
  const revokeRes = await invokeHandler(referralController.revokeUserWalletCashback, {
    user: adminRoleUser,
    params: { userId: String(buyer._id) },
    body: { reason: 'Fraud clawback' },
  });
  assert.strictEqual(revokeRes.status, 200);
  assert.strictEqual(revokeRes.body.revokedAmount, 50);
  assert.strictEqual(revokeRes.body.user.walletBalance, 0);
  const buyerAfterRevoke = await User.findById(buyer._id);
  assert.strictEqual(buyerAfterRevoke.walletTransactions[0].type, 'revoke');
  assert.strictEqual(buyerAfterRevoke.walletTransactions[0].amount, 50);
  console.log('✓ Test 4 passed: Per-user Admin block & 1-click revoke resetting wallet to ₹0');

  // -------------------------------------------------------------------------
  // TEST 5: Checkout wallet deduction math (COD & Razorpay + cap + adjust restore)
  // -------------------------------------------------------------------------
  // Restore ₹75 via Admin adjust
  const adjustRes = await invokeHandler(referralController.adjustUserWalletCashback, {
    user: adminRoleUser,
    params: { userId: String(buyer._id) },
    body: { type: 'credit', amount: 75, reason: 'Restored genuine customer balance' },
  });
  assert.strictEqual(adjustRes.status, 200);
  assert.strictEqual(adjustRes.body.user.walletBalance, 75);

  // Re-enable buyer redemption
  await invokeHandler(referralController.toggleUserWalletRedemption, {
    user: adminRoleUser,
    params: { userId: String(buyer._id) },
    body: { walletRedemptionAllowed: true },
  });

  // Cap maxRedeemPerOrder is 50; item price 500 + shipping 40 = 540 -> discount 50 -> total 490
  const rzpCheckoutRes = await invokeHandler(paymentController.checkout, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      orderItems: [{ productId: prod._id, quantity: 1 }],
      shippingAddress: { street: 'MG Road', city: 'Mumbai', state: 'Maharashtra', zipCode: '400001', phone: '9988776655' },
      deliveryPincode: '400001',
      useWalletBalance: true,
    },
  });
  assert.strictEqual(rzpCheckoutRes.status, 200);
  assert.strictEqual(rzpCheckoutRes.body.pricing.walletDiscount, 50, 'Wallet discount must respect maxRedeemPerOrder=50');
  assert.strictEqual(rzpCheckoutRes.body.pricing.totalPrice, 490, '500 + 40 - 50 = 490');
  assert.strictEqual(rzpCheckoutRes.body.order.amount, 49000, 'Razorpay amount in paise must reflect wallet discount');
  assert.strictEqual((await User.findById(buyer._id)).walletBalance, 25, '75 - 50 = 25 remaining');

  // Set maxRedeemPerOrder=0 (unlimited) and place COD order with remaining ₹25
  await invokeHandler(referralController.updateAdminReferralSettings, {
    user: adminRoleUser,
    body: { maxRedeemPerOrder: 0 },
  });
  const codOrderRes = await invokeHandler(orderController.createOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      orderItems: [{ productId: prod._id, quantity: 1 }],
      shippingAddress: { street: 'MG Road', city: 'Mumbai', state: 'Maharashtra', zipCode: '400001', phone: '9988776655' },
      deliveryPincode: '400001',
      useWalletBalance: true,
    },
  });
  assert.strictEqual(codOrderRes.status, 201);
  assert.strictEqual(codOrderRes.body.order.walletDiscount, 25);
  assert.strictEqual(codOrderRes.body.order.totalPrice, 515);
  assert.strictEqual((await User.findById(buyer._id)).walletBalance, 0);

  // Admin Overview stats verification
  const adminOverview = await invokeHandler(referralController.getAdminReferralOverview, {
    user: adminRoleUser,
    query: {},
  });
  assert.strictEqual(adminOverview.status, 200);
  assert.strictEqual(adminOverview.body.stats.totalCashbackIssued, 75);
  assert.strictEqual(adminOverview.body.stats.totalRedeemed, 75);
  assert.strictEqual(adminOverview.body.stats.totalRevoked, 50);
  assert.strictEqual(adminOverview.body.stats.activeWalletLiability, 0);

  // Verify frontend helpers loaded cleanly in Node
  const frontendScript = require('../../frontend/script.js');
  const sharePayload = frontendScript.buildReferSharePayload({
    referralCode: 'ZIONTEST99',
    signupBonus: 25,
    firstOrderBonus: 25,
    minFirstOrderAmount: 199,
  });
  assert.ok(sharePayload.waUrl.startsWith('https://wa.me/?text='));
  assert.ok(sharePayload.waText.includes('ZIONTEST99'));
  assert.ok(sharePayload.waText.includes('play.google.com/store/apps/details?id=in.zionbazaar.app'));

  console.log('✓ Test 5 passed: Checkout wallet deduction math (COD, Razorpay, cap, adjust, overview & frontend share builder)');
  console.log('\nALL 5 REFERRAL & CASHBACK WALLET TEST SUITES PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
