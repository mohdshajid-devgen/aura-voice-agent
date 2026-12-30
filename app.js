import { SAMPLE_ORDERS } from "./data.js";
const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
let orders = store.get("aria_orders", null) || structuredClone(SAMPLE_ORDERS);
let settings = store.get("aria_settings", { speed:1, tone:"Friendly", voice:"", language:"auto", replyLength:"Short", customInstructions:"" });
let history = store.get("aria_history", []);
let call = null, recog = null, silenceTimer = null, checkedIn = false;
let ariaSpeaking = false, speakSeq = 0, lastAriaTexts = [], recogWanted = false;
let currentAudio = null;
let listening = false, userHasSpoken = false, thinking = false, lastSpeechAt = 0;
let recogRunning = false, interimText = "", bargeCaptureUntil = 0;
// Natural call (PDF): no button press per turn. Recognition is paused
// while Aria speaks, then auto-resumes after a short echo-settling delay.
let autoListen = true, resumeTimer = null;
const norm = t => t.toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]/g," ").split(/\s+/).filter(w=>w.length>2);
function isEcho(text){ const a=new Set(norm(text)); if(a.size<3) return false;
  return lastAriaTexts.some(prev=>{ const b=norm(prev); if(!b.length) return false;
    const hit=b.filter(w=>a.has(w)).length; return hit/Math.min(a.size,b.length) > 0.45; }); }
function pauseRecog(){ recogWanted=false; listening=false; clearTimeout(resumeTimer); try{ recog && recog.abort(); }catch{} }
function scheduleAutoListen(delay=650){
  clearTimeout(resumeTimer);
  if(!call || !autoListen || ariaSpeaking || thinking) return;
  resumeTimer=setTimeout(()=>{ if(call && autoListen && !ariaSpeaking && !thinking
    && document.activeElement !== $("typed")) startListening(); }, delay);
}
// Auto-listen after Aria finishes (natural call), echo-safe: recognition
// never runs while she speaks, resumes after a delay, and transcripts
// matching her last words are ignored in userSaid/isEcho.
function startListening(attempt=0){
  if(!call || ariaSpeaking || recogRunning) return;
  // Android Chrome: holding a getUserMedia stream while
  // SpeechRecognition runs starves recognition - UI says Listening
  // but no transcript ever arrives (Shajid's 31 Dec test). Reliable
  // listening first: the echo monitor only holds the mic while Aria
  // speaks, and is always released before recognition opens.
  stopEchoMonitor();
  if(!recog){ $("error").textContent = "⚠️ Speech recognition needs Chrome. You can type below instead."; return; }
  recogWanted=true; listening=true; setStatus("Listening"); $("orb").className="listening";
  // Chrome throws InvalidStateError if start() is called while the
  // previous (aborted) session is still closing - exactly what happens
  // on barge-in. The old code swallowed that and never listened again,
  // so the interrupting sentence vanished. Retry until it opens.
  try{ recog.start(); }
  catch{ if(attempt < 10 && call && !ariaSpeaking)
    setTimeout(()=>startListening(attempt+1), 180); }
}
function stopListening(){
  recogWanted=false; listening=false; try{ recog && recog.stop(); }catch{}
  if(call && !ariaSpeaking){ setStatus("Your turn"); $("orb").className=""; }
}

// ---------- echo-cancellation barge-in ----------
// Challenge: on a phone speaker the mic hears Aria herself, so naive
// always-on listening made her reply to her own voice in a loop.
// First fix was tap-mic-to-interrupt. Now we also try what Vapi/Retell/
// LiveKit do: open the mic with echoCancellation + noiseSuppression +
// autoGainControl, watch its level while Aria speaks, and treat only
// sustained speech well above the measured echo floor as a real
// interruption. Light background noise stays below the threshold and
// does not cut her off. Tap-mic remains as a guaranteed backup.
let micStream = null, audioCtx = null, analyser = null, levelRaf = null;
let echoFloor = 0.01, loudSince = 0, speakStartedAt = 0;
// Barge-in pre-roll: while Aria speaks, recognition is paused, so the
// interrupting words used to vanish before it reopened (Shajid's test:
// first query missed, next one captured). We now keep a rolling PCM
// buffer of the echo-cancelled mic; on barge-in we keep recording until
// the customer pauses, then send that utterance to Sarvam STT.
let pcmChunks = [], pcmRate = 48000, capture = null; // {from,lastLoud}
function wavBase64(fromMs, toMs){
  const parts = pcmChunks.filter(c => c.t + c.d.length/pcmRate*1000 > fromMs && c.t < toMs);
  let total = 0; for (const c of parts) total += c.d.length;
  if (!total) return "";
  const pcm = new Float32Array(total); let off = 0;
  for (const c of parts) { pcm.set(c.d, off); off += c.d.length; }
  const ratio = pcmRate / 16000, outLen = Math.floor(total / ratio);
  const buf = new DataView(new ArrayBuffer(44 + outLen * 2));
  const wstr = (o, t) => { for (let i=0;i<t.length;i++) buf.setUint8(o+i, t.charCodeAt(i)); };
  wstr(0,"RIFF"); buf.setUint32(4, 36 + outLen*2, true); wstr(8,"WAVEfmt ");
  buf.setUint32(16,16,true); buf.setUint16(20,1,true); buf.setUint16(22,1,true);
  buf.setUint32(24,16000,true); buf.setUint32(28,32000,true);
  buf.setUint16(32,2,true); buf.setUint16(34,16,true);
  wstr(36,"data"); buf.setUint32(40, outLen*2, true);
  for (let i=0;i<outLen;i++){ const v=Math.max(-1,Math.min(1,pcm[Math.floor(i*ratio)]));
    buf.setInt16(44+i*2, v*32767, true); }
  const bytes = new Uint8Array(buf.buffer); let bin = "";
  for (let i=0;i<bytes.length;i+=8192) bin += String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(bin);
}
async function finishCapture(){
  const cap = capture; capture = null;
  const audio = wavBase64(cap.from, Date.now());
  stopEchoMonitor();
  if (!call) return;
  let text = "";
  try {
    setStatus("Thinking");
    const r = await fetch("/api/stt", { method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ audio }) });
    const d = await r.json().catch(()=>({}));
    if (r.ok) text = (d.transcript || "").trim();
  } catch {}
  if (!call) return;
  // Strip Aria's own tail if STT picked it up, keep the customer's part.
  if (text && isEcho(text)) text = "";
  if (text && norm(text).join("").length >= 3) { userSaid(text); return; }
  // Missed it: say so and listen, instead of silently dropping the turn.
  const sorry = "Sorry, I missed that. Could you please say it again?";
  call.messages.push({ role:"assistant", content:sorry }); addTurn("Aria", sorry);
  speak(sorry, armSilence);
}
async function startEchoMonitor(){
  if (micStream || !navigator.mediaDevices?.getUserMedia) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (!call || !ariaSpeaking) { stream.getTracks().forEach(t => t.stop()); return; }
    micStream = stream;
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = audioCtx.createMediaStreamSource(micStream);
    analyser = audioCtx.createAnalyser(); analyser.fftSize = 512;
    src.connect(analyser);
    // Rolling pre-roll buffer (last ~15s) so interrupting words spoken
    // BEFORE recognition could reopen are not lost.
    pcmRate = audioCtx.sampleRate; pcmChunks = [];
    const proc = audioCtx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = e => {
      pcmChunks.push({ t: Date.now(), d: new Float32Array(e.inputBuffer.getChannelData(0)) });
      const cut = Date.now() - 15000;
      while (pcmChunks.length && pcmChunks[0].t < cut) pcmChunks.shift();
    };
    const mute = audioCtx.createGain(); mute.gain.value = 0;
    src.connect(proc); proc.connect(mute); mute.connect(audioCtx.destination);
    const buf = new Float32Array(analyser.fftSize);
    const tick = () => {
      if (!micStream) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0; for (const v of buf) sum += v * v;
      const rms = Math.sqrt(sum / buf.length);
      if (capture) { // customer interrupted: record till they pause
        if (rms > 0.018) capture.lastLoud = Date.now();
        if (Date.now() - capture.lastLoud > 900 || Date.now() - capture.from > 12000) finishCapture();
      } else if (call && ariaSpeaking && Date.now() - speakStartedAt > 400) {
        // Adaptive threshold: track the echo floor slowly, require
        // speech ~2.8x above it (clamped), sustained for 220ms.
        echoFloor = Math.min(0.03, echoFloor * 0.97 + rms * 0.03);
        const threshold = Math.min(0.06, Math.max(0.022, echoFloor * 2.8));
        if (rms > threshold) {
          if (!loudSince) loudSince = Date.now();
          else if (Date.now() - loudSince >= 220) { const from = loudSince - 300; loudSince = 0; bargeIn(from); }
        } else loudSince = 0;
      } else loudSince = 0;
      levelRaf = requestAnimationFrame(tick);
    };
    tick();
  } catch { micStream = null; /* denied: tap-mic + typed still work */ }
}
function stopEchoMonitor(){
  capture = null;
  cancelAnimationFrame(levelRaf); levelRaf = null;
  micStream?.getTracks().forEach(t => t.stop()); micStream = null;
  audioCtx?.close().catch(()=>{}); audioCtx = null; analyser = null;
}
function bargeIn(fromMs){
  if (!call || !ariaSpeaking) return;
  speakSeq++; stopVoice(); ariaSpeaking = false;
  clearTimeout(silenceTimer);
  bargeCaptureUntil = Date.now() + 10000; interimText = "";
  setStatus("Listening"); $("orb").className = "listening"; updateMic();
  if (fromMs && micStream) {
    // Voice barge-in: the customer is ALREADY mid-sentence. Keep the
    // echo-cancelled mic recording (pre-roll from before detection)
    // until they pause, then transcribe with Sarvam STT. Recognition
    // alone missed exactly these first words.
    capture = { from: fromMs, lastLoud: Date.now() };
    return;
  }
  stopEchoMonitor(); // tap interrupt: hand the mic to recognition alone
  setTimeout(startListening, 250); // let Android release the stream
}

// ---------- tools: rules live in code ----------
function findOrder(id, phone) {
  const o = orders.find(x => x.order_id.toLowerCase() === String(id||"").trim().toLowerCase());
  if (!o) return { error: "No order found with that ID. Ask the customer to check the order ID." };
  if (o.phone_last4 !== String(phone||"").replace(/\D/g,"").slice(-4))
    return { error: "Phone digits do not match this order. Do not share any details. Ask again." };
  return { order: o };
}
const tools = {
  get_order_details(a) { const r = findOrder(a.order_id, a.phone_last4);
    return r.error ? { ok:false, message:r.error } : { ok:true, ...r.order }; },
  cancel_order(a) { const r = findOrder(a.order_id, a.phone_last4);
    if (r.error) return { ok:false, message:r.error };
    if (r.order.status !== "Processing")
      return { ok:false, message:`Refused in code: order is ${r.order.status}, only Processing orders can be cancelled. Customer may refuse at the door if out for delivery.` };
    r.order.status = "Cancelled"; store.set("aria_orders", orders); renderOrders();
    return { ok:true, message:`${r.order.order_id} is now Cancelled.` }; },
  transfer_to_human(a) {
    call.handedOff = true;
    $("handoff").hidden = false;
    $("handoff").innerHTML = `<b>Human handoff (simulated)</b><br>Customer: ${a.customer_name||"Unknown"}<br>Order: ${a.order_id||"-"}<br>Reason: ${a.reason}<br>Summary: ${a.summary}`;
    return { ok:true, message:"Handoff shown on screen. Tell the customer a person will take over and they will not need to repeat anything." };
  },
};

// ---------- speech out ----------
// Final four Sarvam voices chosen by Shajid after testing the full
// catalog: Ishita (default), Ritu, Suhani, Roopa. No browser voices in
// the list. Voice changes ONLY the speaker - reply language always
// follows the customer (voice is not sent to the chat API).
const SARVAM_VOICES = [
  { id:"sarvam-ishita", label:"Ishita (Sarvam) \u2605 liked, default", sarvam:true },
  { id:"sarvam-ritu", label:"Ritu (Sarvam) \u2605 liked", sarvam:true },
  { id:"sarvam-suhani", label:"Suhani (Sarvam) \u2605 liked", sarvam:true },
  { id:"sarvam-roopa", label:"Roopa (Sarvam)", sarvam:true },
];
function voiceProfiles() { return SARVAM_VOICES; }
function rawVoices() { try { return speechSynthesis.getVoices() || []; } catch { return []; } }
function currentProfile() {
  const ps = voiceProfiles();
  return ps.find(p => p.id === settings.voice)
    || ps.find(p => p.id === "sarvam-ishita") || ps[0];
}
function fillVoices() {
  const ps = voiceProfiles();
  const sel = $("voice"); if (!sel) return;
  const keep = currentProfile()?.id;
  sel.innerHTML = ps.map(p => `<option value="${p.id}">${p.label}</option>`).join("");
  if (keep) sel.value = keep;
}
fillVoices();
function bestBaseVoice(text) {
  // Emergency fallback only (Sarvam unreachable): any browser voice, so
  // the link never goes silent. Not a selectable option.
  const vs = rawVoices(); if (!vs.length) return null;
  const devanagari = /[\u0900-\u097F]/.test(text);
  const pick = pred => vs.filter(pred)[0];
  return (devanagari ? pick(v => /^hi/i.test(v.lang)) : pick(v => /en[-_]IN/i.test(v.lang)))
    || pick(v => /^en/i.test(v.lang)) || pick(v => /^hi/i.test(v.lang)) || vs[0];
}
function speakable(text) {
  return text.replace(/\*+/g, "").replace(/₹\s?([\d,]+)/g, "$1 rupees")
    .replace(/\bRs\.?\s?([\d,]+)/g, "$1 rupees").replace(/%/g, " percent")
    .replace(/ORD-(\d+)/gi, (m, d) => "order " + d.split("").join(" "));
}
function stopVoice(){ speechSynthesis.cancel(); if(currentAudio){ try{currentAudio.pause(); currentAudio.src="";}catch{} currentAudio=null; } }
async function speakSarvam(text, prof, mySeq, finish, onFirstAudio){
  // Sentence chunks: fetch/play the first chunk fast, prefetch the rest
  // while it plays, so Aria starts speaking sooner (latency budget).
  const lang = /[\u0900-\u097F]/.test(text) || /\b(hai|hain|kitna|kitne|mera|meri|kya|nahi|kar|karo|do|batao|batati|chahiye|aap|mujhe|zaroor|bilkul|par|se|ka|ki|ke|mein|aur|lagta|hoga|dhanyavaad|shukriya)\b/i.test(text) ? "hi-IN" : "en-IN"; // language from reply text, never from selected voice
  const chunks = speakable(text).match(/[^.!?।]+[.!?।]?/g)?.map(c=>c.trim()).filter(Boolean) || [text];
  const fetchChunk = async (chunk) => {
    const r = await fetch("/api/tts",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({text:chunk,voice:prof.id,speed:settings.speed,language:lang})});
    if(!r.ok) throw new Error("tts "+r.status);
    return (await r.json()).audio;
  };
  try{
    const pending = chunks.map(fetchChunk);
    for(const p of pending){
      const audio64 = await p; if(mySeq!==speakSeq) return;
      await new Promise((resolve,reject)=>{
        const audio = new Audio("data:audio/mp3;base64,"+audio64); currentAudio=audio;
        audio.onended = ()=>{ currentAudio=null; resolve(); };
        audio.onerror = reject;
        audio.onplaying = ()=>{ onFirstAudio && onFirstAudio(); };
        audio.play().catch(reject);
      });
      if(mySeq!==speakSeq) return;
    }
    finish();
  }catch(e){ if(mySeq===speakSeq) speakBrowser(text, prof, mySeq, finish, onFirstAudio); }
}
function speak(text, done, onFirstAudio) {
  pauseRecog(); ariaSpeaking = true; speakStartedAt = Date.now(); loudSince = 0; const mySeq = ++speakSeq;
  if (call) startEchoMonitor(); // mic held only while Aria speaks
  lastAriaTexts = [...lastAriaTexts.slice(-2), text];
  stopVoice();
  const prof = currentProfile();
  setStatus("Speaking"); $("orb").className = "speaking";
  let finished=false;
  const finish=()=>{ if(finished||mySeq!==speakSeq) return; finished=true; ariaSpeaking=false;
    stopEchoMonitor(); // release mic before recognition resumes
    $("orb").className=""; if(call) setStatus("Listening"); else updateMic(); done&&done(); scheduleAutoListen(); };
  if(prof?.sarvam){ speakSarvam(text, prof, mySeq, finish, onFirstAudio); return; }
  speakBrowserChunks(text, prof, mySeq, finish, onFirstAudio);
}
function speakBrowser(text, prof, mySeq, finish, onFirstAudio){ speakBrowserChunks(text, prof, mySeq, finish, onFirstAudio); }
function speakBrowserChunks(text, prof, mySeq, finish, onFirstAudio){
  const vs = rawVoices();
  const chunks = speakable(text).match(/[^.!?।]+[.!?।]?/g)?.map(c => c.trim()).filter(Boolean) || [text];
  let remaining = chunks.length;
  chunks.forEach((chunk, i) => {
    const u = new SpeechSynthesisUtterance(chunk);
    let v = bestBaseVoice(chunk);
    if (v) { u.voice = v; u.lang = v.lang; }
    else u.lang = /[\u0900-\u097F]/.test(chunk) ? "hi-IN" : "en-IN";
    u.pitch = prof?.pitch ?? 1;
    u.rate = Math.min(2, Math.max(0.5, Number(settings.speed) * (prof?.rateMul ?? 1) * (i === 0 ? 1 : 0.99)));
    u.onstart = () => { onFirstAudio && onFirstAudio(); };
    u.onend = u.onerror = () => { if (--remaining <= 0) finish(); };
    speechSynthesis.speak(u);
  });
  if (!chunks.length) finish();
}

// ---------- call flow ----------
function setStatus(s) { $("status").textContent = s; updateMic(); }
// Mic button exists only during a call, entering with an animation.
function showMic(on) {
  const wrap = document.querySelector(".mic-wrap"); if (!wrap) return;
  wrap.classList.toggle("show", on);
  if (on) { wrap.classList.remove("enter"); void wrap.offsetWidth; wrap.classList.add("enter"); }
}
// Mic button shows what a tap will do right now.
function updateMic() {
  const btn = $("micBtn"), label = $("micLabel"); if (!btn) return;
  btn.className = ariaSpeaking ? "interrupt" : (listening ? "listening" : "");
  label.textContent = ariaSpeaking ? "Just talk over Aria to interrupt, or tap mic"
    : listening ? "Listening — speak now (tap mic to mute)"
    : call ? "Your turn — just speak, or tap mic" : "Tap mic to talk";
}
// Push-to-talk: mic opens only on tap. While Aria speaks, tap stops her
// and starts listening (echo guard stays: recognition starts after her
// voice is off). Tap while listening stops listening.
function micTap() {
  if (!call) { startCall(); return; }
  autoListen = true; // a tap also re-enables natural auto-listen
  if (ariaSpeaking) { bargeIn(); return; } // same capture path as voice barge-in
  if (listening) { autoListen = false; stopListening(); armSilence(); return; } // tap while listening = mute auto-listen
  startListening();
}
function addTurn(who, text, ms, t0) {
  const t = new Date().toLocaleTimeString();
  const rec = { who, text, at: t, ...(ms ? { response_ms: ms } : {}) };
  call.transcript.push(rec);
  // Honest timing: "replied in 0.6s" was only the brain (LLM) time;
  // the voice starts later after TTS. Show both, updating live.
  const el = document.createElement("div"); el.className = "turn";
  el.innerHTML = `<b>${who}</b> <small>${t}${ms ? ` · reply ready in ${(ms/1000).toFixed(1)}s · voice starting…` : ""}</small><br>`;
  el.append(document.createTextNode(text));
  $("transcript").append(el); $("transcript").scrollTop = 1e6;
  let shown = false;
  return () => { if (shown || !ms) return; shown = true;
    const voiceMs = Math.round(performance.now() - (t0 ?? performance.now()));
    rec.voice_start_ms = voiceMs;
    el.querySelector("small").textContent =
      `${t} · reply ready in ${(ms/1000).toFixed(1)}s · voice started in ${(voiceMs/1000).toFixed(1)}s`;
  };
}
async function askBrain() {
  thinking = true; pauseRecog(); setStatus("Thinking"); const t0 = performance.now();
  for (let round = 0; round < 4; round++) {
    let data;
    try {
      const r = await fetch("/api/chat", { method:"POST", headers:{ "Content-Type":"application/json" },
        // voice deliberately NOT sent: speaker must never affect reply language
        body: JSON.stringify({ messages: call.messages, settings: { tone:settings.tone, language:settings.language, replyLength:settings.replyLength, customInstructions:settings.customInstructions } }) });
      data = await r.json();
      if (!r.ok) throw new Error(data.error || "Provider error");
    } catch (e) {
      $("error").textContent = "⚠️ " + e.message;
      addTurn("Aria", "Sorry, I am having a technical problem. Please try again in a moment.");
      thinking = false;
      speak("Sorry, I am having a technical problem. Please try again in a moment.", armSilence);
      return;
    }
    if (data.tool_calls?.length) {
      call.messages.push({ role:"assistant", content:data.content || "", tool_calls:data.tool_calls });
      for (const tc of data.tool_calls) {
        const name = tc.function.name; call.toolsUsed.push(name);
        let args = {}; try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
        if (args.order_id) { call.orderId = args.order_id; call.verified = true; }
        const result = tools[name] ? tools[name](args) : { ok:false, message:"Unknown tool" };
        call.messages.push({ role:"tool", tool_call_id:tc.id, content:JSON.stringify(result) });
      }
      continue; // let the model word the result
    }
    const text = (data.content || "Sorry, could you say that again?").trim();
    call.messages.push({ role:"assistant", content:text });
    const voiceStarted = addTurn("Aria", text, Math.round(performance.now() - t0), t0);
    thinking = false; speak(text, armSilence, voiceStarted);
    return;
  }
}
function userSaid(text, typed=false) {
  if (!call || !text.trim()) return;
  // Echo guard, but never during a barge-in capture window: those are
  // the customer's interrupting words, even if some match Aria's.
  if (!typed && (ariaSpeaking || (isEcho(text) && Date.now() > bargeCaptureUntil))) { scheduleAutoListen(400); return; }
  if (!typed && norm(text).join("").length < 3) { scheduleAutoListen(400); return; } // background blip
  bargeCaptureUntil = 0; interimText = "";
  checkedIn = false; userHasSpoken = true; lastSpeechAt = Date.now();
  listening = false; recogWanted = false; pauseRecog();
  clearTimeout(silenceTimer); $("error").textContent = "";
  addTurn("Customer", text);
  call.messages.push({ role:"user", content:text });
  speakSeq++; stopVoice(); ariaSpeaking = false; stopEchoMonitor(); // interruption: stop talking, listen
  askBrain();
}
// Silence check-in (PDF: check in once, then politely end) — but only
// mid-conversation: never right after the greeting, never while the
// customer is speaking/typing, and with a patient 25s wait, not 12s.
function armSilence() {
  clearTimeout(silenceTimer);
  if (!call || !userHasSpoken || ariaSpeaking) return;
  const wait = Math.max(4000, 25000 - (Date.now() - (lastSpeechAt || Date.now())));
  silenceTimer = setTimeout(() => {
    if (!call || ariaSpeaking || thinking) return;
    pauseRecog(); // check-in must not hear itself
    if (!checkedIn) { checkedIn = true;
      addTurn("Aria", "Hello, are you still there?");
      speak("Hello, are you still there?", armSilence);
    } else { addTurn("Aria", "Thank you for calling Aura Skincare. Goodbye!");
      speak("Thank you for calling Aura Skincare. Goodbye!", endCall); }
  }, wait);
}
function startCall(opts={}) {
  call = { id:"CALL-" + String(history.length + 1).padStart(4,"0"), started:new Date(),
    messages:[], transcript:[], toolsUsed:[], handedOff:false, orderId:null, verified:false };
  $("transcript").innerHTML = ""; $("handoff").hidden = true; $("error").textContent = "";
  $("startBtn").disabled = true; $("endBtn").disabled = false;
  checkedIn = false; userHasSpoken = false; listening = false; recogWanted = false;
  thinking = false; autoListen = true; lastSpeechAt = Date.now();
  showMic(true); // mic button animates in only once the call starts
  // No echo monitor yet: it starts inside speak() and is released
  // before listening, so recognition always owns the mic alone.
  const greet = "Hello, thank you for calling Aura Skincare. I am Aria. How can I help you today?";
  call.messages.push({ role:"assistant", content:greet }); addTurn("Aria", greet);
  if(!opts.silent) speak(greet); else setStatus("Your turn");
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $("error").textContent = "⚠️ Speech recognition needs Chrome. You can type below instead."; return; }
  recog = new SR(); recog.continuous = false; recog.interimResults = true; // interim = pre-roll for barge-in words
  recog.lang = settings.language === "hi" ? "hi-IN" : "en-IN";
  recog.onstart = () => { recogRunning = true; };
  recog.onresult = e => { if (ariaSpeaking) return; const r = e.results[e.results.length-1];
    if (!r.isFinal) { interimText = r[0].transcript; return; } // keep partial words
    interimText = "";
    // Background noise guard: final transcript, enough substance, and
    // confidence when the browser reports it (Android often reports 0).
    if (r[0].confidence === 0 || r[0].confidence >= 0.4) userSaid(r[0].transcript);
    else scheduleAutoListen(400); };
  recog.onerror = e => { listening = false; recogWanted = false; recogRunning = false;
    // Aborted/no-speech during barge-in capture: reopen at once so the
    // rest of the interrupting sentence is still heard.
    if (e.error === "audio-capture" && call && !ariaSpeaking) {
      stopEchoMonitor(); setTimeout(startListening, 400); return; }
    if ((e.error === "aborted" || e.error === "no-speech") && call && !ariaSpeaking
        && Date.now() < bargeCaptureUntil) { setTimeout(startListening, 120); return; }
    if (e.error === "not-allowed")
      $("error").textContent = "⚠️ Microphone is blocked. Allow it in the browser, or type below.";
    else if (e.error === "no-speech" && call) scheduleAutoListen(500); // keep natural call open quietly
    if (call && !ariaSpeaking && e.error === "not-allowed") setStatus("Your turn"); };
  // Natural call: when one recognition burst ends, quietly resume
  // listening (unless Aria is speaking/thinking or user muted via mic tap).
  recog.onend = () => { listening = false; recogWanted = false; recogRunning = false;
    // Android often ends a burst with only interim words and no final,
    // especially right after barge-in. Submit those words instead of
    // dropping the customer's sentence.
    if (call && !ariaSpeaking && interimText.trim().length >= 3) {
      const t = interimText; interimText = ""; userSaid(t); return; }
    if (call && !ariaSpeaking && !thinking)
      scheduleAutoListen(Date.now() < bargeCaptureUntil ? 60 : 350); };
}
function endCall() {
  if (!call) return;
  clearTimeout(silenceTimer); clearTimeout(resumeTimer); ariaSpeaking=false; thinking=false; recogWanted=false; listening=false;
  userHasSpoken=false; showMic(false); stopVoice(); stopEchoMonitor();
  try { recog && recog.stop(); } catch {}
  const intents = call.toolsUsed.includes("cancel_order") ? "CANCEL_ORDER"
    : call.handedOff ? "HUMAN_HANDOFF" : call.toolsUsed.length ? "ORDER_STATUS" : "GENERAL_QUERY";
  const record = { call_id:call.id, customer_intent:intents, order_id:call.orderId,
    customer_verified:call.verified, resolution_status:call.handedOff ? "HANDED_OFF" : "RESOLVED",
    tools_used:[...new Set(call.toolsUsed)], handed_off_to_human:call.handedOff,
    language:settings.language, customer_sentiment:"NEUTRAL",
    voice_settings:{ speed:Number(settings.speed), tone:settings.tone, reply_length:settings.replyLength },
    call_summary:`${call.transcript.length} turns. Tools: ${call.toolsUsed.join(", ") || "none"}. ${call.handedOff ? "Handed to human." : "Handled by Aria."}`,
    transcript:call.transcript };
  history.unshift(record); store.set("aria_history", history);
  call = null; setStatus("Ready"); $("orb").className = "";
  $("startBtn").disabled = false; $("endBtn").disabled = true;
  renderHistory(); $("record").textContent = JSON.stringify(record, null, 2);
}

// ---------- panel, orders, history, dashboard ----------
function bindSettings() {
  const map = { speed:"speed", tone:"tone", voice:"voice", language:"language", replyLength:"replyLength", custom:"customInstructions" };
  for (const [id, key] of Object.entries(map)) {
    if (id !== "voice") $(id).value = settings[key] ?? $(id).value;
    // Both events: some mobile browsers fire change but not input on
    // <select>, which silently dropped tone/voice changes mid-call.
    const apply = e => { settings[key] = id === "speed" ? Number(e.target.value) : e.target.value;
      $("speedVal").textContent = Number(settings.speed).toFixed(2).replace(/0$/,"") + "x";
      store.set("aria_settings", settings); };
    $(id).oninput = apply; $(id).onchange = apply;
  }
  fillVoices(); // restore saved voice profile into the dropdown
  $("speedVal").textContent = Number(settings.speed).toFixed(2).replace(/0$/,"") + "x";
  const preview = () => speak("Hello, I am Aria from Aura Skincare. How can I help you today?");
  $("previewVoice").onclick = preview;
  $("voice").addEventListener("change", preview); // hear the new voice at once
  $("resetSettings").onclick = () => { settings = { speed:1, tone:"Friendly", voice:settings.voice, language:"auto", replyLength:"Short", customInstructions:"" };
    store.set("aria_settings", settings); bindSettings(); };
}
function renderOrders() {
  // Test helper: tap a sample order to fill the type box with a ready
  // question, so an evaluator can test in one tap without memorising IDs.
  $("orders").innerHTML = orders.map(o =>
    `<div class="order-chip" data-q="Where is my order ${o.order_id}? My phone ends with ${o.phone_last4}" title="Tap to fill the question box">${o.order_id} · ${o.customer} · phone …${o.phone_last4} · ${o.item} · <b>${o.status}</b></div>`).join("");
  document.querySelectorAll(".order-chip").forEach(el => el.onclick = () => {
    $("typed").value = el.dataset.q; $("typed").focus();
    document.querySelector(".call").scrollIntoView({ behavior:"smooth", block:"start" });
  });
}
function renderHistory() {
  const resolved = history.filter(h => h.resolution_status === "RESOLVED").length;
  const reasons = {}; history.forEach(h => reasons[h.customer_intent] = (reasons[h.customer_intent]||0)+1);
  const top = Object.entries(reasons).sort((a,b)=>b[1]-a[1])[0];
  $("dashboard").innerHTML = [
    ["Calls handled", history.length],
    ["Resolved by Aria", history.length ? Math.round(resolved/history.length*100)+"%" : "—"],
    ["Top reason", top ? top[0].replaceAll("_"," ") : "—"],
    ["Needs follow-up", history.filter(h=>h.handed_off_to_human).length],
  ].map(([k,v]) => `<div class="stat"><b>${v}</b>${k}</div>`).join("");
  $("history").innerHTML = history.length ? history.map((h,i) =>
    `<div class="hist" data-i="${i}"><b>${h.call_id}</b> · ${h.customer_intent.replaceAll("_"," ")} · ${h.resolution_status} · ${h.order_id||""}</div>`).join("")
    : "<p class='note'>No calls yet. Start a call above.</p>";
  document.querySelectorAll(".hist").forEach(el => el.onclick = () =>
    $("record").textContent = JSON.stringify(history[el.dataset.i], null, 2));
}
$("startBtn").onclick = startCall; $("endBtn").onclick = endCall;
function sendTyped(){ const v=$("typed").value.trim(); if(!v) return; $("typed").value="";
  if(!call) startCall({silent:true}); userSaid(v, true); }
$("typed").onkeydown = e => { if (e.key === "Enter") sendTyped(); };
$("sendBtn").onclick = sendTyped;
$("micBtn").onclick = micTap;
$("orb").onclick = micTap; // bonus shortcut; the mic button is the clear way
updateMic();
$("resetData").onclick = () => { orders = structuredClone(SAMPLE_ORDERS); store.set("aria_orders", orders); renderOrders(); };
bindSettings(); renderOrders(); renderHistory();
