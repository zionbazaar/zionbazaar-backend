const mongoose = require('mongoose');

const specItemSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true, maxlength: 80 },
    value: { type: String, required: true, trim: true, maxlength: 600 },
    copyable: { type: Boolean, default: false },
    highlight: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 }
  },
  { _id: false }
);

const specGroupSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    sortOrder: { type: Number, default: 0 },
    items: { type: [specItemSchema], default: [] }
  },
  { _id: false }
);

const specHighlightSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true, maxlength: 60 },
    value: { type: String, required: true, trim: true, maxlength: 160 },
    icon: { type: String, default: '', trim: true, maxlength: 48 }
  },
  { _id: false }
);

const productSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, required: true },
  price: { type: Number, required: true, min: 0 },
  discountPrice: { type: Number, min: 0 },
  category: { type: String, required: true },
  subCategory: { type: String, trim: true, default: '', maxlength: 80 },
  brand: { type: String, trim: true },
  sku: { type: String, trim: true, maxlength: 80 },
  netQuantity: { type: String, trim: true, maxlength: 80 },
  unit: { type: String, trim: true, maxlength: 40 },
  color: { type: String, trim: true, maxlength: 80 },
  size: { type: String, trim: true, maxlength: 80 },
  material: { type: String, trim: true, maxlength: 160 },
  warranty: { type: String, trim: true, maxlength: 240 },
  shelfLife: { type: String, trim: true, maxlength: 120 },
  countryOfOrigin: { type: String, trim: true, maxlength: 100 },
  manufacturer: { type: String, trim: true, maxlength: 400 },
  returnPolicy: { type: String, trim: true, maxlength: 300 },
  codAvailable: { type: Boolean },
  // Preserved for legacy products (string, plain object, or flat array)
  specifications: { type: mongoose.Schema.Types.Mixed },
  specGroups: { type: [specGroupSchema], default: [] },
  specHighlights: { type: [specHighlightSchema], default: [] },
  keyFeatures: { type: [String], default: [] },
  inTheBox: { type: [String], default: [] },
  specCompliance: {
    dietType: { type: String, enum: ['none', 'veg', 'non-veg', 'egg'], default: 'none' },
    fssaiLicense: { type: String, default: '', trim: true, maxlength: 80 },
    shelfLife: { type: String, default: '', trim: true, maxlength: 120 },
    countryOfOrigin: { type: String, default: '', trim: true, maxlength: 100 },
    manufacturer: { type: String, default: '', trim: true, maxlength: 500 },
    packer: { type: String, default: '', trim: true, maxlength: 500 },
    importer: { type: String, default: '', trim: true, maxlength: 500 },
    warrantySummary: { type: String, default: '', trim: true, maxlength: 300 },
    warrantyServiceType: { type: String, default: '', trim: true, maxlength: 120 },
    coveredInWarranty: { type: String, default: '', trim: true, maxlength: 600 },
    notCoveredInWarranty: { type: String, default: '', trim: true, maxlength: 600 },
    usageInstructions: { type: String, default: '', trim: true, maxlength: 1500 },
    careInstructions: { type: String, default: '', trim: true, maxlength: 1500 },
    safetyInfo: { type: String, default: '', trim: true, maxlength: 1500 },
    disclaimer: { type: String, default: '', trim: true, maxlength: 1500 }
  },
  specDisplay: {
    showHighlights: { type: Boolean, default: true },
    showSearch: { type: Boolean, default: true },
    showKeyFeatures: { type: Boolean, default: true },
    showInTheBox: { type: Boolean, default: true },
    showCompliance: { type: Boolean, default: true },
    showCopyButtons: { type: Boolean, default: true },
    collapseEnabled: { type: Boolean, default: true },
    initialRows: { type: Number, default: 8, min: 4, max: 30 }
  },
  specTemplateTag: { type: String, default: '', trim: true, maxlength: 40 },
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
  weight: { type: Number, default: 0.2, min: 0 }, // in kg
  length: { type: Number, default: 10, min: 0 }, // in cm
  breadth: { type: Number, default: 10, min: 0 }, // in cm
  height: { type: Number, default: 5, min: 0 }, // in cm
  dimensions: {
    length: { type: Number, default: 10 }, // in cm
    width: { type: Number, default: 10 },
    height: { type: Number, default: 5 }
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

  this.weight = safePositive(this.weight, 0.2);
  this.length = safePositive(this.length ?? this.dimensions?.length, 10);
  this.breadth = safePositive(this.breadth ?? this.dimensions?.width, 10);
  this.height = safePositive(this.height ?? this.dimensions?.height, 5);

  this.dimensions = {
    length: this.length,
    width: this.breadth,
    height: this.height
  };
  next();
});

productSchema.index({ category: 1, createdAt: -1 });
productSchema.index({ isActive: 1, isFeatured: 1 });
productSchema.index({ isActive: 1, isHidden: 1, createdAt: -1 });
productSchema.index({ name: 1 });
productSchema.index({ name: 'text', description: 'text', tags: 'text' });

module.exports = mongoose.model('Product', productSchema);
