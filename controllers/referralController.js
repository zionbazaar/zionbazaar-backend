const mongoose = require('mongoose');
const User = require('../models/User');
const ReferralSettings = require('../models/ReferralSettings');
const { logAdminAction } = require('../utils/auditLogger');
const {
  DEFAULT_PLAY_STORE_URL,
  ensureUserReferralCode,
  getReferralSettings,
  formatSettingsPayload,
  linkReferralAndCreditSignupBonus,
  getShareSiteUrl,
  maskEmail,
} = require('../utils/referralService');

function parseBooleanStrict(val, fallback) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  if (val === 1) return true;
  if (val === 0) return false;
  return fallback;
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function computeUserWalletSummary(user, referredCount = 0) {
  const txs = Array.isArray(user?.walletTransactions) ? user.walletTransactions : [];
  let totalEarned = 0;
  let totalRedeemed = 0;
  for (const tx of txs) {
    if (!tx) continue;
    const amt = Number(tx.amount || 0);
    if (!Number.isFinite(amt)) continue;
    if (tx.type === 'credit') totalEarned += amt;
    else if (tx.type === 'debit') totalRedeemed += amt;
  }
  const recentTransactions = [...txs]
    .sort((a, b) => new Date(b?.createdAt || 0).getTime() - new Date(a?.createdAt || 0).getTime())
    .slice(0, 10);

  return {
    _id: user._id,
    name: user.name || '',
    email: user.email || '',
    phone: user.phone || '',
    referralCode: user.referralCode || '',
    referredCount: Number(referredCount || 0),
    walletBalance: Number(Number(user.walletBalance || 0).toFixed(2)),
    totalEarned: Number(totalEarned.toFixed(2)),
    totalRedeemed: Number(totalRedeemed.toFixed(2)),
    walletRedemptionAllowed: user.walletRedemptionAllowed !== false,
    walletFrozenReason: user.walletFrozenReason || '',
    recentTransactions,
  };
}

// @desc    Public referral & cashback program config
// @route   GET /api/referral/config
// @access  Public
exports.getReferralConfig = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const settings = await getReferralSettings();
    return res.status(200).json({
      success: true,
      showCashbackProgram: settings.showCashbackProgram,
      allowCheckoutRedemption: settings.allowCheckoutRedemption,
      signupBonus: settings.signupBonus,
      firstOrderBonus: settings.firstOrderBonus,
      totalBonus: settings.totalBonus,
      minFirstOrderAmount: settings.minFirstOrderAmount,
      maxRedeemPerOrder: settings.maxRedeemPerOrder,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Authenticated customer referral summary & cashback wallet
// @route   GET /api/referral/summary
// @access  Private
exports.getReferralSummary = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const userId = req.user?._id || req.user?.id;
    const [settings, userDoc] = await Promise.all([
      getReferralSettings(),
      User.findById(userId)
        .select('name email referralCode walletBalance walletRedemptionAllowed walletFrozenReason walletTransactions referredBy')
        .lean(),
    ]);

    if (!userDoc) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const referralCode = userDoc.referralCode || (await ensureUserReferralCode(userId));
    const referredUsers = await User.find({ referredBy: userId })
      .select('_id name email createdAt referralSignupRewarded referralFirstOrderRewarded')
      .sort({ createdAt: -1 })
      .lean();

    const txs = Array.isArray(userDoc.walletTransactions) ? userDoc.walletTransactions : [];
    const txByRelatedUser = new Map();
    let totalEarned = 0;

    for (const tx of txs) {
      if (!tx) continue;
      if (tx.type === 'credit') {
        totalEarned += Number(tx.amount || 0);
        if (tx.relatedUserId) {
          const uid = String(tx.relatedUserId);
          txByRelatedUser.set(uid, (txByRelatedUser.get(uid) || 0) + Number(tx.amount || 0));
        }
      }
    }

    const referrals = referredUsers.map((refUser) => {
      const uid = String(refUser._id);
      const trackedEarned = txByRelatedUser.get(uid);
      const estimatedEarned =
        (refUser.referralSignupRewarded ? settings.signupBonus : 0) +
        (refUser.referralFirstOrderRewarded ? settings.firstOrderBonus : 0);

      return {
        _id: refUser._id,
        name: refUser.name || 'Friend',
        email: maskEmail(refUser.email),
        joinedAt: refUser.createdAt,
        signupRewarded: Boolean(refUser.referralSignupRewarded),
        firstOrderRewarded: Boolean(refUser.referralFirstOrderRewarded),
        earnedAmount: Number((trackedEarned !== undefined ? trackedEarned : estimatedEarned).toFixed(2)),
      };
    });

    const sortedTransactions = [...txs]
      .sort((a, b) => new Date(b?.createdAt || 0).getTime() - new Date(a?.createdAt || 0).getTime())
      .slice(0, 50);

    const walletBalance = Number(Number(userDoc.walletBalance || 0).toFixed(2));
    const walletRedemptionAllowed = userDoc.walletRedemptionAllowed !== false;
    const canRedeemNow = Boolean(
      settings.showCashbackProgram &&
      settings.allowCheckoutRedemption &&
      walletRedemptionAllowed &&
      walletBalance > 0
    );

    const shareUrl = `${getShareSiteUrl()}/?ref=${encodeURIComponent(referralCode)}`;

    return res.status(200).json({
      success: true,
      referralCode,
      shareUrl,
      playStoreUrl: DEFAULT_PLAY_STORE_URL,
      walletBalance,
      walletRedemptionAllowed,
      walletFrozenReason: userDoc.walletFrozenReason || '',
      canRedeemNow,
      totalEarned: Number(totalEarned.toFixed(2)),
      totalReferred: referrals.length,
      hasReferredBy: Boolean(userDoc.referredBy),
      signupBonus: settings.signupBonus,
      firstOrderBonus: settings.firstOrderBonus,
      totalBonus: settings.totalBonus,
      minFirstOrderAmount: settings.minFirstOrderAmount,
      maxRedeemPerOrder: settings.maxRedeemPerOrder,
      showCashbackProgram: settings.showCashbackProgram,
      allowCheckoutRedemption: settings.allowCheckoutRedemption,
      referrals,
      transactions: sortedTransactions,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Apply referral code fallback for newly signed-up user with zero prior orders
// @route   POST /api/referral/apply
// @access  Private
exports.applyReferralCode = async (req, res, next) => {
  try {
    const result = await linkReferralAndCreditSignupBonus({
      newUser: req.user,
      referralCode: req.body?.referralCode || req.body?.code,
      strict: true,
    });

    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message || 'Unable to apply referral code.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Referral code applied successfully!',
      referredBy: result.referrerId,
      referrerName: result.referrerName,
      signupRewardCredited: Boolean(result.signupRewardCredited),
      creditedAmount: Number(result.creditedAmount || 0),
    });
  } catch (error) {
    next(error);
  }
};

// ============================================================================
// Admin Referral & Wallet Control Center
// ============================================================================

// @desc    Admin overview: settings, stats & searchable customer wallet list
// @route   GET /api/admin/referral/overview
// @access  Private/Admin
exports.getAdminReferralOverview = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const search = String(req.query?.search || '').trim();
    const filter = String(req.query?.filter || 'all').trim().toLowerCase();

    const [settings, referredCountAgg, walletStatsAgg, totalReferredUsers] = await Promise.all([
      getReferralSettings(),
      User.aggregate([
        { $match: { referredBy: { $ne: null } } },
        { $group: { _id: '$referredBy', count: { $sum: 1 } } },
      ]),
      User.aggregate([
        {
          $project: {
            walletBalance: { $ifNull: ['$walletBalance', 0] },
            walletTransactions: { $ifNull: ['$walletTransactions', []] },
          },
        },
        {
          $project: {
            walletBalance: 1,
            creditTotal: {
              $sum: {
                $map: {
                  input: {
                    $filter: {
                      input: '$walletTransactions',
                      as: 'tx',
                      cond: { $eq: ['$$tx.type', 'credit'] },
                    },
                  },
                  as: 'c',
                  in: { $ifNull: ['$$c.amount', 0] },
                },
              },
            },
            debitTotal: {
              $sum: {
                $map: {
                  input: {
                    $filter: {
                      input: '$walletTransactions',
                      as: 'tx',
                      cond: { $eq: ['$$tx.type', 'debit'] },
                    },
                  },
                  as: 'd',
                  in: { $ifNull: ['$$d.amount', 0] },
                },
              },
            },
            revokeTotal: {
              $sum: {
                $map: {
                  input: {
                    $filter: {
                      input: '$walletTransactions',
                      as: 'tx',
                      cond: { $eq: ['$$tx.type', 'revoke'] },
                    },
                  },
                  as: 'r',
                  in: { $ifNull: ['$$r.amount', 0] },
                },
              },
            },
          },
        },
        {
          $group: {
            _id: null,
            activeWalletLiability: { $sum: '$walletBalance' },
            totalCashbackIssued: { $sum: '$creditTotal' },
            totalRedeemed: { $sum: '$debitTotal' },
            totalRevoked: { $sum: '$revokeTotal' },
          },
        },
      ]),
      User.countDocuments({ referredBy: { $ne: null } }),
    ]);

    const referredCountMap = new Map(
      referredCountAgg
        .filter((row) => row && row._id)
        .map((row) => [String(row._id), Number(row.count || 0)])
    );
    const referrerIds = referredCountAgg
      .map((row) => row?._id)
      .filter(Boolean);

    const queryParts = [];
    if (filter === 'has_balance') {
      queryParts.push({ walletBalance: { $gt: 0 } });
    } else if (filter === 'blocked') {
      queryParts.push({ walletRedemptionAllowed: false });
    } else if (!search) {
      queryParts.push({
        $or: [
          ...(referrerIds.length > 0 ? [{ _id: { $in: referrerIds } }] : []),
          { walletBalance: { $gt: 0 } },
          { 'walletTransactions.0': { $exists: true } },
          { walletRedemptionAllowed: false },
          { referredBy: { $ne: null } },
        ],
      });
    }

    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' };
      queryParts.push({
        $or: [{ name: rx }, { email: rx }, { phone: rx }, { referralCode: rx }],
      });
    }

    const userFilter = queryParts.length > 1
      ? { $and: queryParts }
      : queryParts.length === 1
        ? queryParts[0]
        : {};

    const matchingUsers = await User.find(userFilter)
      .select(
        '_id name email phone referralCode walletBalance walletRedemptionAllowed walletFrozenReason walletTransactions createdAt'
      )
      .sort({ walletBalance: -1, createdAt: -1 })
      .limit(200)
      .lean();

    const users = matchingUsers
      .map((u) => computeUserWalletSummary(u, referredCountMap.get(String(u._id)) || 0))
      .sort((a, b) => {
        if (b.walletBalance !== a.walletBalance) return b.walletBalance - a.walletBalance;
        if (b.referredCount !== a.referredCount) return b.referredCount - a.referredCount;
        return b.totalEarned - a.totalEarned;
      });

    const statsRow = walletStatsAgg[0] || {};
    return res.status(200).json({
      success: true,
      settings,
      stats: {
        totalCashbackIssued: Number(Number(statsRow.totalCashbackIssued || 0).toFixed(2)),
        activeWalletLiability: Number(Number(statsRow.activeWalletLiability || 0).toFixed(2)),
        totalRedeemed: Number(Number(statsRow.totalRedeemed || 0).toFixed(2)),
        totalRevoked: Number(Number(statsRow.totalRevoked || 0).toFixed(2)),
        totalReferredUsers: Number(totalReferredUsers || 0),
      },
      users,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update global referral & cashback rules
// @route   PUT /api/admin/referral/settings
// @access  Private/Admin
exports.updateAdminReferralSettings = async (req, res, next) => {
  try {
    const body = req.body || {};
    const current = await getReferralSettings();

    const numericFields = [
      'signupBonus',
      'firstOrderBonus',
      'minFirstOrderAmount',
      'maxRedeemPerOrder',
    ];
    const nextNumbers = {};

    for (const field of numericFields) {
      if (body[field] !== undefined) {
        const val = Number(body[field]);
        if (!Number.isFinite(val) || val < 0) {
          return res.status(400).json({
            success: false,
            message: `${field} must be a valid non-negative number.`,
          });
        }
        nextNumbers[field] = Number(val.toFixed(2));
      } else {
        nextNumbers[field] = current[field];
      }
    }

    const updateDoc = {
      key: 'default',
      showCashbackProgram: parseBooleanStrict(body.showCashbackProgram, current.showCashbackProgram),
      autoCreditEnabled: parseBooleanStrict(body.autoCreditEnabled, current.autoCreditEnabled),
      allowCheckoutRedemption: parseBooleanStrict(
        body.allowCheckoutRedemption,
        current.allowCheckoutRedemption
      ),
      ...nextNumbers,
    };

    const updated = await ReferralSettings.findOneAndUpdate(
      { key: 'default' },
      { $set: updateDoc },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    ).lean();

    const formatted = formatSettingsPayload(updated);

    await logAdminAction(req, {
      action: 'update',
      module: 'referral_settings',
      targetKey: 'default',
      summary: `Updated referral rules (show=${formatted.showCashbackProgram}, autoCredit=${formatted.autoCreditEnabled}, allowCheckout=${formatted.allowCheckoutRedemption}, signup=₹${formatted.signupBonus}, firstOrder=₹${formatted.firstOrderBonus}, minOrder=₹${formatted.minFirstOrderAmount}, maxRedeem=₹${formatted.maxRedeemPerOrder})`,
    });

    return res.status(200).json({
      success: true,
      message: 'Referral & cashback settings updated',
      settings: formatted,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle per-user checkout cashback redemption permission
// @route   PATCH /api/admin/referral/users/:userId/toggle-redemption
// @access  Private/Admin
exports.toggleUserWalletRedemption = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const user = await User.findById(userId)
      .select('_id name email phone referralCode walletBalance walletRedemptionAllowed walletFrozenReason walletTransactions')
      .lean();
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const currentAllowed = user.walletRedemptionAllowed !== false;
    const nextAllowed =
      req.body?.walletRedemptionAllowed !== undefined
        ? parseBooleanStrict(req.body.walletRedemptionAllowed, !currentAllowed)
        : !currentAllowed;

    const cleanReason = nextAllowed
      ? ''
      : String(req.body?.reason ?? user.walletFrozenReason ?? '').trim().slice(0, 200);

    const updated = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          walletRedemptionAllowed: nextAllowed,
          walletFrozenReason: cleanReason,
        },
      },
      { new: true }
    )
      .select('_id name email phone referralCode walletBalance walletRedemptionAllowed walletFrozenReason walletTransactions')
      .lean();

    const referredCount = await User.countDocuments({ referredBy: userId });

    await logAdminAction(req, {
      action: nextAllowed ? 'enable_wallet_redemption' : 'block_wallet_redemption',
      module: 'referral_wallet',
      targetKey: String(userId),
      summary: `${nextAllowed ? 'Enabled' : 'Blocked'} checkout cashback for ${updated.email}${cleanReason ? ` (${cleanReason})` : ''}`,
    });

    return res.status(200).json({
      success: true,
      message: nextAllowed
        ? 'Customer cashback redemption enabled'
        : 'Customer cashback redemption blocked at checkout',
      user: computeUserWalletSummary(updated, referredCount),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    1-click revoke/clawback customer wallet balance
// @route   POST /api/admin/referral/users/:userId/revoke
// @access  Private/Admin
exports.revokeUserWalletCashback = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const body = req.body || {};
    const hasExplicitAmount = body.amount !== undefined && body.amount !== null && String(body.amount).trim() !== '';
    let requestedAmount = null;
    if (hasExplicitAmount) {
      requestedAmount = Number(body.amount);
      if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Revoke amount must be a positive number.',
        });
      }
      requestedAmount = Number(requestedAmount.toFixed(2));
    }

    const disableRedemption = parseBooleanStrict(body.disableRedemption, false);
    const cleanReason = String(body.reason || 'Cashback revoked by Admin').trim().slice(0, 200) || 'Cashback revoked by Admin';

    let updated = null;
    let revokedAmount = 0;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await User.findById(userId).select('walletBalance walletRedemptionAllowed walletFrozenReason');
      if (!current) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const currentBal = Number(current.walletBalance || 0);
      if (currentBal <= 0 && !disableRedemption) {
        const fullUser = await User.findById(userId)
          .select('_id name email phone referralCode walletBalance walletRedemptionAllowed walletFrozenReason walletTransactions')
          .lean();
        const referredCount = await User.countDocuments({ referredBy: userId });
        return res.status(200).json({
          success: true,
          revokedAmount: 0,
          message: 'Wallet balance is already ₹0.',
          user: computeUserWalletSummary(fullUser, referredCount),
        });
      }

      revokedAmount = hasExplicitAmount
        ? Number(Math.min(currentBal, requestedAmount).toFixed(2))
        : Number(currentBal.toFixed(2));

      const setPayload = {};
      if (disableRedemption) {
        setPayload.walletRedemptionAllowed = false;
        setPayload.walletFrozenReason = cleanReason;
      }

      const updateOps = {};
      if (hasExplicitAmount && revokedAmount > 0) {
        updateOps.$inc = { walletBalance: -revokedAmount };
      } else if (!hasExplicitAmount) {
        setPayload.walletBalance = 0;
      }
      if (Object.keys(setPayload).length > 0) {
        updateOps.$set = setPayload;
      }
      if (revokedAmount > 0) {
        updateOps.$push = {
          walletTransactions: {
            type: 'revoke',
            amount: revokedAmount,
            reason: cleanReason,
            status: 'completed',
            adminAction: true,
            createdAt: new Date(),
          },
        };
      }

      const filter = hasExplicitAmount
        ? { _id: userId, walletBalance: { $gte: revokedAmount } }
        : { _id: userId, walletBalance: currentBal };

      updated = await User.findOneAndUpdate(filter, updateOps, { new: true })
        .select('_id name email phone referralCode walletBalance walletRedemptionAllowed walletFrozenReason walletTransactions')
        .lean();

      if (updated) break;
    }

    if (!updated) {
      return res.status(409).json({
        success: false,
        message: 'Wallet balance updated concurrently. Please retry.',
      });
    }

    const referredCount = await User.countDocuments({ referredBy: userId });

    await logAdminAction(req, {
      action: 'revoke_wallet_cashback',
      module: 'referral_wallet',
      targetKey: String(userId),
      summary: `Revoked ₹${revokedAmount} cashback for ${updated.email}${disableRedemption ? ' & blocked checkout use' : ''}`,
    });

    return res.status(200).json({
      success: true,
      revokedAmount,
      message:
        revokedAmount > 0
          ? `Revoked ₹${revokedAmount.toFixed(2)} cashback from wallet`
          : 'Customer wallet redemption disabled',
      user: computeUserWalletSummary(updated, referredCount),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Manually credit (+₹) or debit (-₹) a user's cashback wallet
// @route   POST /api/admin/referral/users/:userId/adjust
// @access  Private/Admin
exports.adjustUserWalletCashback = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const body = req.body || {};
    const type = String(body.type || 'credit').trim().toLowerCase();
    if (type !== 'credit' && type !== 'debit') {
      return res.status(400).json({
        success: false,
        message: 'Adjustment type must be credit or debit.',
      });
    }

    const rawAmount = Number(body.amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Amount must be a positive number.',
      });
    }
    const amount = Number(rawAmount.toFixed(2));
    const defaultReason =
      type === 'credit'
        ? `Manual cashback credit by Admin (+₹${amount})`
        : `Manual cashback deduction by Admin (-₹${amount})`;
    const cleanReason = String(body.reason || defaultReason).trim().slice(0, 200) || defaultReason;

    const filter =
      type === 'debit'
        ? { _id: userId, walletBalance: { $gte: amount } }
        : { _id: userId };

    const delta = type === 'credit' ? amount : -amount;
    const updated = await User.findOneAndUpdate(
      filter,
      {
        $inc: { walletBalance: delta },
        $push: {
          walletTransactions: {
            type,
            amount,
            reason: cleanReason,
            status: 'completed',
            adminAction: true,
            createdAt: new Date(),
          },
        },
      },
      { new: true }
    )
      .select('_id name email phone referralCode walletBalance walletRedemptionAllowed walletFrozenReason walletTransactions')
      .lean();

    if (!updated) {
      const exists = await User.exists({ _id: userId });
      if (!exists) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      return res.status(400).json({
        success: false,
        message: 'Insufficient wallet balance for this deduction.',
      });
    }

    const referredCount = await User.countDocuments({ referredBy: userId });

    await logAdminAction(req, {
      action: type === 'credit' ? 'credit_wallet_cashback' : 'debit_wallet_cashback',
      module: 'referral_wallet',
      targetKey: String(userId),
      summary: `${type === 'credit' ? 'Credited +₹' : 'Debited -₹'}${amount} for ${updated.email} (${cleanReason})`,
    });

    return res.status(200).json({
      success: true,
      message:
        type === 'credit'
          ? `Credited ₹${amount.toFixed(2)} to customer wallet`
          : `Deducted ₹${amount.toFixed(2)} from customer wallet`,
      user: computeUserWalletSummary(updated, referredCount),
    });
  } catch (error) {
    next(error);
  }
};
