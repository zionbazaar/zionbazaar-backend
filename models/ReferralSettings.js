const mongoose = require('mongoose');

const DEFAULT_REFERRAL_SETTINGS = Object.freeze({
  key: 'default',
  showCashbackProgram: true,
  autoCreditEnabled: true,
  allowCheckoutRedemption: true,
  signupBonus: 25,
  firstOrderBonus: 25,
  minFirstOrderAmount: 199,
  maxRedeemPerOrder: 50,
});

const referralSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'default',
      trim: true,
    },
    showCashbackProgram: {
      type: Boolean,
      default: true,
    },
    autoCreditEnabled: {
      type: Boolean,
      default: true,
    },
    allowCheckoutRedemption: {
      type: Boolean,
      default: true,
    },
    signupBonus: {
      type: Number,
      default: 25,
      min: 0,
    },
    firstOrderBonus: {
      type: Number,
      default: 25,
      min: 0,
    },
    minFirstOrderAmount: {
      type: Number,
      default: 199,
      min: 0,
    },
    maxRedeemPerOrder: {
      type: Number,
      default: 50,
      min: 0,
    },
  },
  { timestamps: true }
);

const ReferralSettings = mongoose.model('ReferralSettings', referralSettingsSchema);

module.exports = ReferralSettings;
module.exports.DEFAULT_REFERRAL_SETTINGS = DEFAULT_REFERRAL_SETTINGS;
