const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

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
    emailVerified: {
      type: Boolean,
      default: false,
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