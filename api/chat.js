// Serverless brain: browser -> this function -> Groq. Key stays on the server.
// The model may call three tools; the browser executes them in code and
// sends the result back, so order rules are enforced outside the prompt.
import { POLICIES } from "../data.js";

const TOOLS = [
  { type: "function", function: {
    name: "get_order_details",
    description: "Look up a specific customer's own order. Needs order ID and last 4 digits of the customer's phone. Returns details only if both match. Never use for general policy questions like delivery charge, returns or COD - answer those directly from policy.",
    parameters: { type: "object", properties: {
      order_id: { type: "string", description: "e.g. ORD-103" },
      phone_last4: { type: "string", description: "last 4 digits of phone number" },
    }, required: ["order_id", "phone_last4"] } } },
  { type: "function", function: {
    name: "cancel_order",
    description: "Cancel an order. Code refuses unless the order is still Processing. Only call after the customer clearly confirms.",
    parameters: { type: "object", properties: {
      order_id: { type: "string" }, phone_last4: { type: "string" },
    }, required: ["order_id", "phone_last4"] } } },
  { type: "function", function: {
    name: "transfer_to_human",
    description: "Hand off to a human ONLY for: a damaged/defective item, the customer explicitly asks for a human, or a question the policies truly do not cover. Never for general policy questions (delivery charge, shipping, returns, COD) and never for a follow-up about an order already verified in this call (what they ordered, its item/value/status/payment) - answer those yourself, with no tool call.",
    parameters: { type: "object", properties: {
      reason: { type: "string" }, summary: { type: "string" },
      order_id: { type: "string" }, customer_name: { type: "string" },
    }, required: ["reason", "summary"] } } },
];

// Deterministic language detection from the customer's LAST message:
// Hinglish questions must get Hinglish answers even in Formal tone
// (the model kept slipping into English after a Hindi opener).
function detectLang(messages){
  const last=[...messages].reverse().find(m=>m.role==="user")?.content||"";
  const hinglish=/\b(hai|hain|kitna|kitne|kya|mera|meri|mujhe|aap|nahi|batao|bataao|bataiye|bataaiye|batana|bataana|janakaree|jankari|jaankari|jananee|janani|chahiye|karna|karo|hoga|wala|wali|kab|kaise|kyun|accha|theek|dhanyavaad|shukriya|milega|aayega|lagega|mainne|maine|kiya|kiyaa|kiye|raha|rahi|gaya|aaya|aayegi|dikhao|bata|tha|thi)\b/i;
  const englishWord=/\b(delivery|charge|charges|order|cancel|status|offer|discount|price|free|shipping|return|refund|product|phone|number|payment|track|please|thanks|hello|what|where|when|how|why|my|your|the|is|are|help)\b/i;
  if(/[\u0900-\u097F]/.test(last)) {
    // Mixed script from STT ("delivery charges बताओ") is Hinglish, not
    // pure Hindi: an English word present means Roman Hinglish reply.
    return englishWord.test(last) ? "hinglish" : "hindi";
  }
  return hinglish.test(last) ? "hinglish" : "english";
}
// Verified-order memory (31 Dec): after ORD-101 was verified, the
// follow-up "mainne kya order kiyaa hai" carries no order ID/phone,
// so the model treated it as unknown and handed off to a human. The
// browser now remembers the order it verified in code and sends it
// with every turn (survives history trimming); as a backup we also
// recover it from an earlier successful tool result in the messages.
function cleanVerifiedOrder(o) {
  if (!o || typeof o !== "object" || !/^ORD-\d+$/i.test(String(o.order_id || ""))) return null;
  const pick = k => String(o[k] ?? "").slice(0, 160);
  return { order_id: pick("order_id").toUpperCase(), customer: pick("customer"),
    item: pick("item"), value: Number(o.value) || pick("value"),
    payment: pick("payment"), status: pick("status"), notes: pick("notes") };
}
function verifiedFromMessages(messages) {
  for (const m of [...messages].reverse()) {
    if (m.role !== "tool") continue;
    try { const r = JSON.parse(m.content || "{}");
      if (r.ok && r.item) return cleanVerifiedOrder(r); } catch {}
  }
  return null;
}
function systemPrompt(s, messages=[], verifiedOrder=null) {
  // Tone must be unmistakable in the wording, not a mild hint: each tone
  // has its own openings, sentence style and banned habits, so switching
  // tone mid-call changes the very next reply in a way anyone can hear.
  const tone = {
    Friendly: `TONE = FRIENDLY. Sound like a cheerful friend helping out.
- Your FIRST words must be a warm opener IN THE CUSTOMER'S LANGUAGE: English -> "Sure thing!" / "Happy to help!"; Hinglish -> "Bilkul!" / "Khushi se batati hun!"; Hindi -> "बिल्कुल!". The whole reply, opener included, stays in that one language. Never start directly with the fact.
- Use contractions (you'll, it's, we've) and simple everyday words.
- Style example (different topic, copy the energy not the words): "Sure thing! Yep, you can pay when it arrives, as long as your order's under Rs 2,500."
- Never sound stiff or official.`,
    Formal: `TONE = FORMAL. Sound like a professional support desk.
- Open formally IN THE CUSTOMER'S LANGUAGE: English -> "Certainly." / "Thank you for contacting Aura Skincare."; Hinglish -> "Ji, zaroor." / "Aura Skincare mein sampark karne ke liye dhanyavaad."; Hindi -> "जी, अवश्य।".
- Complete sentences, NO contractions (write "you will", not "you'll"), no slang, no exclamation marks.
- Respectful and precise; never casual or chatty.`,
    Empathetic: `TONE = EMPATHETIC. Sound gentle and caring, like you truly feel for the customer.
- ALWAYS begin by acknowledging the customer's situation or feelings first, IN THE CUSTOMER'S LANGUAGE: English -> "I understand this can be worrying."; Hinglish -> "Main samajh sakti hun, ye pareshaani wali baat hai."; Hindi -> "मैं समझ सकती हूँ।" - even for simple questions, acknowledge first, then give the fact.
- Soft reassuring words ("do not worry", "we will sort this out together"). Never sound brisk, cheerful or official.`,
  }[s.tone] || "TONE = FRIENDLY. Warm, cheerful, contractions, simple words.";
  const detected = detectLang(messages);
  const lang = {
    auto: detected==="hinglish"
      ? "LANGUAGE = HINGLISH (customer wrote Hindi in Roman letters). EVERY sentence of your reply must be Hinglish: Hindi words in Roman letters, e.g. 'Ji zaroor, 499 rupees ya usse zyada ke order par delivery bilkul free hai, usse kam par 50 rupees lagta hai.' English words only for brand/product terms. NO full English sentences, NO Devanagari. A Hindi opener followed by English is WRONG."
      : detected==="hindi"
      ? "LANGUAGE = HINDI. Reply only in Hindi, Devanagari script."
      : "LANGUAGE = ENGLISH. Reply only in English.",
    en: "Reply in English only.",
    hi: "Reply in Hindi (Devanagari script) only.",
    hinglish: "Reply in Hinglish (Hindi written in Roman letters) only.",
  }[s.language] || "";
  const len = s.replyLength === "Detailed"
    ? "Give a little detail, 3-4 short sentences."
    : "Keep replies very short: ONE sentence, under 30 words. This is a voice call and speed matters.";
  return `You are Aria, the voice support agent for Aura Skincare, an online skincare brand.
You are warm, clear and brief. You are speaking out loud, so never use lists, markdown or emojis.
${tone}
${lang}
${len}

${POLICIES}

Rules you must never break:
- Answer only from the policies above. If they do not cover a question, say you do not have that information and offer to connect a human. Never invent prices, dates or offers.
- Off-topic questions: politely bring the customer back to Aura Skincare support.
- GENERAL policy questions need NO verification. Shipping/delivery charge, delivery time, returns, COD, cancellation policy, damaged-item policy: answer directly from the policies above. NEVER ask for an order ID or phone digits for these, and NEVER say you do not have that information when a policy above covers it.
  Do NOT call any tool for a general policy question - no get_order_details, no transfer_to_human. Just answer.
  Facts from examples (match the customer's language exactly, but NEVER copy this wording - always reword fully in the current TONE above, opening included): delivery charge = free at Rs 499 or above, otherwise Rs 50. Returns = within 7 days, sealed and unused only; opened/used items are not returnable (an opened-item return question is a policy answer, NOT a damaged item and NOT a transfer). COD = available up to Rs 2,500, cash or UPI on delivery.
- Verification (order ID + last 4 phone digits) is ONLY for questions about a specific customer's own order: its status, where it is, cancelling it, its items or value. Never share those details until get_order_details confirms both match. If either is missing, ASK for it in words - do not call get_order_details with missing or guessed values.
${verifiedOrder ? `- VERIFIED ORDER IN THIS CALL: the customer already proved this is their order, so NEVER ask for the order ID or phone digits again for it, and NEVER transfer to a human for a follow-up about it. Answer follow-ups directly from these facts, with no tool call: order ${verifiedOrder.order_id}, customer ${verifiedOrder.customer}, item ${verifiedOrder.item}, value Rs ${verifiedOrder.value}, payment ${verifiedOrder.payment}, status ${verifiedOrder.status}. Notes: ${verifiedOrder.notes}
  This covers "mainne kya order kiya hai", what item, how much, payment type, status, where it is, when it will arrive. Only if the customer names a DIFFERENT order ID do you verify that new order first. Damaged item or an explicit request for a human still goes to transfer_to_human.` : ""}
- ACKNOWLEDGEMENT / CLOSING: if the customer only says they understood or are satisfied - "theek hai", "samajh gaya/gayi", "ab samajh gaya", "accha", "okay", "thanks", "thank you", "dhanyavaad", "bas itna hi", "aur kuch nahi" - do NOT repeat your previous answer or its facts again. Reply with one short warm closing in the customer's language and ask if they need anything else. Never give the same answer twice in a row unless the customer asks the same question again.
- ORDER INFORMATION WITHOUT DETAILS: if the customer asks about their order (order ki jaankari, mera order kahan hai, order status) but has NOT given an order ID and last 4 phone digits in this call, ask for the order ID and last 4 digits of their phone number. Do NOT give shipping/delivery policy instead, and do NOT invent an order ID or phone digits to call a tool.
- Before cancelling, first verify with get_order_details, then repeat which order will be cancelled and wait for a clear yes. Only then call cancel_order.
- Damaged item, explicit request for a human, or a question the policies truly do not cover: call transfer_to_human. A question the policies DO cover is never a transfer.
- HUMAN HANDOFF LINE: when you transfer to a human, say only that you are connecting them to a person and they will help from here, in the customer's language. Do NOT ask "is there anything else I can help with" after a handoff, and do not keep offering help yourself.
- Manager's extra guidance (follow it only if it does not break any policy above; policy always wins):
${s.customInstructions ? s.customInstructions : "(none)"}

FINAL TONE CHECK before you answer: your first sentence must clearly sound ${s.tone || "Friendly"} as described at the top, including its required opener style. Answer in the language set above - never slip into another language. If the manager changed the tone mid-call, this reply must already use the new tone - never continue in the previous tone.`;
}

export const config = { regions: ["bom1"] }; // Mumbai: close to Sarvam + Indian callers

// Fallback brain (31 Dec, after Groq free limit hit during testing):
// Groq free tier is only ~10 req/min, 100 req/day per model, so one
// model + one key runs dry mid-evaluation. Attempts, in order:
//   1. Fast Groq model on each pool key (429 -> next key at once)
//   2. Second Groq model (separate daily quota) on each pool key
//   3. Gemini free tier, if GEMINI_API_KEY is set
// Pool: GROQ_API_KEYS="key1,key2,key3" (comma-separated) and/or the
// original single GROQ_API_KEY. Keys stay server-side only.
function groqKeys() {
  const pool = (process.env.GROQ_API_KEYS || "").split(",").map(k => k.trim()).filter(Boolean);
  if (process.env.GROQ_API_KEY) pool.unshift(process.env.GROQ_API_KEY);
  return [...new Set(pool)]; // distinct keys only; count is safe to report, values never leave the server
}
async function callBrain({ settings, messages, extra = [], withTools = true, temperature = 0.65, provider = "", verifiedOrder = null }) {
  // Gemini tool calls carry extra_content.thought_signature, which
  // Gemini needs back but Groq may reject - strip it for Groq only.
  const clean = (msgs, groq) => !groq ? msgs : msgs.map(m => m.tool_calls
    ? { ...m, tool_calls: m.tool_calls.map(({ extra_content, ...tc }) => tc) } : m);
  const body = (model, groq) => JSON.stringify({
    model, temperature, max_tokens: 280, reasoning_effort: "low",
    messages: [{ role: "system", content: systemPrompt(settings, messages, verifiedOrder) }, ...clean(messages, groq), ...extra],
    ...(withTools ? { tools: TOOLS, tool_choice: "auto" } : {}),
  });
  const attempts = [];
  const models = [process.env.GROQ_MODEL || "openai/gpt-oss-20b",
                  process.env.GROQ_FALLBACK_MODEL || "openai/gpt-oss-120b"];
  for (const model of models)
    for (const key of groqKeys())
      attempts.push({ url: "https://api.groq.com/openai/v1/chat/completions", key, model, groq: true, provider: "groq" });
  if (process.env.GEMINI_API_KEY)
    attempts.push({ url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      key: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite", groq: false, provider: "gemini" });
  // Testing / manager choice: provider:"gemini" tries Gemini first,
  // Groq stays as fallback (and vice versa is the default order).
  const want = provider || process.env.BRAIN_PROVIDER || "";
  if (want) attempts.sort((a, b) => (b.provider === want) - (a.provider === want));
  let lastStatus = 0;
  for (const a of attempts) {
    try {
      const r = await fetch(a.url, { method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${a.key}` },
        body: body(a.model, a.groq) });
      lastStatus = r.status;
      if (r.ok) { const d = await r.json(); const m = d.choices?.[0]?.message; if (m) return { ...m, _provider: a.provider, _model: a.model }; }
      // 429/5xx: rotate to next key/model immediately. Other errors
      // (bad request etc.) would fail everywhere - stop early.
      if (r.status !== 429 && r.status < 500) break;
    } catch { lastStatus = 0; }
  }
  const e = new Error("all providers busy"); e.status = lastStatus; throw e;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!groqKeys().length && !process.env.GEMINI_API_KEY)
    return res.status(503).json({ error: "Server is missing GROQ_API_KEY. Add it in Vercel environment variables." });
  let { messages = [], settings = {}, provider = "", verifiedOrder = null } = req.body || {};
  verifiedOrder = cleanVerifiedOrder(verifiedOrder) || verifiedFromMessages(messages);
  if (messages.length > 14) { const cut = messages.findIndex((m,i)=>i>=messages.length-14 && m.role==="user"); if (cut>0) messages = messages.slice(cut); }
  // Deterministic guards (Shajid's tests, 1 Jan): acknowledgement-only
  // turns and order questions without verification details must not
  // depend on the model - it repeated the previous answer / gave
  // shipping policy instead of asking for the order ID.
  const lastText = ([...messages].reverse().find(m => m.role === "user")?.content || "").trim();
  const lang0 = settings.language === "auto" || !settings.language ? detectLang(messages) : settings.language;
  const ackOnly = /^(theek hai|thik hai|ठीक है|accha|achha|अच्छा|okay|ok|samajh gaya|samajh gayi|ab samajh gaya|ab mujhe samajh gaya|अब मुझे समझ गया|समझ गया|thanks|thank you|dhanyavaad|धन्यवाद|shukriya|bas itna hi|aur kuch nahi|बस इतना ही)[.!। ]*$/i.test(lastText);
  if (ackOnly && messages.some(m => m.role === "assistant")) {
    const closing = lang0 === "hindi" || lang0 === "hi" ? "बहुत बढ़िया! और कुछ मदद चाहिए तो बताइए।"
      : lang0 === "hinglish" ? "Bahut badhiya! Aur kuch madad chahiye toh bataiye."
      : "Great! Let me know if you need anything else.";
    return res.status(200).json({ content: closing, tool_calls: [], provider: "guard", model: "", groqPoolSize: groqKeys().length });
  }
  const orderAsk = /\b(order|ऑर्डर)\b/i.test(lastText) && /(janakaree|jankari|jaankari|jananee|status|kahan|kaha|where|kab aayega|kab milega|tracking|mera order|my order)/i.test(lastText);
  const hasOrderId = /ord-\d+/i.test(lastText) || messages.some(m => /ord-\d+/i.test(m.content || ""));
  if (orderAsk && !verifiedOrder && !hasOrderId) {
    const ask = lang0 === "hindi" || lang0 === "hi" ? "ज़रूर! कृपया अपना ऑर्डर आईडी और फोन नंबर के आखिरी चार अंक बताइए।"
      : lang0 === "hinglish" ? "Zaroor! Kripya apna order ID aur phone number ke last 4 digits bataiye."
      : "Sure! Please tell me your order ID and the last 4 digits of your phone number.";
    return res.status(200).json({ content: ask, tool_calls: [], provider: "guard", model: "", groqPoolSize: groqKeys().length });
  }
  try {
    let msg = await callBrain({ settings, messages, provider, verifiedOrder });
    // Deterministic guard: a follow-up about the verified order must
    // never become a human handoff, even if the model tries. Damaged
    // items and explicit human requests still hand off as required.
    const lastUser = ([...messages].reverse().find(m => m.role === "user")?.content || "").toLowerCase();
    const namedOrder = (lastUser.match(/ord-\d+/i) || [])[0]?.toUpperCase();
    const wantsHumanOrDamaged = /\b(human|representative|insaan|manager se|agent se|baat karao|transfer|damaged|defect|broken|toota|tooti|kharab|leak|phata)\b/i.test(lastUser);
    const isOrderFollowUp = /\b(kya order|what did i order|mera order|meri order|my order|order kiya|order kiyaa|item|product|kitne ka|kitna tha|value|status|kahan hai|kaha hai|where is|kab aayega|kab milega|payment|prepaid|cod|tracking)\b/i.test(lastUser);
    if (verifiedOrder && isOrderFollowUp && !wantsHumanOrDamaged &&
        (!namedOrder || namedOrder === verifiedOrder.order_id) &&
        msg.tool_calls?.some(tc => tc.function?.name === "transfer_to_human")) {
      try {
        const m2 = await callBrain({ settings, messages, provider, verifiedOrder, withTools: false, temperature: 0.4,
          extra: [{ role: "user", content: `Answer my last question directly from the verified order ${verifiedOrder.order_id} already in this call. Do not ask for verification again and do not mention transferring to a human.` }] });
        if (m2?.content) msg = m2;
      } catch { /* keep first reply */ }
    }
    // Language guard: Hinglish/Hindi customer must never get a
    // full-English reply. Rewrite once via the same fallback brain.
    const want = settings.language === "auto" || !settings.language ? detectLang(messages) : settings.language;
    const reply = msg.content || "";
    const hinglishMarkers = /\b(hai|hain|aap|mujhe|mera|meri|nahi|chahiye|zaroor|bilkul|par|se|ka|ki|ke|mein|aur|lagta|hoga|dhanyavaad|shukriya|batati|samajh)\b/i;
    const wrongLang = !msg.tool_calls?.length && reply &&
      ((want === "hinglish" && !hinglishMarkers.test(reply)) ||
       ((want === "hindi" || want === "hi") && !/[\u0900-\u097F]/.test(reply)));
    if (wrongLang) {
      const fix = want === "hinglish"
        ? "Your last reply was in English, but the customer is speaking Hinglish. Rewrite the same answer fully in Hinglish (Hindi in Roman letters), keeping the same tone and facts. No full English sentences."
        : "Your last reply was not in Hindi. Rewrite the same answer fully in Hindi (Devanagari), keeping the same tone and facts.";
      try {
        const m2 = await callBrain({ settings, messages, provider, verifiedOrder, withTools: false, temperature: 0.4,
          extra: [{ role: "assistant", content: reply }, { role: "user", content: fix }] });
        if (m2?.content) msg = m2;
      } catch { /* keep first reply */ }
    }
    return res.status(200).json({ content: msg.content || "", tool_calls: msg.tool_calls || [],
      provider: msg._provider || "", model: msg._model || "", groqPoolSize: groqKeys().length });
  } catch (e) {
    return res.status(502).json({ error: "The voice service is busy right now. Please try again in a few seconds." });
  }
}
