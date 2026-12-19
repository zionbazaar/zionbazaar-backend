const mongoose = require('mongoose');

const bannerSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    subtitle: { type: String, default: '', trim: true },
    badgeText: { type: String, default: '', trim: true },
    ctaText: { type: String, default: '', trim: true },
    ctaHref: { type: String, default: '', trim: true },
    imageUrl: { type: String, default: '', trim: true },
    mobileImageUrl: { type: String, default: '', trim: true },
    placement: {
      type: String,
      enum: ['hero_slider', 'home_mid_banner', 'home_promo_grid', 'category_strip'],
      required: true,
      default: 'hero_slider'
    },
    categoryScope: { type: String, default: '', trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true },
    riskTag: {
      type: String,
      enum: ['restricted', 'ads_sensitive', 'standard'],
      default: 'standard'
    },
    startAt: { type: Date, default: null },
    endAt: { type: Date, default: null },
    bgGradient: { type: String, default: '', trim: true }
  },
  { timestamps: true }
);

bannerSchema.index({ placement: 1, isVisible: 1, order: 1 });

module.exports = mongoose.model('Banner', bannerSchema);
