const express = require('express');
const router = express.Router();
const {
  getCmsOverview,
  getAdminSiteConfig,
  toggleNavVisibility,
  createNavItem,
  updateNavItem,
  reorderNavItems,
  deleteNavItem,
  updateSectionsAndFooter,
  updateKeyword,
  createKeyword,
  deleteKeyword,
  activateSafeMode,
  showAllStorefront,
  getAdminBanners,
  createBanner,
  updateBanner,
  toggleBannerVisibility,
  reorderBanners,
  deleteBanner,
  getAdminBlogs,
  createBlog,
  updateBlog,
  toggleBlogVisibility,
  deleteBlog
} = require('../controllers/adminCmsController');
const {
  updateStoreIdentity,
  updatePopupOffer,
  updateFlashSale,
  updateMaintenanceMode,
  updateCheckoutRules,
  updateTrustBadges,
  updateFeaturedConfig,
  updateSeoMeta,
  updateAppBanner,
  updateRewardAdBanner,
  updateSpecDefaults,
  getAdminFaqs,
  createFaq,
  updateFaq,
  toggleFaqVisibility,
  reorderFaqs,
  deleteFaq,
  getAdminReviews,
  toggleReviewVisibility,
  deleteAdminReview,
  getAdminCustomers,
  toggleCustomerBlock,
  deleteCustomer,
  getAdminMedia,
  registerMediaAsset,
  deleteMediaAsset,
  getAdminAuditLogs,
  exportCmsConfig
} = require('../controllers/adminCmsProController');

router.get('/overview', getCmsOverview);
router.get('/site-config', getAdminSiteConfig);

router.patch('/nav/toggle', toggleNavVisibility);
router.post('/nav/item', createNavItem);
router.put('/nav/item', updateNavItem);
router.post('/nav/reorder', reorderNavItems);
router.delete('/nav/item', deleteNavItem);

router.patch('/sections', updateSectionsAndFooter);

router.patch('/store-identity', updateStoreIdentity);
router.patch('/popup', updatePopupOffer);
router.patch('/flash-sale', updateFlashSale);
router.patch('/maintenance', updateMaintenanceMode);
router.patch('/checkout-rules', updateCheckoutRules);
router.patch('/trust-badges', updateTrustBadges);
router.patch('/featured', updateFeaturedConfig);
router.patch('/seo', updateSeoMeta);
router.patch('/app-banner', updateAppBanner);
router.patch('/reward-ad', updateRewardAdBanner);
router.patch('/spec-defaults', updateSpecDefaults);

router.patch('/keyword', updateKeyword);
router.post('/keyword', createKeyword);
router.delete('/keyword', deleteKeyword);
router.delete('/keyword/:keyword', deleteKeyword);

router.post('/safe-mode', activateSafeMode);
router.post('/show-all', showAllStorefront);

router.get('/banners', getAdminBanners);
router.post('/banners', createBanner);
router.post('/banners/reorder', reorderBanners);
router.put('/banners/:id', updateBanner);
router.patch('/banners/:id/visibility', toggleBannerVisibility);
router.delete('/banners/:id', deleteBanner);

router.get('/blogs', getAdminBlogs);
router.post('/blogs', createBlog);
router.put('/blogs/:id', updateBlog);
router.patch('/blogs/:id/visibility', toggleBlogVisibility);
router.delete('/blogs/:id', deleteBlog);

router.get('/faqs', getAdminFaqs);
router.post('/faqs', createFaq);
router.post('/faqs/reorder', reorderFaqs);
router.put('/faqs/:id', updateFaq);
router.patch('/faqs/:id/visibility', toggleFaqVisibility);
router.delete('/faqs/:id', deleteFaq);

router.get('/reviews', getAdminReviews);
router.patch('/reviews/:id/visibility', toggleReviewVisibility);
router.patch('/reviews/:productId/:id/visibility', toggleReviewVisibility);
router.delete('/reviews/:id', deleteAdminReview);
router.delete('/reviews/:productId/:id', deleteAdminReview);

router.get('/customers', getAdminCustomers);
router.patch('/customers/:id/block', toggleCustomerBlock);
router.delete('/customers/:id', deleteCustomer);

router.get('/media', getAdminMedia);
router.post('/media', registerMediaAsset);
router.delete('/media/:id', deleteMediaAsset);

router.get('/audit-logs', getAdminAuditLogs);
router.get('/export-config', exportCmsConfig);

module.exports = router;
