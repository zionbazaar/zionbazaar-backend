const mongoose = require('mongoose');

const faqItemSchema = new mongoose.Schema(
  {
    question: { type: String, required: true, trim: true },
    answerHtml: { type: String, required: true, default: '' },
    category: { type: String, default: 'General', trim: true },
    order: { type: Number, default: 0 },
    isVisible: { type: Boolean, default: true }
  },
  { timestamps: true }
);

faqItemSchema.index({ isVisible: 1, order: 1, createdAt: 1 });

module.exports = mongoose.model('FaqItem', faqItemSchema);
