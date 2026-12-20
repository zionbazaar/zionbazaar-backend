const express = require('express');
const multer = require('multer');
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
  updateProfile,
  uploadAvatar,
  deleteAvatar,
  addAddress,
  updateAddress,
  deleteAddress,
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

const ALLOWED_AVATAR_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);
const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MB

const avatarMulter = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_AVATAR_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const mime = String(file?.mimetype || '').toLowerCase();
    if (ALLOWED_AVATAR_MIMES.has(mime)) {
      cb(null, true);
    } else {
      const err = new Error('Only JPG, PNG, and WebP images are allowed.');
      err.statusCode = 400;
      cb(err, false);
    }
  },
});

function handleAvatarUploadMiddleware(req, res, next) {
  avatarMulter.any()(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        success: false,
        message: 'Profile photo must be 2 MB or smaller.',
      });
    }
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({
        success: false,
        message: 'Please upload a single profile photo.',
      });
    }
    return res.status(err.statusCode || 400).json({
      success: false,
      message: err.message || 'Invalid profile photo upload.',
    });
  });
}

// Read-only config & current-user/profile/address endpoints must never hit strict login rate limiters
router.get('/config', getAuthConfig);
router.get('/me', protect, getMe);
router.put('/profile', protect, updateProfile);
router.post('/avatar', protect, handleAvatarUploadMiddleware, uploadAvatar);
router.delete('/avatar', protect, deleteAvatar);
router.post('/addresses', protect, addAddress);
router.put('/addresses/:addressId', protect, updateAddress);
router.delete('/addresses/:addressId', protect, deleteAddress);

router.post('/register', registerLimiter, register);
router.post('/login', loginLimiter, login);
router.post('/forgot-password', otpIpCeilingLimiter, otpEmailLimiter, forgotPassword);
router.post('/verify-reset-otp', otpIpCeilingLimiter, otpEmailLimiter, verifyResetOtp);
router.post('/reset-password', otpIpCeilingLimiter, otpEmailLimiter, resetPassword);
router.post('/google', googleAuthLimiter, googleAuth);
router.put('/phone', protect, phoneUpdateLimiter, updatePhone);

module.exports = router;
