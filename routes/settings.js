const express = require('express');
const router = express.Router();
const { getShippingSettings, updateShippingSettings } = require('../controllers/settingsController');
const { protect, authorize } = require('../middleware/auth');

router.get('/shipping', getShippingSettings);
router.put('/shipping', protect, authorize('admin'), updateShippingSettings);

module.exports = router;
