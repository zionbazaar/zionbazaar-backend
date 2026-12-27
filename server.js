const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const morgan = require("morgan");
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
const locationRoutes = require("./routes/location");
const referralRoutes = require("./routes/referral");
const { getSitemapXml } = require("./utils/sitemap");

// Import Error Handler
const errorHandler = require("./middleware/errorHandler");

// Initialize Configs (skip external DB connect during isolated unit/rate-limit tests)
if (process.env.NODE_ENV !== "test" && process.env.ZB_SKIP_DB_CONNECT !== "1") {
  configureCloudinary();
  connectDB();
}

// Initialize Express App
const app = express();

// Trust proxy (Required for Render, Heroku, etc. to read client IP correctly before rate limiters)
app.set("trust proxy", 1);

// ---------------------------
// Security Middlewares
// ---------------------------
app.use(helmet());
app.use(cors());
app.use(compression({ threshold: 1024 }));

// ---------------------------
// Rate Limiting Architecture
// ---------------------------
// IMPORTANT: Never mount global or low-threshold IP rate limiters on /api/*, shopping,
// cart, wishlist, shipping, location, profile, order, CMS, or admin routes.
// Indian mobile carriers (Jio/Airtel CGNAT) share public IPs across hundreds of shoppers,
// so global IP limits trigger false-positive 429 "Too many attempts right now" errors.
// Abuse protection is confined strictly to the 4 sensitive auth routes in routes/auth.js.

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
app.get("/api/health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.status(200).json({
    ok: true,
    uptime: Math.floor(process.uptime()),
    ts: Date.now(),
  });
});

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
app.use("/api/location", locationRoutes);
app.use("/api/referral", referralRoutes);

// ---------------------------
// Dynamic XML Sitemap
// ---------------------------
app.get("/sitemap.xml", getSitemapXml);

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
if (require.main === module) {
  const PORT = process.env.PORT || 5001;

  app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`📡 Environment: ${process.env.NODE_ENV}`);
  });
}

module.exports = app;
