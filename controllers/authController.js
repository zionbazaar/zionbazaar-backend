const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');
const sendEmail = require('../utils/sendEmail');
const { normalizeIndianMobile } = require('../utils/phone');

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

function sanitizeAuthUser(user) {
  return {
    id: user._id,
    name: user.name,
    email: user.email,
    phone: user.phone || '',
    role: user.role,
    avatar: user.avatar || '',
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

    const user = await User.create({
      name: String(name).trim(),
      email: normalizedEmail,
      password,
      phone: trimmedPhone,
      authProvider: 'local',
    });

    res.status(201).json(buildAuthResponse(user));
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
      if (!user.avatar && pictureUrl) {
        user.avatar = pictureUrl;
      }
      if (!user.name && displayName) {
        user.name = displayName;
      }
      user.authProvider = user.password ? 'both' : 'google';

      await user.save({ validateBeforeSave: false });
    } else {
      user = await User.create({
        name: displayName,
        email: normalizedEmail,
        googleId: googleSub,
        avatar: pictureUrl,
        authProvider: 'google',
        emailVerified: true,
        role: 'user',
      });
    }

    return res.status(200).json(buildAuthResponse(user));
  } catch (error) {
    next(error);
  }
};

exports.updatePhone = async (req, res, next) => {
  try {
    const normalizedPhone = normalizeIndianMobile(req.body?.phone);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid 10-digit Indian mobile number.',
      });
    }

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

exports.getMe = async (req, res, next) => {
  try {
    const user = await User.findById(req.user.id);
    res.status(200).json({ success: true, user });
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
  sanitizeAuthUser,
};
