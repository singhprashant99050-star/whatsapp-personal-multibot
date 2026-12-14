const fs = require("fs");
const path = require("path");
const pino = require("pino");
const QRCode = require("qrcode");
const { DATA_DIR } = require("./config");
const { normalizePhone, addLog } = require("./store");
const { generateHumanReply } = require("./aiResponder");

const BOTS_FILE = path.join(DATA_DIR, "bots.json");
const BOT_CONVERSATIONS_FILE = path.join(DATA_DIR, "bot-conversations.json");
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
        repliedMessageIds: new Set()
      });
    }
    return this.runtimes.get(id);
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

  createBot({ ownerName, businessType, purpose, languagePreference = "auto" }) {
    const cleanName = String(ownerName || "").trim();
    if (!cleanName) throw new Error("नाम डालना ज़रूरी है।");

    const bots = this.loadBots();
    const bot = {
      id: makeBotId(cleanName),
      ownerName: cleanName,
      businessType: String(businessType || "Personal / Business").trim(),
      purpose: String(purpose || "").trim(),
      languagePreference: languagePreference || "auto",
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
    const {
      default: makeWASocket,
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestBaileysVersion,
      Browsers
    } = await loadBaileys();

    const authDir = path.join(AUTH_DATA_PATH, `baileys-${id}`);
    fs.mkdirSync(authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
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
          rt.lastError = "WhatsApp logged out — Logout / नया QR दबाएं";
          removeDirSafe(authDir);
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
            remoteJid.endsWith("@broadcast")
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

          const rawPhone = String(msg.key?.remoteJidAlt || remoteJid).replace(/@.*/, "");
          const phone = normalizePhone(rawPhone) || rawPhone;
          const senderName = msg.pushName || "Friend";

          const history = this.getBotHistory(id, phone, 8);
          this.appendBotHistory(id, phone, "user", body);

          await sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});

          const { reply, engine } = await generateHumanReply({
            phone,
            customerName: senderName,
            userMessage: body,
            customBot: latestBot,
            historyOverride: history
          });

          await wait(700 + Math.floor(Math.random() * 800));
          await sock.sendMessage(remoteJid, { text: reply });
          await sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});

          this.appendBotHistory(id, phone, "assistant", reply);
          addLog("multibot", `[${latestBot.ownerName}] Replied to ${senderName} via ${engine}`);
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
    }
  }

  async restartBot(id, { clearSession = false } = {}) {
    await this.stopBot(id, { clearSession });
    return this.startBot(id);
  }

  async requestPairingCode(id, rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone || phone.length < 10) throw new Error("सही 10 अंकों का नंबर डालें।");

    const rt = this.getRuntime(id);
    if (!rt.client) {
      throw new Error("बॉट अभी कनेक्ट हो रहा है—3 सेकंड बाद फिर प्रयास करें।");
    }
    if (rt.client.authState?.creds?.registered) {
      throw new Error("यह बॉट पहले से WhatsApp से जुड़ा है।");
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

  startPreviouslyAuthenticatedBots() {
    for (const bot of this.loadBots()) {
      const credsFile = path.join(AUTH_DATA_PATH, `baileys-${bot.id}`, "creds.json");
      if (fs.existsSync(credsFile)) {
        this.startBot(bot.id);
      }
    }
  }
}

module.exports = new MultiBotManager();
