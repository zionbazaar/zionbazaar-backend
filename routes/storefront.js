const express = require('express');
const router = express.Router();
const { getStorefrontConfig } = require('../controllers/storefrontController');

router.get('/config', getStorefrontConfig);

module.exports = router;
