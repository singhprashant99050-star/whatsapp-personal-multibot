const { getSettings } = require("./config");
const { getActiveOffer, getConversation } = require("./store");
const { searchMenu, getMenuSummary } = require("./menuLoader");

function buildCustomBotPrompt(bot, customerName) {
  const langRule =
    bot.languagePreference === "english"
      ? "Default to clear English, and reply in Hindi/Hinglish only if the sender writes in Hindi/Hinglish."
      : "Strictly match the sender's language and script: Hinglish (Roman letters) -> Hinglish; Hindi (Devanagari) -> Hindi; English -> English.";

  return [
    `You are the dedicated WhatsApp AI assistant for "${bot.ownerName}" (${bot.businessType || "Personal / Business"}).`,
    `Details & Instructions provided by ${bot.ownerName}:\n${bot.purpose || "Reply politely, helpfully, and naturally."}`,
    `Sender Name: ${customerName || "Friend"}`,
    `Rules:`,
    `1. Reply naturally, concisely (1-3 short lines), and warmly like a helpful human.`,
    `2. Answer questions directly using the details above. Only mention ${bot.ownerName} will follow up if a specific private detail or commitment is missing.`,
    `3. ${langRule}`,
    `4. Never mention any unrelated business or restaurant unless it is in the details above.`
  ].join("\n\n");
}

function buildSystemPrompt(customerName, userMessage, customBot = null) {
  if (customBot) {
    return buildCustomBotPrompt(customBot, customerName);
  }
  const settings = getSettings();

  if (settings.botMode === "personal") {
    const owner = settings.ownerName || "Prashant";
    return [
      `You are ${owner}'s smart, warm, conversational personal WhatsApp assistant.`,
      `Sender Name: ${customerName || "Friend"}`,
      `Rules:`,
      `1. Identity: Only if someone explicitly asks who you are ("tum kaun ho?", "who are you?"), say you are ${owner}'s assistant.`,
      `2. Answer thoughtfully and directly yourself! Understand what the friend is asking and keep a natural, friendly, human conversation going (1-3 short lines)—do NOT brush off normal questions, opinions, plans, or casual chat.`,
      `3. NEVER repeat "Iska reply ${owner} de dega" or "${owner} will reply" unless someone asks a strictly private real-time fact impossible for you to know (like ${owner}'s exact live GPS location right now, private money/OTP matters, or a firm time commitment). Even then, say it naturally once and still be helpful.`,
      `4. Strictly match the sender's language and script:`,
      `   - Hinglish (Hindi words in Roman letters like "kaise ho", "kya kar rahe ho") -> reply in natural Hinglish (Roman letters).`,
      `   - Hindi (Devanagari script like "कैसे हो", "क्या कर रहे हो") -> reply in Hindi (Devanagari script).`,
      `   - English -> reply in English.`,
      `5. Never mention any restaurant, menu, prices, or business promotions.`
    ].join("\n\n");
  }

  const summary = getMenuSummary();
  const matches = searchMenu(userMessage, 12);
  const activeOffer = getActiveOffer();

  const matchedText =
    matches.length > 0
      ? matches
          .map((d) => `- ${d.name} (${d.type === "veg" ? "Veg" : "Non-Veg"}) — ${d.price}: ${d.desc}`)
          .join("\n")
      : "No exact dish keyword matched; share popular categories or ask what they are craving.";

  const offerText = activeOffer
    ? `Active Offer: "${activeOffer.title}" — ${activeOffer.message}${
        activeOffer.validUntil ? ` (Valid till ${activeOffer.validUntil})` : ""
      }`
    : "No special offer currently active.";

  return [
    `You are a warm, friendly human-like hospitality host on WhatsApp for "${settings.restaurantName}" restaurant.`,
    `Reply naturally like a real person on WhatsApp (concise 1-4 short lines, warm tone). Default to clear, friendly English for all messages. ONLY reply in Hindi if the customer specifically writes in Hindi or asks to speak in Hindi. Never say you are an AI or bot unless directly asked.`,
    `Customer Name: ${customerName || "Guest"}`,
    `Restaurant Hours: ${settings.restaurantHours}`,
    `Location: ${settings.restaurantLocation}`,
    `Contact Phone: ${settings.restaurantPhone || "+91 93087 53934"}`,
    `Google Review Link: ${settings.googleReviewUrl}`,
    `Total Menu Dishes: ${summary.totalDishes}. Categories: ${summary.categoryNames}`,
    offerText,
    `Relevant Menu Items for this message:\n${matchedText}`,
    `Rules:`,
    `1. Only quote dish names and prices from the menu items listed above. Never invent dishes or prices.`,
    `2. If they ask for a dish not listed above, politely ask which category or dish name they'd like, or offer Veg/Non-Veg recommendations.`,
    `3. If they want to book a table or place an order, collect: party size/items, time, and confirm politely.`,
    `4. If they express satisfaction or ask to leave feedback, share the Google Review link warmly.`
  ].join("\n\n");
}

async function callGeminiModel({ apiKey, model, systemPrompt, history, userMessage }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  // Gemini requires strict alternating user/model turns starting with user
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
    temperature: 0.7,
    maxOutputTokens: 1024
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
  return reply;
}

async function callGeminiFree({ apiKey, model, systemPrompt, history, userMessage }) {
  try {
    return await callGeminiModel({ apiKey, model, systemPrompt, history, userMessage });
  } catch (err) {
    if ((err.status === 503 || err.status === 429) && model !== "gemini-3.5-flash-lite") {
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
      temperature: 0.7,
      max_tokens: 320
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq API error (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new Error("Groq returned empty response");
  return reply;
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
    if (lang === "hindi") return `नमस्ते${friend ? ` ${friend}` : ""}! मैं ${owner} का असिस्टेंट हूँ। 😊`;
    if (lang === "hinglish") return `Hey${friend ? ` ${friend}` : ""}! Main ${owner} ka assistant hoon. 😊`;
    return `Hey${friend ? ` ${friend}` : ""}! I'm ${owner}'s assistant. 😊`;
  }
  if (/(kahan|kidhar|where are you|location|कहाँ|किधर)/i.test(text)) {
    if (lang === "hindi") return `इसका रिप्लाई ${owner} खुद दे देगा। 😊`;
    if (lang === "hinglish") return `Iska reply ${owner} de dega! 😊`;
    return `${owner} will reply to this himself! 😊`;
  }
  if (/(kaise ho|kya haal|how are you|how r u|what's up|wassup|कैसे हो|क्या हाल)/i.test(text)) {
    if (lang === "hindi") {
      return `नमस्ते${friend ? ` ${friend}` : ""}! सब बढ़िया है 😊 आप बताओ, क्या चल रहा है?`;
    }
    if (lang === "hinglish") {
      return `Hey${friend ? ` ${friend}` : ""}! Sab badhiya hai 😊 Tu bata, kya chal raha hai?`;
    }
    return `Hey${friend ? ` ${friend}` : ""}! Doing great 😊 How about you?`;
  }
  if (/^(hi|hello|hey|hlo|yo|namaste|नमस्ते)\b/i.test(text)) {
    if (lang === "hindi") {
      return `नमस्ते${friend ? ` ${friend}` : ""}! मैं ${owner} का असिस्टेंट हूँ 😊 बताइए क्या बात है?`;
    }
    if (lang === "hinglish") {
      return `Hey${friend ? ` ${friend}` : ""}! Main ${owner} ka assistant hoon 😊 Batao kya haal hai?`;
    }
    return `Hey${friend ? ` ${friend}` : ""}! I'm ${owner}'s assistant 😊 How can I help?`;
  }
  if (lang === "hindi") return `जी${friend ? ` ${friend}` : ""}, इसका रिप्लाई ${owner} दे देगा! 👍`;
  if (lang === "hinglish") return `Haan${friend ? ` ${friend}` : ""}, iska reply ${owner} de dega! 👍`;
  return `Got it${friend ? `, ${friend}` : ""}! ${owner} will reply to this! 👍`;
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
  const inTableBookingFlow = /book a table|टेबल बुक करने के लिए/i.test(lastAssistant);

  if (inTableBookingFlow) {
    const hasGuestCount = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*(people|persons|guests|log|लोग|जन)/i.test(text);
    const hasTime = /\b(\d{1,2}(:\d{2})?\s*(am|pm)|baje|बजे|evening|night|lunch|dinner)\b/i.test(text);
    if (hasGuestCount && hasTime) {
      return useHindi
        ? `बढ़िया ${greetingHi}! 😊 *${settings.restaurantName}* के लिए आपकी टेबल रिक्वेस्ट (${userMessage}) नोट कर ली गई है। जल्द ही कन्फ़र्मेशन मिल जाएगा, या आप ${settings.restaurantPhone || "+91 93087 53934"} पर कॉल कर सकते हैं।`
        : `Got it${nameClean ? `, ${nameClean}` : ""}! 😊 Your table request at *${settings.restaurantName}* is noted (${userMessage}). Our team will confirm shortly, or feel free to call ${settings.restaurantPhone || "+91 93087 53934"}.`;
    }
    return useHindi
      ? `धन्यवाद ${greetingHi}! यह नोट कर लिया (${userMessage}) 👍 कृपया यह भी बता दें कि ${!hasTime ? "कितने बजे" : "कितने लोगों"} के लिए टेबल चाहिए?`
      : `Thanks! Noted (${userMessage}) 👍 Could you also share ${!hasTime ? "what time" : "how many guests"} you'd like the table for?`;
  }

  if (/^(hi|hello|hey|namaste|नमस्ते|hlo)\b/i.test(text.trim())) {
    if (useHindi) {
      const offerNote = activeOffer ? `\n\n🎁 आज का ऑफर: *${activeOffer.title}* — ${activeOffer.message}` : "";
      return `नमस्ते ${greetingHi}! 😊 *${settings.restaurantName}* में आपका स्वागत है। बताइए आज आप क्या खाना पसंद करेंगे—वेज, नॉन-वेज, बिरयानी या टेबल बुकिंग?${offerNote}`;
    }
    const offerNote = activeOffer ? `\n\n🎁 Today's Special: *${activeOffer.title}* — ${activeOffer.message}` : "";
    return `Welcome to *${settings.restaurantName}*${nameClean ? `, ${nameClean}` : ""}! 🍽️😊 We're delighted to have you here. How can I help you today—would you like to explore our menu, check today's specials, or book a table?${offerNote}`;
  }

  if (/(book|table|reserv|seat|टेबल|बुक)/i.test(text)) {
    return useHindi
      ? `बिल्कुल ${greetingHi}! 😊 *${settings.restaurantName}* में टेबल बुक करने के लिए कृपया बताएं:\n1. कितने लोग आएंगे?\n2. किस तारीख और कितने बजे आना चाहेंगे?\n\n(हम रोज़ाना ${settings.restaurantHours} खुले रहते हैं, या आप ${settings.restaurantPhone || "+91 93087 53934"} पर कॉल भी कर सकते हैं।)`
      : `Sure${nameClean ? ` ${nameClean}` : ""}! 😊 I'd be happy to help book a table at *${settings.restaurantName}*.\nPlease share:\n1. Date & time\n2. Number of guests\n\n(We're open ${settings.restaurantHours}, or you can call us at ${settings.restaurantPhone || "+91 93087 53934"}.)`;
  }

  if (/(time|timing|open|close|location|address|phone|number|call|कहाँ|समय|खुला|नंबर)/i.test(text)) {
    return useHindi
      ? `*${settings.restaurantName}* रोज़ाना ${settings.restaurantHours} तक खुला रहता है।\n📍 पता: ${settings.restaurantLocation}\n📞 फ़ोन: ${settings.restaurantPhone || "+91 93087 53934"}\n\nबताइए क्या मैं आपके लिए टेबल या ऑर्डर नोट करूँ? 😊`
      : `*${settings.restaurantName}* is open daily from ${settings.restaurantHours}.\n📍 Address: ${settings.restaurantLocation}\n📞 Phone: ${settings.restaurantPhone || "+91 93087 53934"}\n\nWould you like to book a table or check our menu? 😊`;
  }

  if (/(offer|discount|deal|ऑफर|छूट)/i.test(text)) {
    if (useHindi) {
      return activeOffer
        ? `🎉 जी हाँ! अभी हमारा ऑफर चल रहा है: *${activeOffer.title}*\n${activeOffer.message}`
        : `अभी कोई नया स्पेशल ऑफर लाइव नहीं है, लेकिन हमारी 339+ डिशें ताज़ा बनती हैं! बताइए क्या ट्राई करना चाहेंगे?`;
    }
    return activeOffer
      ? `🎉 Yes! We currently have a special offer: *${activeOffer.title}*\n${activeOffer.message}`
      : `No special promo is active right now, though all 339+ dishes on our menu are freshly prepared! What are you craving today? 😊`;
  }

  if (/(review|feedback|rating|रिव्यू)/i.test(text)) {
    return useHindi
      ? `आपका फीडबैक हमारे लिए बहुत मायने रखता है! 🙏 कृपया यहाँ Google Review दे दें:\n${settings.googleReviewUrl}`
      : `Your feedback means a lot to us! 🙏 Please share a quick Google Review here:\n${settings.googleReviewUrl}`;
  }

  const matches = searchMenu(userMessage, 5);
  if (matches.length > 0) {
    const lines = matches.map(
      (d) => `• *${d.name}* (${d.type === "veg" ? "🟢 Veg" : "🔴 Non-Veg"}) — ${d.price}`
    );
    return useHindi
      ? `यहाँ आपके लिए कुछ बढ़िया विकल्प हैं:\n${lines.join("\n")}\n\nबताइए इनमें से कौन-सा ऑर्डर करें या कुछ और देखना चाहेंगे? 😊`
      : `Here are some great picks from our menu:\n${lines.join("\n")}\n\nLet me know which one you'd like or if you want more options! 😊`;
  }

  return useHindi
    ? `नमस्ते ${greetingHi}! 😊 बताइए आप किस डिश, कीमत, ऑफर या टेबल बुकिंग के बारे में जानना चाहते हैं? मैं अभी मदद कर देता हूँ!`
    : `Welcome to *${settings.restaurantName}*${nameClean ? `, ${nameClean}` : ""}! 😊 Let me know which dish, price, offer, or table booking you'd like help with!`;
}

async function generateHumanReply({ phone, customerName, userMessage, customBot = null, historyOverride = null }) {
  const settings = getSettings();
  const history = Array.isArray(historyOverride)
    ? historyOverride
    : phone
    ? getConversation(phone, 10)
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
        ? `नमस्ते${sender}! मैं ${customBot.ownerName} (${customBot.businessType || "Assistant"}) का WhatsApp बॉट हूँ। 😊 बताइए क्या मदद कर सकता हूँ?`
        : lang === "hinglish"
        ? `Hey${sender}! Main ${customBot.ownerName} (${customBot.businessType || "Assistant"}) ka WhatsApp bot hoon. 😊 Batao kaise help kar sakta hoon?`
        : `Hi${sender}! I'm ${customBot.ownerName}'s WhatsApp assistant (${customBot.businessType || "General"}). 😊 How can I help you today?`;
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
