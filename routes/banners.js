const express = require('express');
const router = express.Router();
const { getPublicBanners } = require('../controllers/storefrontController');

router.get('/', getPublicBanners);

module.exports = router;
