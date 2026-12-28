const User = require('../models/User');
const { normalizeIndianMobile, validateIndianMobile } = require('./phone');

const MAX_SAVED_ADDRESSES = 5;
const VALID_ADDRESS_LABELS = ['Home', 'Work', 'Other'];
const INDIAN_PINCODE_REGEX = /^\d{6}$/;

function normalizeAddressLabel(rawLabel) {
  const lower = String(rawLabel || '').trim().toLowerCase();
  if (lower === 'work') return 'Work';
  if (lower === 'other') return 'Other';
  return 'Home';
}

function normalizePincode(rawPincode) {
  return String(rawPincode || '').replace(/\D/g, '').slice(0, 6);
}

function parseOptionalCoordinate(rawValue, { min, max, label }) {
  if (rawValue === undefined || rawValue === null) {
    return { ok: true, value: null };
  }
  if (typeof rawValue === 'boolean') {
    return { ok: false, message: `${label} must be a valid number between ${min} and ${max}.` };
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return { ok: true, value: null };
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < min || num > max) {
    return { ok: false, message: `${label} must be a valid number between ${min} and ${max}.` };
  }
  return { ok: true, value: num };
}

/**
 * Validate and normalize an address payload for create or update.
 * When `fallback` is provided, omitted fields fall back to existing values.
 */
function validateAndNormalizeAddress(input, fallback = null) {
  const src = input && typeof input === 'object' ? input : {};
  const base = fallback && typeof fallback === 'object' ? fallback : {};

  const hasField = (key) => Object.prototype.hasOwnProperty.call(src, key);

  const label = normalizeAddressLabel(hasField('label') ? src.label : base.label);
  const fullName = String(hasField('fullName') ? (src.fullName ?? '') : (base.fullName ?? '')).trim();
  const rawPhone = hasField('phone') ? src.phone : base.phone;
  const phoneCheck = validateIndianMobile(rawPhone);
  const phone = phoneCheck.valid ? phoneCheck.phone : null;
  const addressLine1 = String(
    hasField('addressLine1') ? (src.addressLine1 ?? '') : (base.addressLine1 ?? '')
  ).trim();
  const addressLine2 = String(
    hasField('addressLine2') ? (src.addressLine2 ?? '') : (base.addressLine2 ?? '')
  ).trim();
  const landmark = String(
    hasField('landmark') ? (src.landmark ?? '') : (base.landmark ?? '')
  ).trim();
  const city = String(hasField('city') ? (src.city ?? '') : (base.city ?? '')).trim();
  const state = String(hasField('state') ? (src.state ?? '') : (base.state ?? '')).trim();
  const rawPincode = String(
    hasField('pincode') ? (src.pincode ?? '') : (base.pincode ?? '')
  ).trim();
  const pincode = rawPincode.replace(/\s+/g, '');
  const isDefault = hasField('isDefault') ? Boolean(src.isDefault) : Boolean(base.isDefault);

  const latCheck = parseOptionalCoordinate(
    hasField('latitude') ? src.latitude : base.latitude,
    { min: -90, max: 90, label: 'Latitude' }
  );
  if (!latCheck.ok) {
    return { ok: false, message: latCheck.message };
  }

  const lngCheck = parseOptionalCoordinate(
    hasField('longitude') ? src.longitude : base.longitude,
    { min: -180, max: 180, label: 'Longitude' }
  );
  if (!lngCheck.ok) {
    return { ok: false, message: lngCheck.message };
  }

  if (fullName.length < 2 || fullName.length > 80) {
    return { ok: false, message: 'Full name must be between 2 and 80 characters.' };
  }
  if (!phone) {
    return { ok: false, message: 'Please enter a valid 10-digit Indian mobile number.' };
  }
  if (addressLine1.length < 3 || addressLine1.length > 200) {
    return { ok: false, message: 'Address line 1 must be between 3 and 200 characters.' };
  }
  if (addressLine2.length > 200) {
    return { ok: false, message: 'Address line 2 cannot exceed 200 characters.' };
  }
  if (landmark.length > 120) {
    return { ok: false, message: 'Landmark cannot exceed 120 characters.' };
  }
  if (city.length < 2 || city.length > 80) {
    return { ok: false, message: 'City must be between 2 and 80 characters.' };
  }
  if (state.length < 2 || state.length > 80) {
    return { ok: false, message: 'State must be between 2 and 80 characters.' };
  }
  if (!INDIAN_PINCODE_REGEX.test(pincode)) {
    return { ok: false, message: 'Please enter a valid 6-digit Indian pincode.' };
  }

  return {
    ok: true,
    address: {
      label,
      fullName,
      phone,
      addressLine1,
      addressLine2,
      landmark,
      city,
      state,
      pincode,
      latitude: latCheck.value,
      longitude: lngCheck.value,
      isDefault,
    },
  };
}

/**
 * Enforce that at most one address in `addresses` is marked `isDefault: true`,
 * and when non-empty, at least one address is `isDefault: true`.
 */
function ensureSingleDefaultAddress(addresses, preferredId = null) {
  if (!Array.isArray(addresses) || addresses.length === 0) return;

  let chosenIndex = -1;
  if (preferredId !== null && preferredId !== undefined) {
    const preferredStr = String(preferredId);
    chosenIndex = addresses.findIndex((addr) => String(addr?._id || '') === preferredStr);
  }
  if (chosenIndex === -1) {
    chosenIndex = addresses.findIndex((addr) => Boolean(addr?.isDefault));
  }
  if (chosenIndex === -1) {
    chosenIndex = 0;
  }

  addresses.forEach((addr, idx) => {
    if (addr) {
      addr.isDefault = idx === chosenIndex;
    }
  });
}

/**
 * Non-blocking auto-save of the customer's first checkout shipping address
 * into `User.addresses` when the user currently has 0 saved addresses.
 */
async function saveFirstOrderAddressIfEmpty(userId, shippingAddress, fallbackName = '') {
  if (!userId || !shippingAddress || typeof shippingAddress !== 'object') return false;

  const street = String(shippingAddress.street || shippingAddress.addressLine1 || '').trim();
  const city = String(shippingAddress.city || '').trim();
  const state = String(shippingAddress.state || '').trim();
  const pincode = normalizePincode(shippingAddress.zipCode || shippingAddress.pincode);
  const phoneCheck = validateIndianMobile(shippingAddress.phone);
  const phone = phoneCheck.valid ? phoneCheck.phone : null;

  if (!street || street.length < 3 || !city || !state || !INDIAN_PINCODE_REGEX.test(pincode) || !phone) {
    return false;
  }

  try {
    let resolvedName = String(fallbackName || shippingAddress.fullName || '').trim();
    if (resolvedName.length < 2) {
      const userDoc = await User.findById(userId).select('name addresses').lean();
      if (!userDoc) return false;
      if (Array.isArray(userDoc.addresses) && userDoc.addresses.length > 0) {
        return false;
      }
      resolvedName = String(userDoc.name || 'Customer').trim() || 'Customer';
    }
    if (resolvedName.length < 2) resolvedName = 'Customer';

    const result = await User.updateOne(
      {
        _id: userId,
        $or: [
          { addresses: { $exists: false } },
          { addresses: { $size: 0 } },
        ],
      },
      {
        $push: {
          addresses: {
            label: 'Home',
            fullName: resolvedName.slice(0, 80),
            phone,
            addressLine1: street.slice(0, 200),
            addressLine2: '',
            landmark: '',
            city: city.slice(0, 80),
            state: state.slice(0, 80),
            pincode,
            isDefault: true,
          },
        },
      }
    );

    return Number(result?.modifiedCount || 0) > 0;
  } catch (err) {
    console.warn('[AddressAutoSave] Non-blocking first-order address save failed:', err.message);
    return false;
  }
}

module.exports = {
  MAX_SAVED_ADDRESSES,
  VALID_ADDRESS_LABELS,
  INDIAN_PINCODE_REGEX,
  normalizeAddressLabel,
  normalizePincode,
  validateAndNormalizeAddress,
  ensureSingleDefaultAddress,
  saveFirstOrderAddressIfEmpty,
};
