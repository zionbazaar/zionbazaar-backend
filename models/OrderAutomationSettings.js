const mongoose = require('mongoose');

const DEFAULT_ORDER_AUTOMATION_SETTINGS = Object.freeze({
  key: 'default',
  allowCustomerCancel: true,
  allowReturnRequests: true,
  returnWindowDays: 7,
  autoRestoreStockOnCancel: true,
  autoRefundWalletOnCancel: true,
  enableLocalDeliveryOtp: true,
  supportWhatsAppNumber: '918530483318'
});

const orderAutomationSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'default',
      trim: true
    },
    allowCustomerCancel: {
      type: Boolean,
      default: true
    },
    allowReturnRequests: {
      type: Boolean,
      default: true
    },
    returnWindowDays: {
      type: Number,
      default: 7,
      min: 0,
      max: 30
    },
    autoRestoreStockOnCancel: {
      type: Boolean,
      default: true
    },
    autoRefundWalletOnCancel: {
      type: Boolean,
      default: true
    },
    enableLocalDeliveryOtp: {
      type: Boolean,
      default: true
    },
    supportWhatsAppNumber: {
      type: String,
      default: '918530483318',
      trim: true
    }
  },
  { timestamps: true }
);

const OrderAutomationSettings = mongoose.model(
  'OrderAutomationSettings',
  orderAutomationSettingsSchema
);

module.exports = OrderAutomationSettings;
module.exports.DEFAULT_ORDER_AUTOMATION_SETTINGS = DEFAULT_ORDER_AUTOMATION_SETTINGS;
