const mongoose = require('mongoose');

const productSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, required: true },
  price: { type: Number, required: true, min: 0 },
  discountPrice: { type: Number, min: 0 },
  category: { type: String, required: true },
  brand: { type: String, trim: true },
  images: [{
    url: { type: String, required: true },
    public_id: String
  }],
  stock: { type: Number, required: true, min: 0, default: 0 },
  sold: { type: Number, default: 0 },
  ratings: {
    average: { type: Number, default: 0 },
    count: { type: Number, default: 0 }
  },
  reviews: [{
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    name: String,
    rating: { type: Number, min: 1, max: 5 },
    comment: String,
    isHidden: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
  }],
  tags: [String],
  specialBadges: [String],
  weight: { type: Number, default: 0.5, min: 0 }, // in kg
  length: { type: Number, default: 15, min: 0 }, // in cm
  breadth: { type: Number, default: 15, min: 0 }, // in cm
  height: { type: Number, default: 10, min: 0 }, // in cm
  dimensions: {
    length: { type: Number, default: 15 }, // in cm
    width: { type: Number, default: 15 },
    height: { type: Number, default: 10 }
  },
  isFeatured: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true },
  isHidden: { type: Boolean, default: false },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

// Keep top-level shipping specs and nested dimensions synchronized with safe defaults
productSchema.pre('save', function (next) {
  const safePositive = (val, fallback) => {
    const num = Number(val);
    return Number.isFinite(num) && num > 0 ? num : fallback;
  };

  this.weight = safePositive(this.weight, 0.5);
  this.length = safePositive(this.length ?? this.dimensions?.length, 15);
  this.breadth = safePositive(this.breadth ?? this.dimensions?.width, 15);
  this.height = safePositive(this.height ?? this.dimensions?.height, 10);

  this.dimensions = {
    length: this.length,
    width: this.breadth,
    height: this.height
  };
  next();
});

productSchema.index({ name: 'text', description: 'text', tags: 'text' });

module.exports = mongoose.model('Product', productSchema);
