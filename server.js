const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const path = require("path");
require("dotenv").config();

// Import DB Connection & Config
const connectDB = require("./config/db");
const configureCloudinary = require("./config/cloudinary");

// Import Routes
const authRoutes = require("./routes/auth");
const productRoutes = require("./routes/products");
const cartRoutes = require("./routes/cart");
const orderRoutes = require("./routes/orders");
const adminRoutes = require("./routes/admin");
const paymentRoutes = require("./routes/payment");
const uploadRoutes = require("./routes/upload");
const wishlistRoutes = require("./routes/wishlist");
const couponRoutes = require("./routes/coupon");
const chatbotRoutes = require("./routes/chatbot");
const shippingRoutes = require("./routes/shipping");
const settingsRoutes = require("./routes/settings");
const storefrontRoutes = require("./routes/storefront");
const blogRoutes = require("./routes/blogs");
const bannerRoutes = require("./routes/banners");
const faqRoutes = require("./routes/faqs");

// Import Error Handler
const errorHandler = require("./middleware/errorHandler");

// Initialize Configs
configureCloudinary();
connectDB();

// Initialize Express App
const app = express();

// Trust proxy (Required for Render, Heroku, etc. to read client IP correctly)
app.set("trust proxy", 1);

// ---------------------------
// Security Middlewares
// ---------------------------
app.use(helmet());
app.use(cors());

// ---------------------------
// Rate Limiting
// ---------------------------
// Regular limiter for general API routes, skipping admin routes
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: {
    success: false,
    message:
      "Too many requests from this IP, please try again after 15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) =>
    req.originalUrl.startsWith("/api/admin") ||
    req.originalUrl.startsWith("/api/shipping/webhook") ||
    req.originalUrl.startsWith("/api/payment/razorpay-webhook"),
});
app.use("/api", limiter);

// Higher limit specifically for admin routes to prevent accidental lockouts during heavy admin operations
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500, // higher limit for admin actions
  message: {
    success: false,
    message:
      "Too many admin requests from this IP, please try again after 15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use("/api/admin", adminLimiter);

// ---------------------------
// Body Parsers
// ---------------------------
// Preserve exact raw request body for Razorpay HMAC webhook signature verification
app.use(
  "/api/payment/razorpay-webhook",
  express.raw({ type: "application/json", limit: "1mb" })
);
const jsonBodyParser = express.json();
const urlencodedBodyParser = express.urlencoded({ extended: true });
app.use((req, res, next) => {
  if (
    req.originalUrl.startsWith("/api/payment/razorpay-webhook") ||
    Buffer.isBuffer(req.body)
  ) {
    return next();
  }
  return jsonBodyParser(req, res, next);
});
app.use((req, res, next) => {
  if (
    req.originalUrl.startsWith("/api/payment/razorpay-webhook") ||
    Buffer.isBuffer(req.body)
  ) {
    return next();
  }
  return urlencodedBodyParser(req, res, next);
});

// ---------------------------
// Logging
// ---------------------------
if (process.env.NODE_ENV === "development") {
  app.use(morgan("dev"));
}

// ---------------------------
// Serve Backend Public Files
// ---------------------------
app.use("/public", express.static(path.join(__dirname, "public")));

// ---------------------------
// API Routes
// ---------------------------
app.use("/api/auth", authRoutes);
app.use("/api/products", productRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/chatbot", chatbotRoutes);
app.use("/api/shipping", shippingRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/storefront", storefrontRoutes);
app.use("/api/blogs", blogRoutes);
app.use("/api/banners", bannerRoutes);
app.use("/api/faqs", faqRoutes);

// ---------------------------
// Root Route
// ---------------------------
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "ZionBazaar Backend API is running 🚀",
  });
});

// ---------------------------
// 404 for API Routes
// ---------------------------
app.use("/api", (req, res) => {
  res.status(404).json({
    success: false,
    message: "API route not found",
  });
});

// ---------------------------
// Error Handling Middleware
// ---------------------------
app.use(errorHandler);

// ---------------------------
// Start Server
// ---------------------------
const PORT = process.env.PORT || 5001;

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📡 Environment: ${process.env.NODE_ENV}`);
});

module.exports = app;
