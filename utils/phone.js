const User = require('../models/User');

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;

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
  const normalizedPhone = normalizeIndianMobile(rawPhone);
  if (!normalizedPhone) return false;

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
  normalizeIndianMobile,
  backfillUserPhoneIfMissing,
};
