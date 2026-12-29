const path = require("path");
const express = require("express");
const QRCode = require("qrcode");
const { PORT, DATA_DIR, getSettings, updateSettings, normalizeBlockedNumbers, isPhoneBlocked } = require("./config");
const cloudStore = require("./cloudStore");
const {
  normalizePhone,
  listCustomers,
  upsertCustomer,
  recordVisit,
  listOffers,
  createOffer,
  updateOffer,
  deleteOffer,
  listLogs,
  addLog
} = require("./store");
const { getMenuSummary } = require("./menuLoader");
const { generateHumanReply } = require("./aiResponder");
const whatsapp = require("./whatsappClient");
const botManager = require("./botManager");
const { setupAuthRoutes, refreshAuthCookie } = require("./authMiddleware");
const {
  processDueReviews,
  broadcastOfferToAll,
  runMonthEndReminders,
  startSchedulers
} = require("./scheduler");

const app = express();
app.use(express.json({ limit: "25mb" }));
const publicDir = path.join(__dirname, "..", "public");
setupAuthRoutes(app, publicDir, { allowPublicCheckin: false });
app.use(
  express.static(publicDir, {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    }
  })
);

app.get("/checkin", (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "checkin.html"));
});

app.get(["/bots", "/create-bot"], (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "bots.html"));
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, whatsapp: whatsapp.getStatus().status, uptimeSec: Math.round(process.uptime()) });
});

app.get("/api/status", (_req, res) => {
  const settings = getSettings();
  const customers = listCustomers();
  const offers = listOffers();
  const menu = getMenuSummary();
  const wa = whatsapp.getStatus();

  res.json({
    whatsapp: wa,
    stats: {
      totalCustomers: customers.length,
      activeCustomers: customers.filter((c) => !c.optedOut).length,
      pendingReviews: customers.filter((c) => c.reviewDueAt && !c.reviewSentAt).length,
      reviewsSent: customers.filter((c) => Boolean(c.reviewSentAt)).length,
      totalOffers: offers.length,
      totalDishes: menu.totalDishes
    },
    aiConfigured: Boolean(
      (settings.aiProvider === "gemini" && settings.geminiApiKey) ||
        (settings.aiProvider === "groq" && settings.groqApiKey)
    ),
    aiProvider: settings.aiProvider,
    autoReplyEnabled: settings.autoReplyEnabled !== false,
    cloudPersistenceEnabled: cloudStore.isCloudEnabled()
  });
});

app.get("/api/customers", (_req, res) => {
  res.json({ customers: listCustomers() });
});

/**
 * Log a customer restaurant visit (from Check-in QR page, staff dashboard, or POS/Google Sheet webhook).
 * Automatically captures customer & schedules Google Review notification.
 */
app.post("/api/visits", (req, res) => {
  try {
    const { phone, name, source, delayMinutes, sendReviewNow } = req.body || {};
    const waitMins = sendReviewNow ? 0 : typeof delayMinutes === "number" ? delayMinutes : undefined;
    const customer = recordVisit({
      phone,
      name,
      source: source || "checkin",
      delayMinutes: waitMins
    });
    addLog("visit", `Visit logged for ${customer.name} (${customer.phone}) via ${customer.source}`);

    const settings = getSettings();
    if (!sendReviewNow && settings.welcomeOnVisit !== false && whatsapp.getStatus().status === "ready") {
      const guest = customer.name && customer.name !== "Guest" ? `, ${customer.name}` : "";
      whatsapp.enqueueMessage({
        phone: customer.phone,
        text: `Welcome to *${settings.restaurantName}*${guest}! 🍽️😊 We're delighted to have you with us today. Feel free to reply here anytime for our menu, specials, or table bookings!`,
        reason: "Welcome Message"
      });
    }

    if (sendReviewNow) {
      processDueReviews();
    }

    res.json({ ok: true, customer });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

/**
 * Bulk import customers (e.g. from CSV/Google Sheet export).
 */
app.post("/api/customers/import", (req, res) => {
  try {
    const rows = Array.isArray(req.body?.customers) ? req.body.customers : [];
    let imported = 0;
    for (const row of rows) {
      if (!row?.phone) continue;
      upsertCustomer({ phone: row.phone, name: row.name || "Guest", source: "import" });
      imported += 1;
    }
    addLog("import", `Imported ${imported} customer(s)`);
    res.json({ ok: true, imported });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get("/api/offers", (_req, res) => {
  res.json({ offers: listOffers() });
});

app.post("/api/offers", (req, res) => {
  try {
    const { title, message, validUntil, images, sendNow } = req.body || {};
    if (!title || !message) {
      return res.status(400).json({ ok: false, error: "Title and message are required." });
    }
    const offer = createOffer({ title, message, validUntil, images });
    addLog("offer", `Created offer "${offer.title}" (${offer.images?.length || 0} photo(s))`);

    let broadcast = null;
    if (sendNow) {
      broadcast = broadcastOfferToAll(offer.id);
    }

    res.json({ ok: true, offer, broadcast });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/offers/:id/broadcast", (req, res) => {
  try {
    const result = broadcastOfferToAll(req.params.id);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.patch("/api/offers/:id", (req, res) => {
  const updated = updateOffer(req.params.id, req.body || {});
  if (!updated) return res.status(404).json({ ok: false, error: "Offer not found" });
  res.json({ ok: true, offer: updated });
});

app.delete("/api/offers/:id", (req, res) => {
  const removed = deleteOffer(req.params.id);
  if (!removed) return res.status(404).json({ ok: false, error: "Offer not found" });
  addLog("offer", `Deleted offer ${req.params.id}`);
  res.json({ ok: true });
});

app.get("/api/reminders/month-end/preview", (_req, res) => {
  res.json({ ok: true, ...runMonthEndReminders({ dryRun: true }) });
});

app.post("/api/reminders/month-end/send", (_req, res) => {
  try {
    const result = runMonthEndReminders({ dryRun: false });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/reviews/process", (_req, res) => {
  const queued = processDueReviews();
  res.json({ ok: true, queued });
});

function parseOutreachNumbers(rawInput) {
  const chunks = Array.isArray(rawInput) ? rawInput : String(rawInput || "").split(/[\n,;|\t]+/);
  const tokens = [];
  for (const chunk of chunks) {
    const trimmed = String(chunk || "").trim();
    if (!trimmed) continue;
    const digitsOnly = trimmed.replace(/\D/g, "");
    if (digitsOnly.length <= 15) {
      tokens.push(trimmed);
    } else {
      for (const sub of trimmed.split(/\s+/)) {
        if (sub.trim()) tokens.push(sub.trim());
      }
    }
  }

  const settings = getSettings();
  const valid = [];
  const seen = new Set();
  let invalidCount = 0;
  let duplicateCount = 0;
  let skippedBlocked = 0;

  for (const tok of tokens) {
    const phone = normalizePhone(tok);
    if (!phone || phone.length < 10 || phone.length > 15) {
      if (tok.replace(/\D/g, "").length > 0) invalidCount += 1;
      continue;
    }
    if (seen.has(phone)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(phone);
    if (isPhoneBlocked(phone, settings)) {
      skippedBlocked += 1;
      continue;
    }
    valid.push(phone);
  }
  return { valid, invalidCount, duplicateCount, skippedBlocked };
}

function sendOutreachViaSubBot(botId, phones, text) {
  const rt = botManager.getRuntime(botId);
  if (!rt || rt.status !== "ready" || !rt.client) {
    throw new Error("Selected bot is not connected to WhatsApp yet.");
  }
  const { minSendDelayMs, maxSendDelayMs } = getSettings();
  const span = Math.max(0, maxSendDelayMs - minSendDelayMs);
  (async () => {
    for (let i = 0; i < phones.length; i += 1) {
      const phone = phones[i];
      if (!rt.client || rt.status !== "ready") break;
      try {
        const jid = `${phone}@s.whatsapp.net`;
        rt.recentOutgoingTexts.add(text);
        setTimeout(() => rt.recentOutgoingTexts.delete(text), 15000);
        await rt.client.sendMessage(jid, { text });
        addLog("outreach", `[Bot ${botId}] Sent client outreach to ${phone}`);
      } catch (err) {
        addLog("error", `[Bot ${botId}] Failed outreach to ${phone}`, { error: err.message });
      }
      if (i + 1 < phones.length) {
        const delay = minSendDelayMs + Math.floor(Math.random() * (span + 1));
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  })().catch(() => {});
  return phones.length;
}

app.post("/api/outreach/send", (req, res) => {
  try {
    const { numbersText, numbers, message, botId = "main" } = req.body || {};
    const text = String(message || "").trim();
    if (!text) {
      return res.status(400).json({ ok: false, error: "Please write a message to send to clients." });
    }

    const parsed = parseOutreachNumbers(Array.isArray(numbers) ? numbers : numbersText);
    if (parsed.valid.length === 0) {
      return res.status(400).json({
        ok: false,
        error: "Please enter at least 1 valid 10-digit mobile number."
      });
    }
    if (parsed.valid.length > 250) {
      return res.status(400).json({
        ok: false,
        error: "Maximum 250 numbers allowed in one batch."
      });
    }

    let queued = 0;
    if (botId && botId !== "main") {
      queued = sendOutreachViaSubBot(botId, parsed.valid, text);
    } else {
      if (whatsapp.getStatus().status !== "ready") {
        return res.status(400).json({
          ok: false,
          error: "WhatsApp is not connected yet. Scan QR or link with pairing code first."
        });
      }
      for (const phone of parsed.valid) {
        const ok = whatsapp.enqueueMessage({
          phone,
          text,
          reason: "Client Outreach"
        });
        if (ok) queued += 1;
      }
    }

    addLog(
      "outreach",
      `Queued client outreach message to ${queued} number(s) (skipped blocked: ${parsed.skippedBlocked}, duplicates: ${parsed.duplicateCount})`
    );
    res.json({
      ok: true,
      queued,
      totalValid: parsed.valid.length,
      skippedBlocked: parsed.skippedBlocked,
      invalidCount: parsed.invalidCount,
      duplicateCount: parsed.duplicateCount
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/chat/test", async (req, res) => {
  try {
    const { message, name } = req.body || {};
    if (!message) {
      return res.status(400).json({ ok: false, error: "Message is required." });
    }
    const result = await generateHumanReply({
      phone: null,
      customerName: name || "Rahul",
      userMessage: message
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/chats/unread", async (req, res) => {
  try {
    const onlyUnread = req.query.onlyUnread === "true";
    const unread = await whatsapp.getRecentUnreadChats(180, onlyUnread);
    res.json({ ok: true, unread });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/chats/unread/reply", async (req, res) => {
  try {
    const onlyUnread = req.body?.onlyUnread !== false;
    const replied = await whatsapp.replyUnreadChats(180, onlyUnread);
    res.json({ ok: true, count: replied.length, replied });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/chats/:phone/reply", async (req, res) => {
  try {
    const result = await whatsapp.replyLastUserMessage(req.params.phone);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get("/api/settings", (_req, res) => {
  const settings = getSettings();
  res.json({
    settings: {
      ...settings,
      geminiApiKey: settings.geminiApiKey ? "***configured***" : "",
      groqApiKey: settings.groqApiKey ? "***configured***" : "",
      dashboardPassword: "***configured***"
    }
  });
});

app.post("/api/settings", (req, res) => {
  const body = { ...(req.body || {}) };
  if (body.geminiApiKey === "***configured***") delete body.geminiApiKey;
  if (body.groqApiKey === "***configured***") delete body.groqApiKey;
  if (body.blockedNumbers !== undefined) {
    const cc = body.defaultCountryCode || getSettings().defaultCountryCode || "91";
    try {
      body.blockedNumbers = normalizeBlockedNumbers(body.blockedNumbers, cc, { strict: true });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  }
  const newPass = typeof body.dashboardPassword === "string" ? body.dashboardPassword.trim() : "";
  if (!newPass || newPass === "***configured***") {
    delete body.dashboardPassword;
  } else {
    body.dashboardPassword = newPass;
  }
  const updated = updateSettings(body);
  if (body.dashboardPassword) {
    refreshAuthCookie(req, res);
  }
  addLog("settings", "Automation settings updated");
  res.json({
    ok: true,
    settings: {
      ...updated,
      geminiApiKey: updated.geminiApiKey ? "***configured***" : "",
      groqApiKey: updated.groqApiKey ? "***configured***" : "",
      dashboardPassword: "***configured***"
    }
  });
});

app.get("/api/checkin-qr", async (req, res) => {
  const host = req.headers.host || `localhost:${PORT}`;
  const checkinUrl = `http://${host}/checkin`;
  const qrDataUrl = await QRCode.toDataURL(checkinUrl);
  res.json({ ok: true, checkinUrl, qrDataUrl });
});

app.post("/api/whatsapp/pairing-code", async (req, res) => {
  try {
    const code = await whatsapp.requestPairingCode(req.body?.phone);
    res.json({ ok: true, code });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/whatsapp/restart", async (req, res) => {
  try {
    const { headless = true, clearSession = false } = req.body || {};
    await whatsapp.restart({ headless: Boolean(headless), clearSession: Boolean(clearSession) });
    res.json({ ok: true, whatsapp: whatsapp.getStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/logs", (_req, res) => {
  res.json({ logs: listLogs(40) });
});

app.get("/api/bots", (_req, res) => {
  res.json({
    ok: true,
    cloudPersistenceEnabled: cloudStore.isCloudEnabled(),
    bots: botManager.listBotsWithStatus()
  });
});

app.post("/api/bots", (req, res) => {
  try {
    const bot = botManager.createBot(req.body || {});
    res.json({ ok: true, bot });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.patch("/api/bots/:id", (req, res) => {
  const b = req.body || {};
  const patch = {};
  if (typeof b.ownerName === "string" && b.ownerName.trim()) patch.ownerName = b.ownerName.trim();
  if (typeof b.businessType === "string") patch.businessType = b.businessType.trim() || "Personal / Business";
  if (typeof b.purpose === "string") patch.purpose = b.purpose.trim();
  if (typeof b.customerBehavior === "string") patch.customerBehavior = b.customerBehavior.trim().slice(0, 4000);
  if (typeof b.languagePreference === "string") patch.languagePreference = b.languagePreference || "auto";
  if (typeof b.googleLink === "string") patch.googleLink = b.googleLink.trim().slice(0, 500);
  if (typeof b.reviewLink === "string") patch.reviewLink = b.reviewLink.trim().slice(0, 500);
  if (typeof b.menuFileName === "string") patch.menuFileName = b.menuFileName.trim().slice(0, 160);
  if (typeof b.menuContent === "string") patch.menuContent = b.menuContent.trim().slice(0, 250000);

  const bot = botManager.updateBotConfig(req.params.id, patch);
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  addLog("multibot", `Updated details/menu/links for "${bot.ownerName}" (${bot.id})`);
  res.json({ ok: true, bot });
});

app.post("/api/bots/:id/toggle", (req, res) => {
  const bot = botManager.updateBotConfig(req.params.id, {
    autoReplyEnabled: Boolean(req.body?.autoReplyEnabled)
  });
  if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
  res.json({ ok: true, bot });
});

app.post("/api/bots/:id/pairing-code", async (req, res) => {
  try {
    const code = await botManager.requestPairingCode(req.params.id, req.body?.phone);
    res.json({ ok: true, code });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/bots/:id/restart", async (req, res) => {
  try {
    const { headless = true, clearSession = false } = req.body || {};
    await botManager.restartBot(req.params.id, {
      headless: Boolean(headless),
      clearSession: Boolean(clearSession)
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/bots/:id/stop", async (req, res) => {
  try {
    await botManager.stopBot(req.params.id, { clearSession: false });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/bots/:id/test", async (req, res) => {
  try {
    const bot = botManager.getBotConfig(req.params.id);
    if (!bot) return res.status(404).json({ ok: false, error: "Bot not found" });
    const result = await generateHumanReply({
      phone: null,
      customerName: req.body?.senderName || "Friend",
      userMessage: req.body?.message || "Hi",
      customBot: bot,
      historyOverride: []
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/bots/:id", async (req, res) => {
  try {
    await botManager.deleteBot(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

function getIstMinutes() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(new Date());
  const hh = Number(parts.find((p) => p.type === "hour")?.value || 0);
  const mm = Number(parts.find((p) => p.type === "minute")?.value || 0);
  return hh * 60 + mm;
}

function startKeepAliveLoop() {
  if (!process.env.RENDER && !process.env.RENDER_EXTERNAL_URL) return;
  const selfUrl = process.env.RENDER_EXTERNAL_URL || "https://whatsapp-personal-multibot.onrender.com";
  const peerUrl = "https://chatkara-whatsapp-automation.onrender.com";
  const tick = () => {
    const mins = getIstMinutes();
    if (mins >= 7 * 60 && mins <= 19 * 60 + 30) {
      fetch(`${selfUrl.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(15000) }).catch(() => {});
    }
    if (mins >= 11 * 60 + 30 && mins <= 23 * 60) {
      fetch(`${peerUrl}/health`, { signal: AbortSignal.timeout(15000) }).catch(() => {});
    }
  };
  const timer = setInterval(tick, 4 * 60 * 1000);
  if (typeof timer.unref === "function") timer.unref();
}

async function startServer({ skipWhatsApp = false } = {}) {
  await cloudStore.restoreAppData(DATA_DIR);
  startSchedulers();
  startKeepAliveLoop();
  if (!skipWhatsApp) {
    whatsapp.start();
    await botManager.startPreviouslyAuthenticatedBots();
  }
  return app.listen(PORT, () => {
    console.log(`\n🍽️  CHATKARA WhatsApp Automation running at http://localhost:${PORT}`);
    console.log(`📲 Customer QR Check-in page: http://localhost:${PORT}/checkin\n`);
  });
}

if (require.main === module) {
  process.on("unhandledRejection", (err) => {
    console.error("[Unhandled Rejection]", err?.message || err);
  });
  startServer({ skipWhatsApp: process.env.SKIP_WHATSAPP === "true" });
}

module.exports = { app, startServer };
