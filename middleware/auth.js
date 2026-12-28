const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');

// Protect routes (JWT authentication)
exports.protect = async (req, res, next) => {
  try {
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }
    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Not authorized to access this route'
      });
    }
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (!decoded?.id || !mongoose.Types.ObjectId.isValid(decoded.id)) {
        return res.status(401).json({
          success: false,
          message: 'Token is invalid or expired'
        });
      }
      req.user = await User.findById(decoded.id);
      if (!req.user) {
        return res.status(401).json({
          success: false,
          code: 'USER_NOT_FOUND',
          message: 'User no longer exists'
        });
      }
      if (req.user.isBlocked) {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_BLOCKED',
          message: 'Your account has been blocked. Please contact support.'
        });
      }
      next();
    } catch (error) {
      return res.status(401).json({
        success: false,
        message: 'Token is invalid or expired'
      });
    }
  } catch (error) {
    next(error);
  }
};

// Optional JWT attach (does not fail if unauthenticated)
exports.optionalProtect = async (req, res, next) => {
  try {
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }
    if (token) {
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded?.id && mongoose.Types.ObjectId.isValid(decoded.id)) {
          const user = await User.findById(decoded.id);
          req.user = user && !user.isBlocked ? user : null;
        } else {
          req.user = null;
        }
      } catch (_) {
        req.user = null;
      }
    }
    next();
  } catch (error) {
    next(error);
  }
};

// Authorize roles (e.g. 'admin')
exports.authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `User role '${req.user?.role || 'unknown'}' is not authorized`
      });
    }
    next();
  };
};
