const { withSiteConfigDefaults } = require('./cmsDefaults');
const { getCachedComplianceState } = require('./productCompliance');

function createPolicyError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function normalizeCheckoutMethod(paymentMethod = 'COD') {
  const upper = String(paymentMethod || 'COD').trim().toUpperCase();
  if (upper === 'RAZORPAY' || upper === 'PREPAID' || upper === 'ONLINE') {
    return 'RAZORPAY';
  }
  return 'COD';
}

/**
 * Evaluate maintenance mode, account restrictions, payment availability,
 * order thresholds, and authoritative COD fee purely from server config.
 */
function evaluateCheckoutPolicy({ siteConfig, user, paymentMethod = 'COD', itemsPrice = null }) {
  if (user && user.isBlocked === true) {
    throw createPolicyError(403, 'Your account has been restricted. Please contact support.');
  }

  const normalizedConfig = withSiteConfigDefaults(siteConfig);
  const maintenanceMode = normalizedConfig.maintenanceMode || {};
  const checkoutRules = normalizedConfig.checkoutRules || {};
  const method = normalizeCheckoutMethod(paymentMethod);

  if (maintenanceMode.enabled === true) {
    const canAdminBypass =
      user?.role === 'admin' && maintenanceMode.allowCheckoutBypass === true;
    if (!canAdminBypass) {
      throw createPolicyError(
        503,
        maintenanceMode.message ||
          'Store is currently under maintenance. New orders are temporarily paused.'
      );
    }
  }

  if (method === 'COD' && checkoutRules.codEnabled === false) {
    throw createPolicyError(
      400,
      'Cash on Delivery is currently disabled. Please choose online payment.'
    );
  }

  if (method === 'RAZORPAY' && checkoutRules.onlineEnabled === false) {
    throw createPolicyError(
      400,
      'Online payment is currently unavailable. Please choose Cash on Delivery.'
    );
  }

  const hasSubtotal = itemsPrice !== undefined && itemsPrice !== null && Number.isFinite(Number(itemsPrice));
  const numericSubtotal = hasSubtotal ? Number(itemsPrice) : 0;

  if (hasSubtotal) {
    const minOrderAmount = Number(checkoutRules.minOrderAmount || 0);
    if (minOrderAmount > 0 && numericSubtotal < minOrderAmount) {
      throw createPolicyError(
        400,
        `Minimum order amount of ₹${minOrderAmount} is required (current subtotal: ₹${numericSubtotal.toFixed(2)})`
      );
    }

    const maxCodAmount = Number(checkoutRules.maxCodAmount || 0);
    if (method === 'COD' && maxCodAmount > 0 && numericSubtotal > maxCodAmount) {
      throw createPolicyError(
        400,
        `Cash on Delivery is available only for orders up to ₹${maxCodAmount}. Please use online payment.`
      );
    }
  }

  const configuredCodFee = Number(checkoutRules.codFee || 0);
  const codFee =
    method === 'COD' && Number.isFinite(configuredCodFee) && configuredCodFee > 0
      ? Number(configuredCodFee.toFixed(2))
      : 0;

  return {
    paymentMethod: method,
    codFee,
    checkoutRules,
    maintenanceMode
  };
}

async function enforceCheckoutPolicy({ user, paymentMethod = 'COD', itemsPrice = null }) {
  if (user && user.isBlocked === true) {
    throw createPolicyError(403, 'Your account has been restricted. Please contact support.');
  }
  const complianceState = await getCachedComplianceState();
  return evaluateCheckoutPolicy({
    siteConfig: complianceState.siteConfig,
    user,
    paymentMethod,
    itemsPrice
  });
}

module.exports = {
  normalizeCheckoutMethod,
  evaluateCheckoutPolicy,
  enforceCheckoutPolicy
};
