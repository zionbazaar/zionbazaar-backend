const express = require('express');
const router = express.Router();
const {
  checkout,
  paymentVerification,
  cancelPaymentAttempt,
  razorpayWebhook
} = require('../controllers/paymentController');
const { protect } = require('../middleware/auth');

router.post('/checkout', protect, checkout);
router.post('/verification', protect, paymentVerification);
router.post('/cancel-attempt', protect, cancelPaymentAttempt);
router.post(
  '/razorpay-webhook',
  (req, res, next) => {
    if (Buffer.isBuffer(req.body)) return next();
    return express.raw({ type: 'application/json', limit: '1mb' })(req, res, next);
  },
  razorpayWebhook
);

module.exports = router;