const express = require('express');
const router = express.Router();
const {
  reverseGeocode,
  searchLocations,
  lookupPincode,
} = require('../controllers/locationController');

router.get('/reverse', reverseGeocode);
router.get('/search', searchLocations);
router.get('/pincode/:pincode', lookupPincode);

module.exports = router;
