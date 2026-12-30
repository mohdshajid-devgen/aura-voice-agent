# Aria — AI Voice Agent for Aura Skincare

A browser-based voice agent that handles customer support calls for a mock
skincare brand, plus a manager control panel that changes how she speaks.
Built for the Datastraw AI + Tech Intern assessment.

## How it works (own pipeline, no voice platform)

```
Customer speaks -> Browser speech recognition (STT)
                -> /api/chat serverless function -> Groq LLM (fast model, tool calling)
                -> tools run in code (order lookup / cancel / human handoff)
                -> Browser speech synthesis (TTS, speed + voice from control panel)
```

- The API key lives only in a server environment variable. It is never in
  the repo or in browser code.
- Aria speaks the first sentence as soon as it arrives instead of waiting
  for the full reply, so the customer hears her start quickly.
- Order rules (verify phone digits, cancel only while Processing) are
  enforced in code, not only in the prompt.

## Run locally

1. Copy `.env.example` to `.env` and set `GROQ_API_KEY`.
2. `npx vercel dev` (or deploy to Vercel and set the same env var there).
3. Open in Chrome, allow the microphone, click **Start Call**.

## Make It Your Own — Option A: Manager dashboard

The dashboard shows calls handled, share resolved, top call reasons and
calls needing follow-up, all from the same call records the app already
saves. It helps a support manager see in seconds whether Aria is resolving
calls or handing too many to humans, and which problems keep repeating.

## Voice choices

Natural voice via Sarvam Bulbul v3 (built for Hindi/Hinglish/Indian
English; I tested the full female catalog and kept four panel voices —
Ishita (default), Ritu, Suhani and Roopa, each with preview;
speed = pace, key only in the SARVAM_API_KEY server env var). If that
key is missing or Sarvam is down, Aria automatically falls back to a
browser voice, so the evaluator
link always works with no setup.

## Challenge we faced and how we overcame it (draft)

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

## Status

Work in progress — see commit history. DECISIONS.md is written in my own
words before submission.
