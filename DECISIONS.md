# DECISIONS.md — Aria, Aura Skincare voice agent

## Why I built my own pipeline instead of using a ready-made voice service

I did not use a ready-made voice service because I wanted my own control over all three parts — listening, thinking and speaking. The cost of this was that I faced many issues, like echo, and interrupting Aria in between was not working properly. I did the echo cancellation in the browser: the echo-cancellation mic stays on only while Aria is speaking, and when Aria is not speaking, it stays off.

## Why Sarvam

Sarvam gives better Hindi and Hinglish voices, and it also supports English. Our project needed all three languages, and Sarvam gave this at a very low cost compared to the other providers.

## The language rule — Hindi, Hinglish or English

I gave the model a simple language rule. If the customer speaks only Hindi words, Aria replies only in Hindi. If the customer speaks only English words, Aria replies only in English. And if even one Hindi word comes mixed with English, Aria replies in Hinglish, the same way the customer is speaking.

## Why Groq, with a key pool and a Gemini backup

Groq is fast and gives good models for free, but its request limits are very low. That is why I created a Groq API key pool — when one key is fully used, the agent changes the key automatically. And if all 4 keys are used up, we have a Gemini model as backup, which supports 500 requests a day.

## Why the cancel rule lives in code, not only in the prompt

Aria first verifies the user. The reason for not putting the cancel rule only in the prompt is that the model may forget it, but the code will not. Even if the model wants to cancel the order, if the order is shipped or out for delivery, cancelling from here is not possible — the customer can refuse it at the door, but it cannot be cancelled from here.

## Manager panel, call history and call summary

I have created a manager panel from which the manager can change the voice, tone and speed. These changes are applied from Aria's next response, and the manager can also give the model a specific instruction, like "give 10% off today". There is also a call summary and call history section in the manager dashboard. The call summary gives a quick overview — whether the call was resolved or handed to a human, whether the customer was verified, and more. The call history gives the data in JSON format, which can be exported in one click, and you can also see the conversation of the selected call in the same section.
