const express = require('express');
const { ipKeyGenerator } = require('express-rate-limit');
const router = express.Router();
const {
  reverseGeocode,
  searchLocations,
  lookupPincode,
} = require('../controllers/locationController');
const {
  createLimiter,
  normalizeClientIp,
} = require('../middleware/rateLimiters');

// Generous limit so interactive map panning/searching never gets blocked for real users
const locationLookupLimiter = createLimiter({
  windowMs: 60 * 1000,
  limit: 120,
  keyGenerator: (req) => `loc:${ipKeyGenerator(normalizeClientIp(req.ip))}`,
});

router.get('/reverse', locationLookupLimiter, reverseGeocode);
router.get('/search', locationLookupLimiter, searchLocations);
router.get('/pincode/:pincode', locationLookupLimiter, lookupPincode);

module.exports = router;
