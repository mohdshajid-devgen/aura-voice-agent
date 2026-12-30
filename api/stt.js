// Serverless STT for barge-in capture: browser -> this function -> Sarvam Saaras.
// Why: browser SpeechRecognition is paused while Aria speaks (echo loop),
// so the words a customer uses to interrupt her were lost before
// recognition reopened. The page now buffers mic audio (echo-cancelled)
// while she speaks and sends the interrupting utterance here.
// Key stays server-side only. Codemix mode keeps Hinglish as Hinglish.
export const config = { api: { bodyParser: { sizeLimit: "4mb" } } };
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.SARVAM_API_KEY;
  if (!key) return res.status(503).json({ error: "SARVAM_API_KEY not set" });
  const { audio = "" } = req.body || {};
  if (!audio || audio.length > 3_500_000) return res.status(400).json({ error: "audio required" });
  try {
    const bytes = Buffer.from(audio, "base64");
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "audio/wav" }), "barge-in.wav");
    form.append("model", "saaras:v3");
    form.append("mode", "codemix");
    const r = await fetch("https://api.sarvam.ai/speech-to-text", {
      method: "POST",
      headers: { "api-subscription-key": key },
      body: form,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: "Sarvam STT failed", detail: data?.error?.message || r.status });
    return res.status(200).json({ transcript: (data.transcript || "").trim(), language_code: data.language_code || null });
  } catch {
    return res.status(502).json({ error: "Could not reach Sarvam STT" });
  }
}
