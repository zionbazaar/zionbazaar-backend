const express = require('express');
const router = express.Router();
const {
  getProducts,
  getOrders,
  getUsers,
  updateOrderStatus,
  updateOrderTracking,
  confirmAndShipOrder
} = require('../controllers/adminController');
const {
  getAdminShippingConfig,
  updateAdminShippingConfig,
  simulateAdminShippingConfig
} = require('../controllers/shippingController');
const { updateProductVisibility } = require('../controllers/productController');
const {
  getAdminReferralOverview,
  updateAdminReferralSettings,
  toggleUserWalletRedemption,
  revokeUserWalletCashback,
  adjustUserWalletCashback
} = require('../controllers/referralController');
const adminCmsRoutes = require('./adminCms');
const { protect, authorize } = require('../middleware/auth');

// All routes in this file are protected and admin-only
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
router.use(protect);
router.use(authorize('admin'));

router.use('/cms', adminCmsRoutes);

router.get('/shipping-config', getAdminShippingConfig);
router.put('/shipping-config', updateAdminShippingConfig);
router.post('/shipping-config/simulate', simulateAdminShippingConfig);

router.get('/products', getProducts);
router.patch('/products/:id/visibility', updateProductVisibility);
router.get('/orders', getOrders);
router.post('/orders/:orderId/confirm-and-ship', confirmAndShipOrder);
router.put('/orders/:id', updateOrderStatus);
router.put('/orders/:id/track', updateOrderTracking);
router.get('/users', getUsers);

router.get('/referral/overview', getAdminReferralOverview);
router.put('/referral/settings', updateAdminReferralSettings);
router.patch('/referral/users/:userId/toggle-redemption', toggleUserWalletRedemption);
router.post('/referral/users/:userId/revoke', revokeUserWalletCashback);
router.post('/referral/users/:userId/adjust', adjustUserWalletCashback);

module.exports = router;
