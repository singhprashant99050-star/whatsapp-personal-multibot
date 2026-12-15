const { getSettings } = require("./config");
const { getActiveOffer, getConversation } = require("./store");
const { searchMenu, getMenuSummary } = require("./menuLoader");

function cleanShortReply(raw) {
  const text = String(raw || "").replace(/\r/g, "").trim();
  if (!text) return "";

  // Deduplicate repeated lines or repeated sentences (prevents repeating same point 2-3 times)
  const parts = text
    .split(/\n+|(?<=[.!?।])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const unique = [];
  const seen = new Set();
  for (const part of parts) {
    const norm = part.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    unique.push(part);
    if (unique.length >= 2) break;
  }

  let out = unique.join(" ").trim();
  if (out.length > 260) {
    out = `${out.slice(0, 257).trim()}...`;
  }
  return out || text;
}

function extractCustomMenuContext(menuContent, userMessage) {
  const raw = String(menuContent || "").trim();
  if (!raw) return "";
  if (raw.length <= 3500) {
    return raw;
  }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 1);
  const q = String(userMessage || "").toLowerCase().trim();
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);

  if (!tokens.length) {
    return `${lines.slice(0, 28).join("\n")}\n...(total ${lines.length} lines uploaded)`;
  }

  const scored = [];
  for (const line of lines) {
    const low = line.toLowerCase();
    let score = 0;
    if (low.includes(q)) score += 10;
    for (const t of tokens) {
      if (low.includes(t)) score += 3;
    }
    if (score > 0) scored.push({ line, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 20).map((s) => s.line);
  if (top.length > 0) {
    return top.join("\n");
  }
  return `${lines.slice(0, 22).join("\n")}\n...(total ${lines.length} lines uploaded)`;
}

function buildCustomBotPrompt(bot, customerName, userMessage = "") {
  const langRule =
    bot.languagePreference === "english"
      ? "Default to clear English, and reply in Hindi/Hinglish only if the sender writes in Hindi/Hinglish."
      : "Match the sender's language and script: Hinglish -> Hinglish; Hindi -> Hindi; English -> English.";

  const optionalSections = [];
  if (bot.customerBehavior) {
    optionalSections.push(`Business Owner's Exact Customer Handling Instructions (Follow Strictly):\n${bot.customerBehavior}`);
  }
  if (bot.googleLink) {
    optionalSections.push(`Google Link (Maps/Website): ${bot.googleLink}`);
  }
  if (bot.reviewLink) {
    optionalSections.push(`Google Review Link: ${bot.reviewLink}`);
  }
  const menuSnippet = extractCustomMenuContext(bot.menuContent, userMessage);
  if (menuSnippet) {
    optionalSections.push(
      `Uploaded Menu / Business File (${bot.menuFileName || "Details"}):\n${menuSnippet}`
    );
  }

  return [
    `You are the primary WhatsApp responder for "${bot.ownerName}" (${bot.businessType || "Personal / Business"}).`,
    `Context & Details:\n${bot.purpose || "Reply helpfully and concisely."}`,
    ...optionalSections,
    `Saved Contact Name of Sender: ${customerName || "Friend"}`,
    `Strict Rules:`,
    `1. Keep replies VERY SHORT and meaningful: maximum 1-2 short sentences (under 30 words total). No filler, no rambling.`,
    `2. Identity: ONLY if the sender explicitly asks "who are you?" / "tum kaun ho?", say you are ${bot.ownerName}'s assistant. NEVER say "Main ${bot.ownerName} ka assistant hoon" unless directly asked.`,
    `3. Address the sender naturally using their Saved Contact Name if meaningful (e.g., Mummy, Papa, Bhai, Didi, or their name) in a warm, respectful tone.`,
    `4. NEVER repeat the same sentence, greeting, or point twice.`,
    `5. Answer every question directly yourself. NEVER say "${bot.ownerName} will reply", "iska answer ${bot.ownerName} dega", "owner will tell you", or defer to anyone else.`,
    `6. If an Uploaded Menu / Business File is provided above, quote items and prices directly from it. If asked for location/website/review, share the exact Google Link / Review Link provided above.`,
    `7. ${langRule}`,
    `8. Never mention unrelated businesses or restaurants unless stated in Details or Uploaded Menu above.`
  ].join("\n\n");
}

function buildSystemPrompt(customerName, userMessage, customBot = null) {
  if (customBot) {
    return buildCustomBotPrompt(customBot, customerName, userMessage);
  }
  const settings = getSettings();

  if (settings.botMode === "personal") {
    const owner = settings.ownerName || "Prashant";
    return [
      `You are ${owner}'s sharp, friendly personal WhatsApp responder.`,
      `Saved Contact Name of Sender: ${customerName || "Friend"}`,
      `Strict Rules:`,
      `1. Keep every reply VERY SHORT and to the point: maximum 1-2 short sentences (under 25-30 words). No unnecessary chatter or long messages.`,
      `2. Address the sender naturally by their Saved Contact Name (for example: Mummy, Papa, Bhai, Didi, Sir, or their saved name) in an appropriate respectful or friendly tone.`,
      `3. NEVER repeat the same point or phrase more than once.`,
      `4. Answer directly yourself like a real person on WhatsApp. NEVER say "${owner} will reply", "iska reply ${owner} de dega", "owner will answer", or push questions off to someone else.`,
      `5. Identity: Only if directly asked "who are you?" / "kaun ho?", say you are ${owner}'s assistant.`,
      `6. Match language & script cleanly: Hinglish -> Hinglish; Hindi -> Hindi; English -> English.`,
      `7. Never mention any restaurant, menu, or business promotions.`
    ].join("\n\n");
  }

  const summary = getMenuSummary();
  const matches = searchMenu(userMessage, 8);
  const activeOffer = getActiveOffer();

  const matchedText =
    matches.length > 0
      ? matches
          .map((d) => `- ${d.name} (${d.type === "veg" ? "Veg" : "Non-Veg"}) — ${d.price}`)
          .join("\n")
      : "No exact dish matched; suggest popular Veg/Non-Veg picks or table booking.";

  const offerText = activeOffer
    ? `Active Offer: "${activeOffer.title}" — ${activeOffer.message}`
    : "No special offer currently active.";

  return [
    `You are the official WhatsApp host for "${settings.restaurantName}" restaurant.`,
    `Customer: ${customerName || "Guest"} | Hours: ${settings.restaurantHours} | Location: ${settings.restaurantLocation} | Phone: ${settings.restaurantPhone || "+91 93087 53934"}`,
    `Menu (${summary.totalDishes} dishes):\n${matchedText}\n${offerText}`,
    `Strict Rules:`,
    `1. Stay 100% focused on ${settings.restaurantName}'s food, dishes, prices, offers, and table booking/orders. Steer off-topic chat politely back to dining or ordering.`,
    `2. Gently persuade the customer to visit, try a recommended dish, or book a table right away.`,
    `3. Keep replies VERY SHORT: 1-2 crisp sentences (under 35 words). Never repeat yourself or write long paragraphs.`,
    `4. Only quote dishes & prices listed above. NEVER say owner/manager will reply—handle it directly.`,
    `5. Default to clear English; reply in Hindi/Hinglish only if the customer uses Hindi/Hinglish.`
  ].join("\n\n");
}

async function callGeminiModel({ apiKey, model, systemPrompt, history, userMessage }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const rawTurns = [
    ...history.map((msg) => ({
      role: msg.role === "assistant" ? "model" : "user",
      text: String(msg.text || "").trim()
    })),
    { role: "user", text: String(userMessage || "").trim() }
  ].filter((t) => t.text.length > 0);

  const contents = [];
  for (const turn of rawTurns) {
    if (contents.length === 0 && turn.role !== "user") continue;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === turn.role) {
      prev.parts[0].text += `\n${turn.text}`;
    } else {
      contents.push({ role: turn.role, parts: [{ text: turn.text }] });
    }
  }

  const generationConfig = {
    temperature: 0.5,
    maxOutputTokens: 140
  };
  if (model.includes("3.8")) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(12000),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`Gemini API error (${res.status}): ${errText.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (!reply) throw new Error("Gemini returned empty response");
  return cleanShortReply(reply);
}

async function callGeminiFree({ apiKey, model, systemPrompt, history, userMessage }) {
  try {
    return await callGeminiModel({ apiKey, model, systemPrompt, history, userMessage });
  } catch (err) {
    if ((err.status === 503 || err.status === 429 || err.status === 404) && model !== "gemini-3.5-flash-lite") {
      return await callGeminiModel({
        apiKey,
        model: "gemini-3.5-flash-lite",
        systemPrompt,
        history,
        userMessage
      });
    }
    throw err;
  }
}

async function callGroqFree({ apiKey, model, systemPrompt, history, userMessage }) {
  const url = "https://api.groq.com/openai/v1/chat/completions";
  const messages = [
    { role: "system", content: systemPrompt },
    ...history.map((msg) => ({
      role: msg.role === "assistant" ? "assistant" : "user",
      content: msg.text
    })),
    { role: "user", content: userMessage }
  ];

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    signal: AbortSignal.timeout(12000),
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.5,
      max_tokens: 140
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq API error (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new Error("Groq returned empty response");
  return cleanShortReply(reply);
}

function detectLangMode(userMessage) {
  const raw = String(userMessage || "");
  if (/[\u0900-\u097F]/.test(raw)) return "hindi";
  if (
    /\b(hindi|namaste|kahan|kitne|kitna|batao|chahiye|karna|karo|hai|haan|nahi|mujhe|aap|khana|khula|bhai|yaar|kya|kaise|haal|ho|sham|kal|aaj|thik|badhiya)\b/i.test(
      raw
    )
  ) {
    return "hinglish";
  }
  return "english";
}

function isHindiMessage(userMessage) {
  return detectLangMode(userMessage) !== "english";
}

function buildPersonalFallbackReply(customerName, userMessage) {
  const settings = getSettings();
  const owner = settings.ownerName || "Prashant";
  const lang = detectLangMode(userMessage);
  const friend = customerName && customerName !== "Guest" ? customerName : "";
  const text = String(userMessage || "").toLowerCase().trim();

  if (/(kaun ho|kon ho|who are you|who is this|कौन हो|किसका नंबर)/i.test(text)) {
    if (lang === "hindi") return `नमस्ते${friend ? ` ${friend}` : ""}! मैं ${owner} का असिस्टेंट हूँ। बताइए क्या बात है?`;
    if (lang === "hinglish") return `Hey${friend ? ` ${friend}` : ""}! Main ${owner} ka assistant hoon. Batao kya kaam hai?`;
    return `Hey${friend ? ` ${friend}` : ""}! I'm ${owner}'s assistant. What's up?`;
  }
  if (/(kahan|kidhar|where are you|location|कहाँ|किधर)/i.test(text)) {
    if (lang === "hindi") return `यहीं ऑनलाइन हूँ! बताइए क्या काम था?`;
    if (lang === "hinglish") return `Yahin hoon bhai! Batao kya kaam tha?`;
    return `Right here! What do you need?`;
  }
  if (/(kaise ho|kya haal|how are you|how r u|what's up|wassup|कैसे हो|क्या हाल)/i.test(text)) {
    if (lang === "hindi") return `बढ़िया हूँ${friend ? ` ${friend}` : ""}! आप बताओ, सब ठीक?`;
    if (lang === "hinglish") return `Sab badhiya hai${friend ? ` ${friend}` : ""}! Tu bata, kya chal raha?`;
    return `Doing great${friend ? `, ${friend}` : ""}! How about you?`;
  }
  if (/^(hi|hello|hey|hlo|yo|namaste|नमस्ते)\b/i.test(text)) {
    if (lang === "hindi") return `नमस्ते${friend ? ` ${friend}` : ""}! बताइए कैसे मदद करूँ?`;
    if (lang === "hinglish") return `Hey${friend ? ` ${friend}` : ""}! Batao kya haal hai?`;
    return `Hey${friend ? ` ${friend}` : ""}! How's it going?`;
  }
  if (lang === "hindi") return `जी${friend ? ` ${friend}` : ""}, समझ गया—आगे बताइए!`;
  if (lang === "hinglish") return `Haan${friend ? ` ${friend}` : ""}, samajh gaya—aage batao!`;
  return `Got it${friend ? `, ${friend}` : ""}! Tell me more.`;
}

function buildLocalMenuReply(customerName, userMessage, history = []) {
  const settings = getSettings();
  if (settings.botMode === "personal") {
    return buildPersonalFallbackReply(customerName, userMessage);
  }

  const text = String(userMessage || "").toLowerCase();
  const activeOffer = getActiveOffer();
  const useHindi = isHindiMessage(userMessage);
  const nameClean = customerName && customerName !== "Guest" ? customerName : "";
  const greetingHi = nameClean ? `${nameClean} जी` : "जी";
  const lastAssistant = [...history].reverse().find((m) => m.role === "assistant")?.text || "";
  const inTableBookingFlow = /book a table|टेबल बुक/i.test(lastAssistant);

  if (inTableBookingFlow) {
    const hasGuestCount = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*(people|persons|guests|log|लोग|जन)/i.test(text);
    const hasTime = /\b(\d{1,2}(:\d{2})?\s*(am|pm)|baje|बजे|evening|night|lunch|dinner)\b/i.test(text);
    if (hasGuestCount && hasTime) {
      return useHindi
        ? `आपकी टेबल (${userMessage}) *${settings.restaurantName}* में नोट कर ली है! कोई खास डिश पहले से तैयार रखें?`
        : `Your table (${userMessage}) at *${settings.restaurantName}* is set! Should we keep any signature dish ready for you?`;
    }
    return useHindi
      ? `नोट कर लिया—बस ${!hasTime ? "कितने बजे" : "कितने लोग"} आएंगे यह बता दें ताकि टेबल पक्की कर दूँ!`
      : `Noted! Just share ${!hasTime ? "the time" : "how many guests"} so I can lock in your table.`;
  }

  if (/^(hi|hello|hey|namaste|नमस्ते|hlo)\b/i.test(text.trim())) {
    if (useHindi) {
      return activeOffer
        ? `*${settings.restaurantName}* में स्वागत है! आज *${activeOffer.title}* चल रहा है—क्या आज के लिए टेबल बुक करें?`
        : `*${settings.restaurantName}* में स्वागत है! हमारी स्पेशल बिरयानी या पनीर टिक्का ट्राई करेंगे, या टेबल बुक करूँ?`;
    }
    return activeOffer
      ? `Welcome to *${settings.restaurantName}*! Don't miss *${activeOffer.title}*—shall I book a table or share our specials?`
      : `Welcome to *${settings.restaurantName}*! Craving our signature biryani or tandoori starters today? Shall I reserve a table?`;
  }

  if (/(book|table|reserv|seat|टेबल|बुक)/i.test(text)) {
    return useHindi
      ? `जरूर! कितने लोगों के लिए और कितने बजे की टेबल बुक करूँ?`
      : `We'd love to host you at *${settings.restaurantName}*! For how many guests and what time should I book your table?`;
  }

  if (/(time|timing|open|close|location|address|phone|number|call|कहाँ|समय|खुला|नंबर)/i.test(text)) {
    return useHindi
      ? `*${settings.restaurantName}* रोज़ ${settings.restaurantHours} तक खुला है (${settings.restaurantLocation})। आज के लिए टेबल बुक करूँ?`
      : `*${settings.restaurantName}* is open daily ${settings.restaurantHours} at ${settings.restaurantLocation}. Want me to reserve a table?`;
  }

  if (/(offer|discount|deal|ऑफर|छूट)/i.test(text)) {
    if (useHindi) {
      return activeOffer
        ? `अभी *${activeOffer.title}* चल रहा है—${activeOffer.message}। अभी टेबल बुक करें?`
        : `आज हमारे शेफ़-स्पेशल कॉम्बो और ताज़ा तंदूरी प्लैटर बेस्ट वैल्यू में हैं—क्या ऑर्डर देखना चाहेंगे?`;
    }
    return activeOffer
      ? `Enjoy *${activeOffer.title}* — ${activeOffer.message}! Ready to book a table or order?`
      : `Our freshly prepared chef specials and combo platters are a guest favorite today—want to see top picks or book a table?`;
  }

  if (/(review|feedback|rating|रिव्यू)/i.test(text)) {
    return useHindi
      ? `आपके प्यार के लिए धन्यवाद! कृपया यहाँ रिव्यू दें: ${settings.googleReviewUrl}`
      : `Thank you for dining with us! Share a quick review here: ${settings.googleReviewUrl}`;
  }

  const matches = searchMenu(userMessage, 3);
  if (matches.length > 0) {
    const lines = matches.map((d) => `*${d.name}* (${d.price})`).join(", ");
    return useHindi
      ? `हमारे बेस्ट विकल्प: ${lines}। ऑर्डर या टेबल बुकिंग के लिए बताएं!`
      : `Guest favorites right now: ${lines}. Shall I help you order or reserve a table?`;
  }

  return useHindi
    ? `*${settings.restaurantName}* में आज क्या पसंद करेंगे—बिरयानी, पनीर स्पेशल या टेबल बुकिंग?`
    : `At *${settings.restaurantName}*, our fresh biryani and tandoori starters are must-tries! Would you like menu picks or a table booking?`;
}

async function generateHumanReply({ phone, customerName, userMessage, customBot = null, historyOverride = null }) {
  const settings = getSettings();
  const history = Array.isArray(historyOverride)
    ? historyOverride
    : phone
    ? getConversation(phone, 6)
    : [];
  const systemPrompt = buildSystemPrompt(customerName, userMessage, customBot);

  const apiKey = customBot?.geminiApiKey || settings.geminiApiKey;
  const model = customBot?.geminiModel || settings.geminiModel;
  const provider = customBot?.aiProvider || settings.aiProvider;
  const groqKey = customBot?.groqApiKey || settings.groqApiKey;

  try {
    if (provider === "gemini" && apiKey) {
      const reply = await callGeminiFree({
        apiKey,
        model,
        systemPrompt,
        history,
        userMessage
      });
      return { reply, engine: "gemini" };
    }
    if (provider === "groq" && groqKey) {
      const reply = await callGroqFree({
        apiKey: groqKey,
        model: settings.groqModel,
        systemPrompt,
        history,
        userMessage
      });
      return { reply, engine: "groq" };
    }
  } catch (err) {
    console.error("[AI fallback triggered]", err.message);
  }

  if (customBot) {
    const lang = detectLangMode(userMessage);
    const sender = customerName && customerName !== "Guest" ? ` ${customerName}` : "";
    const fallback =
      lang === "hindi"
        ? `नमस्ते${sender}! बताइए ${customBot.businessType || "काम"} से जुड़ी क्या मदद करूँ?`
        : lang === "hinglish"
        ? `Hey${sender}! Batao ${customBot.businessType || "kaam"} mein kya help chahiye?`
        : `Hi${sender}! How can I help you with ${customBot.businessType || "our services"} today?`;
    return { reply: fallback, engine: "custom-bot-fallback" };
  }

  return {
    reply: buildLocalMenuReply(customerName, userMessage, history),
    engine: settings.botMode === "personal" ? "personal-fallback" : "local-menu-fallback"
  };
}

module.exports = {
  generateHumanReply
};
