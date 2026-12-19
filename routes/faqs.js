const express = require('express');
const router = express.Router();
const { getPublicFaqs } = require('../controllers/storefrontController');

router.get('/', getPublicFaqs);

module.exports = router;
