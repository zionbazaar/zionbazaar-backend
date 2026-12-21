const express = require('express');
const router = express.Router();
const {
  getShippingRates,
  getPublicShippingRules,
  retryShiprocketOrder,
  shiprocketWebhook
} = require('../controllers/shippingController');
const { protect, optionalProtect, authorize } = require('../middleware/auth');

router.get('/public-rules', getPublicShippingRules);
router.post('/quote', optionalProtect, getShippingRates);
router.post('/rates', optionalProtect, getShippingRates);
router.post('/calculate', protect, getShippingRates);
router.post('/retry/:orderId', protect, authorize('admin'), retryShiprocketOrder);
router.post('/webhook', shiprocketWebhook);

module.exports = router;
