const express = require('express');
const router = express.Router();
const {
  getMapConfig,
  reverseGeocode,
  searchLocations,
  lookupPincode,
} = require('../controllers/locationController');

router.get('/map-config', getMapConfig);
router.get('/reverse', reverseGeocode);
router.get('/search', searchLocations);
router.get('/pincode/:pincode', lookupPincode);

module.exports = router;
