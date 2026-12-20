const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const {
  getAuthConfig,
  register,
  login,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
  googleAuth,
  updatePhone,
  getMe,
} = require('../controllers/authController');
const { protect } = require('../middleware/auth');

const otpAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: {
    success: false,
    message: 'Too many password reset requests from this IP. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const googleAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: {
    success: false,
    message: 'Too many sign-in attempts. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/config', getAuthConfig);
router.post('/register', register);
router.post('/login', login);
router.post('/forgot-password', otpAuthLimiter, forgotPassword);
router.post('/verify-reset-otp', otpAuthLimiter, verifyResetOtp);
router.post('/reset-password', otpAuthLimiter, resetPassword);
router.post('/google', googleAuthLimiter, googleAuth);
router.put('/phone', protect, updatePhone);
router.get('/me', protect, getMe);

module.exports = router;
