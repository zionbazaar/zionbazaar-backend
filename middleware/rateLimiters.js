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

function normalizeAuthEmail(rawEmail) {
  return String(rawEmail || '').trim().toLowerCase();
}

function getApiPathname(req) {
  const rawUrl = String((req && (req.originalUrl || req.url)) || '');
  return rawUrl.split('?')[0];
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
    handler: rateLimitHandler,
    ...config,
  });
}

function shouldSkipGlobalApiLimit(req) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const pathname = getApiPathname(req);

  if (
    pathname === '/api/admin' ||
    pathname.startsWith('/api/admin/') ||
    pathname === '/api/auth' ||
    pathname.startsWith('/api/auth/') ||
    pathname.startsWith('/api/shipping/webhook') ||
    pathname.startsWith('/api/payment/razorpay-webhook')
  ) {
    return true;
  }

  if (
    method === 'GET' &&
    (
      pathname.startsWith('/api/products') ||
      pathname.startsWith('/api/storefront') ||
      pathname.startsWith('/api/banners') ||
      pathname.startsWith('/api/blogs') ||
      pathname.startsWith('/api/faqs') ||
      pathname.startsWith('/api/settings')
    )
  ) {
    return true;
  }

  return false;
}

const globalApiLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 1000,
  keyGenerator: (req) => ipKeyGenerator(normalizeClientIp(req.ip)),
  skip: shouldSkipGlobalApiLimit,
});

const adminLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 1500,
  keyGenerator: (req) => ipKeyGenerator(normalizeClientIp(req.ip)),
  skip: (req) => {
    const method = String((req && req.method) || 'GET').toUpperCase();
    return method === 'HEAD' || method === 'OPTIONS';
  },
});

// Login: 15 failed attempts per 5 minutes keyed by normalized IP + email; genuine logins never count.
const loginLimiter = createLimiter({
  windowMs: 5 * 60 * 1000,
  limit: 15,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(normalizeClientIp(req.ip));
    const email = normalizeAuthEmail(req.body && req.body.email) || 'anonymous';
    return `login:${ip}:${email}`;
  },
});

// Register: 25 failed attempts per 10 minutes; successful signups never count.
const registerLimiter = createLimiter({
  windowMs: 10 * 60 * 1000,
  limit: 25,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(normalizeClientIp(req.ip));
    const email = normalizeAuthEmail(req.body && req.body.email);
    return email ? `register:${ip}:${email}` : `register:${ip}`;
  },
});

// Google Sign-In: 25 failed attempts per 10 minutes; genuine sign-ins never count.
const googleAuthLimiter = createLimiter({
  windowMs: 10 * 60 * 1000,
  limit: 25,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `google:${ipKeyGenerator(normalizeClientIp(req.ip))}`,
});

// Phone Save: 25 failed attempts per 10 minutes; successful updates never count.
const phoneUpdateLimiter = createLimiter({
  windowMs: 10 * 60 * 1000,
  limit: 25,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const userId = req.user && (req.user._id || req.user.id);
    if (userId) return `phone:user:${userId}`;
    return `phone:ip:${ipKeyGenerator(normalizeClientIp(req.ip))}`;
  },
});

// OTP routes: primarily per normalized email (8 / 15 min) plus a generous CGNAT-safe IP ceiling (40 / 15 min).
const otpEmailLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  keyGenerator: (req) => {
    const route = String((req && req.path) || '/otp').toLowerCase();
    const email = normalizeAuthEmail(req.body && req.body.email);
    if (email) return `otp:email:${route}:${email}`;
    return `otp:ip:${route}:${ipKeyGenerator(normalizeClientIp(req.ip))}`;
  },
});

const otpIpCeilingLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  keyGenerator: (req) => `otp-ceiling:${ipKeyGenerator(normalizeClientIp(req.ip))}`,
});

module.exports = {
  FRIENDLY_RATE_LIMIT_MESSAGE,
  normalizeClientIp,
  normalizeAuthEmail,
  computeRetryAfterSeconds,
  rateLimitHandler,
  createLimiter,
  shouldSkipGlobalApiLimit,
  globalApiLimiter,
  adminLimiter,
  loginLimiter,
  registerLimiter,
  googleAuthLimiter,
  phoneUpdateLimiter,
  otpEmailLimiter,
  otpIpCeilingLimiter,
};
