const User = require('../models/User');

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const ALL_SAME_DIGIT_MOBILE_REGEX = /^(\d)\1{9}$/;
const SEQUENTIAL_DUMMY_MOBILES = new Set([
  '9876543210',
  '6789012345',
  '7890123456',
  '8901234567',
  '9012345678'
]);

/**
 * Strip optional +91, 12-digit 91, or 11-digit 0 prefix without blindly truncating longer garbage strings.
 */
function stripValidIndianMobilePrefix(rawPhone) {
  if (rawPhone === undefined || rawPhone === null) return '';
  let cleaned = String(rawPhone).trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return '';

  if (cleaned.startsWith('+91')) {
    cleaned = cleaned.slice(3);
  } else if (cleaned.length === 12 && cleaned.startsWith('91')) {
    cleaned = cleaned.slice(2);
  } else if (cleaned.length === 11 && cleaned.startsWith('0')) {
    cleaned = cleaned.slice(1);
  }

  return cleaned;
}

/**
 * Strict Indian mobile validation:
 * - Exact 10 numeric digits matching /^[6-9]\d{9}$/ (after valid +91 / 12-digit 91 / 11-digit 0 strip)
 * - Rejects all-same digits (e.g. 8888888888, 9999999999) and sequential dummies (9876543210, 6789012345)
 */
function validateIndianMobile(rawPhone) {
  const cleaned = stripValidIndianMobilePrefix(rawPhone);
  if (!INDIAN_MOBILE_REGEX.test(cleaned)) {
    return {
      valid: false,
      phone: '',
      error: 'Please enter a valid 10-digit Indian mobile number'
    };
  }
  if (ALL_SAME_DIGIT_MOBILE_REGEX.test(cleaned) || SEQUENTIAL_DUMMY_MOBILES.has(cleaned)) {
    return {
      valid: false,
      phone: '',
      error: 'Please enter a valid 10-digit Indian mobile number'
    };
  }
  return { valid: true, phone: cleaned, error: null };
}

/**
 * Normalize an Indian mobile number by stripping whitespace/separators
 * and optional +91, 91 (12-digit), or leading 0 prefixes.
 * Returns a 10-digit string matching ^[6-9]\d{9}$, or null if invalid.
 */
function normalizeIndianMobile(rawPhone) {
  if (rawPhone === undefined || rawPhone === null) return null;
  let cleaned = String(rawPhone).trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;

  if (cleaned.startsWith('+91')) {
    cleaned = cleaned.slice(3);
  } else if (cleaned.length === 12 && cleaned.startsWith('91')) {
    cleaned = cleaned.slice(2);
  }

  if (cleaned.startsWith('0')) {
    cleaned = cleaned.replace(/^0+/, '');
    if (cleaned.length === 12 && cleaned.startsWith('91')) {
      cleaned = cleaned.slice(2);
    }
  }

  if (!INDIAN_MOBILE_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Non-blocking backfill of User.phone from a valid checkout shipping phone
 * when the user account currently has an empty/missing phone field.
 */
async function backfillUserPhoneIfMissing(userId, rawPhone) {
  if (!userId) return false;
  const check = validateIndianMobile(rawPhone);
  if (!check.valid) return false;
  const normalizedPhone = check.phone;

  try {
    const result = await User.updateOne(
      {
        _id: userId,
        $or: [{ phone: '' }, { phone: null }, { phone: { $exists: false } }],
      },
      { $set: { phone: normalizedPhone } }
    );
    return Number(result?.modifiedCount || 0) > 0;
  } catch (err) {
    console.warn('[PhoneBackfill] Non-blocking phone backfill failed:', err.message);
    return false;
  }
}

module.exports = {
  INDIAN_MOBILE_REGEX,
  ALL_SAME_DIGIT_MOBILE_REGEX,
  SEQUENTIAL_DUMMY_MOBILES,
  stripValidIndianMobilePrefix,
  validateIndianMobile,
  normalizeIndianMobile,
  backfillUserPhoneIfMissing,
};
