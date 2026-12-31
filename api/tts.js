// Serverless TTS: browser -> this function -> Sarvam Bulbul v3 STREAMING.
// Latency fix (31 Dec): the REST endpoint returns only after the whole
// clip is generated (measured 1.2-1.9s even for a short line), which
// pushed voice-start to ~2-3.3s. /text-to-speech/stream sends audio
// bytes as they are synthesized, so the browser can start playing on
// the first chunk. Same speakers Shajid chose (Ishita/Ritu/Suhani/
// Roopa are bulbul:v3 names). Key stays server-side only.
// If SARVAM_API_KEY is not set, returns 503. There is deliberately
// no browser-voice fallback (removed 31 Dec after ghost speech after
// End Call); the reply stays text-only in the transcript.
// Same four voices Shajid chose, as bulbul:v4-flash personas (v3 REST
// first-audio measured ~1.0-1.9s; v4-flash is Sarvam's low-latency
// tier). Falls back to bulbul:v3 names if v4 ever rejects a persona.
const SPEAKERS = { "sarvam-ishita":"ishita_enhi_companion", "sarvam-ritu":"ritu_hi_customer", "sarvam-suhani":"suhani_hi_social", "sarvam-roopa":"roopa_hi_companion" };
const SPEAKERS_V3 = { "sarvam-ishita":"ishita", "sarvam-ritu":"ritu", "sarvam-suhani":"suhani", "sarvam-roopa":"roopa" };
export const config = { regions: ["bom1"] }; // Mumbai: close to Sarvam + Indian callers
export default async function handler(req, res) {
  if (req.method === "GET") return res.status(200).json({ ok: true }); // warm-up ping
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.SARVAM_API_KEY;
  if (!key) return res.status(503).json({ error: "SARVAM_API_KEY not set" });
  const { text = "", voice = "sarvam-ishita", speed = 1, language = "en-IN" } = req.body || {};
  if (!String(text).trim()) return res.status(400).json({ error: "text required" });
  try {
    const r = await fetch("https://api.sarvam.ai/text-to-speech/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-subscription-key": key },
      body: JSON.stringify({
        text: String(text).slice(0, 2400),
        language_code: language === "hi-IN" ? "hi-IN" : "en-IN",
        model: "bulbul:v4-flash",
        speaker: SPEAKERS[voice] || "ishita",
        pace: Math.min(1.3, Math.max(0.7, Number(speed) || 1)),
        output_audio_codec: "mp3",
        output_audio_bitrate: "64k",
        speech_sample_rate: 16000,
        enable_cached_responses: true,
      }),
    });
    if (!r.ok || !r.body) {
      const r3 = await fetch("https://api.sarvam.ai/text-to-speech/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-subscription-key": key },
        body: JSON.stringify({
          text: String(text).slice(0, 2400),
          language_code: language === "hi-IN" ? "hi-IN" : "en-IN",
          model: "bulbul:v3", speaker: SPEAKERS_V3[voice] || "ishita",
          pace: Math.min(1.3, Math.max(0.7, Number(speed) || 1)),
          output_audio_codec: "mp3", output_audio_bitrate: "64k", speech_sample_rate: 16000,
        }),
      });
      if (!r3.ok || !r3.body) return res.status(502).json({ error: "Sarvam TTS failed" });
      res.status(200); res.setHeader("Content-Type", "audio/mpeg"); res.setHeader("Cache-Control", "no-store");
      for await (const chunk of r3.body) res.write(Buffer.from(chunk));
      return res.end();
    }
    res.status(200);
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");
    // Pipe chunks through as they arrive - no buffering, no base64.
    for await (const chunk of r.body) res.write(Buffer.from(chunk));
    res.end();
  } catch {
    if (!res.headersSent) return res.status(502).json({ error: "Could not reach Sarvam TTS" });
    res.end();
  }
}
