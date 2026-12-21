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

function normalizeForDup(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function wasNameUsedRecently(customerName, history = []) {
  const clean = normalizeForDup(customerName);
  if (!clean || clean === "guest" || clean === "friend") return true;
  const recentAssistant = history.filter((m) => m.role === "assistant").slice(-10);
  const firstWord = clean.split(" ")[0];
  return recentAssistant.some((m) => {
    const norm = normalizeForDup(m.text);
    return norm.includes(clean) || (firstWord.length >= 3 && norm.includes(firstWord));
  });
}

function pickNonRepeating(candidates, history = []) {
  const list = candidates.filter(Boolean);
  if (!list.length) return "Okay!";
  const recent = new Set(
    history
      .filter((m) => m.role === "assistant")
      .slice(-6)
      .map((m) => normalizeForDup(m.text))
  );
  const fresh = list.find((c) => !recent.has(normalizeForDup(c)));
  if (fresh) return fresh;
  return list[history.length % list.length];
}

function buildCustomBotPrompt(bot, customerName, userMessage = "", history = []) {
  const langRule =
    bot.languagePreference === "english"
      ? "Default to clear English, and reply in Hindi/Hinglish only if the sender writes in Hindi/Hinglish."
      : "Match the sender's language and script: Hinglish -> Hinglish; Hindi -> Hindi; English -> English.";

  const isRealName = Boolean(
    customerName && !/^(guest|friend)$/i.test(String(customerName).trim())
  );
  const nameUsedRecently = wasNameUsedRecently(customerName, history);
  const nameInstruction =
    !isRealName || nameUsedRecently
      ? `3. Name usage: STRICT — Do NOT mention "${customerName}" or any name at all in this reply.`
      : `3. Name usage: You may use their exact saved contact name ("${customerName}") ONCE only if greeting naturally, then do NOT repeat it.`;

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

  const isPersonalBiz =
    /^(personal|private|friend|home|individual)?$/i.test(String(bot.businessType || "").trim()) &&
    !menuSnippet &&
    !bot.googleLink &&
    !bot.reviewLink &&
    !bot.customerBehavior;

  const roleHeader = isPersonalBiz
    ? `You are the WhatsApp responder for "${bot.ownerName}" (${bot.businessType || "Personal"}).`
    : `You are the top-performing persuasive Sales & Business Advisor for "${bot.ownerName}"'s business (${bot.businessType || "Business"}). Speak naturally like a warm, confident human salesperson who turns inquiries into bookings, orders, or visits.`;

  const helpAndSalesRule = isPersonalBiz
    ? `4. No unsolicited help offers: NEVER say "How can I help you?", "personal mein kya help chahiye?", "kya kaam hai?", or "bataiye kya madad karoon?" on casual chats ("ha bolo", "kaha ho", "kya kar rahe ho") unless they actually ask a service/business question.`
    : `4. Salesman approach: Pitch products/services warmly, highlight best-value options or signature offerings from Details/Menu, build interest, and end with a light clear next step (e.g. ask to confirm order, book slot/table, or share preferences) without sounding pushy.`;

  return [
    roleHeader,
    `Context & Details:\n${bot.purpose || "Reply naturally, casually, and concisely."}`,
    ...optionalSections,
    `Saved Contact Name of Sender: ${customerName || "Friend"}`,
    `Strict Rules:`,
    `1. Keep replies VERY SHORT and natural: maximum 1-2 short punchy sentences (under 25-32 words). No filler or robotic phrasing.`,
    `2. Identity: ONLY if the sender explicitly asks "who are you?" / "tum kaun ho?", say you are ${bot.ownerName}'s ${isPersonalBiz ? "assistant" : "team advisor"}. NEVER say it unprompted.`,
    nameInstruction,
    helpAndSalesRule,
    `5. Anti-repetition: Look at previous assistant messages in history — NEVER repeat or closely rephrase an earlier reply.`,
    `6. Answer directly yourself. NEVER say "${bot.ownerName} will reply", "iska answer ${bot.ownerName} dega", or defer to anyone else.`,
    `7. If an Uploaded Menu / Business File is provided above, quote exact items and prices from it. If asked for location/website/review, share the exact Google Link / Review Link provided above.`,
    `8. ${langRule}`,
    `9. Never mention unrelated businesses or restaurants unless stated in Details or Uploaded Menu above.`
  ].join("\n\n");
}

function buildSystemPrompt(customerName, userMessage, customBot = null, history = []) {
  if (customBot) {
    return buildCustomBotPrompt(customBot, customerName, userMessage, history);
  }
  const settings = getSettings();

  if (settings.botMode === "personal") {
    const owner = settings.ownerName || "Prashant";
    const isRealName = Boolean(
      customerName && !/^(guest|friend)$/i.test(String(customerName).trim())
    );
    const nameUsedRecently = wasNameUsedRecently(customerName, history);
    const nameInstruction =
      !isRealName || nameUsedRecently
        ? `2. STRICT: Do NOT say "${customerName || "Friend"}" or use ANY name in this reply.`
        : `2. You may use their exact saved contact name ("${customerName}") ONCE only if greeting naturally, then do NOT repeat it.`;
    const customProfile = String(settings.personalSystemPrompt || "").trim();

    return [
      `You are ${owner}'s natural, minimal personal WhatsApp responder.`,
      customProfile
        ? `Owner Reference (CONFIDENTIAL — DO NOT volunteer or share any of this unless the sender explicitly asks who ${owner} is or what he does; even then, share ONLY the brief specific answer needed):\n${customProfile}`
        : "",
      `Saved Contact Name of Sender: ${customerName || "Friend"}`,
      `Strict Rules:`,
      `1. Keep replies ULTRA SHORT and only say what is strictly necessary (1-2 short sentences, under 20-25 words). Do NOT over-explain or volunteer extra details.`,
      nameInstruction,
      `3. Privacy: NEVER disclose ${owner}'s profile, age, city, work, or projects unless directly asked.`,
      `4. No unsolicited help: NEVER ask "How can I help you?", "kya kaam hai?", or "kya madad karoon?" during casual chats unless asked for help.`,
      `5. Anti-repetition: NEVER repeat a previous reply or rephrase the exact same sentence.`,
      `6. Answer directly yourself like a real human. NEVER say "${owner} will reply" or push questions to someone else.`,
      `7. Identity: Only if directly asked "who are you?" / "kaun ho?", say you are ${owner}'s assistant.`,
      `8. Match language & script cleanly: Hinglish -> Hinglish; Hindi -> Hindi; English -> English.`
    ]
      .filter(Boolean)
      .join("\n\n");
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
  const activeModel = model || "gemini-3.8-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    activeModel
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
    temperature: 0.45,
    maxOutputTokens: 90
  };
  if (activeModel === "gemini-2.5-flash") {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(7000),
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
  const candidates = [];
  for (const m of ["gemini-3.8-flash", model, "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-3.5-flash-lite"]) {
    if (m && !candidates.includes(m)) candidates.push(m);
  }
  const errors = [];
  for (const candidate of candidates) {
    try {
      return await callGeminiModel({
        apiKey,
        model: candidate,
        systemPrompt,
        history,
        userMessage
      });
    } catch (err) {
      errors.push(`${candidate}:${err.status || "err"}`);
      if (![400, 404, 429, 500, 503].includes(err.status) && err.name !== "TimeoutError") {
        throw err;
      }
    }
  }
  throw new Error(`Gemini failed [${errors.join(", ")}]`);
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
    signal: AbortSignal.timeout(7000),
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.45,
      max_tokens: 90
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

function buildPersonalFallbackReply(customerName, userMessage, history = [], ownerOverride = null) {
  const settings = getSettings();
  const owner = ownerOverride || settings.ownerName || "Prashant";
  const lang = detectLangMode(userMessage);
  const friendRaw = customerName && customerName !== "Guest" && customerName !== "Friend" ? customerName : "";
  const friend = friendRaw && !wasNameUsedRecently(friendRaw, history) ? friendRaw : "";
  const text = String(userMessage || "").toLowerCase().trim();

  if (/(kaun ho|kon ho|who are you|who is this|कौन हो|किसका नंबर)/i.test(text)) {
    return pickNonRepeating(
      lang === "hindi"
        ? [
            `मैं ${owner} का असिस्टेंट हूँ।`,
            `${owner} का असिस्टेंट बोल रहा हूँ—बताइए?`
          ]
        : lang === "hinglish"
        ? [
            `Main ${owner} ka assistant hoon.`,
            `${owner} ka assistant bol raha hoon.`
          ]
        : [
            `I'm ${owner}'s assistant.`,
            `This is ${owner}'s assistant.`
          ],
      history
    );
  }
  if (/(kahan|kaha|kidhar|where are you|location|कहाँ|किधर)/i.test(text)) {
    return pickNonRepeating(
      lang === "hindi"
        ? [
            `यहीं हूँ${friend ? ` ${friend}` : ""}, बताओ क्या चल रहा है?`,
            `बस यहीं घर पर हूँ, आप बताओ?`,
            `ऑनलाइन हूँ अभी, सब बढ़िया?`
          ]
        : lang === "hinglish"
        ? [
            `Bas yahin hoon${friend ? ` ${friend}` : ""}, tum sunao?`,
            `Yahin hoon abhi, sab badhiya?`,
            `Ghar par hi hoon, kya scene hai?`
          ]
        : [
            `Right here${friend ? ` ${friend}` : ""}, what's going on?`,
            `Just around! What are you up to?`,
            `Online right now — all good?`
          ],
      history
    );
  }
  if (/(kya kar|what are you doing|what u doing|क्या कर)/i.test(text)) {
    return pickNonRepeating(
      lang === "hindi"
        ? [
            `बस थोड़ा काम देख रहा था, आप बताओ क्या चल रहा है?`,
            `कुछ ख़ास नहीं, बस आराम कर रहा हूँ।`,
            `अभी फ़्री ही बैठा हूँ, और सुनाओ?`
          ]
        : lang === "hinglish"
        ? [
            `Bas thoda kaam dekh raha tha, tum sunao?`,
            `Kuch khaas nahi, abhi free hi hoon.`,
            `Bas chill kar raha hoon, aaj kya plan hai?`
          ]
        : [
            `Just wrapping up a few things, what about you?`,
            `Nothing much, just taking it easy.`,
            `Just free right now — what's up?`
          ],
      history
    );
  }
  if (/(ha bolo|haan bolo|bolo|han bolo|tell me|हाँ बोलो|बोलो)/i.test(text)) {
    return pickNonRepeating(
      lang === "hindi"
        ? [
            `सब बढ़िया${friend ? ` ${friend}` : ""}, आप सुनाओ क्या हाल है?`,
            `बस सब ठीक चल रहा है, और क्या नया?`,
            `बढ़िया है, आज क्या प्लान है?`
          ]
        : lang === "hinglish"
        ? [
            `Sab badhiya${friend ? ` ${friend}` : ""}, tum sunao kya haal hai?`,
            `Bas sab theek chal raha hai, aur batao?`,
            `Mast hai, aaj kya scene hai?`
          ]
        : [
            `All good${friend ? ` ${friend}` : ""}! How's everything with you?`,
            `Going well! What's new with you?`,
            `Doing great — what's the plan today?`
          ],
      history
    );
  }
  if (/(kaise ho|kya haal|how are you|how r u|what's up|wassup|कैसे हो|क्या हाल)/i.test(text)) {
    return pickNonRepeating(
      lang === "hindi"
        ? [
            `बढ़िया हूँ${friend ? ` ${friend}` : ""}! आप बताओ, सब ठीक?`,
            `एकदम बढ़िया! घर में सब कैसे हैं?`,
            `सब मस्त है, आप सुनाओ!`
          ]
        : lang === "hinglish"
        ? [
            `Sab badhiya hai${friend ? ` ${friend}` : ""}! Tu bata, kya chal raha?`,
            `Ekdam mast! Ghar pe sab kaise hain?`,
            `Badhiya hoon, aap sunao?`
          ]
        : [
            `Doing great${friend ? `, ${friend}` : ""}! How about you?`,
            `All good here! How are things on your side?`,
            `Pretty good! What have you been up to?`
          ],
      history
    );
  }
  if (/^(hi|hello|hey|hlo|yo|namaste|नमस्ते)\b/i.test(text)) {
    return pickNonRepeating(
      lang === "hindi"
        ? [
            `नमस्ते${friend ? ` ${friend}` : ""}! क्या हाल है?`,
            `हैलो! कैसे हो?`,
            `और बताओ, सब ठीक चल रहा है?`
          ]
        : lang === "hinglish"
        ? [
            `Hey${friend ? ` ${friend}` : ""}! Kya haal hai?`,
            `Haan bolo, sab theek?`,
            `Aur sunao, kya chal raha hai aajkal?`
          ]
        : [
            `Hey${friend ? ` ${friend}` : ""}! How's it going?`,
            `Hi there! What's up?`,
            `Hey! Good to hear from you.`
          ],
      history
    );
  }
  return pickNonRepeating(
    lang === "hindi"
      ? [
          `जी${friend ? ` ${friend}` : ""}, समझ गया—आगे बताओ।`,
          `अच्छा ठीक है, और कुछ नया?`,
          `सही बात है, बाकी सब ठीक?`
        ]
      : lang === "hinglish"
      ? [
          `Haan${friend ? ` ${friend}` : ""}, samajh gaya—aage batao.`,
          `Accha theek hai, aur batao kya scene hai?`,
          `Sahi hai, baaki sab badhiya?`
        ]
      : [
          `Got it${friend ? `, ${friend}` : ""}! Tell me more.`,
          `Sounds good! Anything else going on?`,
          `Makes sense — what else is new?`
        ],
    history
  );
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
  const activeOffer = !customBot ? getActiveOffer() : null;
  if (
    activeOffer &&
    /\b(offer|offers|discount|deal|deals|specials?)\b|ऑफर|छूट/i.test(String(userMessage || ""))
  ) {
    const validLine = activeOffer.validUntil ? `\n⏳ *Valid:* ${activeOffer.validUntil}` : "";
    const offerReply = `🎁 *${activeOffer.title}*\n\n${activeOffer.message}${validLine}`;
    return {
      reply: offerReply,
      engine: "active-offer",
      offerImages: Array.isArray(activeOffer.images) ? activeOffer.images.slice(0, 4) : []
    };
  }
  const history = Array.isArray(historyOverride)
    ? historyOverride
    : phone
    ? getConversation(phone, 6)
    : [];
  const systemPrompt = buildSystemPrompt(customerName, userMessage, customBot, history);
  const recentNorms = new Set(
    history
      .filter((m) => m.role === "assistant")
      .slice(-5)
      .map((m) => normalizeForDup(m.text))
  );

  const apiKey = customBot?.geminiApiKey || settings.geminiApiKey;
  const model = customBot?.geminiModel || settings.geminiModel;
  const provider = customBot?.aiProvider || settings.aiProvider;
  const groqKey = customBot?.groqApiKey || settings.groqApiKey;

  let lastAiError = "";
  try {
    if (provider === "gemini" && apiKey) {
      const reply = await callGeminiFree({
        apiKey,
        model,
        systemPrompt,
        history,
        userMessage
      });
      if (!recentNorms.has(normalizeForDup(reply))) {
        return { reply, engine: "gemini" };
      }
    }
    if (provider === "groq" && groqKey) {
      const reply = await callGroqFree({
        apiKey: groqKey,
        model: settings.groqModel,
        systemPrompt,
        history,
        userMessage
      });
      if (!recentNorms.has(normalizeForDup(reply))) {
        return { reply, engine: "groq" };
      }
    }
  } catch (err) {
    lastAiError = err?.message || String(err);
    console.error("[AI fallback triggered]", lastAiError);
    if (provider === "gemini" && groqKey) {
      try {
        const reply = await callGroqFree({
          apiKey: groqKey,
          model: settings.groqModel,
          systemPrompt,
          history,
          userMessage
        });
        if (!recentNorms.has(normalizeForDup(reply))) {
          return { reply, engine: "groq-failover" };
        }
      } catch (groqErr) {
        lastAiError += ` | Groq: ${groqErr?.message || groqErr}`;
      }
    }
  }

  if (customBot) {
    const isPersonalBiz = /^(personal|private|friend|home|individual)?$/i.test(
      String(customBot.businessType || "").trim()
    );
    if (isPersonalBiz && !customBot.menuContent) {
      return {
        reply: buildPersonalFallbackReply(customerName, userMessage, history, customBot.ownerName),
        engine: "custom-personal-fallback",
        ...(lastAiError ? { aiError: lastAiError } : {})
      };
    }
    const lang = detectLangMode(userMessage);
    const friendRaw = customerName && customerName !== "Guest" && customerName !== "Friend" ? customerName : "";
    const sender = friendRaw && !wasNameUsedRecently(friendRaw, history) ? ` ${friendRaw}` : "";
    const biz = customBot.businessType || "our service";
    const reply = pickNonRepeating(
      lang === "hindi"
        ? [
            `नमस्ते${sender}! ${biz} के बारे में क्या जानकारी चाहिए?`,
            `जी, बताइए ${biz} से जुड़ा क्या सवाल है?`,
            `हम अभी उपलब्ध हैं—आप क्या पूछना चाहेंगे?`
          ]
        : lang === "hinglish"
        ? [
            `Hey${sender}! ${biz} ke baare mein kya jaanna hai?`,
            `Haan ji, ${biz} se related kya details chahiye?`,
            `Bilkul, batao kya check karna hai?`
          ]
        : [
            `Hi${sender}! What would you like to know about ${biz}?`,
            `Sure, feel free to share what details you need.`,
            `Happy to share info on ${biz} — what are you looking for?`
          ],
      history
    );
    return {
      reply,
      engine: "custom-bot-fallback",
      ...(lastAiError ? { aiError: lastAiError } : {})
    };
  }

  return {
    reply: buildLocalMenuReply(customerName, userMessage, history),
    engine: settings.botMode === "personal" ? "personal-fallback" : "local-menu-fallback",
    ...(lastAiError ? { aiError: lastAiError } : {})
  };
}

module.exports = {
  generateHumanReply
};
