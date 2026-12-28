const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const cloudinary = require('cloudinary').v2;
const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');
const Order = require('../models/Order');
const Wishlist = require('../models/Wishlist');
const sendEmail = require('../utils/sendEmail');
const { normalizeIndianMobile, validateIndianMobile } = require('../utils/phone');
const {
  MAX_SAVED_ADDRESSES,
  validateAndNormalizeAddress,
  ensureSingleDefaultAddress,
} = require('../utils/address');
const {
  generateUniqueReferralCode,
  ensureUserReferralCode,
  linkReferralAndCreditSignupBonus,
} = require('../utils/referralService');

const BLOCKED_ACCOUNT_MESSAGE = 'Your account has been blocked. Please contact support.';

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const OTP_COOLDOWN_MS = 60 * 1000; // 60 seconds
const OTP_MAX_ATTEMPTS = 5;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

let cachedGoogleClient = null;
let cachedGoogleClientId = '';

function getGoogleOAuthClient(clientId) {
  if (!cachedGoogleClient || cachedGoogleClientId !== clientId) {
    cachedGoogleClient = new OAuth2Client(clientId);
    cachedGoogleClientId = clientId;
  }
  return cachedGoogleClient;
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return EMAIL_REGEX.test(normalizeEmail(email));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const generateToken = (id) => {
  return jwt.sign({ id }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRE || '7d',
  });
};

function sanitizeAddress(addr) {
  if (!addr || typeof addr !== 'object') return null;
  const lat = addr.latitude;
  const lng = addr.longitude;
  return {
    _id: addr._id,
    label: ['Home', 'Work', 'Other'].includes(addr.label) ? addr.label : 'Home',
    fullName: String(addr.fullName || '').trim(),
    phone: String(addr.phone || '').trim(),
    addressLine1: String(addr.addressLine1 || '').trim(),
    addressLine2: String(addr.addressLine2 || '').trim(),
    landmark: String(addr.landmark || '').trim(),
    city: String(addr.city || '').trim(),
    state: String(addr.state || '').trim(),
    pincode: String(addr.pincode || '').trim(),
    latitude: typeof lat === 'number' && Number.isFinite(lat) ? lat : null,
    longitude: typeof lng === 'number' && Number.isFinite(lng) ? lng : null,
    isDefault: Boolean(addr.isDefault),
  };
}

function sanitizeAuthUser(user) {
  const rawAddresses = Array.isArray(user?.addresses) ? user.addresses : [];
  const addresses = rawAddresses.map(sanitizeAddress).filter(Boolean);
  return {
    _id: user._id,
    id: user._id,
    name: user.name || '',
    email: user.email || '',
    phone: user.phone || '',
    avatar: user.avatar || '',
    authProvider: user.authProvider || 'local',
    emailVerified: Boolean(user.emailVerified),
    role: user.role || 'user',
    referralCode: user.referralCode || '',
    walletBalance: Number(user.walletBalance || 0),
    walletRedemptionAllowed: user.walletRedemptionAllowed !== false,
    walletFrozenReason: user.walletFrozenReason || '',
    hasReferredBy: Boolean(user.referredBy),
    createdAt: user.createdAt || null,
    addresses,
  };
}

function buildAuthResponse(user) {
  return {
    success: true,
    token: generateToken(user._id),
    user: sanitizeAuthUser(user),
  };
}

function hashResetOtp(email, otp) {
  const normalized = normalizeEmail(email);
  const cleanOtp = String(otp || '').trim();
  const secret = process.env.JWT_SECRET || 'zionbazaar-otp-fallback-salt';
  return crypto
    .createHash('sha256')
    .update(`${secret}:${normalized}:${cleanOtp}`)
    .digest('hex');
}

function verifyOtpHashTimingSafe(email, otp, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const expectedHex = hashResetOtp(email, otp);
  if (expectedHex.length !== storedHash.length) return false;
  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const storedBuf = Buffer.from(storedHash, 'hex');
    if (expectedBuf.length === 0 || expectedBuf.length !== storedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, storedBuf);
  } catch (_) {
    return false;
  }
}

function buildResetOtpEmail({ name, otp }) {
  const safeName = escapeHtml(name || 'Customer');
  const safeOtp = escapeHtml(otp);
  const subject = 'ZionBazaar Password Reset OTP';
  const html = `
    <div style="margin:0;padding:24px;background-color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#e2e8f0;">
      <div style="max-width:520px;margin:0 auto;background-color:#1e293b;border:1px solid rgba(56,189,248,0.28);border-radius:16px;padding:28px 24px;">
        <div style="text-align:center;margin-bottom:20px;">
          <span style="display:inline-block;padding:6px 14px;border-radius:999px;background-color:rgba(56,189,248,0.14);color:#38bdf8;font-size:12px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;">ZionBazaar Security</span>
          <h1 style="margin:14px 0 6px;color:#f8fafc;font-size:22px;font-weight:700;">Password Reset Verification</h1>
          <p style="margin:0;color:#94a3b8;font-size:14px;">Use the 6-digit code below to reset your password.</p>
        </div>
        <p style="margin:0 0 16px;font-size:15px;color:#e2e8f0;line-height:1.5;">Hi ${safeName},</p>
        <p style="margin:0 0 18px;font-size:14px;color:#cbd5e1;line-height:1.6;">
          We received a request to reset the password for your <strong>ZionBazaar</strong> account. Enter this verification code to proceed:
        </p>
        <div style="margin:22px 0;padding:18px 16px;background-color:#0f172a;border:1px solid rgba(56,189,248,0.38);border-radius:12px;text-align:center;">
          <span style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:32px;font-weight:800;letter-spacing:8px;color:#38bdf8;">${safeOtp}</span>
        </div>
        <p style="margin:0 0 14px;font-size:13px;color:#94a3b8;text-align:center;">
          This code expires in <strong style="color:#f8fafc;">10 minutes</strong>.
        </p>
        <div style="margin-top:20px;padding:12px 14px;background-color:rgba(15,23,42,0.75);border-left:3px solid #38bdf8;border-radius:6px;font-size:12.5px;color:#94a3b8;line-height:1.5;">
          <strong style="color:#e2e8f0;">Security Notice:</strong> Never share this OTP with anyone. ZionBazaar support will never ask for your password or verification code. If you did not request a password reset, you can safely ignore this email.
        </div>
        <p style="margin:22px 0 0;text-align:center;font-size:12px;color:#64748b;">
          &copy; ${new Date().getFullYear()} ZionBazaar. All rights reserved.
        </p>
      </div>
    </div>
  `;
  const text = [
    `Hi ${name || 'Customer'},`,
    '',
    'We received a request to reset the password for your ZionBazaar account.',
    `Your 6-digit Password Reset OTP is: ${otp}`,
    '',
    'This OTP is valid for 10 minutes.',
    'Security Notice: Never share this OTP with anyone. If you did not request a password reset, please ignore this email.',
  ].join('\n');

  return { subject, html, text };
}

async function clearUserResetOtp(user) {
  user.resetOtpHash = null;
  user.resetOtpExpires = null;
  user.resetOtpAttempts = 0;
  await user.save({ validateBeforeSave: false });
}

async function verifyUserResetOtp(email, otp) {
  const normalizedEmail = normalizeEmail(email);
  const cleanOtp = String(otp || '').trim();

  if (!isValidEmail(normalizedEmail)) {
    return { ok: false, status: 400, message: 'Please enter a valid email address.' };
  }
  if (!/^\d{6}$/.test(cleanOtp)) {
    return { ok: false, status: 400, message: 'Please enter a valid 6-digit OTP.' };
  }

  const user = await User.findOne({ email: normalizedEmail }).select(
    '+resetOtpHash +resetOtpExpires +resetOtpAttempts +resetOtpLastSentAt +password'
  );

  if (!user || !user.resetOtpHash || !user.resetOtpExpires) {
    return { ok: false, status: 400, message: 'Invalid or expired OTP. Please request a new OTP.' };
  }

  if (user.isBlocked) {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_BLOCKED',
      message: BLOCKED_ACCOUNT_MESSAGE,
    };
  }

  if (new Date(user.resetOtpExpires).getTime() <= Date.now()) {
    await clearUserResetOtp(user);
    return { ok: false, status: 400, message: 'OTP has expired. Please request a new OTP.' };
  }

  const currentAttempts = Number(user.resetOtpAttempts || 0);
  if (currentAttempts >= OTP_MAX_ATTEMPTS) {
    await clearUserResetOtp(user);
    return {
      ok: false,
      status: 429,
      message: 'Too many invalid OTP attempts. Please request a new OTP.',
    };
  }

  const isMatch = verifyOtpHashTimingSafe(normalizedEmail, cleanOtp, user.resetOtpHash);
  if (!isMatch) {
    const nextAttempts = currentAttempts + 1;
    user.resetOtpAttempts = nextAttempts;
    if (nextAttempts >= OTP_MAX_ATTEMPTS) {
      user.resetOtpHash = null;
      user.resetOtpExpires = null;
      user.resetOtpAttempts = 0;
      await user.save({ validateBeforeSave: false });
      return {
        ok: false,
        status: 429,
        message: 'Too many invalid OTP attempts. Please request a new OTP.',
      };
    }
    await user.save({ validateBeforeSave: false });
    const remaining = OTP_MAX_ATTEMPTS - nextAttempts;
    return {
      ok: false,
      status: 400,
      message: `Invalid OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
    };
  }

  return { ok: true, user };
}

exports.getAuthConfig = (req, res) => {
  const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  res.status(200).json({
    success: true,
    googleClientId,
    googleLoginEnabled: Boolean(googleClientId),
  });
};

exports.register = async (req, res, next) => {
  try {
    const { name, email, password, phone } = req.body;
    const rawReferralCode = req.body?.referralCode || req.body?.refCode || req.body?.ref || '';
    const normalizedEmail = normalizeEmail(email);
    const trimmedPhone = String(phone || '').trim();

    if (!name || !normalizedEmail || !password || !trimmedPhone) {
      return res.status(400).json({
        success: false,
        message: 'Please provide name, email, password, and phone number',
      });
    }

    const userExists = await User.findOne({ email: normalizedEmail });
    if (userExists) {
      return res.status(400).json({ success: false, message: 'User already exists' });
    }

    const referralCode = await generateUniqueReferralCode();
    const user = await User.create({
      name: String(name).trim(),
      email: normalizedEmail,
      password,
      phone: trimmedPhone,
      authProvider: 'local',
      referralCode,
    });

    let referralResult = null;
    if (String(rawReferralCode || '').trim()) {
      try {
        referralResult = await linkReferralAndCreditSignupBonus({
          newUser: user,
          referralCode: rawReferralCode,
          strict: false,
        });
      } catch (refErr) {
        console.warn('[ReferralSignup] Non-blocking referral error:', refErr.message);
      }
    }

    const payload = buildAuthResponse(user);
    if (referralResult) {
      payload.referralApplied = Boolean(referralResult.applied);
    }
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

exports.login = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Please provide email and password' });
    }

    const normalizedEmail = normalizeEmail(email);
    const user = await User.findOne({ email: normalizedEmail }).select('+password');
    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (!user.password) {
      if (user.isBlocked) {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_BLOCKED',
          message: BLOCKED_ACCOUNT_MESSAGE,
        });
      }
      return res.status(401).json({
        success: false,
        message:
          'This account uses Google Sign-In. Please continue with Google or use Forgot Password to set a password.',
      });
    }

    const isPasswordMatch = await user.comparePassword(password);
    if (!isPasswordMatch) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (user.isBlocked) {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_BLOCKED',
        message: BLOCKED_ACCOUNT_MESSAGE,
      });
    }

    if (!user.referralCode) {
      try {
        await ensureUserReferralCode(user);
      } catch (_) {}
    }

    res.status(200).json(buildAuthResponse(user));
  } catch (error) {
    next(error);
  }
};

exports.forgotPassword = async (req, res, next) => {
  try {
    const normalizedEmail = normalizeEmail(req.body?.email);
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid email address.',
      });
    }

    const user = await User.findOne({ email: normalizedEmail }).select(
      '+resetOtpHash +resetOtpExpires +resetOtpAttempts +resetOtpLastSentAt'
    );

    if (!user) {
      return res.status(200).json({
        success: true,
        message: 'If an account exists with this email, a 6-digit OTP has been sent.',
      });
    }

    if (user.isBlocked) {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_BLOCKED',
        message: BLOCKED_ACCOUNT_MESSAGE,
      });
    }

    if (user.resetOtpLastSentAt) {
      const elapsedMs = Date.now() - new Date(user.resetOtpLastSentAt).getTime();
      if (elapsedMs >= 0 && elapsedMs < OTP_COOLDOWN_MS) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((OTP_COOLDOWN_MS - elapsedMs) / 1000)
        );
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          code: 'RATE_LIMITED',
          message: `Please wait ${retryAfterSeconds}s before requesting another OTP.`,
          retryAfterSeconds,
        });
      }
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    user.resetOtpHash = hashResetOtp(normalizedEmail, otp);
    user.resetOtpExpires = new Date(Date.now() + OTP_TTL_MS);
    user.resetOtpAttempts = 0;
    user.resetOtpLastSentAt = new Date();
    await user.save({ validateBeforeSave: false });

    const { subject, html, text } = buildResetOtpEmail({
      name: user.name,
      otp,
    });

    try {
      await sendEmail({
        email: user.email,
        subject,
        message: html,
        text,
      });
    } catch (emailErr) {
      console.error('Forgot password OTP email error:', emailErr.message);
      user.resetOtpHash = null;
      user.resetOtpExpires = null;
      user.resetOtpAttempts = 0;
      user.resetOtpLastSentAt = null;
      await user.save({ validateBeforeSave: false });
      return res.status(500).json({
        success: false,
        message: 'Unable to send OTP email right now. Please try again shortly.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'If an account exists with this email, a 6-digit OTP has been sent.',
      cooldownSeconds: Math.round(OTP_COOLDOWN_MS / 1000),
    });
  } catch (error) {
    next(error);
  }
};

exports.verifyResetOtp = async (req, res, next) => {
  try {
    const result = await verifyUserResetOtp(req.body?.email, req.body?.otp);
    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        ...(result.code ? { code: result.code } : {}),
        message: result.message,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'OTP verified. Please set your new password.',
    });
  } catch (error) {
    next(error);
  }
};

exports.resetPassword = async (req, res, next) => {
  try {
    const rawPassword = req.body?.newPassword;
    const safePassword = typeof rawPassword === 'string' ? rawPassword.trim() : '';

    if (safePassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 6 characters long.',
      });
    }
    if (safePassword.length > 128) {
      return res.status(400).json({
        success: false,
        message: 'Password cannot exceed 128 characters.',
      });
    }

    const result = await verifyUserResetOtp(req.body?.email, req.body?.otp);
    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        ...(result.code ? { code: result.code } : {}),
        message: result.message,
      });
    }

    const { user } = result;
    user.password = safePassword;
    user.resetOtpHash = null;
    user.resetOtpExpires = null;
    user.resetOtpAttempts = 0;
    user.resetOtpLastSentAt = null;
    user.emailVerified = true;
    user.authProvider = user.googleId ? 'both' : 'local';

    await user.save({ validateBeforeSave: false });

    return res.status(200).json({
      success: true,
      message: 'Password reset successful. Please log in with your new password.',
    });
  } catch (error) {
    next(error);
  }
};

exports.googleAuth = async (req, res, next) => {
  try {
    const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    if (!googleClientId) {
      return res.status(503).json({
        success: false,
        message: 'Google Sign-In is not configured yet.',
      });
    }

    const credential = String(req.body?.credential || req.body?.idToken || '').trim();
    if (!credential) {
      return res.status(400).json({
        success: false,
        message: 'Google credential token is required.',
      });
    }

    let payload;
    try {
      const client = getGoogleOAuthClient(googleClientId);
      const ticket = await client.verifyIdToken({
        idToken: credential,
        audience: googleClientId,
      });
      payload = ticket.getPayload();
    } catch (verifyErr) {
      console.warn('Google token verification failed:', verifyErr.message);
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired Google sign-in token. Please try again.',
      });
    }

    if (!payload || !payload.sub || !payload.email || payload.email_verified !== true) {
      return res.status(401).json({
        success: false,
        message: 'Google account email must be verified to sign in.',
      });
    }

    const googleSub = String(payload.sub).trim();
    const normalizedEmail = normalizeEmail(payload.email);
    const pictureUrl = String(payload.picture || '').trim();
    const displayName = String(payload.name || '').trim() || normalizedEmail.split('@')[0] || 'Customer';

    let user = await User.findOne({
      $or: [{ googleId: googleSub }, { email: normalizedEmail }],
    }).select('+password');

    if (user) {
      if (user.isBlocked) {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_BLOCKED',
          message: BLOCKED_ACCOUNT_MESSAGE,
        });
      }

      if (user.googleId && user.googleId !== googleSub) {
        return res.status(409).json({
          success: false,
          message: 'This email is already linked to a different Google account.',
        });
      }

      if (!user.googleId) {
        user.googleId = googleSub;
      }
      user.emailVerified = true;
      if (!String(user.avatar || '').trim() && pictureUrl) {
        user.avatar = pictureUrl;
      }
      if (!String(user.name || '').trim() && displayName) {
        user.name = displayName;
      }
      user.authProvider = user.password ? 'both' : 'google';

      await user.save({ validateBeforeSave: false });
      if (!user.referralCode) {
        try {
          await ensureUserReferralCode(user);
        } catch (_) {}
      }
    } else {
      const referralCode = await generateUniqueReferralCode();
      user = await User.create({
        name: displayName,
        email: normalizedEmail,
        googleId: googleSub,
        avatar: pictureUrl,
        authProvider: 'google',
        emailVerified: true,
        role: 'user',
        referralCode,
      });

      const rawReferralCode = req.body?.referralCode || req.body?.refCode || req.body?.ref || '';
      if (String(rawReferralCode || '').trim()) {
        try {
          await linkReferralAndCreditSignupBonus({
            newUser: user,
            referralCode: rawReferralCode,
            strict: false,
          });
        } catch (refErr) {
          console.warn('[ReferralGoogleSignup] Non-blocking referral error:', refErr.message);
        }
      }
    }

    return res.status(200).json(buildAuthResponse(user));
  } catch (error) {
    next(error);
  }
};

exports.updatePhone = async (req, res, next) => {
  try {
    const phoneCheck = validateIndianMobile(req.body?.phone);
    if (!phoneCheck.valid) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid 10-digit Indian mobile number.',
      });
    }
    const normalizedPhone = phoneCheck.phone;

    const userId = req.user?._id || req.user?.id;
    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $set: { phone: normalizedPhone } },
      { new: true, runValidators: true }
    );

    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Mobile number saved successfully.',
      user: sanitizeAuthUser(updatedUser),
    });
  } catch (error) {
    next(error);
  }
};

function formatLastOrderAddress(recentOrder, user) {
  const shipping = recentOrder && recentOrder.shippingAddress;
  if (!shipping || typeof shipping !== 'object') return null;
  const addressLine1 = String(shipping.street || '').trim();
  const city = String(shipping.city || '').trim();
  const state = String(shipping.state || '').trim();
  const pincode = String(shipping.zipCode || recentOrder.deliveryPincode || '').trim();
  if (!addressLine1 || !city || !state || !/^\d{6}$/.test(pincode)) {
    return null;
  }
  const phone =
    normalizeIndianMobile(shipping.phone) ||
    String(shipping.phone || '').trim() ||
    normalizeIndianMobile(user?.phone) ||
    String(user?.phone || '').trim();

  return {
    label: 'Home',
    fullName: String(user?.name || '').trim(),
    phone,
    addressLine1,
    addressLine2: '',
    landmark: '',
    city,
    state,
    pincode,
    isDefault: true,
    fromOrderAt: recentOrder.createdAt || null,
  };
}

exports.getMe = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const userId = req.user?._id || req.user?.id;
    const user = await User.findById(userId)
      .select('-password -resetOtpHash -resetOtpExpires -resetOtpAttempts -resetOtpLastSentAt -avatarPublicId')
      .lean();
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    if (!user.referralCode) {
      try {
        user.referralCode = await ensureUserReferralCode(user._id);
      } catch (_) {}
    }

    const sanitizedUser = sanitizeAuthUser(user);
    const hasSavedAddresses = sanitizedUser.addresses.length > 0;

    const [ordersCount, wishlistDoc, recentOrder] = await Promise.all([
      Order.countDocuments({ user: user._id }),
      Wishlist.findOne({ user: user._id }).select('products').lean(),
      hasSavedAddresses
        ? Promise.resolve(null)
        : Order.findOne({ user: user._id })
            .sort({ createdAt: -1 })
            .select('shippingAddress deliveryPincode createdAt')
            .lean(),
    ]);

    const wishlistCount = Array.isArray(wishlistDoc?.products)
      ? wishlistDoc.products.length
      : 0;
    const lastOrderAddress = !hasSavedAddresses && recentOrder
      ? formatLastOrderAddress(recentOrder, user)
      : null;

    return res.status(200).json({
      success: true,
      user: sanitizedUser,
      stats: {
        ordersCount: Number(ordersCount || 0),
        wishlistCount,
        addressesCount: sanitizedUser.addresses.length,
      },
      lastOrderAddress,
    });
  } catch (error) {
    next(error);
  }
};

exports.updateProfile = async (req, res, next) => {
  try {
    const rawName = req.body?.name;
    const trimmedName = typeof rawName === 'string' ? rawName.trim() : '';

    if (trimmedName.length < 2 || trimmedName.length > 80) {
      return res.status(400).json({
        success: false,
        message: 'Full name must be between 2 and 80 characters.',
      });
    }

    const updateFields = { name: trimmedName };

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'phone')) {
      const rawPhone = String(req.body.phone ?? '').trim();
      if (!rawPhone) {
        updateFields.phone = '';
      } else {
        const phoneCheck = validateIndianMobile(rawPhone);
        if (!phoneCheck.valid) {
          return res.status(400).json({
            success: false,
            message: 'Please enter a valid 10-digit Indian mobile number.',
          });
        }
        updateFields.phone = phoneCheck.phone;
      }
    }

    const userId = req.user?._id || req.user?.id;
    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $set: updateFields },
      { new: true, runValidators: true }
    );

    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      user: sanitizeAuthUser(updatedUser),
    });
  } catch (error) {
    next(error);
  }
};

function uploadAvatarBufferToCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: 'zionbazaar/avatars',
        resource_type: 'image',
        transformation: [
          { width: 400, height: 400, crop: 'fill', gravity: 'face' },
          { quality: 'auto', fetch_format: 'auto' },
        ],
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    uploadStream.end(buffer);
  });
}

exports.uploadAvatar = async (req, res, next) => {
  try {
    const file =
      req.file ||
      (Array.isArray(req.files)
        ? req.files.find((f) => ['avatar', 'image', 'file'].includes(f.fieldname))
        : null);

    if (!file || !file.buffer) {
      return res.status(400).json({
        success: false,
        message: 'Please select an image file (JPG, PNG, or WebP, max 2 MB).',
      });
    }

    if (
      !process.env.CLOUDINARY_CLOUD_NAME ||
      !process.env.CLOUDINARY_API_KEY ||
      !process.env.CLOUDINARY_API_SECRET
    ) {
      return res.status(503).json({
        success: false,
        message: 'Profile photo upload is temporarily unavailable.',
      });
    }

    const userId = req.user?._id || req.user?.id;
    const existingUser = await User.findById(userId).select('+avatarPublicId');
    if (!existingUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    const result = await uploadAvatarBufferToCloudinary(file.buffer);
    if (!result || !result.secure_url) {
      return res.status(502).json({
        success: false,
        message: 'Failed to upload profile photo. Please try again.',
      });
    }

    const prevPublicId = String(existingUser.avatarPublicId || '').trim();
    const newPublicId = String(result.public_id || '').trim();

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          avatar: result.secure_url,
          avatarPublicId: newPublicId,
        },
      },
      { new: true }
    );

    if (prevPublicId && prevPublicId !== newPublicId) {
      cloudinary.uploader
        .destroy(prevPublicId, { resource_type: 'image' })
        .catch((err) => {
          console.warn('[AvatarCleanup] Failed to remove previous avatar:', err.message);
        });
    }

    return res.status(200).json({
      success: true,
      message: 'Profile photo updated successfully.',
      avatar: updatedUser.avatar,
      user: sanitizeAuthUser(updatedUser),
    });
  } catch (error) {
    next(error);
  }
};

exports.deleteAvatar = async (req, res, next) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const existingUser = await User.findById(userId).select('+avatarPublicId');
    if (!existingUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    const prevPublicId = String(existingUser.avatarPublicId || '').trim();
    const updatedUser = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          avatar: '',
          avatarPublicId: '',
        },
      },
      { new: true }
    );

    if (prevPublicId) {
      cloudinary.uploader
        .destroy(prevPublicId, { resource_type: 'image' })
        .catch((err) => {
          console.warn('[AvatarCleanup] Failed to remove deleted avatar:', err.message);
        });
    }

    return res.status(200).json({
      success: true,
      message: 'Profile photo removed.',
      avatar: '',
      user: sanitizeAuthUser(updatedUser),
    });
  } catch (error) {
    next(error);
  }
};

exports.addAddress = async (req, res, next) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    if (!Array.isArray(user.addresses)) {
      user.addresses = [];
    }

    if (user.addresses.length >= MAX_SAVED_ADDRESSES) {
      return res.status(400).json({
        success: false,
        message: `You can save up to ${MAX_SAVED_ADDRESSES} delivery addresses.`,
      });
    }

    const parsed = validateAndNormalizeAddress(req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
      });
    }

    const shouldBeDefault = user.addresses.length === 0 || parsed.address.isDefault;
    if (shouldBeDefault) {
      user.addresses.forEach((addr) => {
        addr.isDefault = false;
      });
    }

    user.addresses.push({
      ...parsed.address,
      isDefault: shouldBeDefault,
    });

    const createdSubdoc = user.addresses[user.addresses.length - 1];
    ensureSingleDefaultAddress(
      user.addresses,
      shouldBeDefault ? createdSubdoc._id : null
    );

    await user.save({ validateModifiedOnly: true });
    const sanitized = sanitizeAuthUser(user);

    return res.status(201).json({
      success: true,
      message: 'Address saved successfully.',
      addresses: sanitized.addresses,
      user: sanitized,
    });
  } catch (error) {
    next(error);
  }
};

exports.updateAddress = async (req, res, next) => {
  try {
    const { addressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(addressId)) {
      return res.status(404).json({
        success: false,
        message: 'Address not found.',
      });
    }

    const userId = req.user?._id || req.user?.id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    const targetAddr = user.addresses.id(addressId);
    if (!targetAddr) {
      return res.status(404).json({
        success: false,
        message: 'Address not found.',
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const contentKeys = [
      'label',
      'fullName',
      'phone',
      'addressLine1',
      'addressLine2',
      'landmark',
      'city',
      'state',
      'pincode',
      'latitude',
      'longitude',
    ];
    const hasContentUpdates = contentKeys.some((key) =>
      Object.prototype.hasOwnProperty.call(body, key)
    );

    if (hasContentUpdates) {
      const parsed = validateAndNormalizeAddress(body, targetAddr);
      if (!parsed.ok) {
        return res.status(400).json({
          success: false,
          message: parsed.message,
        });
      }
      targetAddr.label = parsed.address.label;
      targetAddr.fullName = parsed.address.fullName;
      targetAddr.phone = parsed.address.phone;
      targetAddr.addressLine1 = parsed.address.addressLine1;
      targetAddr.addressLine2 = parsed.address.addressLine2;
      targetAddr.landmark = parsed.address.landmark;
      targetAddr.city = parsed.address.city;
      targetAddr.state = parsed.address.state;
      targetAddr.pincode = parsed.address.pincode;
      targetAddr.latitude = parsed.address.latitude;
      targetAddr.longitude = parsed.address.longitude;
    }

    if (Object.prototype.hasOwnProperty.call(body, 'isDefault')) {
      if (Boolean(body.isDefault)) {
        ensureSingleDefaultAddress(user.addresses, targetAddr._id);
      } else if (targetAddr.isDefault) {
        const other = user.addresses.find(
          (addr) => String(addr._id) !== String(targetAddr._id)
        );
        ensureSingleDefaultAddress(
          user.addresses,
          other ? other._id : targetAddr._id
        );
      } else {
        ensureSingleDefaultAddress(user.addresses);
      }
    } else {
      ensureSingleDefaultAddress(user.addresses);
    }

    await user.save({ validateModifiedOnly: true });
    const sanitized = sanitizeAuthUser(user);

    return res.status(200).json({
      success: true,
      message: 'Address updated successfully.',
      addresses: sanitized.addresses,
      user: sanitized,
    });
  } catch (error) {
    next(error);
  }
};

exports.deleteAddress = async (req, res, next) => {
  try {
    const { addressId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(addressId)) {
      return res.status(404).json({
        success: false,
        message: 'Address not found.',
      });
    }

    const userId = req.user?._id || req.user?.id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    const targetAddr = user.addresses.id(addressId);
    if (!targetAddr) {
      return res.status(404).json({
        success: false,
        message: 'Address not found.',
      });
    }

    const wasDefault = Boolean(targetAddr.isDefault);
    user.addresses.pull(addressId);

    if (user.addresses.length > 0) {
      ensureSingleDefaultAddress(
        user.addresses,
        wasDefault ? user.addresses[0]._id : null
      );
    }

    await user.save({ validateModifiedOnly: true });
    const sanitized = sanitizeAuthUser(user);

    return res.status(200).json({
      success: true,
      message: 'Address deleted successfully.',
      addresses: sanitized.addresses,
      user: sanitized,
    });
  } catch (error) {
    next(error);
  }
};

exports._testHelpers = {
  OTP_TTL_MS,
  OTP_COOLDOWN_MS,
  OTP_MAX_ATTEMPTS,
  normalizeEmail,
  isValidEmail,
  hashResetOtp,
  verifyOtpHashTimingSafe,
  buildResetOtpEmail,
  sanitizeAddress,
  sanitizeAuthUser,
  formatLastOrderAddress,
};
