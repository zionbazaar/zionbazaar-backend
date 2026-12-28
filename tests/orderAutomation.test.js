'use strict';

const assert = require('assert');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.ZB_SKIP_DB_CONNECT = '1';
process.env.JWT_SECRET = 'test-jwt-secret-for-order-automation-suite';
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
      if (item && typeof item === 'object' && !item.timestamp && k === 'statusHistory') {
        item.timestamp = new Date();
      }
      if (item && typeof item === 'object' && !item._id && k === 'walletTransactions') {
        item._id = new mongoose.Types.ObjectId();
      }
      if (item && typeof item === 'object' && !item.createdAt && k === 'walletTransactions') {
        item.createdAt = new Date();
      }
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

function applySelectExclusion(doc, selectSpec) {
  if (!doc || typeof selectSpec !== 'string') return doc;
  const parts = selectSpec.trim().split(/\s+/);
  for (const p of parts) {
    if (p.startsWith('-') && p.length > 1) {
      delete doc[p.slice(1)];
    }
  }
  return doc;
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
      return makeQuery((q) => {
        const hit = store.find((d) => matchesCondition(d, cond));
        return hit ? applySelectExclusion(wrapDoc(hit), q._select) : null;
      });
    },
    findById(id) {
      return makeQuery((q) => {
        const hit = store.find((d) => String(d._id) === String(id));
        return hit ? applySelectExclusion(wrapDoc(hit), q._select) : null;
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
        return rows.map((r) => applySelectExclusion(wrapDoc(r), q._select));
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
      store.push(base);
      return wrapDoc(base);
    },
    findOneAndUpdate(cond = {}, update = {}, opts = {}) {
      return makeQuery((q) => {
        const idx = store.findIndex((d) => matchesCondition(d, cond));
        if (idx === -1) {
          if (!opts.upsert) return null;
          const inserted = defaultsFn({ __isNewInsert: true });
          applyUpdate(inserted, update);
          delete inserted.__isNewInsert;
          store.push(inserted);
          return applySelectExclusion(wrapDoc(inserted), q._select);
        }
        const updated = clone(store[idx]);
        applyUpdate(updated, update);
        store[idx] = updated;
        return applySelectExclusion(wrapDoc(updated), q._select);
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
  password: p.password || 'pw',
  phone: p.phone || '',
  role: p.role || 'user',
  isBlocked: Boolean(p.isBlocked),
  addresses: Array.isArray(p.addresses) ? p.addresses : [],
  referralCode: p.referralCode || undefined,
  referredBy: p.referredBy || null,
  referralSignupRewarded: Boolean(p.referralSignupRewarded),
  referralFirstOrderRewarded: Boolean(p.referralFirstOrderRewarded),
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
  shippingFee: Number(p.shippingFee || 0),
  taxPrice: Number(p.taxPrice || 0),
  walletDiscount: Number(p.walletDiscount || 0),
  totalPrice: Number(p.totalPrice || 0),
  orderStatus: p.orderStatus || 'Processing',
  statusHistory: Array.isArray(p.statusHistory) ? p.statusHistory : [],
  expectedDeliveryText: p.expectedDeliveryText || '',
  isPaid: Boolean(p.isPaid),
  isDelivered: Boolean(p.isDelivered),
  deliveredAt: p.deliveredAt || null,
  deliveryMode: p.deliveryMode || 'standard',
  deliveryType: p.deliveryType || 'shiprocket_surface',
  shippingMode: p.shippingMode || 'shiprocket_surface',
  codConfirmationStatus: p.codConfirmationStatus || 'not_required',
  shippingStatus: p.shippingStatus || 'Pending',
  localDelivery: p.localDelivery || { riderName: '', riderPhone: '', deliveryOtp: '', otpVerified: false },
  cancellation: p.cancellation || { cancelledAt: null, reason: '', stockRestored: false, walletRefunded: false },
  returnRequest: p.returnRequest || { status: 'None', type: 'Return', reason: '', note: '', requestedAt: null, resolvedAt: null, adminNote: '', refundedAmount: 0 },
  adminPrivateNote: p.adminPrivateNote || '',
  awbCode: p.awbCode || '',
  trackingHistory: Array.isArray(p.trackingHistory) ? p.trackingHistory : [],
  createdAt: p.createdAt || new Date(),
  updatedAt: p.updatedAt || new Date(),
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

bindCollectionMock(SiteConfig, db.siteConfigs, (p = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  key: 'default',
  storeIdentity: { whatsappNumber: '918530483318' },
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
  sku: p.sku || 'ZB-SKU-01',
  price: Number(p.price || 400),
  stock: Number(p.stock ?? 20),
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

// Stub compliance, shippingQuote & email/shiprocket side effects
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
      localZone: { enabled: true },
      allIndiaFreeDelivery: { enabled: false, threshold: 999 },
    },
    blockedKeywords: [],
  },
});
productCompliance.isProductAllowedByConfig = () => true;

let mockQuoteMode = 'surface';
const shippingQuote = require('../utils/shippingQuote');
shippingQuote.computeShippingQuote = async () => {
  if (mockQuoteMode === 'local_self') {
    return {
      deliveryPincode: '421302',
      paymentMethod: 'COD',
      defaultOptionId: 'local_self',
      codInfo: { allowed: true },
      options: [
        {
          id: 'local_self',
          mode: 'local',
          bypassShiprocket: true,
          rate: 30,
          shippingCharge: 30,
          courierName: 'Local Delivery (Bhiwandi)',
          eta: 'Same-Day / 2-4 hrs',
        },
      ],
      parcel: { billableWeightKg: 0.5, length: 15, breadth: 10, height: 10 },
    };
  }
  return {
    deliveryPincode: '400001',
    paymentMethod: 'COD',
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
  };
};

const orderFulfillment = require('../utils/orderFulfillment');
orderFulfillment.sendOrderConfirmationEmail = async () => {};
const shiprocketUtils = require('../utils/shiprocket');
shiprocketUtils.fulfillOrderWithShiprocket = async (order) => ({ success: true, order });

// Load controllers AFTER mocks are wired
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
      setHeader(k, v) { this.headers[k] = v; },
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
}

async function runTests() {
  // -------------------------------------------------------------------------
  // SUITE 1: Customer self-cancel on Processing vs Shipped/Delivered + idempotent stock & wallet refund
  // -------------------------------------------------------------------------
  resetDb();
  mockQuoteMode = 'surface';
  const prod1 = await Product.create({ name: 'Smart Watch Pro', sku: 'SW-PRO-1', price: 500, stock: 10 });
  const buyer = await User.create({
    name: 'Amaan',
    email: 'amaan@test.com',
    phone: '9820112233',
    walletBalance: 50,
    walletRedemptionAllowed: true,
  });
  const otherUser = await User.create({
    name: 'Intruder',
    email: 'other@test.com',
    phone: '9811112222',
  });
  const adminUser = { _id: new mongoose.Types.ObjectId(), id: 'admin1', email: 'admin@zionbazaar.in', role: 'admin' };

  const createRes = await invokeHandler(orderController.createOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      orderItems: [{ productId: prod1._id, quantity: 2 }],
      shippingAddress: { street: 'Station Rd', city: 'Mumbai', state: 'Maharashtra', zipCode: '400001', phone: '9820112233' },
      deliveryPincode: '400001',
      useWalletBalance: true,
    },
  });
  assert.strictEqual(createRes.status, 201);
  const createdOrder = createRes.body.order;
  assert.strictEqual(createdOrder.walletDiscount, 50);
  assert.strictEqual(createdOrder.totalPrice, 990); // 2*500 + 40 - 50
  assert.ok(createdOrder.expectedDeliveryText.startsWith('Expected by '), 'Expected ETA text computed');
  assert.strictEqual(createdOrder.statusHistory[0].status, 'Order Placed');
  assert.strictEqual((await Product.findById(prod1._id)).stock, 8, 'Stock decremented from 10 to 8');
  assert.strictEqual((await User.findById(buyer._id)).walletBalance, 0, 'Wallet deducted from 50 to 0');

  // Ownership check: other user cannot cancel
  const nonOwnerCancel = await invokeHandler(orderController.cancelOrder, {
    user: { _id: otherUser._id, id: String(otherUser._id), role: 'user' },
    params: { orderId: String(createdOrder._id) },
    body: { reason: 'Hijack' },
  });
  assert.strictEqual(nonOwnerCancel.status, 403);

  // Customer cancels Processing order -> restores stock once and refunds ₹50 once
  const cancelRes = await invokeHandler(orderController.cancelOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    params: { orderId: String(createdOrder._id) },
    body: { reason: 'Ordered by mistake' },
  });
  assert.strictEqual(cancelRes.status, 200);
  assert.strictEqual(cancelRes.body.stockRestored, true);
  assert.strictEqual(cancelRes.body.walletRefunded, true);
  assert.strictEqual(cancelRes.body.walletRefundAmount, 50);
  assert.strictEqual(cancelRes.body.order.orderStatus, 'Cancelled');
  assert.strictEqual((await Product.findById(prod1._id)).stock, 10, 'Stock restored back to 10');
  const buyerAfterCancel = await User.findById(buyer._id);
  assert.strictEqual(buyerAfterCancel.walletBalance, 50, '₹50 wallet discount refunded');
  assert.ok(
    buyerAfterCancel.walletTransactions.some((tx) => tx.type === 'credit' && tx.amount === 50 && tx.reason.includes('Refund: Cancelled Order #'))
  );

  // Second cancel call is rejected (400) and CANNOT double-restore or double-refund
  const secondCancel = await invokeHandler(orderController.cancelOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    params: { orderId: String(createdOrder._id) },
    body: { reason: 'Duplicate click' },
  });
  assert.strictEqual(secondCancel.status, 400);
  assert.strictEqual((await Product.findById(prod1._id)).stock, 10, 'Stock must remain 10 (no double restore)');
  assert.strictEqual((await User.findById(buyer._id)).walletBalance, 50, 'Wallet must remain 50 (no double refund)');

  // Shipped & Delivered orders must block customer cancel with 400
  const shippedOrder = await Order.create({
    user: buyer._id,
    orderItems: [{ product: prod1._id, name: prod1.name, quantity: 1, price: 500 }],
    itemsPrice: 500,
    totalPrice: 540,
    orderStatus: 'Shipped',
    shippingStatus: 'In Transit',
  });
  const shippedCancel = await invokeHandler(orderController.cancelOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    params: { orderId: String(shippedOrder._id) },
    body: { reason: 'Too late' },
  });
  assert.strictEqual(shippedCancel.status, 400);

  const deliveredOrder = await Order.create({
    user: buyer._id,
    orderItems: [{ product: prod1._id, name: prod1.name, quantity: 1, price: 500 }],
    itemsPrice: 500,
    totalPrice: 540,
    orderStatus: 'Delivered',
    isDelivered: true,
    deliveredAt: new Date(),
  });
  const deliveredCancel = await invokeHandler(orderController.cancelOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    params: { orderId: String(deliveredOrder._id) },
    body: { reason: 'Too late' },
  });
  assert.strictEqual(deliveredCancel.status, 400);

  // Admin toggle allowCustomerCancel = false blocks even Processing order cancel
  await invokeHandler(adminController.updateOrderAutomationSettingsAdmin, {
    user: adminUser,
    body: { allowCustomerCancel: false },
  });
  const processingOrder2 = await Order.create({
    user: buyer._id,
    orderItems: [{ product: prod1._id, name: prod1.name, quantity: 1, price: 500 }],
    itemsPrice: 500,
    totalPrice: 500,
    orderStatus: 'Processing',
  });
  const policyBlockedCancel = await invokeHandler(orderController.cancelOrder, {
    user: { _id: buyer._id, id: String(buyer._id), role: 'user' },
    params: { orderId: String(processingOrder2._id) },
    body: { reason: 'Please' },
  });
  assert.strictEqual(policyBlockedCancel.status, 403);
  console.log('✓ Suite 1 passed: Self-cancel stages, ownership, policy toggle & idempotent stock/wallet restoration');

  // -------------------------------------------------------------------------
  // SUITE 2: Return request window + allowReturnRequests toggle + Admin return refund idempotency
  // -------------------------------------------------------------------------
  resetDb();
  const retBuyer = await User.create({
    name: 'Riya',
    email: 'riya@test.com',
    phone: '9822223333',
    walletBalance: 0,
  });
  const prod2 = await Product.create({ name: 'Ceramic Kettle', price: 799, stock: 15 });

  // Order delivered 10 days ago (outside default 7-day window)
  const oldDelivered = await Order.create({
    user: retBuyer._id,
    orderItems: [{ product: prod2._id, name: prod2.name, quantity: 1, price: 799 }],
    itemsPrice: 799,
    totalPrice: 799,
    orderStatus: 'Delivered',
    isDelivered: true,
    deliveredAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
  });
  const expiredRetRes = await invokeHandler(orderController.requestOrderReturn, {
    user: { _id: retBuyer._id, id: String(retBuyer._id), role: 'user' },
    params: { orderId: String(oldDelivered._id) },
    body: { type: 'Return', reason: 'Defective' },
  });
  assert.strictEqual(expiredRetRes.status, 400, 'Should reject return outside 7-day window');

  // Order delivered 2 days ago (within 7-day window)
  const recentDelivered = await Order.create({
    user: retBuyer._id,
    orderItems: [{ product: prod2._id, name: prod2.name, quantity: 1, price: 799 }],
    itemsPrice: 799,
    totalPrice: 799,
    orderStatus: 'Delivered',
    isDelivered: true,
    deliveredAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
  });

  // Turn OFF allowReturnRequests -> must block
  await invokeHandler(adminController.updateOrderAutomationSettingsAdmin, {
    user: adminUser,
    body: { allowReturnRequests: false, returnWindowDays: 7 },
  });
  const disabledRetRes = await invokeHandler(orderController.requestOrderReturn, {
    user: { _id: retBuyer._id, id: String(retBuyer._id), role: 'user' },
    params: { orderId: String(recentDelivered._id) },
    body: { type: 'Return', reason: 'Wrong color' },
  });
  assert.strictEqual(disabledRetRes.status, 403);

  // Turn ON allowReturnRequests -> customer submits Return request
  await invokeHandler(adminController.updateOrderAutomationSettingsAdmin, {
    user: adminUser,
    body: { allowReturnRequests: true, returnWindowDays: 7 },
  });
  const pubPolicy = await invokeHandler(orderController.getPublicOrderPolicy);
  assert.strictEqual(pubPolicy.status, 200);
  assert.strictEqual(pubPolicy.body.allowReturnRequests, true);
  assert.strictEqual(pubPolicy.body.returnWindowDays, 7);

  const submitRetRes = await invokeHandler(orderController.requestOrderReturn, {
    user: { _id: retBuyer._id, id: String(retBuyer._id), role: 'user' },
    params: { orderId: String(recentDelivered._id) },
    body: { type: 'Return', reason: 'Broken handle', note: 'Box arrived dented' },
  });
  assert.strictEqual(submitRetRes.status, 200);
  assert.strictEqual(submitRetRes.body.order.returnRequest.status, 'Requested');

  // Duplicate customer return request rejected
  const dupRetRes = await invokeHandler(orderController.requestOrderReturn, {
    user: { _id: retBuyer._id, id: String(retBuyer._id), role: 'user' },
    params: { orderId: String(recentDelivered._id) },
    body: { type: 'Return', reason: 'Again' },
  });
  assert.strictEqual(dupRetRes.status, 400);

  // Admin approves return, then refunds ₹799 to wallet; concurrent/second refund must fail without double credit!
  const approveRes = await invokeHandler(adminController.handleOrderReturnAction, {
    user: adminUser,
    params: { orderId: String(recentDelivered._id) },
    body: { action: 'approve', adminNote: 'Pickup scheduled' },
  });
  assert.strictEqual(approveRes.status, 200);
  assert.strictEqual(approveRes.body.order.returnRequest.status, 'Approved');

  const [ref1, ref2] = await Promise.all([
    invokeHandler(adminController.handleOrderReturnAction, {
      user: adminUser,
      params: { orderId: String(recentDelivered._id) },
      body: { action: 'refund_to_wallet', refundedAmount: 799, adminNote: 'Refunded cleanly' },
    }),
    invokeHandler(adminController.handleOrderReturnAction, {
      user: adminUser,
      params: { orderId: String(recentDelivered._id) },
      body: { action: 'refund_to_wallet', refundedAmount: 799, adminNote: 'Duplicate click' },
    }),
  ]);
  const statuses = [ref1.status, ref2.status].sort((a, b) => a - b);
  assert.deepStrictEqual(statuses, [200, 409], 'Concurrent duplicate refund must return 409 Conflict without double-credit');
  const seqRef3 = await invokeHandler(adminController.handleOrderReturnAction, {
    user: adminUser,
    params: { orderId: String(recentDelivered._id) },
    body: { action: 'refund_to_wallet', refundedAmount: 799, adminNote: 'Sequential retry' },
  });
  assert.strictEqual(seqRef3.status, 400, 'Sequential retry after refund must reject with 400');
  const buyerAfterRefund = await User.findById(retBuyer._id);
  assert.strictEqual(buyerAfterRefund.walletBalance, 799, 'Wallet credited once with ₹799');
  assert.ok(
    buyerAfterRefund.walletTransactions.some((tx) => tx.type === 'credit' && tx.amount === 799 && tx.reason.includes('Order Return Refund #'))
  );
  console.log('✓ Suite 2 passed: Return window enforcement, Admin toggle, and idempotent wallet refund');

  // -------------------------------------------------------------------------
  // SUITE 3: Local Delivery 4-digit OTP, Rider Assignment, Private Note Stripping & Status History
  // -------------------------------------------------------------------------
  resetDb();
  mockQuoteMode = 'local_self';
  const referrer = await User.create({ name: 'Ref', email: 'ref@test.com', referralCode: 'ZIONREF1', walletBalance: 0 });
  const localBuyer = await User.create({
    name: 'Zoya',
    email: 'zoya@test.com',
    phone: '9833334444',
    referredBy: referrer._id,
  });
  const localProd = await Product.create({ name: 'Organic Honey 500g', price: 350, stock: 25 });

  const localOrderRes = await invokeHandler(orderController.createOrder, {
    user: { _id: localBuyer._id, id: String(localBuyer._id), role: 'user' },
    body: {
      paymentMethod: 'COD',
      deliveryMode: 'local',
      selectedDeliveryOptionId: 'local_self',
      orderItems: [{ productId: localProd._id, quantity: 1 }],
      shippingAddress: { street: 'Bazar Peth', city: 'Bhiwandi', state: 'Maharashtra', zipCode: '421302', phone: '9833334444' },
      deliveryPincode: '421302',
    },
  });
  assert.strictEqual(localOrderRes.status, 201);
  const localOrd = localOrderRes.body.order;
  assert.strictEqual(localOrd.expectedDeliveryText, 'Arriving Today (2–4 hrs)');
  assert.ok(/^\d{4}$/.test(localOrd.localDelivery.deliveryOtp), 'Local order must auto-generate 4-digit OTP');
  assert.strictEqual('adminPrivateNote' in localOrd, false, 'createOrder must strip adminPrivateNote');

  // Admin saves private note -> admin gets it, customer NEVER receives it
  const noteRes = await invokeHandler(adminController.updateOrderPrivateNote, {
    user: adminUser,
    params: { orderId: String(localOrd._id) },
    body: { note: 'VIP repeat customer — pack delicately' },
  });
  assert.strictEqual(noteRes.status, 200);
  assert.strictEqual(noteRes.body.order.adminPrivateNote, 'VIP repeat customer — pack delicately');

  const adminOrdersRes = await invokeHandler(adminController.getOrders, { user: adminUser });
  assert.strictEqual(adminOrdersRes.body.orders[0].adminPrivateNote, 'VIP repeat customer — pack delicately');

  const custOrdersRes = await invokeHandler(orderController.getUserOrders, {
    user: { _id: localBuyer._id, id: String(localBuyer._id), role: 'user' },
  });
  assert.strictEqual('adminPrivateNote' in custOrdersRes.body.orders[0], false, 'getUserOrders must strip adminPrivateNote');

  const custSingleRes = await invokeHandler(orderController.getOrder, {
    user: { _id: localBuyer._id, id: String(localBuyer._id), role: 'user' },
    params: { id: String(localOrd._id) },
  });
  assert.strictEqual('adminPrivateNote' in custSingleRes.body.order, false, 'getOrder for customer must strip adminPrivateNote');

  const adminSingleRes = await invokeHandler(orderController.getOrder, {
    user: { _id: adminUser._id, id: 'admin1', role: 'admin' },
    params: { id: String(localOrd._id) },
  });
  assert.strictEqual(adminSingleRes.body.order.adminPrivateNote, 'VIP repeat customer — pack delicately');

  // Assign Rider & mark Out for Delivery
  const riderRes = await invokeHandler(adminController.assignOrderRider, {
    user: adminUser,
    params: { orderId: String(localOrd._id) },
    body: { riderName: 'Salman Rider', riderPhone: '9898989898', markOutForDelivery: true },
  });
  assert.strictEqual(riderRes.status, 200);
  assert.strictEqual(riderRes.body.order.orderStatus, 'Out for Delivery');
  assert.strictEqual(riderRes.body.order.localDelivery.riderName, 'Salman Rider');

  const otpCode = riderRes.body.order.localDelivery.deliveryOtp;
  // Wrong OTP rejected
  const wrongOtpRes = await invokeHandler(adminController.quickUpdateOrderStatus, {
    user: adminUser,
    params: { orderId: String(localOrd._id) },
    body: { status: 'Delivered', verifyOtp: '0000' },
  });
  assert.strictEqual(wrongOtpRes.status, 400);

  // Correct OTP delivers order, updates deliveredAt, statusHistory, and triggers ₹25 referral bonus
  const deliverRes = await invokeHandler(adminController.quickUpdateOrderStatus, {
    user: adminUser,
    params: { orderId: String(localOrd._id) },
    body: { status: 'Delivered', verifyOtp: otpCode, note: 'Handed over at gate' },
  });
  assert.strictEqual(deliverRes.status, 200);
  assert.strictEqual(deliverRes.body.order.orderStatus, 'Delivered');
  assert.ok(deliverRes.body.order.deliveredAt, 'deliveredAt must be set');
  assert.strictEqual(deliverRes.body.order.localDelivery.otpVerified, true);
  assert.ok(deliverRes.body.order.statusHistory.some((h) => h.status === 'Out for Delivery'));
  assert.ok(deliverRes.body.order.statusHistory.some((h) => h.status === 'Delivered' && h.updatedBy === 'admin'));
  assert.strictEqual((await User.findById(referrer._id)).walletBalance, 25, 'First-order referral ₹25 credited on Delivered');

  // Shiprocket Webhook also appends timestamped statusHistory & sets deliveredAt cleanly
  const srOrder = await Order.create({
    user: localBuyer._id,
    orderItems: [{ product: localProd._id, name: localProd.name, quantity: 1, price: 350 }],
    itemsPrice: 350,
    totalPrice: 350,
    orderStatus: 'Confirmed',
    awbCode: 'SR-AWB-999',
  });
  const wh1 = await invokeHandler(shippingController.shiprocketWebhook, {
    headers: { 'x-api-key': process.env.SHIPROCKET_WEBHOOK_TOKEN },
    body: { awb: 'SR-AWB-999', current_status: 'In Transit', current_location: 'Mumbai Hub' },
  });
  assert.strictEqual(wh1.status, 200);
  const wh2 = await invokeHandler(shippingController.shiprocketWebhook, {
    headers: { 'x-api-key': process.env.SHIPROCKET_WEBHOOK_TOKEN },
    body: { awb: 'SR-AWB-999', current_status: 'Delivered', current_location: 'Customer Doorstep' },
  });
  assert.strictEqual(wh2.status, 200);
  const srAfter = await Order.findById(srOrder._id);
  assert.strictEqual(srAfter.orderStatus, 'Delivered');
  assert.ok(srAfter.deliveredAt);
  assert.ok(srAfter.statusHistory.some((h) => h.status === 'Shipped' && h.updatedBy === 'shiprocket'));
  assert.ok(srAfter.statusHistory.some((h) => h.status === 'Delivered' && h.updatedBy === 'shiprocket'));
  console.log('✓ Suite 3 passed: Local OTP, rider assignment, private note stripping, statusHistory & Shiprocket webhook');

  // -------------------------------------------------------------------------
  // SUITE 4: Frontend Pro Max Order Helpers (script.js & admin.js)
  // -------------------------------------------------------------------------
  const frontendScript = require('../../frontend/script.js');
  assert.strictEqual(
    frontendScript.isCustomerOrderCancellable({ orderStatus: 'Packed' }, { allowCustomerCancel: true }),
    true
  );
  assert.strictEqual(
    frontendScript.isCustomerOrderCancellable({ orderStatus: 'Shipped' }, { allowCustomerCancel: true }),
    false
  );
  assert.strictEqual(
    frontendScript.isCustomerOrderReturnEligible(
      { orderStatus: 'Delivered', isDelivered: true, deliveredAt: new Date(Date.now() - 86400000) },
      { allowReturnRequests: true, returnWindowDays: 7 }
    ).eligible,
    true
  );
  assert.strictEqual(
    frontendScript.isCustomerOrderReturnEligible(
      { orderStatus: 'Delivered', isDelivered: true, deliveredAt: new Date(Date.now() - 10 * 86400000) },
      { allowReturnRequests: true, returnWindowDays: 7 }
    ).eligible,
    false
  );
  const helpUrl = frontendScript.buildCustomerHelpWhatsAppHref(
    { _id: '676767676767676767671234', orderItems: [{ name: 'Wireless Mouse' }] },
    { supportWhatsAppNumber: '918530483318' }
  );
  assert.ok(helpUrl.startsWith('https://wa.me/918530483318?text='));
  assert.ok(decodeURIComponent(helpUrl).includes('#67671234'));
  const invHtml = frontendScript.renderPrintableInvoiceHtml(localOrd);
  assert.ok(invHtml.includes('Organic Honey 500g'));

  const adminScript = require('../../frontend/admin.js');
  assert.deepStrictEqual(
    adminScript.getAdminNextStageAction({ orderStatus: 'Confirmed' }),
    { status: 'Packed', label: 'Mark Packed', cls: 'zb-btn-primary' }
  );
  const ofdWa = adminScript.buildAdminSmartWhatsAppMessage({
    _id: '676767676767676767679999',
    orderStatus: 'Out for Delivery',
    deliveryType: 'local_self',
    totalPrice: 380,
    localDelivery: { riderName: 'Salman', riderPhone: '9898989898', deliveryOtp: '4829' },
    user: { name: 'Zoya' },
    orderItems: [{ name: 'Organic Honey', quantity: 1, price: 350 }],
  });
  assert.ok(ofdWa.includes('4829') && ofdWa.includes('Salman'));

  console.log('✓ Suite 4 passed: Frontend My Orders & Admin Pro Max pure helpers');
  console.log('\nALL ORDER AUTOMATION PRO MAX VERIFICATION SUITES PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
