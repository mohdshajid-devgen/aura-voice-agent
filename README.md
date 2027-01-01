# Aria — AI Voice Agent for Aura Skincare

A browser-based voice agent that handles customer support calls for a mock
skincare brand, plus a manager control panel that changes how she speaks.
Built for the Datastraw AI + Tech Intern assessment.

**Live demo:** https://aura-voice-agent-sepia.vercel.app (works in Chrome, no login)

The interface is a tabbed console: sidebar navigation on desktop and
bottom tabs on mobile (Live Call / Voice Controls / Call History /
Manager Dashboard), per-control Live / next-reply badges, voice cards,
a visible brand-policy section, a sample-reply preview that follows
tone and length, coloured order-status pills in the test helper, call
history as a table with a slide-over call record, and a manager
dashboard whose numbers are computed from the real saved call records.

## How it works (own pipeline, no voice platform)

```
Customer speaks -> echo-cancelled mic recording + VAD end-of-speech
                -> /api/stt -> Sarvam Saaras v4 STT (v3 fallback; codemix: Hinglish stays Hinglish)
                -> /api/chat serverless function -> Groq openai/gpt-oss-20b (tool calling)
                -> tools run in code (order lookup / cancel / human handoff)
                -> /api/tts -> Sarvam Bulbul v4-flash voice (speed + voice from control panel)
```

- API keys live only in server environment variables (`GROQ_API_KEY` /
  `GROQ_API_KEYS` pool, `SARVAM_API_KEY`, optional `GEMINI_API_KEY`).
  They are never in the repo or in browser code.
- Fallback brain: Groq key pool -> `openai/gpt-oss-120b` (separate quota)
  -> Gemini 3.5 Flash-Lite (`gemini-3.5-flash-lite`) if a Gemini key is set.
- Language rule: pure Hindi -> Hindi, pure English -> English, mixed ->
  Hinglish, in both the transcript script and Aria's reply.
- Manager panel (Voice Controls tab): speed 0.7-1.3x,
  Friendly/Formal/Empathetic tone, four voices with preview, language,
  reply length and custom instructions with an explicit Save button.
  Badges on each control say whether it is Live or applies from the
  next reply, even mid-call; brand policy always wins over custom
  instructions and is listed in its own section on the page.
- The call card shows a live call timer; the finished call's duration
  is saved in its record.
- Call records keep the timestamped transcript, tools used, honest
  per-reply timings (reply ready + voice started) and a structured
  JSON record; history survives refresh. Clicking a call in the
  history shows a scannable call summary card (intent, resolution,
  order, tools, handoff, language, customer verified, duration) above
  the JSON; the page does not auto-scroll when a call ends.
- Footer links go straight to this GitHub repo, the README and
  DECISIONS.md, so an evaluator never has to guess where they are.
- Aria speaks the first sentence as soon as it arrives instead of waiting
  for the full reply, so the customer hears her start quickly.
- Order rules (verify phone digits, cancel only while Processing) are
  enforced in code, not only in the prompt.

## Run locally

1. Copy `.env.example` to `.env` and set `GROQ_API_KEY` and
   `SARVAM_API_KEY` (optional: `GROQ_API_KEYS` pool, `GEMINI_API_KEY`).
2. `npx vercel dev` (or deploy to Vercel and set the same env vars there).
3. Open in Chrome, allow the microphone, click **Start Call**.

## Make It Your Own — Option A: Manager dashboard

The dashboard shows total calls, resolved calls, human handoffs and
resolution rate (resolved calls ÷ total calls; human handoffs are not
counted as resolved), all calculated from the same call records the
app already saves — nothing is hardcoded. Call history can be
searched and filtered (all / resolved / human handoffs), and a
selected call's transcript can be exported as a text file. It helps a
support manager see in seconds whether Aria is resolving calls or
handing too many to humans, and which problems keep repeating.

## Voice choices

Natural voice via Sarvam Bulbul v4-flash (v3 fallback if a persona is rejected) (built for Hindi/Hinglish/Indian
English; I tested the full female catalog and kept four panel voices —
Ishita (default), Ritu, Suhani and Roopa, each with preview;
speed = pace, key only in the SARVAM_API_KEY server env var). There is
deliberately no browser-voice fallback: on phone tests the browser
voice kept speaking after End Call (ghost speech), so it was removed
entirely — if Sarvam is down, Aria stays silent and the reply is
text-only in the transcript.

## Challenges we faced and how we overcame them

**Echo loop.** On the first phone test Aria heard her own voice through
the speaker, treated it as the customer, and kept replying to herself;
the real customer was never heard. **First fix:** recognition pauses
while she speaks and auto-resumes after a short delay, transcripts
matching her last words are ignored, and tapping the mic interrupts her
instantly — reliable, but interruption needed a tap. **Then:** we
researched how Vapi/Retell/LiveKit handle barge-in (echo cancellation +
voice-activity threshold above the echo floor; Sarvam leaves interruption
to the client) and implemented that: the mic opens with
`echoCancellation`/`noiseSuppression`/`autoGainControl`, its level is
watched while Aria speaks, and sustained speech (~220ms) well above the
measured echo floor stops her and starts listening, while light
background noise does not cut her off. Tap-mic stays as backup. Honest
limit: phone-speaker echo is the hardest case, so this needs real-phone
testing; earphones make it much easier.

**Browser STT missed queries + language flip.** Listening originally used
browser SpeechRecognition: on Android Chrome it missed the second and the
interrupting query (recognition reopened too late / mic-stream conflicts),
and after a Hindi answer Aria's silence check-in flipped back to English.
**Fix:** listening moved to Sarvam Saaras STT — one echo-cancelled mic for
the whole call, VAD end-of-speech, utterance sent server-side (key stays
server-side), codemix mode so Hinglish stays Hinglish; the barge-in
pre-roll buffer now feeds the same STT path. The call also remembers the
customer's language, so check-in/goodbye/sorry lines stay in Hindi/Hinglish
once the customer speaks it. Interview point: one provider for ears and
voice (Sarvam) beats two half-working browser APIs on Indian languages.
A missed interruption must never end in silence: every barge-in (voice
or tap) stays "pending" until a question is captured, otherwise Aria
herself says she could not hear and asks for a repeat — in the
conversation language — then listens again. A watchdog covers the case
where voice-activity detection never starts a capture at all.

**Free-tier brain ran dry.** During late-night testing Groq's free limit
(~10 requests/min, ~100/day per model) was hit and Aria replied "voice
service busy" — the old fallback model had also been retired on the free
tier, so the fallback failed too. **Fix:** a fallback brain in
`api/chat.js` — fast Groq model across a server-side key pool
(`GROQ_API_KEYS`, comma-separated; 429 rotates to the next key at once),
then a second Groq model with its own daily quota, then Gemini
Flash-Lite free tier if `GEMINI_API_KEY` is set (tested live 31 Dec:
Hinglish policy answer, order lookup tool call, and Out-for-Delivery
cancel refusal all correct; ~1.6s reply vs Groq's ~1.1s, so Groq stays
first and Gemini is the deep backup). Evaluators should never see a dead agent just
because one free quota ended. Same night, mixed-script transcripts
("delivery charges बताओ") broke the language rule; now an English word
present means the whole transcript is Roman Hinglish (Devanagari words are
transliterated server-side) and the reply stays Hinglish.

**Verified order forgotten on follow-up.** After ORD-101 was verified
and answered, "mainne kya order kiyaa hai" was handed to a human: the
follow-up carries no order ID/phone, so the model treated it as unknown.
**Fix:** the browser remembers the order it verified in code (only on a
successful lookup, phone digits not kept) and sends it with every turn,
so it survives history trimming; the server prompt answers follow-ups
(item, value, payment, status) from it with no re-verification and no
tool call, and a deterministic server guard blocks a `transfer_to_human`
for such a follow-up. Damaged items and explicit human requests still
hand off, and a different order ID is verified first.

## Status

Feature-complete against the assessment brief: voice call with
interruption, order tools with code-enforced rules, manager control
panel, call records with structured JSON, test helper and the manager
dashboard. DECISIONS.md (in my own words) is in the repo.
