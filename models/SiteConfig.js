const mongoose = require('mongoose');
const {
  getDefaultSocialLinks,
  getDefaultTrustBadges
} = require('../utils/cmsDefaults');
const { getDefaultShippingEngineConfig } = require('../utils/shippingConfig');

const RISK_TAGS = ['restricted', 'ads_sensitive', 'standard'];

const navLinkSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    href: { type: String, required: true, trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true },
    matchCategory: { type: String, default: '', trim: true },
    riskTag: { type: String, enum: RISK_TAGS, default: 'standard' },
    isCustom: { type: Boolean, default: false }
  },
  { _id: false }
);

const navSubGroupSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    icon: { type: String, default: '', trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true },
    matchCategory: { type: String, default: '', trim: true },
    riskTag: { type: String, enum: RISK_TAGS, default: 'standard' },
    isCustom: { type: Boolean, default: false },
    links: { type: [navLinkSchema], default: [] }
  },
  { _id: false }
);

const navCategorySchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    href: { type: String, required: true, trim: true },
    icon: { type: String, default: '', trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true },
    matchCategory: { type: String, default: '', trim: true },
    riskTag: { type: String, enum: RISK_TAGS, default: 'standard' },
    isCustom: { type: Boolean, default: false },
    navType: { type: String, enum: ['category', 'link'], default: 'category' },
    subGroups: { type: [navSubGroupSchema], default: [] }
  },
  { _id: false }
);

const homeSectionSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true }
  },
  { _id: false }
);

const customFooterLinkSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    href: { type: String, required: true, trim: true },
    isVisible: { type: Boolean, default: true },
    order: { type: Number, default: 0 }
  },
  { _id: false }
);

const blockedKeywordSchema = new mongoose.Schema(
  {
    keyword: { type: String, required: true, trim: true, lowercase: true },
    enabled: { type: Boolean, default: true },
    riskTag: { type: String, enum: RISK_TAGS, default: 'restricted' },
    note: { type: String, default: '', trim: true },
    isCustom: { type: Boolean, default: false }
  },
  { _id: false }
);

const socialLinkSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    icon: { type: String, default: '', trim: true },
    href: { type: String, default: '', trim: true },
    isVisible: { type: Boolean, default: true },
    order: { type: Number, default: 0 }
  },
  { _id: false }
);

const trustBadgeSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    icon: { type: String, default: '', trim: true },
    title: { type: String, required: true, trim: true },
    subtitle: { type: String, default: '', trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true }
  },
  { _id: false }
);

const siteConfigSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    navTree: { type: [navCategorySchema], default: [] },
    homeSections: { type: [homeSectionSchema], default: [] },
    announcementBar: {
      isVisible: { type: Boolean, default: false },
      text: { type: String, default: '', trim: true },
      href: { type: String, default: '', trim: true },
      bgColor: { type: String, default: '#0f172a', trim: true },
      textColor: { type: String, default: '#38bdf8', trim: true }
    },
    footerControls: {
      showPaymentBadges: { type: Boolean, default: true },
      showSocialLinks: { type: Boolean, default: true },
      customLinks: { type: [customFooterLinkSchema], default: [] }
    },
    blockedKeywords: { type: [blockedKeywordSchema], default: [] },
    storeIdentity: {
      storeName: { type: String, default: 'ZionBazaar', trim: true },
      supportEmail: { type: String, default: 'support@zionbazaar.in', trim: true },
      supportPhone: { type: String, default: '+91-8530483318', trim: true },
      address: { type: String, default: '2484 Zion Bazaar, Bhiwandi City, 421302, IND', trim: true },
      copyrightText: { type: String, default: '© 2026 ZionBazaar. All Rights Reserved.', trim: true },
      whatsappEnabled: { type: Boolean, default: false },
      whatsappNumber: { type: String, default: '918530483318', trim: true },
      whatsappMessage: { type: String, default: 'Hi ZionBazaar! I need help with an order.', trim: true },
      socialLinks: { type: [socialLinkSchema], default: () => getDefaultSocialLinks() }
    },
    popupOffer: {
      isVisible: { type: Boolean, default: false },
      title: { type: String, default: 'Welcome to ZionBazaar!', trim: true },
      subtitle: { type: String, default: 'Unlock exclusive savings on electronics, fashion & daily essentials.', trim: true },
      imageUrl: { type: String, default: '', trim: true },
      couponCode: { type: String, default: '', trim: true, uppercase: true },
      ctaText: { type: String, default: 'Shop Deals', trim: true },
      ctaHref: { type: String, default: 'deals.html', trim: true },
      frequencyHours: { type: Number, default: 24, min: 0 },
      delaySeconds: { type: Number, default: 3, min: 0 },
      startAt: { type: Date, default: null },
      endAt: { type: Date, default: null },
      riskTag: { type: String, enum: RISK_TAGS, default: 'standard' }
    },
    flashSale: {
      isVisible: { type: Boolean, default: false },
      title: { type: String, default: 'Flash Sale Live Now!', trim: true },
      badgeText: { type: String, default: 'LIMITED TIME', trim: true },
      endAt: { type: Date, default: null },
      ctaText: { type: String, default: 'Grab Deals', trim: true },
      ctaHref: { type: String, default: 'deals.html', trim: true },
      bgColor: { type: String, default: '#0f172a', trim: true },
      textColor: { type: String, default: '#f8fafc', trim: true },
      categoryFilter: { type: String, default: '', trim: true }
    },
    maintenanceMode: {
      enabled: { type: Boolean, default: false },
      title: { type: String, default: 'We’ll Be Back Soon!', trim: true },
      message: { type: String, default: 'We are currently performing scheduled store maintenance. Please check back shortly.', trim: true },
      expectedBackText: { type: String, default: 'Back online shortly', trim: true },
      allowCheckoutBypass: { type: Boolean, default: false }
    },
    checkoutRules: {
      codEnabled: { type: Boolean, default: true },
      onlineEnabled: { type: Boolean, default: true },
      minOrderAmount: { type: Number, default: 0, min: 0 },
      maxCodAmount: { type: Number, default: 0, min: 0 },
      codFee: { type: Number, default: 0, min: 0 },
      freeShippingThreshold: { type: Number, default: 0, min: 0 },
      checkoutNotice: { type: String, default: '', trim: true }
    },
    shippingEngine: {
      type: mongoose.Schema.Types.Mixed,
      default: () => getDefaultShippingEngineConfig()
    },
    trustBadges: {
      type: [trustBadgeSchema],
      default: () => getDefaultTrustBadges()
    },
    featuredConfig: {
      mode: { type: String, enum: ['auto_newest', 'manual'], default: 'auto_newest' },
      pinnedProductIds: { type: [String], default: [] },
      limit: { type: Number, default: 8, min: 1, max: 50 }
    },
    seoMeta: {
      homeTitle: { type: String, default: 'ZionBazaar - Trusted Online Shopping Marketplace', trim: true },
      homeDescription: { type: String, default: 'Shop electronics, fashion, groceries, home essentials, beauty, and daily deals at ZionBazaar.', trim: true },
      ogImageUrl: { type: String, default: '', trim: true },
      robotsIndex: { type: Boolean, default: true }
    },
    appBanner: {
      isVisible: { type: Boolean, default: false },
      title: { type: String, default: 'Get the ZionBazaar Android App', trim: true },
      subtitle: { type: String, default: 'Faster checkout, live order tracking & app-only deals.', trim: true },
      buttonText: { type: String, default: 'Download App', trim: true },
      playStoreUrl: { type: String, default: '', trim: true },
      minVersionNote: { type: String, default: '', trim: true }
    },
    rewardAdBanner: {
      isVisible: { type: Boolean, default: true },
      badgeText: { type: String, default: 'BONUS REWARD', trim: true },
      title: { type: String, default: 'Unlock an Instant Coupon', trim: true },
      subtitle: { type: String, default: 'Watch a quick sponsor clip and claim your discount code.', trim: true },
      buttonText: { type: String, default: 'Watch Ad & Unlock Special Coupon', trim: true },
      showOnWeb: { type: Boolean, default: true },
      showOnApp: { type: Boolean, default: true }
    },
    specDefaults: {
      defaultInitialSpecRows: { type: Number, default: 8, min: 4, max: 30 },
      globalShowSpecSearch: { type: Boolean, default: true },
      globalShowOriginBadge: { type: Boolean, default: true }
    },
    configVersion: { type: Number, default: 1 }
  },
  { timestamps: true }
);

module.exports = mongoose.model('SiteConfig', siteConfigSchema);
