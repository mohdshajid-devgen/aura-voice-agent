// Serverless STT: browser -> this function -> Sarvam Saaras.
// Transcript script rules (Shajid, 31 Dec):
// - Pure Hindi, no English word -> Devanagari transcript, Hindi reply.
// - Mixed Hindi + English words -> Hinglish (Roman) transcript, Hinglish reply.
// - Pure English, no Hindi word -> English transcript, English reply.
// (Reply language follows the transcript script in api/chat.js.)
// How: run codemix (Roman) and transcribe (native script) in parallel
// on the same audio - no extra latency, both return together. If the
// Roman transcript contains a real English word, keep Roman; otherwise
// it was pure Hindi, so return the Devanagari transcript.
// Key stays server-side only.
export const config = { regions: ["bom1"], api: { bodyParser: { sizeLimit: "4mb" } } };

// Words that count as "English present". Deliberately excludes words
// shared/ambiguous in Hinglish speech (kar, do, hai, par...) and
// includes the English words customers actually mix in.
const ENGLISH = new Set(("delivery charge charges order cancel cancelled status offer offers discount price cost free shipping return refund exchange product item items phone number address payment cash online card upi cod track tracking delivered processing shipped out help support agent human manager call please thank thanks hello hi yes no okay ok what where when how why which who is are was were the a an my your this that it and or for to of in on at with from buy want need get give tell show check change update account login password website app link photo damaged broken wrong missing late early today tomorrow yesterday morning evening night good bad best new old size colour color cream serum face skin hair oil shampoo").split(" "));
const HINDI_ROMAN = new Set(("hai hain tha thi mera meri mere mujhe aap tum kya kyun kab kaise kitna kitne kahan batao bataiye batana chahiye nahi kar karo karna karke do de diya liya gaya gayi raha rahi hoga hogi wala wali kabhi abhi phir bhi toh hi se mein par ka ki ke ko aur ya lekin accha theek dhanyavaad shukriya milega aayega lagega bhejo bhej dijiye boliye suniye dekho samjha aaj kal parso subah shaam raat din paisa paise rupay rupaye samaan cheez dukaan ghar naam pata").split(" "));

function hasEnglishWord(roman) {
  const words = roman.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  // Any clear English word that is not also a Hindi Roman word.
  return words.some(w => ENGLISH.has(w) && !HINDI_ROMAN.has(w));
}

async function transcribe(key, bytes, mode) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "audio/wav" }), "utterance.wav");
  form.append("model", "saaras:v3");
  form.append("mode", mode);
  const r = await fetch("https://api.sarvam.ai/speech-to-text", {
    method: "POST", headers: { "api-subscription-key": key }, body: form,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || ("STT " + r.status));
  return { transcript: (data.transcript || "").trim(), language_code: data.language_code || null };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.SARVAM_API_KEY;
  if (!key) return res.status(503).json({ error: "SARVAM_API_KEY not set" });
  const { audio = "" } = req.body || {};
  if (!audio || audio.length > 3_500_000) return res.status(400).json({ error: "audio required" });
  try {
    const bytes = Buffer.from(audio, "base64");
    const [codemix, native] = await Promise.allSettled([
      transcribe(key, bytes, "codemix"),     // Roman / Hinglish
      transcribe(key, bytes, "transcribe"),  // native script (Devanagari for Hindi)
    ]);
    const roman = codemix.status === "fulfilled" ? codemix.value : null;
    const deva = native.status === "fulfilled" ? native.value : null;
    if (!roman && !deva) return res.status(502).json({ error: "Sarvam STT failed" });
    // Pure Hindi (no English word) -> Devanagari. English word present
    // (or pure English) -> Roman. Devanagari already -> keep it.
    let chosen = roman || deva, script = "roman";
    if (roman && deva && /[\u0900-\u097F]/.test(deva.transcript) && !hasEnglishWord(roman.transcript)) {
      chosen = deva; script = "devanagari";
    } else if (!roman && deva) {
      script = /[\u0900-\u097F]/.test(deva.transcript) ? "devanagari" : "roman";
    }
    return res.status(200).json({ transcript: chosen.transcript, language_code: chosen.language_code, script });
  } catch {
    return res.status(502).json({ error: "Could not reach Sarvam STT" });
  }
}
