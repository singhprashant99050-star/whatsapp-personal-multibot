const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const cloudStore = require("./cloudStore");

const DATA_DIR = path.join(__dirname, "..", "data");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

const MAX_BLOCKED_NUMBERS = 20;
const DEFAULT_BLOCKED_NUMBERS = ["919431305529", "917979068193"];

function normalizeBlockedPhone(raw, defaultCountryCode = "91") {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `${defaultCountryCode}${digits}`;
  if (digits.startsWith("0") && digits.length === 11) return `${defaultCountryCode}${digits.slice(1)}`;
  return digits;
}

function normalizeBlockedNumbers(raw, defaultCountryCode = "91", { max = MAX_BLOCKED_NUMBERS, strict = false } = {}) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || "")
        .split(/[\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const norm = normalizeBlockedPhone(item, defaultCountryCode);
    if (!norm || norm.length < 7 || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (!strict && out.length >= max) break;
  }
  if (strict && out.length > max) {
    throw new Error(`Maximum ${max} blocked numbers allowed (you entered ${out.length}).`);
  }
  return out;
}

function isPhoneBlocked(rawPhone, settings = {}) {
  const blockedList = normalizeBlockedNumbers(
    Array.isArray(settings?.blockedNumbers) ? settings.blockedNumbers : DEFAULT_BLOCKED_NUMBERS,
    settings?.defaultCountryCode || "91"
  );
  if (!blockedList.length) return false;
  const digits = normalizeBlockedPhone(rawPhone, settings?.defaultCountryCode || "91");
  if (!digits) return false;
  const tail10 = digits.length >= 10 ? digits.slice(-10) : digits;
  return blockedList.some((b) => {
    const bTail10 = b.length >= 10 ? b.slice(-10) : b;
    return b === digits || (tail10.length === 10 && bTail10 === tail10);
  });
}

const DEFAULT_SETTINGS = {
  botMode: (process.env.BOT_MODE || "personal").toLowerCase(),
  ownerName: process.env.OWNER_NAME || "Prashant",
  personalSystemPrompt:
    process.env.PERSONAL_SYSTEM_PROMPT ||
    "Owner: Prashant (Ranchi, Jharkhand; Commerce student, aspiring entrepreneur, digital marketer, and trader). Works on Digital Mitra (digital marketing, websites, Meta/Google ads, restaurant marketing & digital solutions) and Grow With Ashutosh, plus learning AI automation and trading. STRICT PRIVACY: Keep replies super short and strictly on-topic. NEVER reveal Prashant's personal info, age, city, or business details unless directly asked; share only the exact minimum needed.",
  restaurantName: process.env.RESTAURANT_NAME || "CHATKARA",
  restaurantHours: process.env.RESTAURANT_HOURS || "11:00 AM - 11:00 PM (Mon-Sun)",
  restaurantLocation:
    process.env.RESTAURANT_LOCATION ||
    "Ground Floor, Plot No. 232, Rauniyar City Centre, Kishori Yadav Chowk, Ratu Road, Ranchi - 834001",
  restaurantPhone: process.env.RESTAURANT_PHONE || "+91 93087 53934",
  googleReviewUrl:
    process.env.GOOGLE_REVIEW_URL || "https://g.page/r/YOUR_GOOGLE_REVIEW_LINK/review",
  aiProvider: (process.env.AI_PROVIDER || "gemini").toLowerCase(),
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.8-flash",
  groqApiKey: process.env.GROQ_API_KEY || "",
  groqModel: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
  reviewDelayMinutes: Number(process.env.REVIEW_DELAY_MINUTES || 5),
  defaultCountryCode: process.env.DEFAULT_COUNTRY_CODE || "91",
  minSendDelayMs: Number(process.env.MIN_SEND_DELAY_MS || 7000),
  maxSendDelayMs: Number(process.env.MAX_SEND_DELAY_MS || 14000),
  autoReplyEnabled: true,
  dashboardPassword: process.env.DASHBOARD_PASSWORD || "Prashant@123",
  welcomeOnVisit: false,
  ownerTakeoverCooldownMinutes: 0,
  monthEndReminderHour: 11,
  blockedNumbers: normalizeBlockedNumbers(
    process.env.BLOCKED_NUMBERS
      ? `${DEFAULT_BLOCKED_NUMBERS.join(",")},${process.env.BLOCKED_NUMBERS}`
      : DEFAULT_BLOCKED_NUMBERS
  ),
  reviewMessageTemplate:
    "Hi {name}! 🙏 Thank you for dining with *{restaurant}*! We hope you loved the food. 😊\n\nIf you have 30 seconds, we'd really appreciate a quick Google Review:\n{reviewUrl}\n\nHope to see you again soon! 🍽️",
  monthEndMessageTemplate:
    "Hi {name}! 😊 We missed you at *{restaurant}* this month!\n\n{offerLine}Drop by soon or reply right here to book a table or order your favorites! 🍛✨"
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function getSettings() {
  ensureDataDir();
  if (!fs.existsSync(SETTINGS_FILE)) {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2), "utf8");
    return { ...DEFAULT_SETTINGS };
  }
  try {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    const merged = { ...DEFAULT_SETTINGS, ...saved };
    if (!Array.isArray(saved.blockedNumbers)) {
      merged.blockedNumbers = [...DEFAULT_SETTINGS.blockedNumbers];
    } else {
      merged.blockedNumbers = normalizeBlockedNumbers(
        saved.blockedNumbers,
        merged.defaultCountryCode || "91"
      );
    }
    if (merged.geminiModel === "gemini-3.8-flash" || merged.geminiModel === "gemini-3.5-flash-lite") {
      merged.geminiModel = "gemini-2.5-flash-lite";
    }
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function updateSettings(patch) {
  const current = getSettings();
  const next = { ...current, ...patch };
  ensureDataDir();
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), "utf8");
  cloudStore.saveDataJson("settings.json", next);
  return next;
}

function detectBrowserExecutable() {
  const envPath = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome"
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;
}

module.exports = {
  DATA_DIR,
  PORT: Number(process.env.PORT || 3000),
  MAX_BLOCKED_NUMBERS,
  getSettings,
  updateSettings,
  detectBrowserExecutable,
  normalizeBlockedNumbers,
  isPhoneBlocked
};
