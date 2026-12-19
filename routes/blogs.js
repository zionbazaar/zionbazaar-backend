const express = require('express');
const router = express.Router();
const {
  getPublicBlogs,
  getPublicBlogBySlug
} = require('../controllers/storefrontController');

router.get('/', getPublicBlogs);
router.get('/:slug', getPublicBlogBySlug);

module.exports = router;
