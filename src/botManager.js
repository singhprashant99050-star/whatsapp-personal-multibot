const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { Client, LocalAuth } = require("whatsapp-web.js");
const QRCode = require("qrcode");
const { DATA_DIR, detectBrowserExecutable } = require("./config");
const { normalizePhone, addLog } = require("./store");
const { generateHumanReply } = require("./aiResponder");

const BOTS_FILE = path.join(DATA_DIR, "bots.json");
const BOT_CONVERSATIONS_FILE = path.join(DATA_DIR, "bot-conversations.json");
const AUTH_DATA_PATH = path.join(__dirname, "..", ".wwebjs_auth");

class SafeBotLocalAuth extends LocalAuth {
  async logout() {
    try {
      await super.logout();
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.includes("EBUSY") || msg.includes("EPERM")) return;
      throw err;
    }
  }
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
  const slug = String(ownerName || "user")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 18) || "user";
  return `${slug}-${Date.now().toString(36)}`;
}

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
        status: "stopped",
        qrDataUrl: null,
        qrUpdatedAt: null,
        pairingCode: null,
        connectedPhone: null,
        lastError: null,
        headless: true,
        restarting: false,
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

  startBot(id, { headless = true } = {}) {
    const bot = this.getBotConfig(id);
    if (!bot) throw new Error("Bot not found");

    const rt = this.getRuntime(id);
    if (rt.client) return rt;

    rt.headless = Boolean(headless);
    rt.status = "initializing";
    rt.lastError = null;
    rt.qrDataUrl = null;
    rt.pairingCode = null;

    const client = new Client({
      authStrategy: new SafeBotLocalAuth({
        clientId: bot.id,
        dataPath: AUTH_DATA_PATH
      }),
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      puppeteer: {
        headless: rt.headless,
        executablePath: detectBrowserExecutable(),
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu"
        ]
      }
    });

    rt.client = client;

    client.on("qr", async (qr) => {
      if (rt.client !== client) return;
      rt.status = "qr";
      rt.qrUpdatedAt = new Date().toISOString();
      try {
        rt.qrDataUrl = await QRCode.toDataURL(qr, {
          width: 300,
          margin: 4,
          errorCorrectionLevel: "M",
          color: { dark: "#000000", light: "#ffffff" }
        });
      } catch {
        rt.qrDataUrl = null;
      }
    });

    client.on("code", (code) => {
      if (rt.client !== client) return;
      rt.pairingCode = code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
    });

    client.on("authenticated", () => {
      if (rt.client !== client) return;
      rt.status = "authenticated";
      rt.qrDataUrl = null;
      rt.pairingCode = null;
      rt.lastError = null;
    });

    client.on("ready", () => {
      if (rt.client !== client) return;
      rt.status = "ready";
      rt.qrDataUrl = null;
      rt.pairingCode = null;
      rt.lastError = null;
      rt.connectedPhone = client.info?.wid?.user || "Connected";
      addLog("multibot", `Bot "${bot.ownerName}" connected (${rt.connectedPhone})`);
    });

    client.on("auth_failure", (msg) => {
      if (rt.client !== client) return;
      rt.status = "error";
      rt.lastError = String(msg || "Auth failure");
    });

    client.on("disconnected", (reason) => {
      if (rt.client !== client) return;
      rt.status = "disconnected";
      rt.connectedPhone = null;
      rt.lastError = String(reason || "Disconnected");
    });

    client.on("message", async (msg) => {
      if (rt.client !== client) return;
      try {
        if (!msg.from || msg.from === "status@broadcast" || msg.from.endsWith("@g.us")) return;
        if (msg.fromMe) return;

        const latestBot = this.getBotConfig(id);
        if (!latestBot || !latestBot.autoReplyEnabled) return;

        const body = String(msg.body || "").trim();
        if (!body) return;

        const msgId = msg.id?._serialized;
        if (msgId && rt.repliedMessageIds.has(msgId)) return;
        if (msgId) rt.repliedMessageIds.add(msgId);

        const contact = await msg.getContact().catch(() => null);
        const phone = normalizePhone(contact?.number || msg.from.replace(/@.*/, ""));
        const senderName = contact?.pushname || contact?.name || "Friend";

        const history = this.getBotHistory(id, phone, 8);
        this.appendBotHistory(id, phone, "user", body);

        const chat = await msg.getChat().catch(() => null);
        if (chat) await chat.sendStateTyping().catch(() => {});

        const { reply, engine } = await generateHumanReply({
          phone,
          customerName: senderName,
          userMessage: body,
          customBot: latestBot,
          historyOverride: history
        });

        await wait(800 + Math.floor(Math.random() * 900));
        await client.sendMessage(msg.from, reply);
        this.appendBotHistory(id, phone, "assistant", reply);
        addLog("multibot", `[${latestBot.ownerName}] Replied to ${senderName} via ${engine}`);
      } catch (err) {
        console.error(`[Bot ${id} message error]`, err.message);
      }
    });

    client.initialize().catch((err) => {
      if (rt.client !== client) return;
      rt.status = "error";
      rt.lastError = String(err?.message || err);
      rt.client = null;
    });

    return rt;
  }

  async stopBot(id, { clearSession = false } = {}) {
    const rt = this.getRuntime(id);
    if (rt.restarting) return;
    rt.restarting = true;

    try {
      const oldClient = rt.client;
      rt.client = null;
      if (oldClient) {
        const browserPid = oldClient.pupBrowser?.process?.()?.pid;
        try {
          await Promise.race([oldClient.destroy(), wait(3000)]);
        } catch {
          // ignore
        }
        if (browserPid) {
          try {
            if (process.platform === "win32") {
              execFileSync("taskkill", ["/PID", String(browserPid), "/T", "/F"], {
                stdio: "ignore"
              });
            } else {
              process.kill(browserPid, "SIGKILL");
            }
          } catch {
            // ignore
          }
        }
      }

      if (process.platform === "win32") {
        try {
          execFileSync(
            "powershell.exe",
            [
              "-NoProfile",
              "-Command",
              `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*session-${id}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
            ],
            { stdio: "ignore", timeout: 6000 }
          );
        } catch {
          // ignore
        }
      }

      rt.status = "stopped";
      rt.qrDataUrl = null;
      rt.pairingCode = null;
      rt.connectedPhone = null;
      rt.lastError = null;

      await wait(1000);

      if (clearSession) {
        const sessionDir = path.join(AUTH_DATA_PATH, `session-${id}`);
        if (fs.existsSync(sessionDir)) {
          try {
            fs.rmSync(sessionDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
          } catch (err) {
            const msg = String(err?.message || err);
            if (msg.includes("EBUSY") || msg.includes("EPERM")) {
              setTimeout(() => {
                try {
                  fs.rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
                } catch {
                  // ignore best-effort cleanup
                }
              }, 2500);
            } else {
              throw err;
            }
          }
        }
      }
    } finally {
      rt.restarting = false;
    }
  }

  async restartBot(id, { headless = true, clearSession = false } = {}) {
    await this.stopBot(id, { clearSession });
    return this.startBot(id, { headless });
  }

  async requestPairingCode(id, rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone || phone.length < 10) throw new Error("सही 10 अंकों का नंबर डालें।");
    const rt = this.getRuntime(id);
    if (!rt.client || !rt.client.pupPage) {
      throw new Error("बॉट अभी लोड हो रहा है—10 सेकंड बाद फिर प्रयास करें।");
    }
    const code = await rt.client.requestPairingCode(phone, true);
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
      const sessionDir = path.join(AUTH_DATA_PATH, `session-${bot.id}`);
      if (fs.existsSync(sessionDir)) {
        this.startBot(bot.id);
      }
    }
  }
}

module.exports = new MultiBotManager();
