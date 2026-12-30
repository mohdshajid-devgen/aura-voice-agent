// Serverless TTS: browser -> this function -> Sarvam Bulbul v3.
// Sarvam is built for Indian languages/Hinglish and sounds far more
// natural than phone browser voices. Key stays server-side only.
// If SARVAM_API_KEY is not set, returns 503 and the browser falls
// back to its built-in voice, so the link always works.
const SPEAKERS = { "sarvam-ishita":"ishita", "sarvam-ritu":"ritu", "sarvam-suhani":"suhani", "sarvam-priya":"priya", "sarvam-neha":"neha", "sarvam-pooja":"pooja", "sarvam-simran":"simran", "sarvam-kavya":"kavya", "sarvam-shreya":"shreya", "sarvam-roopa":"roopa", "sarvam-tanya":"tanya", "sarvam-shruti":"shruti", "sarvam-kavitha":"kavitha", "sarvam-rupali":"rupali" }; // speaker only; language_code comes from reply text, never the voice
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.SARVAM_API_KEY;
  if (!key) return res.status(503).json({ error: "SARVAM_API_KEY not set" });
  const { text = "", voice = "sarvam-ishita", speed = 1, language = "en-IN" } = req.body || {};
  if (!String(text).trim()) return res.status(400).json({ error: "text required" });
  try {
    const r = await fetch("https://api.sarvam.ai/text-to-speech", {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-subscription-key": key },
      body: JSON.stringify({
        text: String(text).slice(0, 2400),
        target_language_code: language === "hi-IN" ? "hi-IN" : "en-IN",
        model: "bulbul:v3",
        speaker: SPEAKERS[voice] || "ishita",
        pace: Math.min(1.3, Math.max(0.7, Number(speed) || 1)),
        output_audio_codec: "mp3",
        speech_sample_rate: 16000,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.audios?.length)
      return res.status(502).json({ error: "Sarvam TTS failed", detail: data?.error?.message || r.status });
    return res.status(200).json({ audio: data.audios[0], format: "mp3" });
  } catch {
    return res.status(502).json({ error: "Could not reach Sarvam TTS" });
  }
}
