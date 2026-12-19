const mongoose = require('mongoose');

const blogPostSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true
    },
    category: { type: String, required: true, trim: true },
    author: { type: String, default: 'ZionBazaar Editorial', trim: true },
    readTime: { type: String, default: '4 min read', trim: true },
    coverImage: { type: String, default: '', trim: true },
    summary: { type: String, default: '', trim: true },
    contentHtml: { type: String, default: '' },
    contentType: {
      type: String,
      enum: ['dynamic', 'static_link'],
      default: 'dynamic'
    },
    staticHref: { type: String, default: '', trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true },
    isFeatured: { type: Boolean, default: false },
    tags: { type: [String], default: [] },
    riskTag: {
      type: String,
      enum: ['restricted', 'ads_sensitive', 'standard'],
      default: 'standard'
    }
  },
  { timestamps: true }
);

blogPostSchema.index({ isVisible: 1, order: 1, createdAt: -1 });

module.exports = mongoose.model('BlogPost', blogPostSchema);
