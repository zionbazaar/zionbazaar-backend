const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const {
  getCart, addToCart, updateCartItem, removeFromCart, clearCart
} = require('../controllers/cartController');

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

router.get('/', protect, getCart);
router.post('/add', protect, addToCart);
router.put('/update/:productId', protect, updateCartItem);
router.delete('/remove/:productId', protect, removeFromCart);
router.delete('/clear', protect, clearCart);

module.exports = router;
