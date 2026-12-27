const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  orderItems: [{
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    name: String,
    quantity: Number,
    image: String,
    price: Number
  }],
  shippingAddress: {
    street: String,
    city: String,
    state: String,
    zipCode: String,
    country: { type: String, default: 'India' },
    phone: String
  },
  paymentMethod: { type: String, required: true },
  paymentStatus: {
    type: String,
    enum: ['pending', 'paid', 'captured', 'failed'],
    default: 'pending'
  },
  paymentInfo: {
    razorpay_order_id: String,
    razorpay_payment_id: String,
    razorpay_signature: String,
    status: String,
    failureReason: String,
    webhookEvent: String,
    webhookProcessedAt: Date
  },
  itemsPrice: { type: Number, required: true, default: 0 },
  shippingPrice: { type: Number, required: true, default: 0 },
  shippingCharge: { type: Number, default: 0 },
  shippingFee: { type: Number, default: 0 },
  codFee: { type: Number, default: 0 },
  taxPrice: { type: Number, required: true, default: 0 },
  walletDiscount: { type: Number, default: 0, min: 0 },
  totalPrice: { type: Number, required: true, default: 0 },
  orderStatus: { type: String, enum: ['Processing', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled', 'RTO'], default: 'Processing' },
  isPaid: { type: Boolean, default: false },
  paidAt: Date,
  isDelivered: { type: Boolean, default: false },
  deliveredAt: Date,
  trackingNumber: String,
  trackingProvider: String,
  deliveryMode: { type: String, enum: ['standard', 'quick', 'local'], default: 'standard' },
  deliveryType: {
    type: String,
    enum: ['local_self', 'shiprocket_quick', 'shiprocket_surface', 'shiprocket_air'],
    default: 'shiprocket_surface'
  },
  shippingMode: {
    type: String,
    enum: ['local_self', 'shiprocket_quick', 'shiprocket_surface', 'shiprocket_air'],
    default: 'shiprocket_surface'
  },
  selectedDeliveryOptionId: { type: String, default: '' },
  courierId: { type: mongoose.Schema.Types.Mixed },
  selectedCourierId: { type: mongoose.Schema.Types.Mixed },
  courierName: { type: String, default: '' },
  selectedCourierName: { type: String, default: '' },
  estimatedDelivery: { type: String, default: '' },
  codConfirmationStatus: {
    type: String,
    enum: ['not_required', 'pending_confirmation', 'confirmed', 'rejected'],
    default: 'not_required'
  },
  codConfirmedAt: Date,
  codConfirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  shiprocketBooked: { type: Boolean, default: false },
  shiprocketOrderId: { type: String, default: '' },
  shipmentId: { type: String, default: '' },
  awbCode: { type: String, default: '' },
  trackingUrl: { type: String, default: '' },
  pickupScheduled: { type: Boolean, default: false },
  pickupScheduledDate: { type: String, default: '' },
  shippingStatus: { type: String, default: 'Pending' },
  shippingSyncStatus: { type: String, enum: ['SYNCED', 'PENDING_RETRY', 'FAILED'] },
  shippingSyncError: { type: String, default: '' },
  parcelSpecs: {
    actualWeightKg: Number,
    billableWeightKg: Number,
    length: Number,
    breadth: Number,
    height: Number,
    volumetricWeightKg: Number
  },
  zoneMatched: {
    name: String,
    zoneType: String,
    country: String,
    state: String,
    city: String,
    pincode: String
  },
  deliveryPincode: { type: String, default: '' },
  deliveryLat: { type: Number },
  deliveryLng: { type: Number },
  trackingHistory: [{
    status: { type: String },
    activity: { type: String },
    location: { type: String },
    timestamp: { type: Date, default: Date.now }
  }],
  orderNotes: String,
  idempotencyKey: { type: String, index: true, sparse: true }
}, { timestamps: true });

orderSchema.index({ awbCode: 1 });
orderSchema.index({ shipmentId: 1 });
orderSchema.index({ shiprocketOrderId: 1 });
orderSchema.index({ 'paymentInfo.razorpay_order_id': 1 });
orderSchema.index({ 'paymentInfo.razorpay_payment_id': 1 });
orderSchema.index({ user: 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ codConfirmationStatus: 1, createdAt: -1 });

module.exports = mongoose.model('Order', orderSchema);
