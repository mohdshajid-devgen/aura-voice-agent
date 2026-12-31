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

// Sarvam codemix sometimes returns mixed script ("delivery charges
// बताओ"). Shajid's rule: English word present -> whole transcript in
// Roman Hinglish. Transliterate any Devanagari words left in the Roman
// transcript (common words first, then a simple sound mapping).
const DEVA_WORDS = { "बताओ":"batao","बताइए":"bataiye","बताना":"batana","है":"hai","हैं":"hain","क्या":"kya","कितना":"kitna","कितने":"kitne","मेरा":"mera","मेरी":"meri","मुझे":"mujhe","आप":"aap","नहीं":"nahi","चाहिए":"chahiye","कब":"kab","कैसे":"kaise","क्यों":"kyun","कहाँ":"kahan","करो":"karo","करना":"karna","होगा":"hoga","वाला":"wala","वाली":"wali","अच्छा":"accha","ठीक":"theek","धन्यवाद":"dhanyavaad","शुक्रिया":"shukriya","मिलेगा":"milega","आएगा":"aayega","लगेगा":"lagega","आज":"aaj","कल":"kal","पैसा":"paisa","पैसे":"paise","रुपये":"rupaye","सामान":"samaan","घर":"ghar","नाम":"naam","पता":"pata","भेजो":"bhejo","बोलिए":"boliye","सुनिए":"suniye","देखो":"dekho","कृपया":"kripaya","ज़रूर":"zaroor","बिल्कुल":"bilkul","समझ":"samajh","पार्सल":"parcel","ऑर्डर":"order" };
const DEVA_MAP = { "अ":"a","आ":"aa","इ":"i","ई":"ee","उ":"u","ऊ":"oo","ए":"e","ऐ":"ai","ओ":"o","औ":"au","क":"k","ख":"kh","ग":"g","घ":"gh","ङ":"ng","च":"ch","छ":"chh","ज":"j","झ":"jh","ञ":"n","ट":"t","ठ":"th","ड":"d","ढ":"dh","ण":"n","त":"t","थ":"th","द":"d","ध":"dh","न":"n","प":"p","फ":"ph","ब":"b","भ":"bh","म":"m","य":"y","र":"r","ल":"l","व":"v","श":"sh","ष":"sh","स":"s","ह":"h","ड़":"d","ढ़":"dh","फ़":"f","ज़":"z","क़":"q","ा":"aa","ि":"i","ी":"ee","ु":"u","ू":"oo","े":"e","ै":"ai","ो":"o","ौ":"au","ं":"n","ँ":"n","ः":"h","्":"","ृ":"ri","ॉ":"o" };
function devaToRoman(text) {
  return text.replace(/[\u0900-\u097F]+/g, word => {
    if (DEVA_WORDS[word]) return DEVA_WORDS[word];
    let out = "", chars = [...word];
    chars.forEach((c, i) => {
      if (DEVA_MAP[c] !== undefined) {
        out += DEVA_MAP[c];
        // inherent "a" after a consonant unless a vowel sign/halant follows
        const next = chars[i+1];
        if ("कखगघङचछजझञटठडढणतथदधनपफबभमयरलवशषसह".includes(c) &&
            !(next && "ािीुूेैोौ्ंँःृॉ".includes(next)) && i < chars.length-1) out += "a";
      }
    });
    return out.replace(/aa(?=[bcdfghjklmnpqrstvwxz])/g, "a");
  });
}

async function transcribeOnce(key, bytes, mode, model) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "audio/wav" }), "utterance.wav");
  form.append("model", model);
  form.append("mode", mode);
  const r = await fetch("https://api.sarvam.ai/speech-to-text", {
    method: "POST", headers: { "api-subscription-key": key }, body: form,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || ("STT " + r.status));
  return { transcript: (data.transcript || "").trim(), language_code: data.language_code || null, model };
}

// Mic model: Saaras v4 first (31 Dec upgrade); if v4 errors or hears
// nothing, fall back to v3 for that utterance. Voice stays Bulbul
// v4-flash in api/tts.js.
async function transcribe(key, bytes, mode) {
  try {
    const out = await transcribeOnce(key, bytes, mode, "saaras:v4");
    if (out.transcript) return out;
  } catch { /* fall through to v3 */ }
  return transcribeOnce(key, bytes, mode, "saaras:v3");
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
    // English word present -> Roman Hinglish, never mixed script.
    if (script === "roman" && /[\u0900-\u097F]/.test(chosen.transcript))
      chosen = { ...chosen, transcript: devaToRoman(chosen.transcript) };
    return res.status(200).json({ transcript: chosen.transcript, language_code: chosen.language_code, script, model: chosen.model || null });
  } catch {
    return res.status(502).json({ error: "Could not reach Sarvam STT" });
  }
}
