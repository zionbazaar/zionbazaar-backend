const express = require('express');
const router = express.Router();
const { calculateShipping } = require('../controllers/shippingController');
const { protect } = require('../middleware/auth');

router.post('/calculate', protect, calculateShipping);

module.exports = router;
