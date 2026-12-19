const express = require('express');
const router = express.Router();
const {
  getProducts,
  getProduct,
  createProduct,
  updateProduct,
  updateProductVisibility,
  deleteProduct,
  createProductReview
} = require('../controllers/productController');
const { protect, optionalProtect, authorize } = require('../middleware/auth');

router.route('/')
  .get(optionalProtect, getProducts)
  .post(protect, authorize('admin'), createProduct);

router.route('/:id')
  .get(optionalProtect, getProduct)
  .put(protect, authorize('admin'), updateProduct)
  .patch(protect, authorize('admin'), updateProduct)
  .delete(protect, authorize('admin'), deleteProduct);

router.patch('/:id/visibility', protect, authorize('admin'), updateProductVisibility);

router.route('/:id/reviews').post(protect, createProductReview);

module.exports = router;
