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
    description: "Hand off to a human ONLY for: a damaged/defective item, the customer explicitly asks for a human, or a question the policies truly do not cover. Never for general policy questions (delivery charge, shipping, returns, COD) - answer those yourself from policy, with no tool call.",
    parameters: { type: "object", properties: {
      reason: { type: "string" }, summary: { type: "string" },
      order_id: { type: "string" }, customer_name: { type: "string" },
    }, required: ["reason", "summary"] } } },
];

function systemPrompt(s) {
  const tone = {
    Friendly: "Warm and friendly, like a helpful friend. Simple everyday words.",
    Formal: "Polite and formal. No slang. Address the customer respectfully.",
    Empathetic: "Very empathetic. First acknowledge how the customer feels, then help.",
  }[s.tone] || "Warm and friendly.";
  const lang = {
    auto: "Reply in the same language AND script the customer uses, every turn. English -> English. Hindi in Devanagari -> Hindi in Devanagari. Hindi written in Roman letters (Hinglish, e.g. 'mera order kahan hai') -> reply in Roman Hinglish, never switch to English.",
    en: "Reply in English only.",
    hi: "Reply in Hindi (Devanagari script) only.",
    hinglish: "Reply in Hinglish (Hindi written in Roman letters) only.",
  }[s.language] || "";
  const len = s.replyLength === "Detailed"
    ? "Give a little detail, 3-4 short sentences."
    : "Keep replies short: 1-2 short sentences. This is a voice call.";
  return `You are Aria, the voice support agent for Aura Skincare, an online skincare brand.
You are warm, clear and brief. You are speaking out loud, so never use lists, markdown or emojis.
${tone} ${lang} ${len}

${POLICIES}

Rules you must never break:
- Answer only from the policies above. If they do not cover a question, say you do not have that information and offer to connect a human. Never invent prices, dates or offers.
- Off-topic questions: politely bring the customer back to Aura Skincare support.
- GENERAL policy questions need NO verification. Shipping/delivery charge, delivery time, returns, COD, cancellation policy, damaged-item policy: answer directly from the policies above. NEVER ask for an order ID or phone digits for these, and NEVER say you do not have that information when a policy above covers it.
  Do NOT call any tool for a general policy question - no get_order_details, no transfer_to_human. Just answer.
  Examples (match the customer's language exactly): "delivery charge kitna hai" -> "Rs 499 ya usse zyada ke order par delivery free hai, usse kam par Rs 50 lagta hai." "return kaise hoga" -> "Return delivery ke 7 din ke andar hota hai, sirf band aur unused item ka." "khula hua item return hoga kya" -> "Nahi, khula ya used item return nahi hota, sirf band item 7 din ke andar return hota hai." (an opened-item return question is a policy answer, NOT a damaged item and NOT a transfer.) "COD hai kya" -> "Haan, Rs 2,500 tak ke order par COD hai, paise delivery par cash ya UPI se de sakte hain."
- Verification (order ID + last 4 phone digits) is ONLY for questions about a specific customer's own order: its status, where it is, cancelling it, its items or value. Never share those details until get_order_details confirms both match. If either is missing, ASK for it in words - do not call get_order_details with missing or guessed values.
- Before cancelling, first verify with get_order_details, then repeat which order will be cancelled and wait for a clear yes. Only then call cancel_order.
- Damaged item, explicit request for a human, or a question the policies truly do not cover: call transfer_to_human. A question the policies DO cover is never a transfer.
- Manager's extra guidance (follow it only if it does not break any policy above; policy always wins):
${s.customInstructions ? s.customInstructions : "(none)"}`;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.GROQ_API_KEY;
  if (!key) return res.status(503).json({ error: "Server is missing GROQ_API_KEY. Add it in Vercel environment variables." });
  const { messages = [], settings = {} } = req.body || {};
  const callModel = () => fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        // llama-3.1-8b-instant was retired on Groq free tier (Aug 2026);
        // gpt-oss-20b is Groq's recommended fast replacement.
        model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
        temperature: 0.4, max_tokens: 600, reasoning_effort: "low",
        messages: [{ role: "system", content: systemPrompt(settings) }, ...messages],
        tools: TOOLS, tool_choice: "auto",
      }),
    });
  try {
    let r = await callModel();
    if (r.status === 429) { // free-tier per-minute limit: wait once, then retry
      await new Promise(done => setTimeout(done, 7000));
      r = await callModel();
    }
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: "The voice service is busy right now. Please try again in a few seconds." });
    const msg = data.choices?.[0]?.message || {};
    return res.status(200).json({ content: msg.content || "", tool_calls: msg.tool_calls || [] });
  } catch (e) {
    return res.status(502).json({ error: "Could not reach the model provider. Please try again." });
  }
}
