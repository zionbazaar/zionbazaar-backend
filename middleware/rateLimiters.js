const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const FRIENDLY_RATE_LIMIT_MESSAGE =
  'Too many attempts right now. Please wait a moment and try again.';

function normalizeClientIp(rawIp) {
  const ip = String(rawIp || '').trim();
  if (!ip) return '127.0.0.1';
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) {
      return v4;
    }
  }
  return ip;
}

function isLoopbackIp(rawIp) {
  const ip = normalizeClientIp(rawIp);
  return ip === '127.0.0.1' || ip === '::1';
}

function normalizeAuthEmail(rawEmail) {
  return String(rawEmail || '').trim().toLowerCase();
}

function shouldSkipAuthRateLimit(req) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  return isLoopbackIp(req && req.ip);
}

function computeRetryAfterSeconds(req, options) {
  const resetTime = req && req.rateLimit ? req.rateLimit.resetTime : null;
  if (resetTime instanceof Date && !Number.isNaN(resetTime.getTime())) {
    return Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000));
  }
  if (typeof resetTime === 'number' && Number.isFinite(resetTime)) {
    return Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));
  }
  const windowMs = Number(options && options.windowMs) || 60 * 1000;
  return Math.max(1, Math.ceil(windowMs / 1000));
}

function rateLimitHandler(req, res, _next, options) {
  const retryAfterSeconds = computeRetryAfterSeconds(req, options);
  if (!res.headersSent) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
  }
  return res.status((options && options.statusCode) || 429).json({
    success: false,
    code: 'RATE_LIMITED',
    retryAfterSeconds,
    message: FRIENDLY_RATE_LIMIT_MESSAGE,
  });
}

function createLimiter(config) {
  return rateLimit({
    standardHeaders: true,
    legacyHeaders: false,
    skip: shouldSkipAuthRateLimit,
    handler: rateLimitHandler,
    ...config,
  });
}

// 1. Login: max 20 failed attempts / 5 min per IP + email; genuine logins never count.
const loginLimiter = createLimiter({
  windowMs: 5 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(normalizeClientIp(req.ip));
    const email = normalizeAuthEmail(req.body && req.body.email) || 'anonymous';
    return `login:${ip}:${email}`;
  },
});

// 2. Register: max 25 failed attempts / 10 min per IP + email; successful signups never count.
const registerLimiter = createLimiter({
  windowMs: 10 * 60 * 1000,
  limit: 25,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(normalizeClientIp(req.ip));
    const email = normalizeAuthEmail(req.body && req.body.email) || 'anonymous';
    return `register:${ip}:${email}`;
  },
});

// 3. Forgot Password: max 8 attempts / 15 min per IP + email (paired with 60s OTP resend cooldown).
const forgotPasswordLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(normalizeClientIp(req.ip));
    const email = normalizeAuthEmail(req.body && req.body.email) || 'anonymous';
    return `forgot:${ip}:${email}`;
  },
});

// 4. Reset Password: max 15 failed attempts / 10 min per IP + email; successful resets never count.
const resetPasswordLimiter = createLimiter({
  windowMs: 10 * 60 * 1000,
  limit: 15,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(normalizeClientIp(req.ip));
    const email = normalizeAuthEmail(req.body && req.body.email) || 'anonymous';
    return `reset:${ip}:${email}`;
  },
});

module.exports = {
  FRIENDLY_RATE_LIMIT_MESSAGE,
  normalizeClientIp,
  isLoopbackIp,
  normalizeAuthEmail,
  shouldSkipAuthRateLimit,
  computeRetryAfterSeconds,
  rateLimitHandler,
  createLimiter,
  loginLimiter,
  registerLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
};
