const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config();
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const OpenAI = require("openai");
const qrcode = require("qrcode-terminal");

const PORT = process.env.PORT || 3050;
const STOCK_FILE_PATH = path.join(__dirname, "data", "stock.json");
const IMAGE_TEMP_DIR = path.join(__dirname, "data", "temp-images");
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const CHROME_PATH_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/snap/bin/chromium",
];

const executablePath = CHROME_PATH_CANDIDATES.find(
  (browserPath) => browserPath && fs.existsSync(browserPath),
);

if (!executablePath) {
  console.warn(
    "No local Chrome/Chromium executable detected. Set CHROME_PATH if QR does not appear.",
  );
}

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;
const ORDER_NOTIFY_CONTACTS = ["+94771461925", "+94779695412"];

if (!openai) {
  console.warn(
    "OPENAI_API_KEY is not set. Bot will use only rule-based responses.",
  );
}

const customerSessions = new Map();
const MAX_CHAT_HISTORY = 8;
const processedIncomingMessages = new Map();
const PROCESSED_MESSAGE_TTL_MS = 10 * 60 * 1000;
const lastWelcomeSentAtByChat = new Map();
const WELCOME_COOLDOWN_MS = 15 * 1000;

function logEvent(event, payload) {
  const time = new Date().toISOString();
  console.log(`[${time}] [${event}]`, payload);
}

function loadStockData() {
  try {
    const rawData = fs.readFileSync(STOCK_FILE_PATH, "utf8");
    const parsed = JSON.parse(rawData);
    if (!Array.isArray(parsed.products)) {
      throw new Error("Invalid stock format: products must be an array.");
    }
    return parsed;
  } catch (error) {
    console.error("Failed to load stock file:", error.message);
    return {
      shop: { name: "Shoe Shop", currency: "USD", supportPhone: "" },
      products: [],
    };
  }
}

function ensureDirExists(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function getImageExtensionFromUrl(imageUrl) {
  try {
    const parsed = new URL(imageUrl);
    const lowerPath = parsed.pathname.toLowerCase();
    const match = lowerPath.match(/\.(jpg|jpeg|png|webp|gif)$/);
    return match ? `.${match[1]}` : ".jpg";
  } catch (error) {
    return ".jpg";
  }
}

async function downloadImageToTemp(imageUrl) {
  ensureDirExists(IMAGE_TEMP_DIR);
  const fileHash = crypto.createHash("sha1").update(`${imageUrl}-${Date.now()}`).digest("hex");
  const extension = getImageExtensionFromUrl(imageUrl);
  const localPath = path.join(IMAGE_TEMP_DIR, `${fileHash}${extension}`);

  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error(`Image download failed (${response.status})`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(localPath, buffer);
  return localPath;
}

function formatPrice(amount, currency) {
  return `${currency} ${Number(amount).toFixed(2)}`;
}

function totalStockByProduct(product) {
  return Object.values(product.stockBySize || {}).reduce(
    (sum, count) => sum + Number(count || 0),
    0,
  );
}

function findProductByQuery(products, query) {
  const keyword = query.trim().toLowerCase();
  return products.find((product) => {
    return (
      product.id.toLowerCase() === keyword ||
      product.name.toLowerCase().includes(keyword)
    );
  });
}

function buildProductView(stockData, product) {
  return {
    id: product.id,
    name: product.name,
    category: product.category,
    brand: product.brand,
    price: formatPrice(product.price, stockData.shop.currency),
    discountPrice: product.discountPrice
      ? formatPrice(product.discountPrice, stockData.shop.currency)
      : null,
    available: product.available,
    sizes: product.sizes || [],
    colors: product.colors || [],
    specs: product.specs || {},
    description: product.description || "",
    images: (product.images || []).slice(0, 3),
    totalStock: totalStockByProduct(product),
  };
}

function createNewSession() {
  return {
    step: "welcome",
    preferences: {
      gender: "",
      type: "",
      brand: "",
      showAllBrands: false,
      size: null,
    },
    candidateProducts: [],
    listOffset: 0,
    selectedProductId: "",
    order: {
      customerName: "",
      address: "",
      contactNumber: "",
      useWhatsappNumber: true,
    },
    history: [],
  };
}

function getOrCreateSession(chatId) {
  const existing = customerSessions.get(chatId);
  if (existing) {
    return existing;
  }
  const created = createNewSession();
  customerSessions.set(chatId, created);
  return created;
}

function addHistoryEntry(session, role, content) {
  const text = String(content || "").trim();
  if (!text) {
    return;
  }
  session.history.push({ role, content: text });
  if (session.history.length > MAX_CHAT_HISTORY) {
    session.history = session.history.slice(-MAX_CHAT_HISTORY);
  }
}

function markMessageProcessed(messageId) {
  const now = Date.now();
  processedIncomingMessages.set(messageId, now + PROCESSED_MESSAGE_TTL_MS);

  for (const [id, expiresAt] of processedIncomingMessages.entries()) {
    if (expiresAt <= now) {
      processedIncomingMessages.delete(id);
    }
  }
}

function isMessageAlreadyProcessed(messageId) {
  const now = Date.now();
  const expiresAt = processedIncomingMessages.get(messageId);
  if (!expiresAt) {
    return false;
  }
  if (expiresAt <= now) {
    processedIncomingMessages.delete(messageId);
    return false;
  }
  return true;
}

function shouldSuppressWelcome(chatId) {
  const now = Date.now();
  const lastSent = lastWelcomeSentAtByChat.get(chatId) || 0;
  if (now - lastSent < WELCOME_COOLDOWN_MS) {
    return true;
  }
  lastWelcomeSentAtByChat.set(chatId, now);
  return false;
}

function normalizeReplyForReadability(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitReplyChunks(text, maxChunkLength = 900) {
  const normalized = normalizeReplyForReadability(text);
  if (!normalized) {
    return [];
  }

  const blocks = normalized.split(/\n\n+/).filter(Boolean);
  const chunks = [];
  let current = "";

  for (const block of blocks) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= maxChunkLength) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
    }
    if (block.length <= maxChunkLength) {
      current = block;
    } else {
      const lines = block.split("\n");
      let lineBuffer = "";
      for (const line of lines) {
        const lineCandidate = lineBuffer ? `${lineBuffer}\n${line}` : line;
        if (lineCandidate.length <= maxChunkLength) {
          lineBuffer = lineCandidate;
        } else {
          if (lineBuffer) {
            chunks.push(lineBuffer);
          }
          lineBuffer = line;
        }
      }
      current = lineBuffer;
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

async function sendReadableReply(chatId, messageText) {
  const chunks = splitReplyChunks(messageText);
  if (!chunks.length) {
    return [];
  }

  const sent = [];
  for (const chunk of chunks) {
    await waClient.sendMessage(chatId, chunk);
    sent.push(chunk);
  }
  return sent;
}

function parseSize(text) {
  const match = text.match(/\d{1,2}/);
  return match ? Number(match[0]) : null;
}

function parsePriceRange(text) {
  const numbers = (text.match(/\d+(?:\.\d+)?/g) || []).map(Number);
  if (numbers.length >= 2) {
    const min = Math.min(numbers[0], numbers[1]);
    const max = Math.max(numbers[0], numbers[1]);
    return { min, max };
  }
  if (numbers.length === 1) {
    return { min: 0, max: numbers[0] };
  }
  return null;
}

function extractNumberFromChatId(chatId) {
  return String(chatId || "").replace("@c.us", "");
}

function isPositive(text) {
  return /^(yes|y|ok|okay|sure|confirm|buy|continue|go ahead)$/i.test(
    String(text || "").trim(),
  );
}

function isNegative(text) {
  return /^(no|n|not|another|change|next)$/i.test(String(text || "").trim());
}

function normalizeDigitsPhone(text) {
  const normalized = String(text || "").replace(/[^\d+]/g, "");
  if (!normalized) {
    return "";
  }
  if (normalized.startsWith("+")) {
    return normalized;
  }
  return `+${normalized}`;
}

function styleToCategory(styleText) {
  const style = styleText.toLowerCase();
  if (style.includes("run")) {
    return "Running";
  }
  if (
    style.includes("casual") ||
    style.includes("office") ||
    style.includes("daily")
  ) {
    return "Casual";
  }
  if (style.includes("basket") || style.includes("sport")) {
    return "Basketball";
  }
  return styleText;
}

function filterProductsByPreferences(stockData, preferences) {
  const categoryKeyword = styleToCategory(preferences.type).toLowerCase();
  return stockData.products.filter((product) => {
    const sizeStock = Number(product.stockBySize?.[String(preferences.size)] || 0);
    const lowerCategory = String(product.category || "").toLowerCase();
    const lowerBrand = String(product.brand || "").toLowerCase();
    const lowerName = String(product.name || "").toLowerCase();

    let genderMatches = true;
    const targetGender = String(preferences.gender || "").toLowerCase();
    if (targetGender.includes("kid")) {
      genderMatches = lowerCategory.includes("kid");
    } else if (targetGender.includes("lad") || targetGender.includes("women")) {
      genderMatches = lowerCategory.includes("lad");
    } else if (targetGender.includes("gent") || targetGender.includes("men")) {
      genderMatches = lowerCategory.includes("gent");
    }

    const categoryMatches =
      !preferences.type ||
      lowerCategory.includes(categoryKeyword) ||
      lowerName.includes(categoryKeyword);
    const brandMatches =
      preferences.showAllBrands ||
      !preferences.brand ||
      lowerBrand.includes(String(preferences.brand).toLowerCase());

    return genderMatches && categoryMatches && brandMatches && sizeStock > 0;
  });
}

function buildStockContext(stockData) {
  return stockData.products.map((product) => {
    return {
      id: product.id,
      name: product.name,
      category: product.category,
      brand: product.brand,
      sizes: product.sizes || [],
      colors: product.colors || [],
      description: product.description || "",
      images: (product.images || []).slice(0, 2),
    };
  });
}

async function getOpenAiSalesReply(stockData, customerMessage, context = {}) {
  if (!openai) {
    return null;
  }

  try {
    const completion = await openai.chat.completions.create({
      model: OPENAI_MODEL,
      temperature: 0.6,
      messages: [
        {
          role: "system",
          content: [
            "You are a friendly WhatsApp shoe shop sales assistant.",
            `Shop name: ${stockData.shop.name}.`,
            `Currency: ${stockData.shop.currency}.`,
            "Use only the stock data provided. Do not invent products, sizes, prices, or availability.",
            "Keep replies short, clear, attractive, and customer friendly (max 10 lines).",
            "Generate every customer-facing response naturally. Do not output rigid templates.",
            "When useful, include product ID so user can request details.",
            "Do not include prices in list or recommendation replies unless the user explicitly asks for price.",
            "If the intent is product_details or price_request, include price clearly.",
            "Never expose stockBySize data to users.",
            "Follow guided shopping flow when context step indicates it.",
          ].join(" "),
        },
        {
          role: "system",
          content: `Stock data JSON: ${JSON.stringify(buildStockContext(stockData))}`,
        },
        {
          role: "system",
          content: `Flow context JSON: ${JSON.stringify(context)}`,
        },
        {
          role: "system",
          content: `Recent chat history JSON: ${JSON.stringify(context.chatHistory || [])}`,
        },
        {
          role: "user",
          content: customerMessage,
        },
      ],
    });

    const content = completion.choices?.[0]?.message?.content?.trim();
    return content || null;
  } catch (error) {
    console.error("OpenAI reply failed:", error.message);
    return null;
  }
}

async function getOpenAiSalesReplyForChat(chatId, stockData, customerMessage, context = {}) {
  const session = getOrCreateSession(chatId);
  return getOpenAiSalesReply(stockData, customerMessage, {
    ...context,
    chatHistory: session.history,
  });
}

function getCurrentProduct(stockData, session) {
  if (!session.selectedProductId) {
    return null;
  }
  return stockData.products.find((p) => p.id === session.selectedProductId) || null;
}

function nextProductBatch(session, batchSize = 5) {
  const start = session.listOffset;
  const end = start + batchSize;
  const batch = session.candidateProducts.slice(start, end);
  if (batch.length < batchSize && session.candidateProducts.length > batch.length) {
    session.listOffset = 0;
    return session.candidateProducts.slice(0, batchSize);
  }
  session.listOffset = end;
  return batch;
}

async function sendProductDetailsWithImages(chatId, session, stockData, product) {
  const detailReply = await getOpenAiSalesReplyForChat(chatId, stockData, product.id, {
    intent: "product_details",
    step: session.step,
    product: buildProductView(stockData, product),
  });
  const finalReply = detailReply || `${product.name} (${product.id})`;
  const sentChunks = await sendReadableReply(chatId, finalReply);
  addHistoryEntry(session, "assistant", sentChunks.join("\n\n"));

  const imageUrls = (product.images || []).slice(0, 3);
  for (const [index, imageUrl] of imageUrls.entries()) {
    let localPath = "";
    try {
      localPath = await downloadImageToTemp(imageUrl);
      const media = MessageMedia.fromFilePath(localPath);
      await waClient.sendMessage(chatId, media, {
        caption: `${product.name} - Image ${index + 1}`,
      });
      logEvent("IMAGE_SENT_FROM_TEMP_FILE", { chatId, localPath, imageUrl });
    } catch (error) {
      try {
        const media = await MessageMedia.fromUrl(imageUrl, { unsafeMime: true });
        await waClient.sendMessage(chatId, media, {
          caption: `${product.name} - Image ${index + 1}`,
        });
        logEvent("IMAGE_SENT_FROM_URL", { chatId, imageUrl });
      } catch (fallbackError) {
        await waClient.sendMessage(
          chatId,
          "Sorry, I could not load this image right now. I can share another view.",
        );
        logEvent("IMAGE_SEND_FAILED", { chatId, imageUrl });
      }
    } finally {
      if (localPath && fs.existsSync(localPath)) {
        try {
          fs.unlinkSync(localPath);
        } catch (cleanupError) {
          logEvent("TEMP_IMAGE_DELETE_FAILED", { localPath });
        }
      }
    }
  }
}

async function sendOrderToAdmins(orderPayload) {
  const summary = [
    "New order received",
    `Product: ${orderPayload.productName} (${orderPayload.productId})`,
    `Price: ${orderPayload.price}`,
    `Size: ${orderPayload.size}`,
    "Shipping: Free",
    `Customer: ${orderPayload.customerName}`,
    `Address: ${orderPayload.address}`,
    `Contact: ${orderPayload.contactNumber}`,
    `Customer chat: ${orderPayload.customerChatId}`,
  ].join("\n");

  for (const phone of ORDER_NOTIFY_CONTACTS) {
    const jid = `${phone.replace(/[^\d]/g, "")}@c.us`;
    try {
      await waClient.sendMessage(jid, summary);
      logEvent("ORDER_FORWARD_SUCCESS", { phone, jid });
    } catch (error) {
      logEvent("ORDER_FORWARD_FAILED", { phone, jid, error: error.message });
    }
  }
}

function buildOrderSummaryForCustomer(stockData, session, product, chatId) {
  const finalContact =
    session.order.contactNumber || `+${extractNumberFromChatId(chatId)}`;
  const finalPrice = formatPrice(
    product.discountPrice || product.price,
    stockData.shop.currency,
  );

  return [
    "Order details:",
    `Item name: ${product.name}`,
    `Size: ${session.preferences.size}`,
    `Price: ${finalPrice}`,
    "Shipping: Free",
    "",
    "Your details:",
    `Name: ${session.order.customerName}`,
    `Address: ${session.order.address}`,
    `Contact number: ${finalContact}`,
  ].join("\n");
}

const waClient = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  },
});

waClient.on("qr", (qr) => {
  console.log("\nScan this WhatsApp QR code:\n");
  qrcode.generate(qr, { small: true });
});

waClient.on("ready", () => {
  console.log("WhatsApp client is ready.");
});

waClient.on("authenticated", () => {
  console.log("WhatsApp authenticated successfully.");
});

waClient.on("auth_failure", (message) => {
  console.error("WhatsApp auth failed:", message);
});

waClient.on("disconnected", (reason) => {
  console.log("WhatsApp disconnected:", reason);
});

waClient.on("message", async (message) => {
  const incomingMessageId = message?.id?._serialized;
  if (incomingMessageId && isMessageAlreadyProcessed(incomingMessageId)) {
    logEvent("IGNORED_DUPLICATE_MESSAGE", {
      chatId: message.from,
      messageId: incomingMessageId,
    });
    return;
  }
  if (incomingMessageId) {
    markMessageProcessed(incomingMessageId);
  }

  if (message.fromMe) {
    logEvent("IGNORED_SELF_MESSAGE", {
      chatId: message.from,
      body: message.body || "",
    });
    return;
  }

  const stockData = loadStockData();
  const text = (message.body || "").trim();
  const lowerText = text.toLowerCase();
  const chatId = message.from;
  let session = getOrCreateSession(chatId);

  if (!text) {
    logEvent("IGNORED_EMPTY_MESSAGE", {
      chatId,
      messageId: incomingMessageId || null,
    });
    return;
  }

  addHistoryEntry(session, "user", text);

  logEvent("INCOMING_MESSAGE", {
    chatId,
    from: message.author || message.from,
    body: text,
    hasSession: Boolean(session),
    sessionStep: session?.step || null,
  });

  let reply = "";

  if (
    lowerText === "start" ||
    lowerText === "reset" ||
    lowerText === "restart" ||
    lowerText === "showroom" ||
    !text
  ) {
    if (shouldSuppressWelcome(chatId)) {
      logEvent("SUPPRESSED_WELCOME_COOLDOWN", { chatId });
      return;
    }
    session = createNewSession();
    customerSessions.set(chatId, session);
    reply =
      (await getOpenAiSalesReplyForChat(chatId, stockData, text || "start", {
        intent: "welcome_and_gender_prompt",
        step: "gender",
      })) || "Welcome. Are you looking for kids, gents, or ladies footwear?";
    session.step = "gender";
  } else if (lowerText.startsWith("details ") || lowerText.startsWith("more ")) {
    const query = text.split(/\s+/).slice(1).join(" ");
    const product = findProductByQuery(stockData.products, query);
    if (!product) {
      reply =
        (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
          intent: "product_not_found",
          query,
        })) || "I could not find that product.";
    } else {
      session.selectedProductId = product.id;
      await sendProductDetailsWithImages(chatId, session, stockData, product);
      reply =
        (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
          intent: "ask_satisfied_after_details",
          step: "satisfaction",
          product: buildProductView(stockData, product),
        })) || "Do you like this one, or should I show more styles?";
      session.step = "satisfaction";
    }
  } else if (lowerText.startsWith("price ")) {
    const query = text.slice("price ".length);
    const product = findProductByQuery(stockData.products, query);
    reply =
      (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
        intent: "price_request",
        query,
        product: product ? buildProductView(stockData, product) : null,
      })) || "Please share a valid product ID for price.";
  } else if (session.step === "gender") {
    session.preferences.gender = text;
    session.step = "type";
    reply =
      (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
        intent: "ask_type",
        step: "type",
        options: ["casual", "formal", "sports"],
      })) || "What type do you want: casual, formal, or sports?";
  } else if (session.step === "type") {
    session.preferences.type = text;
    session.step = "brand";
    reply =
      (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
        intent: "ask_brand_or_show_all",
        step: "brand",
      })) || "Any special brand, or should I show all brands?";
  } else if (session.step === "brand") {
    if (/(show all|all|any|no brand)/i.test(text)) {
      session.preferences.showAllBrands = true;
      session.preferences.brand = "";
    } else {
      session.preferences.showAllBrands = false;
      session.preferences.brand = text;
    }
    session.step = "size";
    reply =
      (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
        intent: "ask_size",
        step: "size",
      })) || "Please share your size.";
  } else if (session.step === "size") {
    const size = parseSize(text);
    if (!size) {
      reply =
        (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
          intent: "invalid_size",
          step: "size",
        })) || "Please send a valid size number.";
    } else {
      session.preferences.size = size;
      session.candidateProducts = filterProductsByPreferences(stockData, session.preferences);
      session.listOffset = 0;
      if (!session.candidateProducts.length) {
        session.step = "type";
        reply =
          (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
            intent: "no_match_retry_type",
            step: "type",
          })) || "No exact match found. Please try a different type.";
      } else {
        session.step = "selection";
        const options = nextProductBatch(session).map((p) => buildProductView(stockData, p));
        reply =
          (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
            intent: "show_options_pick_one",
            step: "selection",
            hidePrices: true,
            options,
          })) || "Please select one product ID for more details.";
      }
    }
  } else if (session.step === "selection") {
    if (isNegative(text) || /(more|another|next)/i.test(text)) {
      const options = nextProductBatch(session).map((p) => buildProductView(stockData, p));
      reply =
        (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
          intent: "show_more_options",
          step: "selection",
          hidePrices: true,
          options,
        })) || "Here are more styles. Select one ID for details.";
    } else {
      const picked = findProductByQuery(session.candidateProducts, text);
      if (!picked) {
        reply =
          (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
            intent: "invalid_selection",
            step: "selection",
            options: session.candidateProducts.slice(0, 5).map((p) => buildProductView(stockData, p)),
            hidePrices: true,
          })) || "Please select a valid product ID.";
      } else {
        session.selectedProductId = picked.id;
        await sendProductDetailsWithImages(chatId, session, stockData, picked);
        reply =
          (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
            intent: "ask_satisfied_after_details",
            step: "satisfaction",
            product: buildProductView(stockData, picked),
          })) || "Are you satisfied with this item?";
        session.step = "satisfaction";
      }
    }
  } else if (session.step === "satisfaction") {
    if (isPositive(text)) {
      const product = getCurrentProduct(stockData, session);
      if (!product) {
        session.step = "selection";
        reply = "Please select a product first.";
      } else {
        await sendProductDetailsWithImages(chatId, session, stockData, product);
        reply =
          (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
            intent: "confirm_buy_prompt",
            step: "buy_confirm",
            product: buildProductView(stockData, product),
            selectedSize: session.preferences.size,
          })) || "Would you like to buy this now?";
        session.step = "buy_confirm";
      }
    } else if (isNegative(text)) {
      session.step = "selection";
      const options = nextProductBatch(session).map((p) => buildProductView(stockData, p));
      reply =
        (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
          intent: "show_more_options",
          step: "selection",
          hidePrices: true,
          options,
        })) || "No problem, here are more styles.";
    } else {
      reply =
        (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
          intent: "clarify_satisfaction",
          step: "satisfaction",
        })) || "Please say yes if you like it, or no to see more styles.";
    }
  } else if (session.step === "buy_confirm") {
    if (isPositive(text)) {
      session.step = "collect_name";
      await sendReadableReply(
        chatId,
        "To finalize your purchase, please provide me with your delivery details, and I'll get everything sorted for you! 😊",
      );
      addHistoryEntry(
        session,
        "assistant",
        "To finalize your purchase, please provide me with your delivery details, and I'll get everything sorted for you! 😊",
      );
      reply = "1/3 - Please share your full name.";
    } else {
      session.step = "selection";
      const options = nextProductBatch(session).map((p) => buildProductView(stockData, p));
      reply =
        (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
          intent: "show_more_options",
          step: "selection",
          hidePrices: true,
          options,
        })) || "Sure, I will show more styles.";
    }
  } else if (session.step === "collect_name") {
    session.order.customerName = text;
    session.step = "collect_address";
    reply = "2/3 - Please share your delivery address.";
  } else if (session.step === "collect_address") {
    session.order.address = text;
    session.step = "collect_contact_number";
    const whatsappNumber = `+${extractNumberFromChatId(chatId)}`;
    reply = `3/3 - Optional: send a contact number, or type "skip" to use this WhatsApp number (${whatsappNumber}).`;
  } else if (session.step === "collect_contact_number") {
    const isSkip = /^(skip|no|none|use whatsapp|use this)$/i.test(text);
    if (isSkip) {
      session.order.contactNumber = `+${extractNumberFromChatId(chatId)}`;
    } else {
      const phone = normalizeDigitsPhone(text);
      if (!phone) {
        reply = 'Please send a valid contact number or type "skip".';
      } else {
        session.order.contactNumber = phone;
      }
    }

    if (!reply) {
      const product = getCurrentProduct(stockData, session);
      if (!product) {
        reply = "Your order session expired. Please select a product again.";
      } else {
        const orderSummary = buildOrderSummaryForCustomer(
          stockData,
          session,
          product,
          chatId,
        );
        await sendReadableReply(chatId, orderSummary);
        addHistoryEntry(session, "assistant", orderSummary);

        await sendOrderToAdmins({
          productId: product.id,
          productName: product.name,
          price: formatPrice(product.discountPrice || product.price, stockData.shop.currency),
          size: session.preferences.size,
          customerName: session.order.customerName,
          address: session.order.address,
          contactNumber: session.order.contactNumber,
          customerChatId: chatId,
        });

        reply = "Your order placed successfully.";
        session = createNewSession();
        customerSessions.set(chatId, session);
      }
    }
  } else {
    if (session.step === "welcome" && shouldSuppressWelcome(chatId)) {
      logEvent("SUPPRESSED_WELCOME_COOLDOWN", { chatId });
      return;
    }
    reply =
      (await getOpenAiSalesReplyForChat(chatId, stockData, text, {
        intent: "welcome_and_gender_prompt",
        step: "gender",
      })) || "Please tell me if you need kids, gents, or ladies footwear.";
    session.step = "gender";
  }

  try {
    logEvent("OUTGOING_REPLY", {
      chatId,
      body: reply,
    });
    const sentChunks = await sendReadableReply(chatId, reply);
    addHistoryEntry(session, "assistant", sentChunks.join("\n\n"));
  } catch (error) {
    console.error("Failed to send WhatsApp reply:", error.message);
  }
});

waClient.initialize();

const server = http.createServer((req, res) => {
  logEvent("HTTP_REQUEST", {
    method: req.method,
    url: req.url,
  });

  if (req.method === "GET" && req.url === "/") {
    const stockData = loadStockData();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        message: "Node.js server is running",
        whatsapp: "connected service",
        shop: stockData.shop.name,
        products: stockData.products.length,
      }),
    );
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Route not found" }));
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
