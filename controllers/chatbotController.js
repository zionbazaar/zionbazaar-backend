const { GoogleGenerativeAI } = require("@google/generative-ai");
const Product = require("../models/Product");
const {
  escapeRegex,
  buildVisibilityProductFilter,
  getCachedComplianceState
} = require("../utils/productCompliance");

// Initialize Gemini API
// Ensure GEMINI_API_KEY is in your .env file
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

async function lookupCompliantProductsForChat(messageText) {
  const complianceState = await getCachedComplianceState();
  const baseFilter = await buildVisibilityProductFilter();

  const rawTokens = String(messageText || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3)
    .slice(0, 6);

  const visibleCategoryLabels = (complianceState.siteConfig?.navTree || [])
    .filter((node) => node && node.isVisible === true && node.navType !== "link")
    .map((node) => node.label);

  const queryBlocked = Boolean(
    (complianceState.keywordRegex && complianceState.keywordRegex.test(messageText)) ||
    (complianceState.hiddenCategoryRegex && complianceState.hiddenCategoryRegex.test(messageText))
  );

  if (queryBlocked || rawTokens.length === 0) {
    return {
      products: [],
      visibleCategories: visibleCategoryLabels,
      queryBlocked
    };
  }

  const tokenConditions = rawTokens.map((token) => {
    const escaped = escapeRegex(token);
    return {
      $or: [
        { name: { $regex: escaped, $options: "i" } },
        { category: { $regex: escaped, $options: "i" } },
        { brand: { $regex: escaped, $options: "i" } },
        { tags: { $regex: escaped, $options: "i" } }
      ]
    };
  });

  const products = await Product.find({
    ...baseFilter,
    $or: tokenConditions
  })
    .select("name price discountPrice category brand stock")
    .limit(5)
    .lean();

  return {
    products,
    visibleCategories: visibleCategoryLabels,
    queryBlocked: false
  };
}

exports.lookupCompliantProductsForChat = lookupCompliantProductsForChat;

exports.chatWithGemini = async (req, res, next) => {
  try {
    const { message } = req.body;

    if (!message) {
      return res.status(400).json({ success: false, message: "Message is required" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ success: false, message: "Gemini API Key is not configured on the server." });
    }

    const { products, visibleCategories, queryBlocked } = await lookupCompliantProductsForChat(message);

    // Reverting to gemini-pro as 1.5-flash might be restricted or require specific API version
    const model = genAI.getGenerativeModel({ model: "gemini-pro" });

    const catalogLines = products.length > 0
      ? products
          .map((p) => {
            const effectivePrice = p.discountPrice > 0 && p.discountPrice < p.price ? p.discountPrice : p.price;
            return `- ${p.name} (${p.category}) — ₹${effectivePrice}, stock: ${p.stock}`;
          })
          .join("\n")
      : "No direct product matches found.";

    const categoriesText = visibleCategories.length > 0
      ? `Available store categories: ${visibleCategories.join(", ")}.`
      : "";

    const complianceInstruction = queryBlocked
      ? "The customer asked about an unavailable or restricted item. Politely let them know it is currently unavailable on ZionBazaar and suggest available categories instead."
      : `Matching available products:\n${catalogLines}`;

    const context = `You are a helpful customer service assistant for ZionBazaar, an e-commerce platform.
You are polite, professional, and concise.
${categoriesText}
${complianceInstruction}
Only mention products listed above or general store support info. If you don't know an answer, advise the user to contact human support at support@zionbazaar.in.
User asks: ${message}`;

    const result = await model.generateContent(context);
    const response = await result.response;
    const text = response.text();

    res.status(200).json({ success: true, reply: text });
  } catch (error) {
    console.error("Gemini Chat Error:", error);
    next(error);
  }
};
