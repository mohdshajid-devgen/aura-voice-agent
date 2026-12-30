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

## Status

Work in progress — see commit history. DECISIONS.md is written in my own
words before submission.
