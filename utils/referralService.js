const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Order = require('../models/Order');
const ReferralSettings = require('../models/ReferralSettings');
const { DEFAULT_REFERRAL_SETTINGS } = require('../models/ReferralSettings');
const { normalizeIndianMobile } = require('./phone');

const REFERRAL_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const REFERRAL_CODE_PREFIX = 'ZION';
const DEFAULT_PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=in.zionbazaar.app';

function createHttpError(statusCode, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function normalizeReferralCode(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function normalizePhoneForComparison(rawPhone) {
  const indian = normalizeIndianMobile(rawPhone);
  if (indian) return indian;
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length >= 7) {
    return digits.length > 10 ? digits.slice(-10) : digits;
  }
  return '';
}

function generateCandidateReferralCode() {
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += REFERRAL_CODE_CHARS[crypto.randomInt(0, REFERRAL_CODE_CHARS.length)];
  }
  return `${REFERRAL_CODE_PREFIX}${suffix}`;
}

function formatSettingsPayload(doc) {
  const src = doc && typeof doc === 'object' ? doc : {};
  const signupBonus = Math.max(0, Number(src.signupBonus ?? DEFAULT_REFERRAL_SETTINGS.signupBonus));
  const firstOrderBonus = Math.max(0, Number(src.firstOrderBonus ?? DEFAULT_REFERRAL_SETTINGS.firstOrderBonus));
  const minFirstOrderAmount = Math.max(0, Number(src.minFirstOrderAmount ?? DEFAULT_REFERRAL_SETTINGS.minFirstOrderAmount));
  const maxRedeemPerOrder = Math.max(0, Number(src.maxRedeemPerOrder ?? DEFAULT_REFERRAL_SETTINGS.maxRedeemPerOrder));

  return {
    showCashbackProgram: src.showCashbackProgram !== undefined ? Boolean(src.showCashbackProgram) : true,
    autoCreditEnabled: src.autoCreditEnabled !== undefined ? Boolean(src.autoCreditEnabled) : true,
    allowCheckoutRedemption: src.allowCheckoutRedemption !== undefined ? Boolean(src.allowCheckoutRedemption) : true,
    signupBonus: Number.isFinite(signupBonus) ? signupBonus : DEFAULT_REFERRAL_SETTINGS.signupBonus,
    firstOrderBonus: Number.isFinite(firstOrderBonus) ? firstOrderBonus : DEFAULT_REFERRAL_SETTINGS.firstOrderBonus,
    minFirstOrderAmount: Number.isFinite(minFirstOrderAmount) ? minFirstOrderAmount : DEFAULT_REFERRAL_SETTINGS.minFirstOrderAmount,
    maxRedeemPerOrder: Number.isFinite(maxRedeemPerOrder) ? maxRedeemPerOrder : DEFAULT_REFERRAL_SETTINGS.maxRedeemPerOrder,
    totalBonus: Number(((Number.isFinite(signupBonus) ? signupBonus : 25) + (Number.isFinite(firstOrderBonus) ? firstOrderBonus : 25)).toFixed(2)),
  };
}

/**
 * Retrieve persistent singleton ReferralSettings document, creating safe defaults if missing.
 */
async function getReferralSettings() {
  let doc = await ReferralSettings.findOne({ key: 'default' }).lean();
  if (!doc) {
    try {
      const created = await ReferralSettings.findOneAndUpdate(
        { key: 'default' },
        { $setOnInsert: DEFAULT_REFERRAL_SETTINGS },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean();
      doc = created;
    } catch (err) {
      if (err && err.code === 11000) {
        doc = await ReferralSettings.findOne({ key: 'default' }).lean();
      } else {
        throw err;
      }
    }
  }
  return formatSettingsPayload(doc);
}

/**
 * Generate a unique ZIONxxxxxx code not currently held by any user.
 */
async function generateUniqueReferralCode() {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const candidate = generateCandidateReferralCode();
    const exists = await User.exists({ referralCode: candidate });
    if (!exists) return candidate;
  }
  // Fallback using random hex bytes to guarantee uniqueness
  return `${REFERRAL_CODE_PREFIX}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

/**
 * Lazily ensure a user has a unique uppercase referralCode persisted in MongoDB.
 */
async function ensureUserReferralCode(userOrId) {
  const userId = userOrId?._id || userOrId?.id || userOrId;
  if (!userId) return '';

  if (userOrId && typeof userOrId === 'object' && userOrId.referralCode) {
    return normalizeReferralCode(userOrId.referralCode);
  }

  const existingDoc = await User.findById(userId).select('referralCode').lean();
  if (existingDoc && existingDoc.referralCode) {
    return normalizeReferralCode(existingDoc.referralCode);
  }

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = await generateUniqueReferralCode();
    try {
      const updated = await User.findOneAndUpdate(
        {
          _id: userId,
          $or: [
            { referralCode: { $exists: false } },
            { referralCode: null },
            { referralCode: '' },
          ],
        },
        { $set: { referralCode: candidate } },
        { new: true }
      ).select('referralCode');

      if (updated && updated.referralCode) {
        if (userOrId && typeof userOrId === 'object') {
          userOrId.referralCode = updated.referralCode;
        }
        return normalizeReferralCode(updated.referralCode);
      }

      const reloaded = await User.findById(userId).select('referralCode').lean();
      if (reloaded && reloaded.referralCode) {
        if (userOrId && typeof userOrId === 'object') {
          userOrId.referralCode = reloaded.referralCode;
        }
        return normalizeReferralCode(reloaded.referralCode);
      }
    } catch (err) {
      if (err && err.code === 11000) continue;
      throw err;
    }
  }

  throw createHttpError(500, 'Unable to generate unique referral code');
}

function isSelfReferral(newUser, referrer) {
  if (!newUser || !referrer) return false;

  const newUserId = String(newUser._id || newUser.id || '');
  const referrerId = String(referrer._id || referrer.id || '');
  if (newUserId && referrerId && newUserId === referrerId) {
    return true;
  }

  const newEmail = String(newUser.email || '').trim().toLowerCase();
  const refEmail = String(referrer.email || '').trim().toLowerCase();
  if (newEmail && refEmail && newEmail === refEmail) {
    return true;
  }

  const newPhone = normalizePhoneForComparison(newUser.phone);
  const refPhone = normalizePhoneForComparison(referrer.phone);
  if (newPhone && refPhone && newPhone === refPhone) {
    return true;
  }

  return false;
}

/**
 * Link a newly created (or orderless unreferred) user to a referrer and atomically
 * credit the referrer's signup bonus when global autoCreditEnabled is true.
 */
async function linkReferralAndCreditSignupBonus({ newUser, referralCode, strict = false }) {
  const cleanCode = normalizeReferralCode(referralCode);
  if (!cleanCode) {
    if (strict) {
      return { ok: false, status: 400, code: 'EMPTY_CODE', message: 'Please enter a referral code.' };
    }
    return { ok: false, applied: false, reason: 'empty' };
  }

  const userDoc = newUser && newUser._id
    ? await User.findById(newUser._id).select('_id email phone referralCode referredBy referralSignupRewarded')
    : null;

  if (!userDoc) {
    return { ok: false, status: 404, code: 'USER_NOT_FOUND', message: 'User not found.' };
  }

  if (userDoc.referredBy) {
    if (strict) {
      return {
        ok: false,
        status: 400,
        code: 'ALREADY_REFERRED',
        message: 'A referral code has already been applied to this account.',
      };
    }
    return { ok: false, applied: false, reason: 'already_referred' };
  }

  if (strict) {
    const priorOrders = await Order.countDocuments({ user: userDoc._id });
    if (priorOrders > 0) {
      return {
        ok: false,
        status: 400,
        code: 'EXISTING_CUSTOMER',
        message: 'Referral codes can only be applied before placing your first order.',
      };
    }
  }

  const referrer = await User.findOne({ referralCode: cleanCode }).select(
    '_id name email phone referralCode isBlocked'
  );
  if (!referrer) {
    if (strict) {
      return {
        ok: false,
        status: 404,
        code: 'INVALID_CODE',
        message: 'Invalid referral code. Please check and try again.',
      };
    }
    return { ok: false, applied: false, reason: 'invalid_code' };
  }

  if (referrer.isBlocked) {
    if (strict) {
      return {
        ok: false,
        status: 400,
        code: 'REFERRER_UNAVAILABLE',
        message: 'This referral code is currently unavailable.',
      };
    }
    return { ok: false, applied: false, reason: 'referrer_blocked' };
  }

  if (isSelfReferral(userDoc, referrer)) {
    return {
      ok: false,
      status: 400,
      applied: false,
      code: 'SELF_REFERRAL',
      reason: 'self_referral',
      message: 'Self-referral is not allowed.',
    };
  }

  // Atomically claim referredBy only if still null
  const linkedUser = await User.findOneAndUpdate(
    { _id: userDoc._id, referredBy: null },
    { $set: { referredBy: referrer._id } },
    { new: true }
  );

  if (!linkedUser) {
    if (strict) {
      return {
        ok: false,
        status: 400,
        code: 'ALREADY_REFERRED',
        message: 'A referral code has already been applied to this account.',
      };
    }
    return { ok: false, applied: false, reason: 'already_referred' };
  }

  if (newUser && typeof newUser === 'object') {
    newUser.referredBy = referrer._id;
  }

  const settings = await getReferralSettings();
  let signupRewardCredited = false;
  let creditedAmount = 0;

  if (settings.autoCreditEnabled === true && Number(settings.signupBonus) > 0) {
    const rewardClaimed = await User.findOneAndUpdate(
      {
        _id: userDoc._id,
        referredBy: referrer._id,
        referralSignupRewarded: { $ne: true },
      },
      { $set: { referralSignupRewarded: true } },
      { new: true }
    );

    if (rewardClaimed) {
      creditedAmount = Number(settings.signupBonus);
      await User.findByIdAndUpdate(referrer._id, {
        $inc: { walletBalance: creditedAmount },
        $push: {
          walletTransactions: {
            type: 'credit',
            amount: creditedAmount,
            reason: `Referral Signup Cashback (+₹${creditedAmount})`,
            status: 'completed',
            relatedUserId: userDoc._id,
            adminAction: false,
            createdAt: new Date(),
          },
        },
      });
      signupRewardCredited = true;
      if (newUser && typeof newUser === 'object') {
        newUser.referralSignupRewarded = true;
      }
    }
  }

  return {
    ok: true,
    applied: true,
    referrerId: referrer._id,
    referrerName: referrer.name || 'Friend',
    signupRewardCredited,
    creditedAmount,
  };
}

/**
 * Automatically credit the referrer when a referred customer's order reaches Delivered
 * and meets the minimum subtotal threshold. Strictly idempotent via atomic buyer update.
 */
async function processReferralFirstOrderDeliveredReward(orderInput) {
  if (!orderInput) return { rewarded: false, reason: 'missing_order' };

  const orderId = orderInput._id || orderInput;
  const order = orderInput.orderStatus !== undefined && orderInput.user !== undefined
    ? orderInput
    : await Order.findById(orderId).select('_id user orderStatus isDelivered itemsPrice').lean();

  if (!order) return { rewarded: false, reason: 'order_not_found' };

  if (order.orderStatus === 'Cancelled' || order.orderStatus === 'RTO') {
    return { rewarded: false, reason: 'order_cancelled_or_rto' };
  }

  if (order.orderStatus !== 'Delivered' && order.isDelivered !== true) {
    return { rewarded: false, reason: 'order_not_delivered' };
  }

  const settings = await getReferralSettings();
  if (settings.autoCreditEnabled !== true) {
    return { rewarded: false, reason: 'auto_credit_disabled' };
  }

  const firstOrderBonus = Number(settings.firstOrderBonus || 0);
  if (!(firstOrderBonus > 0)) {
    return { rewarded: false, reason: 'zero_bonus' };
  }

  const minFirstOrderAmount = Number(settings.minFirstOrderAmount || 0);
  const orderSubtotal = Number(order.itemsPrice || 0);
  if (orderSubtotal < minFirstOrderAmount) {
    return {
      rewarded: false,
      reason: 'below_min_order_amount',
      minFirstOrderAmount,
      orderSubtotal,
    };
  }

  const buyerId = order.user?._id || order.user;
  if (!buyerId) return { rewarded: false, reason: 'missing_buyer' };

  const claimedBuyer = await User.findOneAndUpdate(
    {
      _id: buyerId,
      referredBy: { $ne: null },
      referralFirstOrderRewarded: { $ne: true },
    },
    { $set: { referralFirstOrderRewarded: true } },
    { new: true }
  ).select('_id referredBy');

  if (!claimedBuyer || !claimedBuyer.referredBy) {
    return { rewarded: false, reason: 'not_eligible_or_already_rewarded' };
  }

  const updatedReferrer = await User.findOneAndUpdate(
    { _id: claimedBuyer.referredBy },
    {
      $inc: { walletBalance: firstOrderBonus },
      $push: {
        walletTransactions: {
          type: 'credit',
          amount: firstOrderBonus,
          reason: `Referral First Order Cashback (+₹${firstOrderBonus})`,
          status: 'completed',
          relatedUserId: claimedBuyer._id,
          relatedOrderId: order._id,
          adminAction: false,
          createdAt: new Date(),
        },
      },
    },
    { new: true }
  ).select('_id walletBalance');

  if (!updatedReferrer) {
    // Roll back buyer flag if referrer doc no longer exists
    await User.updateOne(
      { _id: claimedBuyer._id },
      { $set: { referralFirstOrderRewarded: false } }
    ).catch(() => {});
    return { rewarded: false, reason: 'referrer_not_found' };
  }

  return {
    rewarded: true,
    referrerId: updatedReferrer._id,
    amount: firstOrderBonus,
    walletBalance: Number(updatedReferrer.walletBalance || 0),
  };
}

/**
 * Server-side validation and calculation of checkout cashback redemption.
 */
async function prepareWalletRedemption({
  userId,
  useWalletBalance,
  orderPayableAmount,
  paymentMethod = 'COD',
}) {
  const numericPayable = Math.max(0, Number(orderPayableAmount || 0));
  if (!useWalletBalance) {
    return {
      useWallet: false,
      walletDiscount: 0,
      finalPayableAmount: Number(numericPayable.toFixed(2)),
    };
  }

  const [settings, user] = await Promise.all([
    getReferralSettings(),
    User.findById(userId).select('_id isBlocked walletBalance walletRedemptionAllowed walletFrozenReason').lean(),
  ]);

  if (!user) {
    throw createHttpError(404, 'User not found');
  }
  if (user.isBlocked) {
    throw createHttpError(403, 'Your account has been blocked. Please contact support.');
  }
  if (settings.showCashbackProgram !== true) {
    throw createHttpError(400, 'Cashback program is currently unavailable.');
  }
  if (settings.allowCheckoutRedemption !== true) {
    throw createHttpError(400, 'Cashback redemption at checkout is currently disabled by Admin.');
  }
  if (user.walletRedemptionAllowed === false) {
    const reasonText = String(user.walletFrozenReason || '').trim();
    throw createHttpError(
      403,
      reasonText
        ? `Cashback usage at checkout is disabled for your account (${reasonText}).`
        : 'Cashback usage at checkout is disabled for your account.'
    );
  }

  const availableBalance = Math.max(0, Number(user.walletBalance || 0));
  if (!(availableBalance > 0)) {
    throw createHttpError(400, 'No cashback balance available to redeem.');
  }

  const maxRedeemCap =
    Number(settings.maxRedeemPerOrder || 0) > 0
      ? Number(settings.maxRedeemPerOrder)
      : numericPayable;

  const walletDiscount = Number(
    Math.min(availableBalance, numericPayable, maxRedeemCap).toFixed(2)
  );
  const finalPayableAmount = Number(Math.max(0, numericPayable - walletDiscount).toFixed(2));

  if (String(paymentMethod).toUpperCase() === 'RAZORPAY' && walletDiscount > 0 && finalPayableAmount < 1) {
    throw createHttpError(
      400,
      'Order amount after cashback must be at least ₹1.00 for online payment. Please choose Cash on Delivery or disable cashback.'
    );
  }

  return {
    useWallet: walletDiscount > 0,
    walletDiscount,
    finalPayableAmount,
    settings,
  };
}

/**
 * Atomically deduct redeemed cashback from user's wallet with a $gte balance guard
 * so concurrent requests can never push walletBalance negative.
 */
async function deductWalletBalanceAtomically({ userId, walletDiscount, orderId }) {
  const amount = Number(walletDiscount || 0);
  if (!(amount > 0)) return null;

  const shortOrderId = String(orderId || '').slice(-8).toUpperCase();
  const updatedUser = await User.findOneAndUpdate(
    {
      _id: userId,
      isBlocked: { $ne: true },
      walletRedemptionAllowed: { $ne: false },
      walletBalance: { $gte: amount },
    },
    {
      $inc: { walletBalance: -amount },
      $push: {
        walletTransactions: {
          type: 'debit',
          amount,
          reason: shortOrderId
            ? `Redeemed at checkout (Order #${shortOrderId})`
            : 'Redeemed at checkout',
          status: 'completed',
          relatedOrderId: orderId || null,
          adminAction: false,
          createdAt: new Date(),
        },
      },
    },
    { new: true }
  ).select('_id walletBalance');

  if (!updatedUser) {
    throw createHttpError(
      409,
      'Cashback balance changed or redemption was disabled. Please refresh checkout and try again.'
    );
  }

  return updatedUser;
}

/**
 * Roll back an atomic wallet deduction if order persistence fails downstream.
 */
async function rollbackWalletDeduction({ userId, walletDiscount, orderId }) {
  const amount = Number(walletDiscount || 0);
  if (!userId || !(amount > 0)) return;
  try {
    await User.updateOne(
      { _id: userId },
      {
        $inc: { walletBalance: amount },
        ...(orderId
          ? { $pull: { walletTransactions: { relatedOrderId: orderId, type: 'debit' } } }
          : {}),
      }
    );
  } catch (err) {
    console.error('[ReferralService] Failed wallet rollback:', err.message);
  }
}

function getShareSiteUrl() {
  const raw = String(process.env.SITE_URL || 'https://zionbazaar.netlify.app').trim();
  return (raw || 'https://zionbazaar.netlify.app').replace(/\/+$/, '');
}

function maskEmail(email) {
  const str = String(email || '').trim();
  const atIdx = str.indexOf('@');
  if (atIdx <= 1) return str ? '***' : '';
  const local = str.slice(0, atIdx);
  const domain = str.slice(atIdx);
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(4, Math.max(2, local.length - 2)))}${domain}`;
}

module.exports = {
  DEFAULT_PLAY_STORE_URL,
  normalizeReferralCode,
  normalizePhoneForComparison,
  generateUniqueReferralCode,
  ensureUserReferralCode,
  isSelfReferral,
  getReferralSettings,
  formatSettingsPayload,
  linkReferralAndCreditSignupBonus,
  processReferralFirstOrderDeliveredReward,
  prepareWalletRedemption,
  deductWalletBalanceAtomically,
  rollbackWalletDeduction,
  getShareSiteUrl,
  maskEmail,
  createHttpError,
};
