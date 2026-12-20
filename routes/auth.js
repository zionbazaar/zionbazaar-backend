const express = require('express');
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
const {
  loginLimiter,
  registerLimiter,
  googleAuthLimiter,
  phoneUpdateLimiter,
  otpEmailLimiter,
  otpIpCeilingLimiter,
} = require('../middleware/rateLimiters');

// Read-only config & current-user endpoints must never lock users out
router.get('/config', getAuthConfig);
router.get('/me', protect, getMe);

router.post('/register', registerLimiter, register);
router.post('/login', loginLimiter, login);
router.post('/forgot-password', otpIpCeilingLimiter, otpEmailLimiter, forgotPassword);
router.post('/verify-reset-otp', otpIpCeilingLimiter, otpEmailLimiter, verifyResetOtp);
router.post('/reset-password', otpIpCeilingLimiter, otpEmailLimiter, resetPassword);
router.post('/google', googleAuthLimiter, googleAuth);
router.put('/phone', protect, phoneUpdateLimiter, updatePhone);

module.exports = router;
