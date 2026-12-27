const express = require('express');
const router = express.Router();
const {
  getReferralConfig,
  getReferralSummary,
  applyReferralCode,
} = require('../controllers/referralController');
const { protect } = require('../middleware/auth');

router.get('/config', getReferralConfig);
router.get('/summary', protect, getReferralSummary);
router.post('/apply', protect, applyReferralCode);

module.exports = router;
