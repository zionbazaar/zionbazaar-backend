const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const addressSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      enum: ['Home', 'Work', 'Other'],
      default: 'Home',
      trim: true,
    },
    fullName: {
      type: String,
      required: [true, 'Full name is required'],
      trim: true,
    },
    phone: {
      type: String,
      required: [true, 'Phone number is required'],
      trim: true,
    },
    addressLine1: {
      type: String,
      required: [true, 'Address line 1 is required'],
      trim: true,
    },
    addressLine2: {
      type: String,
      default: '',
      trim: true,
    },
    landmark: {
      type: String,
      default: '',
      trim: true,
    },
    city: {
      type: String,
      required: [true, 'City is required'],
      trim: true,
    },
    state: {
      type: String,
      required: [true, 'State is required'],
      trim: true,
    },
    pincode: {
      type: String,
      required: [true, 'Pincode is required'],
      trim: true,
      match: [/^\d{6}$/, 'Please provide a valid 6-digit pincode'],
    },
    latitude: {
      type: Number,
      default: null,
      min: [-90, 'Latitude must be between -90 and 90'],
      max: [90, 'Latitude must be between -90 and 90'],
    },
    longitude: {
      type: Number,
      default: null,
      min: [-180, 'Longitude must be between -180 and 180'],
      max: [180, 'Longitude must be between -180 and 180'],
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
  },
  { _id: true, timestamps: true }
);

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [
        /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,
        'Please add a valid email',
      ],
    },
    password: {
      type: String,
      required: [
        function () {
          return !this.googleId;
        },
        'Password is required',
      ],
      minlength: 6,
      select: false, // Don't send back password on queries by default
    },
    phone: {
      type: String,
      required: false,
      default: '',
      trim: true,
      validate: {
        validator: function (value) {
          if (value === undefined || value === null) return true;
          const trimmed = String(value).trim();
          if (!trimmed) return true;
          const digits = trimmed.replace(/\D/g, '');
          return /^\+?[\d\s\-().]+$/.test(trimmed) && digits.length >= 7 && digits.length <= 15;
        },
        message: 'Please provide a valid phone number',
      },
    },
    role: {
      type: String,
      enum: ['user', 'admin'],
      default: 'user',
    },
    isBlocked: {
      type: Boolean,
      default: false,
    },
    blockReason: {
      type: String,
      default: '',
      trim: true,
    },
    googleId: {
      type: String,
      sparse: true,
      index: true,
    },
    authProvider: {
      type: String,
      enum: ['local', 'google', 'both'],
      default: 'local',
    },
    avatar: {
      type: String,
      default: '',
    },
    avatarPublicId: {
      type: String,
      default: '',
      select: false,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    addresses: {
      type: [addressSchema],
      default: [],
    },
    referralCode: {
      type: String,
      uppercase: true,
      trim: true,
      unique: true,
      sparse: true,
    },
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    referralSignupRewarded: {
      type: Boolean,
      default: false,
    },
    referralFirstOrderRewarded: {
      type: Boolean,
      default: false,
    },
    walletBalance: {
      type: Number,
      default: 0,
      min: 0,
    },
    walletRedemptionAllowed: {
      type: Boolean,
      default: true,
    },
    walletFrozenReason: {
      type: String,
      default: '',
      trim: true,
    },
    walletTransactions: {
      type: [
        new mongoose.Schema(
          {
            type: {
              type: String,
              enum: ['credit', 'debit', 'revoke'],
              required: true,
            },
            amount: {
              type: Number,
              required: true,
              min: 0,
            },
            reason: {
              type: String,
              default: '',
              trim: true,
            },
            status: {
              type: String,
              default: 'completed',
              trim: true,
            },
            relatedUserId: {
              type: mongoose.Schema.Types.ObjectId,
              ref: 'User',
              default: null,
            },
            relatedOrderId: {
              type: mongoose.Schema.Types.ObjectId,
              ref: 'Order',
              default: null,
            },
            adminAction: {
              type: Boolean,
              default: false,
            },
            createdAt: {
              type: Date,
              default: Date.now,
            },
          },
          { _id: true }
        ),
      ],
      default: [],
    },
    resetOtpHash: {
      type: String,
      default: null,
      select: false,
    },
    resetOtpExpires: {
      type: Date,
      default: null,
      select: false,
    },
    resetOtpAttempts: {
      type: Number,
      default: 0,
      select: false,
    },
    resetOtpLastSentAt: {
      type: Date,
      default: null,
      select: false,
    },
  },
  { timestamps: true }
);

function stripSensitiveUserFields(_doc, ret) {
  if (!ret || typeof ret !== 'object') return ret;
  delete ret.password;
  delete ret.resetOtpHash;
  delete ret.resetOtpExpires;
  delete ret.resetOtpAttempts;
  delete ret.resetOtpLastSentAt;
  delete ret.avatarPublicId;
  return ret;
}

userSchema.set('toJSON', { transform: stripSensitiveUserFields });

// Encrypt password using bcrypt
userSchema.pre('save', async function (next) {
  if (!this.isModified('password') || !this.password) {
    return next();
  }
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Match user entered password to hashed password in database
userSchema.methods.comparePassword = async function (enteredPassword) {
  if (!this.password || !enteredPassword) {
    return false;
  }
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model('User', userSchema);