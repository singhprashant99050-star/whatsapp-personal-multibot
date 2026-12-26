const fs = require("fs");
const path = require("path");
const pino = require("pino");
const QRCode = require("qrcode");
const { DATA_DIR, getSettings, isPhoneBlocked } = require("./config");
const { normalizePhone, addLog } = require("./store");
const { generateHumanReply } = require("./aiResponder");
const cloudStore = require("./cloudStore");
const {
  indexContactRecord,
  resolveLidPhone,
  runWithTypingPresence,
  clearTypingPresence
} = require("./typingHelper");

const BOTS_FILE = path.join(DATA_DIR, "bots.json");
const BOT_CONVERSATIONS_FILE = path.join(DATA_DIR, "bot-conversations.json");
const BOT_CONTACTS_FILE = path.join(DATA_DIR, "bot-contacts.json");
const AUTH_DATA_PATH = path.join(__dirname, "..", ".wwebjs_auth");

let baileysPromise = null;
function loadBaileys() {
  if (!baileysPromise) {
    baileysPromise = import("@whiskeysockets/baileys");
  }
  return baileysPromise;
}

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
  cloudStore.saveDataJson(path.basename(filePath), data);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeBotId(ownerName) {
  const slug =
    String(ownerName || "user")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 18) || "user";
  return `${slug}-${Date.now().toString(36)}`;
}

function extractMessageText(message) {
  if (!message || typeof message !== "object") return "";
  return String(
    message.conversation ||
      message.extendedTextMessage?.text ||
      message.imageMessage?.caption ||
      message.videoMessage?.caption ||
      message.ephemeralMessage?.message?.conversation ||
      message.ephemeralMessage?.message?.extendedTextMessage?.text ||
      ""
  ).trim();
}

function removeDirSafe(dirPath) {
  if (!fs.existsSync(dirPath)) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    const msg = String(err?.message || err);
    if (!msg.includes("EBUSY") && !msg.includes("EPERM")) throw err;
  }
}

/**
 * Manages isolated multi-user WhatsApp bots using lightweight Baileys WebSockets
 * (zero Chromium overhead, safe for low-RAM cloud tiers).
 */
class MultiBotManager {
  constructor() {
    this.runtimes = new Map();
  }

  loadBots() {
    return readJson(BOTS_FILE, []);
  }

  saveBots(bots) {
    writeJson(BOTS_FILE, bots);
  }

  getBotConfig(id) {
    return this.loadBots().find((b) => b.id === id) || null;
  }

  getBotHistory(botId, phone, limit = 10) {
    const all = readJson(BOT_CONVERSATIONS_FILE, {});
    return (all[`${botId}:${phone}`] || []).slice(-limit);
  }

  appendBotHistory(botId, phone, role, text) {
    const all = readJson(BOT_CONVERSATIONS_FILE, {});
    const key = `${botId}:${phone}`;
    const list = all[key] || [];
    list.push({ role, text: String(text || "").slice(0, 1200), at: new Date().toISOString() });
    all[key] = list.slice(-16);
    writeJson(BOT_CONVERSATIONS_FILE, all);
  }

  getRuntime(id) {
    if (!this.runtimes.has(id)) {
      this.runtimes.set(id, {
        client: null,
        connecting: false,
        stopping: false,
        reconnectTimer: null,
        retryCount: 0,
        status: "stopped",
        qrDataUrl: null,
        qrUpdatedAt: null,
        pairingCode: null,
        connectedPhone: null,
        lastError: null,
        repliedMessageIds: new Set(),
        savedContacts: new Map(),
        inFlightPhones: new Set(),
        recentHandledKeys: new Map(),
        recentOutgoingTexts: new Set()
      });
    }
    return this.runtimes.get(id);
  }

  loadBotContacts(id, rt) {
    const all = readJson(BOT_CONTACTS_FILE, {});
    const saved = all[id] || {};
    for (const [k, v] of Object.entries(saved)) {
      if (k && typeof v === "string" && v.trim()) {
        rt.savedContacts.set(k, v.trim());
      }
    }
  }

  schedulePersistBotContacts(id, rt) {
    if (rt.contactsPersistTimer) return;
    rt.contactsPersistTimer = setTimeout(() => {
      rt.contactsPersistTimer = null;
      try {
        const all = readJson(BOT_CONTACTS_FILE, {});
        all[id] = Object.fromEntries(rt.savedContacts.entries());
        writeJson(BOT_CONTACTS_FILE, all);
      } catch {
        // ignore write errors
      }
    }, 800);
    if (typeof rt.contactsPersistTimer.unref === "function") {
      rt.contactsPersistTimer.unref();
    }
  }

  recordBotContacts(rt, list = [], botId = null) {
    if (!rt?.savedContacts) return;
    let changed = false;
    for (const c of list || []) {
      if (indexContactRecord(rt.savedContacts, c)) {
        changed = true;
      }
    }
    if (changed && botId) {
      this.schedulePersistBotContacts(botId, rt);
    }
  }

  resolveBotContactName(rt, msg, phone, remoteJid, lidPhone = "") {
    const rawJidDigits = String(remoteJid || "").replace(/@.*/, "");
    const altDigits = String(msg?.key?.remoteJidAlt || "").replace(/@.*/, "");
    const lidDigits = String(lidPhone || "").replace(/@.*/, "");
    const normPhone = normalizePhone(phone);
    const candidates = [
      remoteJid,
      msg?.key?.remoteJidAlt,
      lidPhone,
      rawJidDigits,
      altDigits,
      lidDigits,
      phone,
      normPhone,
      normPhone.length >= 10 ? normPhone.slice(-10) : ""
    ].filter(Boolean);
    for (const key of candidates) {
      const hit = rt?.savedContacts?.get(String(key));
      if (hit) return hit;
    }
    return msg?.pushName || "Friend";
  }

  listBotsWithStatus() {
    return this.loadBots().map((bot) => {
      const rt = this.getRuntime(bot.id);
      return {
        ...bot,
        runtime: {
          status: rt.status,
          qrDataUrl: rt.qrDataUrl,
          qrUpdatedAt: rt.qrUpdatedAt,
          pairingCode: rt.pairingCode,
          connectedPhone: rt.connectedPhone,
          lastError: rt.lastError
        }
      };
    });
  }

  createBot({
    ownerName,
    businessType,
    purpose,
    customerBehavior = "",
    languagePreference = "auto",
    googleLink = "",
    reviewLink = "",
    menuFileName = "",
    menuContent = ""
  }) {
    const cleanName = String(ownerName || "").trim();
    if (!cleanName) throw new Error("Owner name is required.");

    const bots = this.loadBots();
    const bot = {
      id: makeBotId(cleanName),
      ownerName: cleanName,
      businessType: String(businessType || "Personal / Business").trim(),
      purpose: String(purpose || "").trim(),
      customerBehavior: String(customerBehavior || "").trim().slice(0, 4000),
      languagePreference: languagePreference || "auto",
      googleLink: String(googleLink || "").trim().slice(0, 500),
      reviewLink: String(reviewLink || "").trim().slice(0, 500),
      menuFileName: String(menuFileName || "").trim().slice(0, 160),
      menuContent: String(menuContent || "").trim().slice(0, 250000),
      autoReplyEnabled: true,
      createdAt: new Date().toISOString()
    };
    bots.unshift(bot);
    this.saveBots(bots);
    addLog("multibot", `Created new bot "${bot.ownerName}" (${bot.id})`);
    this.startBot(bot.id);
    return this.listBotsWithStatus().find((b) => b.id === bot.id);
  }

  updateBotConfig(id, patch) {
    const bots = this.loadBots();
    const idx = bots.findIndex((b) => b.id === id);
    if (idx === -1) return null;
    bots[idx] = { ...bots[idx], ...patch };
    this.saveBots(bots);
    return bots[idx];
  }

  startBot(id) {
    const bot = this.getBotConfig(id);
    if (!bot) throw new Error("Bot not found");

    const rt = this.getRuntime(id);
    if (rt.client || rt.connecting) return rt;

    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }

    rt.connecting = true;
    rt.stopping = false;
    rt.status = "initializing";
    rt.lastError = null;
    rt.qrDataUrl = null;
    rt.pairingCode = null;

    this._initSocket(id, rt).catch((err) => {
      rt.connecting = false;
      if (rt.stopping) return;
      rt.status = "error";
      rt.lastError = String(err?.message || err);
      rt.client = null;
      addLog("error", `Bot ${id} init failed`, { error: rt.lastError });
    });

    return rt;
  }

  async _initSocket(id, rt) {
    const baileys = await loadBaileys();
    const {
      default: makeWASocket,
      DisconnectReason,
      fetchLatestBaileysVersion,
      Browsers
    } = baileys;

    this.loadBotContacts(id, rt);
    const authDir = path.join(AUTH_DATA_PATH, `baileys-${id}`);
    const { state, saveCreds } = await cloudStore.useCloudOrFileAuthState(
      authDir,
      `bot-${id}`,
      baileys
    );
    const { version } = await fetchLatestBaileysVersion().catch(() => ({
      version: [2, 3000, 1027934701]
    }));

    if (rt.stopping) {
      rt.connecting = false;
      return;
    }

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: Browsers.macOS("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    if (rt.stopping) {
      rt.connecting = false;
      try {
        sock.end(undefined);
      } catch {
        // ignore
      }
      return;
    }

    rt.client = sock;
    rt.connecting = false;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("messaging-history.set", ({ contacts }) => {
      if (Array.isArray(contacts) && contacts.length) {
        this.recordBotContacts(rt, contacts, id);
      }
    });
    sock.ev.on("contacts.upsert", (contacts) => this.recordBotContacts(rt, contacts, id));
    sock.ev.on("contacts.update", (updates) => this.recordBotContacts(rt, updates, id));

    sock.ev.on("connection.update", async (update) => {
      if (rt.client !== sock || rt.stopping) return;

      if (update.qr) {
        rt.status = "qr";
        rt.qrUpdatedAt = new Date().toISOString();
        rt.lastError = null;
        rt.retryCount = 0;
        try {
          rt.qrDataUrl = await QRCode.toDataURL(update.qr, {
            width: 300,
            margin: 4,
            errorCorrectionLevel: "M",
            color: { dark: "#000000", light: "#ffffff" }
          });
        } catch {
          rt.qrDataUrl = null;
        }
      }

      if (update.connection === "open") {
        rt.status = "ready";
        rt.qrDataUrl = null;
        rt.pairingCode = null;
        rt.lastError = null;
        rt.retryCount = 0;
        rt.connectedPhone = String(sock.user?.id || "").split(":")[0].split("@")[0] || "Connected";
        const cfg = this.getBotConfig(id);
        addLog("multibot", `Bot "${cfg?.ownerName || id}" connected (${rt.connectedPhone})`);
      }

      if (update.connection === "close") {
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        const errMsg = update.lastDisconnect?.error?.message || "Connection closed";
        rt.client = null;

        if (statusCode === DisconnectReason.loggedOut) {
          rt.status = "stopped";
          rt.connectedPhone = null;
          rt.qrDataUrl = null;
          rt.pairingCode = null;
          rt.lastError = "WhatsApp logged out — click Logout / New QR";
          removeDirSafe(authDir);
          await cloudStore.clearCloudAuth(`bot-${id}`);
          return;
        }

        if ((rt.retryCount || 0) < 8) {
          rt.retryCount = (rt.retryCount || 0) + 1;
          rt.status = "initializing";
          rt.reconnectTimer = setTimeout(() => {
            rt.reconnectTimer = null;
            if (!rt.stopping && this.getBotConfig(id)) {
              this.startBot(id);
            }
          }, 1500);
        } else {
          rt.status = "error";
          rt.lastError = errMsg;
        }
      }
    });

    sock.ev.on("messages.upsert", async (upsert) => {
      if (rt.client !== sock || rt.stopping || upsert?.type !== "notify") return;

      for (const msg of upsert.messages || []) {
        try {
          const remoteJid = msg.key?.remoteJid;
          if (
            !msg.message ||
            msg.key?.fromMe ||
            !remoteJid ||
            remoteJid === "status@broadcast" ||
            remoteJid.endsWith("@g.us") ||
            remoteJid.endsWith("@broadcast") ||
            remoteJid.endsWith("@newsletter")
          ) {
            continue;
          }

          const latestBot = this.getBotConfig(id);
          if (!latestBot || !latestBot.autoReplyEnabled) continue;

          const body = extractMessageText(msg.message);
          if (!body) continue;

          const msgId = msg.key?.id;
          if (msgId && rt.repliedMessageIds.has(msgId)) continue;
          if (msgId) {
            rt.repliedMessageIds.add(msgId);
            if (rt.repliedMessageIds.size > 500) {
              const first = rt.repliedMessageIds.values().next().value;
              rt.repliedMessageIds.delete(first);
            }
          }

          const lidPhone = remoteJid.endsWith("@lid")
            ? await resolveLidPhone(sock, remoteJid)
            : "";
          const rawPhone = String(msg.key?.remoteJidAlt || lidPhone || remoteJid).replace(/@.*/, "");
          const phone = normalizePhone(rawPhone) || rawPhone;
          const globalSettings = getSettings();
          if (
            isPhoneBlocked(phone, globalSettings) ||
            isPhoneBlocked(rawPhone, globalSettings) ||
            isPhoneBlocked(lidPhone, globalSettings)
          ) {
            continue;
          }

          const dedupeKey = `${phone}::${body.toLowerCase()}`;
          const prevAt = rt.recentHandledKeys.get(dedupeKey) || 0;
          if (Date.now() - prevAt < 6000) continue;
          if (rt.recentOutgoingTexts.has(body)) continue;
          if (rt.inFlightPhones.has(phone)) continue;

          rt.recentHandledKeys.set(dedupeKey, Date.now());
          rt.inFlightPhones.add(phone);
          try {
            const senderName = this.resolveBotContactName(rt, msg, phone, remoteJid, lidPhone);

            const history = this.getBotHistory(id, phone, 8);
            this.appendBotHistory(id, phone, "user", body);

            const typingJids = [remoteJid, msg.key?.remoteJidAlt].filter(Boolean);
            const { reply, engine } = await runWithTypingPresence(
              sock,
              msg.key,
              typingJids,
              () =>
                generateHumanReply({
                  phone,
                  customerName: senderName,
                  userMessage: body,
                  customBot: latestBot,
                  historyOverride: history
                }),
              { minTypingMs: 450 }
            );

            rt.recentOutgoingTexts.add(reply);
            setTimeout(() => rt.recentOutgoingTexts.delete(reply), 15000);

            await sock.sendMessage(remoteJid, { text: reply });
            clearTypingPresence(sock, typingJids);

            this.appendBotHistory(id, phone, "assistant", reply);
            addLog("multibot", `[${latestBot.ownerName}] Replied to ${senderName} via ${engine}`);
          } finally {
            rt.inFlightPhones.delete(phone);
          }
        } catch (err) {
          console.error(`[Bot ${id} message error]`, err.message);
        }
      }
    });
  }

  async stopBot(id, { clearSession = false } = {}) {
    const rt = this.getRuntime(id);
    rt.stopping = true;
    rt.connecting = false;

    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }

    const oldSock = rt.client;
    rt.client = null;
    if (oldSock) {
      try {
        if (clearSession) {
          await Promise.race([oldSock.logout(), wait(2500)]).catch(() => {});
        }
      } catch {
        // ignore
      }
      try {
        oldSock.end(undefined);
      } catch {
        // ignore
      }
    }

    rt.status = "stopped";
    rt.qrDataUrl = null;
    rt.pairingCode = null;
    rt.connectedPhone = null;
    rt.lastError = null;
    rt.retryCount = 0;

    if (clearSession) {
      removeDirSafe(path.join(AUTH_DATA_PATH, `baileys-${id}`));
      removeDirSafe(path.join(AUTH_DATA_PATH, `session-${id}`));
      await cloudStore.clearCloudAuth(`bot-${id}`);
    }
  }

  async restartBot(id, { clearSession = false } = {}) {
    await this.stopBot(id, { clearSession });
    return this.startBot(id);
  }

  async requestPairingCode(id, rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone || phone.length < 10) throw new Error("Please enter a valid 10-digit number.");

    const rt = this.getRuntime(id);
    if (!rt.client) {
      throw new Error("Bot is connecting — please try again in 3 seconds.");
    }
    if (rt.client.authState?.creds?.registered) {
      throw new Error("This bot is already connected to WhatsApp.");
    }

    const code = await rt.client.requestPairingCode(phone);
    const formatted = code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
    rt.pairingCode = formatted;
    return formatted;
  }

  async deleteBot(id) {
    await this.stopBot(id, { clearSession: true });
    const bots = this.loadBots().filter((b) => b.id !== id);
    this.saveBots(bots);
    this.runtimes.delete(id);
    addLog("multibot", `Deleted bot ${id}`);
  }

  async startPreviouslyAuthenticatedBots() {
    for (const bot of this.loadBots()) {
      const credsFile = path.join(AUTH_DATA_PATH, `baileys-${bot.id}`, "creds.json");
      const hasLocal = fs.existsSync(credsFile);
      const hasCloud = !hasLocal && (await cloudStore.hasAuthSession(`bot-${bot.id}`));
      if (hasLocal || hasCloud) {
        this.startBot(bot.id);
      }
    }
  }
}

module.exports = new MultiBotManager();
