const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const {
  createOrder,
  getUserOrders,
  getOrder,
  getPublicOrderPolicy,
  cancelOrder,
  requestOrderReturn
} = require('../controllers/orderController');

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

router.get('/public-policy', getPublicOrderPolicy);
router.post('/', protect, createOrder);
router.get('/myorders', protect, getUserOrders);
router.post('/:orderId/cancel', protect, cancelOrder);
router.post('/:orderId/return-request', protect, requestOrderReturn);
router.get('/:id', protect, getOrder);

module.exports = router;
