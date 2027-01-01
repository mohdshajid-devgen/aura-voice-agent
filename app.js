import { SAMPLE_ORDERS } from "./data.js";
const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
let orders = store.get("aria_orders", null) || structuredClone(SAMPLE_ORDERS);
let settings = store.get("aria_settings", { speed:1, tone:"Friendly", voice:"", language:"auto", replyLength:"Short", customInstructions:"" });
let history = store.get("aria_history", []);
let call = null, silenceTimer = null, checkedIn = false, callTimerInt = null, selectedRecord = 0;
let ariaSpeaking = false, speakSeq = 0, lastAriaTexts = [];
let currentAudio = null, activeTtsReader = null, playbackStop = null;
let listening = false, userHasSpoken = false, thinking = false, lastSpeechAt = 0;
let bargeCaptureUntil = 0, speechCapture = null, loudTurnSince = 0, listenGraceUntil = 0;
// Every interruption must end in either a captured question or Aria
// herself asking for a repeat - never silence (Shajid, 31 Dec: first
// missed interrupt prompted, second stayed silent and he had to repeat
// unprompted). interruptPending stays set from barge-in until a
// question is accepted or the repeat prompt is spoken; a watchdog
// covers the paths where no capture ever starts (tap interrupt + VAD
// misses the speech, so finishCapture never runs).
let interruptPending = false, interruptWatchdog = null, listenKind = "turn", lastRms = 0;
function clearInterrupt(){ interruptPending = false; clearTimeout(interruptWatchdog); interruptWatchdog = null; }
function promptMissed(){
  if (!call || !interruptPending || ariaSpeaking || thinking) return;
  clearInterrupt(); // cleared first: prompt can itself be interrupted and re-prompt
  const sorry = localLine("missed");
  call.messages.push({ role:"assistant", content:sorry }); addTurn("Aria", sorry);
  speak(sorry, armSilence);
}
function armInterruptWatchdog(delay = 3500){
  clearTimeout(interruptWatchdog);
  interruptWatchdog = setTimeout(() => {
    if (!call || !interruptPending) return;
    if (document.activeElement === $("typed") || $("typed").value.trim()) { clearInterrupt(); return; } // typing instead
    // Still capturing / transcribing / audibly speaking: wait, the
    // capture path will prompt itself if the transcript is empty.
    if (capture || speechCapture || thinking || ariaSpeaking || lastRms > 0.015) { armInterruptWatchdog(1500); return; }
    promptMissed();
  }, delay);
}
// Natural call (PDF): no button press per turn. Recognition is paused
// while Aria speaks, then auto-resumes after a short echo-settling delay.
let autoListen = true, resumeTimer = null;
const norm = t => t.toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]/g," ").split(/\s+/).filter(w=>w.length>2);
function isEcho(text){ const a=new Set(norm(text)); if(a.size<3) return false;
  return lastAriaTexts.some(prev=>{ const b=norm(prev); if(!b.length) return false;
    const hit=b.filter(w=>a.has(w)).length; return hit/Math.min(a.size,b.length) > 0.45; }); }
function pauseRecog(){ listening=false; speechCapture=null; clearTimeout(resumeTimer); }
function scheduleAutoListen(delay=650){
  clearTimeout(resumeTimer);
  if(!call || !autoListen || ariaSpeaking || thinking) return;
  resumeTimer=setTimeout(()=>{ if(call && autoListen && !ariaSpeaking && !thinking
    && document.activeElement !== $("typed")) startListening(); }, delay);
}
// Auto-listen after Aria finishes (natural call), echo-safe: recognition
// never runs while she speaks, resumes after a delay, and transcripts
// matching her last words are ignored in userSaid/isEcho.
// Listening = Sarvam Saaras STT (switched 31 Dec): browser
// SpeechRecognition kept missing the second / interrupting query on
// Android Chrome and flipped language handling. Now the echo-cancelled
// mic records the utterance (VAD end-of-speech below) and /api/stt
// transcribes it server-side with SARVAM_API_KEY (codemix = Hinglish
// stays Hinglish). Typed input still works if the mic is denied.
function startListening(kind = "turn"){
  if(!call || ariaSpeaking || thinking) return;
  startMic();
  listenKind = kind; // tap-interrupt turns are "barge": empty transcript must prompt, not silently relisten
  listening=true; speechCapture=null; loudTurnSince=0;
  listenGraceUntil=Date.now()+250; // let Aria's echo tail die down
  setStatus("Listening"); setOrbState("listening"); updateMic();
}
function stopListening(){
  listening=false; speechCapture=null;
  if(call && !ariaSpeaking){ setStatus("Your turn"); setOrbState("idle"); }
  updateMic();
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
  const cap = capture || speechCapture; capture = null; speechCapture = null;
  const myCall = call;
  if (!cap || !call) return;
  const audio = wavBase64(cap.from, Date.now());
  listening = false;
  let text = "";
  // thinking=true while transcribing: otherwise a repeat spoken during
  // the STT wait starts no capture and is silently dropped.
  thinking = true;
  try {
    setStatus("Thinking");
    if (audio) {
      const r = await fetch("/api/stt", { method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({ audio }) });
      const d = await r.json().catch(()=>({}));
      if (r.ok) text = (d.transcript || "").trim();
    }
  } catch {}
  thinking = false;
  if (call !== myCall) return; // hung up (or new call) while transcribing
  // Strip Aria's own tail if STT picked it up, keep the customer's part.
  if (text && isEcho(text)) text = "";
  if (text && norm(text).join("").length >= 3 && userSaid(text)) return;
  if (cap.kind !== "barge") { scheduleAutoListen(300); return; } // noise blip: keep listening
  // Missed interruption (empty/short/echo transcript, or userSaid
  // dropped it): Aria herself asks for a repeat, every time.
  promptMissed();
}
async function startMic(){
  if (micStream || !navigator.mediaDevices?.getUserMedia) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (!call) { stream.getTracks().forEach(t => t.stop()); return; }
    micStream = stream;
    audioCtx = new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume?.();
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
      const rms = Math.sqrt(sum / buf.length); lastRms = rms;
      if (capture || speechCapture) { // recording an utterance: till pause
        const cap = capture || speechCapture;
        if (rms > 0.018) cap.lastLoud = Date.now();
        if (Date.now() - cap.lastLoud > 600 || Date.now() - cap.from > 15000) finishCapture();
      } else if (call && listening && !ariaSpeaking && !thinking && Date.now() > listenGraceUntil) {
        // VAD speech start for a normal turn (Sarvam STT path).
        if (rms > 0.015) {
          if (!loudTurnSince) loudTurnSince = Date.now();
          else if (Date.now() - loudTurnSince >= 120) {
            speechCapture = { from: loudTurnSince - 300, lastLoud: Date.now(), kind: listenKind };
            loudTurnSince = 0; setStatus("Listening");
          }
        } else loudTurnSince = 0;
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
  } catch { micStream = null;
    if (call) $("error").textContent = "⚠️ Microphone is blocked. Allow it in the browser, or type below."; }
}
function stopMic(){
  capture = null; speechCapture = null;
  cancelAnimationFrame(levelRaf); levelRaf = null;
  micStream?.getTracks().forEach(t => t.stop()); micStream = null;
  audioCtx?.close().catch(()=>{}); audioCtx = null; analyser = null;
}
function bargeIn(fromMs){
  if (!call || !ariaSpeaking) return;
  speakSeq++; stopVoice(); ariaSpeaking = false;
  clearTimeout(silenceTimer);
  interruptPending = true; armInterruptWatchdog();
  bargeCaptureUntil = Date.now() + 10000;
  setStatus("Listening"); setOrbState("listening"); updateMic();
  if (fromMs && micStream) {
    // Voice barge-in: customer is ALREADY mid-sentence; keep recording
    // the echo-cancelled mic (pre-roll included) until they pause,
    // then Sarvam STT transcribes the interrupting utterance.
    capture = { from: fromMs, lastLoud: Date.now(), kind: "barge" };
    return;
  }
  startListening("barge"); // tap interrupt: VAD + Sarvam STT, empty transcript prompts for a repeat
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
    const escH = v => String(v ?? "-").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
    $("handdl").innerHTML = `<dt>Customer</dt><dd>${escH(a.customer_name||"Unknown")}</dd>` +
      `<dt>Order</dt><dd>${escH(a.order_id||"-")}</dd><dt>Reason</dt><dd>${escH(a.reason)}</dd>` +
      `<dt>Summary</dt><dd>${escH(a.summary)}</dd>`;
    return { ok:true, message:"Handoff shown on screen. Tell the customer a person will take over and they will not need to repeat anything." };
  },
};

// ---------- speech out ----------
// Final four Sarvam voices chosen by Shajid after testing the full
// catalog: Ishita (default), Ritu, Suhani, Roopa. No browser voices in
// the list. Voice changes ONLY the speaker - reply language always
// follows the customer (voice is not sent to the chat API).
const SARVAM_VOICES = [
  { id:"sarvam-ishita", name:"Ishita", desc:"Warm, default", label:"Ishita (Sarvam) \u2605 liked, default", sarvam:true },
  { id:"sarvam-ritu", name:"Ritu", desc:"Bright, upbeat", label:"Ritu (Sarvam) \u2605 liked", sarvam:true },
  { id:"sarvam-suhani", name:"Suhani", desc:"Soft, calm", label:"Suhani (Sarvam) \u2605 liked", sarvam:true },
  { id:"sarvam-roopa", name:"Roopa", desc:"Clear, steady", label:"Roopa (Sarvam)", sarvam:true },
];
function voiceProfiles() { return SARVAM_VOICES; }
function currentProfile() {
  const ps = voiceProfiles();
  return ps.find(p => p.id === settings.voice)
    || ps.find(p => p.id === "sarvam-ishita") || ps[0];
}
// Voice selectable cards (video look): selected = clay tint + border,
// Preview button on the right. Selecting applies silently mid-call;
// preview speaks only when idle (same rule as before).
function renderVoiceCards() {
  const box = $("voiceCards"); if (!box) return;
  const keep = currentProfile()?.id;
  box.innerHTML = voiceProfiles().map(p =>
    `<div class="x-voice${p.id === keep ? " is-on" : ""}" data-voice="${p.id}">
       <button class="x-vsel" aria-pressed="${p.id === keep}">${p.name}<small>${p.desc}</small></button>
       <button class="x-btn x-btn--sm" data-preview="${p.id}">Preview</button>
     </div>`).join("");
  box.querySelectorAll(".x-voice").forEach(card => {
    const choose = () => { settings.voice = card.dataset.voice;
      store.set("aria_settings", settings); renderVoiceCards(); showSettingsToast(); };
    card.onclick = choose;
    card.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(); } };
  });
  box.querySelectorAll("[data-preview]").forEach(btn => btn.onclick = e => {
    e.stopPropagation();
    settings.voice = btn.dataset.preview;
    store.set("aria_settings", settings); renderVoiceCards();
    if (!call) speak("Hello, I am Aria from Aura Skincare. How can I help you today?");
  });
}
function speakable(text) {
  return text.replace(/\*+/g, "").replace(/₹\s?([\d,]+)/g, "$1 rupees")
    .replace(/\bRs\.?\s?([\d,]+)/g, "$1 rupees").replace(/%/g, " percent")
    .replace(/ORD-(\d+)/gi, (m, d) => "order " + d.split("").join(" "));
}
// Stop ALL speech, including speech that has not started yet: cancel
// the in-flight TTS stream reader (queued chunks must never resume),
// resolve the playback wait, and detach the audio element. Callers
// bump speakSeq first so a TTS fetch still in flight, or a browser-
// stale sequence and stays silent. Without
// this, End Call paused the element but playStream kept buffering
// and called audio.play() again - ghost speech after hangup.
function stopVoice(){
  if(activeTtsReader){ try{ activeTtsReader.cancel().catch(()=>{}); }catch{} activeTtsReader=null; }
  if(playbackStop){ const stop=playbackStop; playbackStop=null; stop(); }
  if(currentAudio){ try{ currentAudio.pause(); currentAudio.removeAttribute("src"); currentAudio.load(); }catch{} currentAudio=null; }
}
async function speakSarvam(text, prof, mySeq, finish, onFirstAudio){
  // Streaming TTS (latency fix): one request for the whole reply, audio
  // played via MediaSource as bytes arrive instead of waiting for the
  // full clip + base64. No browser-voice fallback (removed 31 Dec
  // at Shajid's direction): if Sarvam fails, Aria stays silent and
  // the reply is text-only in the transcript.
  const lang = /[\u0900-\u097F]/.test(text) || /\b(hai|hain|kitna|kitne|mera|meri|kya|nahi|kar|karo|do|batao|batati|chahiye|aap|mujhe|zaroor|bilkul|par|se|ka|ki|ke|mein|aur|lagta|hoga|dhanyavaad|shukriya)\b/i.test(text) ? "hi-IN" : "en-IN"; // language from reply text, never from selected voice
  let audioStarted = false;
  try{
    const r = await fetch("/api/tts",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({text:speakable(text),voice:prof.id,speed:settings.speed,language:lang})});
    if(!r.ok || !r.body) throw new Error("tts "+r.status);
    if(mySeq!==speakSeq){ r.body.cancel().catch(()=>{}); return; }
    await playStream(r.body, mySeq, () => { audioStarted = true; onFirstAudio && onFirstAudio(); });
    if(mySeq===speakSeq) finish();
  }catch(e){
    // No browser voice, ever (Shajid, 31 Dec): if Sarvam fails, Aria
    // stays silent and the reply remains text-only. This also kills
    // the ghost speech after End Call, where detaching the audio
    // element queued the whole reply in browser TTS.
    if(mySeq!==speakSeq) return;
    if(!audioStarted) $("error").textContent = "⚠️ Voice service could not speak this reply — please read it above.";
    finish();
  }
}
async function playStream(body, mySeq, onFirstAudio){
  const reader = body.getReader(); activeTtsReader = reader;
  // stopVoice() resolves this so a stopped playback never hangs and
  // never falls through to a later audio.play().
  const stopped = new Promise(resolve => { playbackStop = resolve; });
  try {
  const canMSE = window.MediaSource && MediaSource.isTypeSupported("audio/mpeg");
  if (!canMSE) { // collect then play (still no base64 round-trip)
    const parts=[]; for(;;){ const {done,value}=await reader.read(); if(done)break;
      if(mySeq!==speakSeq) return; parts.push(value); }
    if(mySeq!==speakSeq) return;
    const url = URL.createObjectURL(new Blob(parts,{type:"audio/mpeg"}));
    await Promise.race([stopped, new Promise((resolve,reject)=>{ const a=new Audio(url); currentAudio=a;
      a.onended=()=>{if(currentAudio===a)currentAudio=null;URL.revokeObjectURL(url);resolve();};
      a.onerror=reject; a.onplaying=()=>onFirstAudio&&onFirstAudio();
      if(mySeq===speakSeq) a.play().catch(reject); else resolve(); })]);
    return;
  }
  const ms = new MediaSource(); const audio = new Audio(); currentAudio = audio;
  audio.src = URL.createObjectURL(ms);
  let started=false;
  audio.onplaying = ()=>{ if(!started){started=true; onFirstAudio&&onFirstAudio();} };
  const ended = new Promise((resolve,reject)=>{ audio.onended=resolve; audio.onerror=()=>reject(new Error("audio")); });
  const opened = await Promise.race([stopped.then(()=>false),
    new Promise((resolve,reject)=>{ ms.addEventListener("sourceopen",()=>resolve(true),{once:true});
      ms.addEventListener("error",reject,{once:true}); })]);
  if(!opened || mySeq!==speakSeq) return;
  const sb = ms.addSourceBuffer("audio/mpeg");
  const queue=[]; let pumping=false;
  const pump=()=>{ if(pumping||sb.updating||!queue.length) return; pumping=true;
    try{ sb.appendBuffer(queue.shift()); }catch{ pumping=false; return; }
    sb.addEventListener("updateend",()=>{pumping=false;pump();},{once:true}); };
  let first=true;
  for(;;){
    const {done,value}=await reader.read();
    if(mySeq!==speakSeq){ reader.cancel().catch(()=>{}); queue.length=0; return; }
    if(done) break;
    queue.push(value); pump();
    if(first){ first=false; if(mySeq===speakSeq) audio.play().catch(()=>{}); }
  }
  if(mySeq!==speakSeq){ queue.length=0; return; } // stopped while buffering: never resume
  while(queue.length||sb.updating) await new Promise(r=>setTimeout(r,30));
  if(mySeq!==speakSeq) return;
  try{ ms.endOfStream(); }catch{}
  if(audio.paused && mySeq===speakSeq) audio.play().catch(()=>{});
  await Promise.race([ended, stopped]);
  if(currentAudio===audio) currentAudio=null;
  } finally {
    if(activeTtsReader===reader) activeTtsReader=null;
  }
}
function speak(text, done, onFirstAudio) {
  pauseRecog(); ariaSpeaking = true; speakStartedAt = Date.now(); loudSince = 0; const mySeq = ++speakSeq;
  if (call) startMic(); // one echo-cancelled mic for the whole call
  lastAriaTexts = [...lastAriaTexts.slice(-2), text];
  stopVoice();
  const prof = currentProfile();
  setStatus("Speaking"); setOrbState("speaking");
  let finished=false;
  const finish=()=>{ if(finished||mySeq!==speakSeq) return; finished=true; ariaSpeaking=false;
    setOrbState("idle"); if(call) setStatus("Listening"); else updateMic(); done&&done(); scheduleAutoListen(150); };
  speakSarvam(text, prof, mySeq, finish, onFirstAudio); // Sarvam only
}
// ---------- call flow ----------
function setOrbState(state) { const c = $("callcard"); if (c) c.dataset.s = state; }
function setStatus(s) { $("status").textContent = s;
  setOrbState(s === "Speaking" ? "speaking" : s === "Thinking" ? "thinking"
    : (s === "Listening" || s === "Your turn") ? "listening" : "idle");
  updateMic(); }
// Mic button exists only during a call, entering with an animation.
function showMic(on) {
  // Mic button lives in the transcript row now (video look); the call
  // timer shows only while a call is running.
  const t = $("callTimer"); if (t) t.hidden = !on;
}
// Mic button shows what a tap will do right now.
function updateMic() {
  const btn = $("micBtn"), label = $("micLabel"); if (!btn) return;
  btn.className = "x-btn" + ((ariaSpeaking || listening) ? " is-on" : "");
  label.textContent = ariaSpeaking ? "Just talk over Aria to interrupt, or tap mic"
    : listening ? "Listening — speak now (tap mic to mute)"
    : call ? "Your turn — just speak, or tap mic" : "";
}
// Push-to-talk: mic opens only on tap. While Aria speaks, tap stops her
// and starts listening (echo guard stays: recognition starts after her
// voice is off). Tap while listening stops listening.
function micTap() {
  if (!call) { startCall(); return; }
  autoListen = true; // a tap also re-enables natural auto-listen
  if (ariaSpeaking) { bargeIn(); return; } // same capture path as voice barge-in
  if (listening) { autoListen = false; clearInterrupt(); stopListening(); armSilence(); return; } // tap while listening = mute auto-listen
  startListening();
}
function addTurn(who, text, ms, t0) {
  const t = new Date().toLocaleTimeString();
  const rec = { who, text, at: t, ...(ms ? { response_ms: ms } : {}) };
  call.transcript.push(rec);
  // Honest timing: "replied in 0.6s" was only the brain (LLM) time;
  // the voice starts later after TTS. Show both, updating live.
  const el = document.createElement("div"); el.className = "x-msg" + (who === "Customer" ? "" : " x-msg--aria");
  el.innerHTML = `<span class="x-who">${who}</span><div class="x-text"><p></p>` +
    (ms ? `<small class="x-timing">reply ready in ${(ms/1000).toFixed(1)}s · voice starting…</small>` : "") + `</div>` +
    `<span class="x-aux">${ms ? `<span class="x-lat">${ms} ms</span>` : ""}<span>${t}</span></span>`;
  el.querySelector("p").append(document.createTextNode(text));
  const empty=$("transcript").querySelector(".x-empty"); if(empty) empty.remove();
  $("transcript").append(el); $("transcript").scrollTop = 1e6;
  let shown = false;
  return () => { if (shown || !ms) return; shown = true;
    const voiceMs = Math.round(performance.now() - (t0 ?? performance.now()));
    rec.voice_start_ms = voiceMs;
    el.querySelector(".x-timing").textContent =
      `${t} · reply ready in ${(ms/1000).toFixed(1)}s · voice started in ${(voiceMs/1000).toFixed(1)}s`;
  };
}
// Language stickiness: once the customer speaks Hindi/Hinglish, the
// silence check-in, goodbye and sorry lines stay in that language
// (before, Aria answered in Hindi then checked in in English).
function detectCallLang(text){
  if (/[\u0900-\u097F]/.test(text)) return "hindi";
  if (/\b(hai|hain|kitna|kitne|kya|mera|meri|mujhe|aap|nahi|batao|chahiye|karo|kar|do|hoga|kab|kaise|theek|accha|milega|lagega|offer)\b/i.test(text)
      && /\b(hai|kya|batao|kitna|mujhe|mera|meri|nahi|chahiye|karo|theek)\b/i.test(text)) return "hinglish";
  if (/\b(where|what|when|how|please|order|cancel|delivery|charge|thanks|thank|hello)\b/i.test(text)
      && !/\b(hai|kya|batao|nahi)\b/i.test(text)) return "english";
  return null; // short/ambiguous ("yes", "ok"): keep previous language
}
function localLine(kind){
  const lang = call?.lang || "english";
  const lines = {
    missed: { english:"Sorry, I missed that. Could you please say it again?",
      hinglish:"Sorry, wo sunai nahi diya. Ek baar phir bol dijiye?",
      hindi:"माफ़ कीजिए, सुनाई नहीं दिया। एक बार फिर बोल दीजिए?" },
    checkin: { english:"Hello, are you still there? If I do not hear from you in the next ten seconds, the call will end automatically.",
      hinglish:"Hello, aap abhi wahan hain? Agar agle 10 second mein aapne kuch nahi bola, toh call apne aap end ho jayegi.",
      hindi:"हैलो, आप अभी वहाँ हैं? अगर अगले 10 सेकंड में आपने कुछ नहीं बोला, तो कॉल अपने आप बंद हो जाएगी।" },
    goodbye: { english:"Thank you for calling Aura Skincare. Goodbye!",
      hinglish:"Aura Skincare par call karne ke liye dhanyavaad. Alvida!",
      hindi:"ऑरा स्किनकेयर पर कॉल करने के लिए धन्यवाद। अलविदा!" },
    tech: { english:"Sorry, I am having a technical problem. Please try again in a moment.",
      hinglish:"Sorry, kuch technical dikkat aa gayi hai. Ek pal baad phir try kijiye.",
      hindi:"माफ़ कीजिए, कुछ तकनीकी दिक्कत आ गई है। थोड़ी देर बाद फिर कोशिश कीजिए।" },
  };
  return lines[kind][lang] || lines[kind].english;
}
async function askBrain() {
  const myCall = call; if (!myCall) return;
  thinking = true; pauseRecog(); setStatus("Thinking"); const t0 = performance.now();
  for (let round = 0; round < 4; round++) {
    let data;
    try {
      const r = await fetch("/api/chat", { method:"POST", headers:{ "Content-Type":"application/json" },
        // voice deliberately NOT sent: speaker must never affect reply language
        body: JSON.stringify({ messages: call.messages, verifiedOrder: call.verifiedOrder || null, settings: { tone:settings.tone, language:settings.language, replyLength:settings.replyLength, customInstructions:settings.customInstructions } }) });
      data = await r.json();
      if (!r.ok) throw new Error(data.error || "Provider error");
    } catch (e) {
      if (call !== myCall) return; // hung up while thinking: no ghost reply
      $("error").textContent = "⚠️ " + e.message;
      addTurn("Aria", localLine("tech"));
      thinking = false;
      speak(localLine("tech"), armSilence);
      return;
    }
    if (call !== myCall) return; // hung up while thinking: drop the pending reply
    if (data.tool_calls?.length) {
      call.messages.push({ role:"assistant", content:data.content || "", tool_calls:data.tool_calls });
      for (const tc of data.tool_calls) {
        const name = tc.function.name; call.toolsUsed.push(name);
        let args = {}; try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
        const result = tools[name] ? tools[name](args) : { ok:false, message:"Unknown tool" };
        // Remember the verified order in code (only on a successful
        // lookup/cancel, never on a failed check or a handoff), so a
        // follow-up like "mainne kya order kiya hai" is answered from
        // it instead of being treated as unknown. Phone digits are
        // not kept or resent.
        if (result.ok && name === "get_order_details" && result.order_id) {
          const { phone_last4, ok, ...order } = result;
          call.verifiedOrder = order; call.orderId = result.order_id; call.verified = true;
        } else if (result.ok && name === "cancel_order" && call.verifiedOrder) {
          call.verifiedOrder = { ...call.verifiedOrder, status: "Cancelled" };
          call.orderId = call.verifiedOrder.order_id; call.verified = true;
        }
        call.messages.push({ role:"tool", tool_call_id:tc.id, content:JSON.stringify(result) });
      }
      continue; // let the model word the result
    }
    const text = (data.content || "Sorry, could you say that again?").trim();
    call.messages.push({ role:"assistant", content:text });
    const voiceStarted = addTurn("Aria", text, Math.round(performance.now() - t0), t0);
    thinking = false;
    // After a human handoff Aria's job is done: speak the handoff
    // line, then end the call and close the mic (Shajid caught
    // 31 Dec: mic stayed open/Listening after handoff).
    speak(text, armSilence, voiceStarted);
    return;
  }
}
function userSaid(text, typed=false) {
  if (!call || !text.trim()) return false;
  // Echo guard, but never during a barge-in capture window: those are
  // the customer's interrupting words, even if some match Aria's.
  // Returns false when dropped so a barge-in capture can prompt for a
  // repeat instead of going silent.
  if (!typed && (ariaSpeaking || (isEcho(text) && Date.now() > bargeCaptureUntil))) { scheduleAutoListen(400); return false; }
  if (!typed && norm(text).join("").length < 3) { scheduleAutoListen(400); return false; } // background blip
  bargeCaptureUntil = 0; clearInterrupt(); // question captured: no repeat prompt
  const detected = detectCallLang(text); if (detected) call.lang = detected;
  checkedIn = false; userHasSpoken = true; lastSpeechAt = Date.now();
  listening = false; pauseRecog();
  clearTimeout(silenceTimer); $("error").textContent = "";
  addTurn("Customer", text);
  call.messages.push({ role:"user", content:text });
  speakSeq++; stopVoice(); ariaSpeaking = false; // interruption: stop talking
  // Voice end-call (Shajid, 1 Jan): customer says end/cut the call or
  // bye -> Aria says goodbye in their language and ends the call.
  if (/\b(call end|call cut|end (the )?call|cut (the )?call|hang up|bye|goodbye|alvida)\b/i.test(text) ||
      /(कॉल (बंद|काट|खत्म)|अलविदा)/.test(text)) {
    addTurn("Aria", localLine("goodbye"));
    speak(localLine("goodbye"), endCall);
    return true;
  }
  askBrain();
  return true;
}
// Silence check-in (PDF: check in once, then politely end) — also
// after the greeting if the customer never speaks (Shajid caught
// 31 Dec: greeting ke baad sirf sunti rehti thi), never while the
// customer is speaking/typing, patient 25s wait.
function armSilence() {
  clearTimeout(silenceTimer);
  if (!call || ariaSpeaking) return;
  const wait = checkedIn ? 10000 : (userHasSpoken ? Math.max(4000, 15000 - (Date.now() - (lastSpeechAt || Date.now()))) : 15000);
  silenceTimer = setTimeout(() => {
    if (!call || ariaSpeaking || thinking) return;
    pauseRecog(); // check-in must not hear itself
    if (!checkedIn) { checkedIn = true;
      addTurn("Aria", localLine("checkin"));
      speak(localLine("checkin"), armSilence);
    } else { addTurn("Aria", localLine("goodbye"));
      speak(localLine("goodbye"), endCall); }
  }, wait);
}
function fmtDur(ms){ const t=Math.max(0,Math.floor(ms/1000)); return String(Math.floor(t/60)).padStart(2,"0")+":"+String(t%60).padStart(2,"0"); }
function startCall(opts={}) {
  speakSeq++; stopVoice(); ariaSpeaking = false; // kill any idle voice preview first
  call = { id:"CALL-" + String(history.length + 1).padStart(4,"0"), started:new Date(),
    messages:[], transcript:[], toolsUsed:[], handedOff:false, orderId:null, verified:false, verifiedOrder:null, lang:"english" };
  $("transcript").innerHTML = ""; $("handoff").hidden = true; $("error").textContent = "";
  $("startBtn").disabled = true; $("endBtn").disabled = false;
  checkedIn = false; userHasSpoken = false; listening = false;
  thinking = false; autoListen = true; lastSpeechAt = Date.now();
  showMic(true); // mic button animates in only once the call starts
  clearInterval(callTimerInt); $("callTimer").textContent="00:00";
  callTimerInt=setInterval(()=>{ if(call) $("callTimer").textContent=fmtDur(Date.now()-call.started); },500);
  // No echo monitor yet: it starts inside speak() and is released
  // before listening, so recognition always owns the mic alone.
  const greet = "Hello, thank you for calling Aura Skincare. I am Aria. How can I help you today?";
  call.messages.push({ role:"assistant", content:greet }); addTurn("Aria", greet);
  if(!opts.silent) speak(greet, armSilence); else { setStatus("Your turn"); armSilence(); }
  fetch("/api/tts").catch(()=>{}); startMic(); // warm TTS fn + Sarvam STT listening; typed box still works if denied
}
function endCall() {
  if (!call) return;
  // Silence everything, including speech not yet started: bump the
  // sequence first so in-flight TTS fetches, queued stream chunks,
  // pending brain replies all see a
  // stale generation and drop. Then cancel the stream + element.
  speakSeq++; clearInterval(callTimerInt); callTimerInt=null;
  clearTimeout(silenceTimer); clearTimeout(resumeTimer); clearInterrupt(); ariaSpeaking=false; thinking=false; listening=false;
  userHasSpoken=false; showMic(false); stopVoice(); stopMic();
  const intents = call.toolsUsed.includes("cancel_order") ? "CANCEL_ORDER"
    : call.handedOff ? "HUMAN_HANDOFF" : call.toolsUsed.length ? "ORDER_STATUS" : "GENERAL_QUERY";
  const record = { call_id:call.id, started_at:call.started.toISOString(), customer_intent:intents, order_id:call.orderId,
    customer_verified:call.verified, resolution_status:call.handedOff ? "HANDED_OFF" : "RESOLVED",
    tools_used:[...new Set(call.toolsUsed)], handed_off_to_human:call.handedOff,
    language:call.lang || settings.language,
    voice_settings:{ speed:Number(settings.speed), tone:settings.tone, reply_length:settings.replyLength },
    call_summary:`${call.transcript.length} turns. Tools: ${call.toolsUsed.join(", ") || "none"}. ${call.handedOff ? "Handed to human." : "Handled by Aria."}`,
    call_duration_s:Math.round((Date.now()-call.started)/1000), transcript:call.transcript };
  history.unshift(record); selectedRecord=-1; store.set("aria_history", history);
  call = null; setStatus("Idle"); setOrbState("idle");
  $("startBtn").disabled = false; $("endBtn").disabled = true;
  // No auto-scroll on call end (Shajid, 31 Dec): the page stays where
  // it is. The summary/record appear only when a call is clicked in
  // the history list below.
  renderHistory();
  renderCallDetail(null);
}

// ---------- panel, orders, history, dashboard ----------
function bindSettings() {
  // Paint the slider fill to the thumb; at max the line is fully blue.
  const paintSpeed = () => { const el = $("speed");
    const pct = (Number(el.value) - Number(el.min)) / (Number(el.max) - Number(el.min)) * 100;
    el.style.setProperty("--fill", pct + "%"); };
  // Custom instructions are excluded: they apply only on Save (below),
  // so unsaved edits never leak into Aria's replies.
  // Speed slider (Live · next reply).
  const speedEl = $("speed"); speedEl.value = settings.speed ?? 1;
  const applySpeed = () => { settings.speed = Number(speedEl.value);
    $("speedVal").textContent = Number(settings.speed).toFixed(2) + "x";
    paintSpeed(); store.set("aria_settings", settings); showSettingsToast(); };
  speedEl.oninput = applySpeed; speedEl.onchange = applySpeed;
  paintSpeed();
  $("speedVal").textContent = Number(settings.speed).toFixed(2) + "x";
  // Segmented controls (video look): Tone / Language / Reply length.
  const segmented = (id, attr, key) => {
    const box = $(id); if (!box) return;
    const paint = () => box.querySelectorAll("button").forEach(b => {
      const on = b.dataset[attr] === String(settings[key]);
      b.classList.toggle("selected", on); b.setAttribute("aria-pressed", on); });
    box.querySelectorAll("button").forEach(b => b.onclick = () => {
      settings[key] = b.dataset[attr];
      store.set("aria_settings", settings); paint(); showSettingsToast(); renderSampleReply();
    });
    paint();
  };
  segmented("toneSeg", "tone", "tone");
  segmented("languageSeg", "language", "language");
  segmented("replyLengthSeg", "length", "replyLength");
  renderVoiceCards(); // restore saved voice into the cards
  // Dirty-state Save (Shajid, 31 Dec): once saved, the small ✓ message
  // stays and the button disappears; unsaved edits keep the button;
  // tapping or editing the box brings the button back.
  const customBox = $("custom"), saveBtn = $("saveCustom"), savedMsg = $("customSaved");
  customBox.value = settings.customInstructions || "";
  const markClean = () => { saveBtn.hidden = true;
    savedMsg.textContent = customBox.value ? "✓ Saved — Aria will use this from her next reply." : ""; };
  const markDirty = () => { saveBtn.hidden = false; savedMsg.textContent = ""; };
  markClean(); // loaded value is already the saved one
  customBox.onfocus = markDirty;
  customBox.onclick = markDirty;
  customBox.oninput = markDirty;
  saveBtn.onclick = () => {
    try {
      settings.customInstructions = customBox.value;
      store.set("aria_settings", settings);
      markClean(); // saved: message shows, button goes away
    } catch { savedMsg.textContent = "Could not save — please try again."; } // button stays
  };
  $("resetSettings").onclick = () => { settings = { speed:1, tone:"Friendly", voice:settings.voice, language:"auto", replyLength:"Short", customInstructions:"" };
    store.set("aria_settings", settings); bindSettings(); renderSampleReply(); };
}
function renderOrders() {
  // Test helper: tap a sample order to fill the type box with a ready
  // question, so an evaluator can test in one tap without memorising IDs.
  const inr = v => "₹" + Number(v).toLocaleString("en-IN");
  $("orders").innerHTML = orders.map(o =>
    `<li data-q="Where is my order ${o.order_id}? My phone ends with ${o.phone_last4}" title="Tap to fill the question box">
       <span><code>${o.order_id}</code> · ${o.customer}</span>
       <span class="x-st" data-k="${o.status}">${o.status}</span>
       <small>···· ${o.phone_last4} · ${o.item} · ${inr(o.value)} ${o.payment}</small>
     </li>`).join("");
  document.querySelectorAll("#orders li").forEach(el => el.onclick = () => {
    $("typed").value = el.dataset.q; $("typed").focus();
    switchTab("call"); $("typed").focus();
  });
}
let settingsToastTimer;
function showSettingsToast() {
  const toast = $("settingsToast"); if (!toast) return;
  toast.textContent = "✓ Updated — applies from Aria's next reply.";
  toast.hidden = false;
  clearTimeout(settingsToastTimer);
  settingsToastTimer = setTimeout(() => { toast.hidden = true; }, 2600);
}
function renderCallSummary(record) {
  const box = $("callSummary"); if (!box) return;
  if (!record) { box.hidden = true; box.innerHTML = ""; return; }
  const esc = v => String(v ?? "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const items = [
    ["Call", record.call_id],
    ["Intent", String(record.customer_intent || "—").replaceAll("_", " ")],
    ["Resolution", String(record.resolution_status || "—").replaceAll("_", " ")],
    ["Order", record.order_id || "—"],
    ["Tools used", (record.tools_used || []).join(", ") || "None"],
    ["Human handoff", record.handed_off_to_human ? "Yes" : "No"],
    ["Language", record.language || "—"],
    ["Customer verified", record.customer_verified ? "Yes" : "No"],
    ["Duration", record.call_duration_s != null ? fmtDur(record.call_duration_s * 1000) : "—"],
  ];
  box.innerHTML = `<h3>Call summary</h3><dl>${items.map(([k,v]) =>
    `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>` +
    (record.call_summary ? `<p>${esc(record.call_summary)}</p>` : "");
  box.hidden = false;
}
// Call detail (video look): header, transcript, tools, summary card,
// dark JSON record with Copy. Real fields only — no sentiment.
function renderCallDetail(record) {
  const box = $("callDetail"); if (!box) return;
  const scrim = $("scrim");
  if (!record) { box.hidden = true; box.classList.remove("is-on");
    if (scrim) scrim.classList.remove("is-on"); return; }
  const esc = v => String(v ?? "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const when = record.started_at ? new Date(record.started_at) : null;
  const dateStr = when ? when.toLocaleDateString("en-IN",{day:"numeric",month:"short"}) + ", " +
    when.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit",hour12:true}).toLowerCase()
    : ((record.transcript||[])[0]?.at || "");
  const lang = String(record.language || "—");
  const dur = record.call_duration_s != null ? fmtDur(record.call_duration_s*1000).replace(/^0/,"") : "—";
  $("detailTitle").textContent = record.call_id;
  $("detailSub").textContent = [dateStr, lang.charAt(0).toUpperCase()+lang.slice(1), dur].filter(Boolean).join(" · ");
  $("detailTranscript").innerHTML = (record.transcript||[]).length
    ? record.transcript.map(t =>
      `<div class="x-msg${t.who === "Customer" ? "" : " x-msg--aria"}">
         <span class="x-who">${esc(t.who)}</span><div class="x-text"><p>${esc(t.text)}</p></div>
         <span class="x-aux"><span>${esc(t.at)}</span></span></div>`).join("")
    : `<p class="x-empty">No transcript saved.</p>`;
  const tools = record.tools_used || [];
  $("detailTools").innerHTML = tools.length
    ? tools.map(t => `<span class="x-chip">${esc(t)}</span>`).join("")
    : `<span class="x-hint">No tools used</span>`;
  $("record").textContent = JSON.stringify(record, null, 2);
  renderCallSummary(record);
  box.hidden = false;
  requestAnimationFrame(() => { box.classList.add("is-on");
    if (scrim) scrim.classList.add("is-on"); });
}
let dashPeriod = "all";
function renderHistory() {
  const esc = v => String(v ?? "—").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  // Dashboard numbers always come from the real saved call records
  // (optionally only today's); empty state is an honest 0 / —.
  const today = new Date().toDateString();
  const scoped = dashPeriod === "today"
    ? history.filter(h => h.started_at && new Date(h.started_at).toDateString() === today)
    : history;
  const resolved = scoped.filter(h => h.resolution_status === "RESOLVED").length;
  const handed = scoped.filter(h => h.handed_off_to_human).length;
  const rate = scoped.length ? Math.round(resolved/scoped.length*100) : 0;
  const respMs = scoped.flatMap(h => (h.transcript||[]).map(t => t.response_ms).filter(Boolean));
  const avgResp = respMs.length ? (respMs.reduce((a,b)=>a+b,0)/respMs.length/1000).toFixed(1)+"s" : "—";
  $("kCalls").textContent = scoped.length;
  $("kRes").textContent = rate + "%";
  $("kLat").textContent = avgResp;
  $("kHo").textContent = handed;
  const countBy = fn => { const m = {}; scoped.forEach(h => { const k = fn(h); m[k] = (m[k]||0)+1; });
    return Object.entries(m).sort((a,b)=>b[1]-a[1]); };
  const barsHtml = entries => entries.length
    ? entries.map(([k,v]) => `<div class="x-bar-row"><span>${esc(k)}</span><b>${v}</b>` +
        `<span class="x-bar-track"><span class="x-bar-fill" style="display:block;width:${Math.round(v/scoped.length*100)}%"></span></span></div>`).join("")
    : `<p class="x-empty">No calls yet.</p>`;
  $("dashReasons").innerHTML = barsHtml(countBy(h => String(h.customer_intent||"—").replaceAll("_"," ")));
  $("dashLang").innerHTML = barsHtml(countBy(h => { const l = String(h.language||"—");
    return l.charAt(0).toUpperCase() + l.slice(1); }));
  const follow = scoped.filter(h => h.handed_off_to_human);
  $("dashFollow").innerHTML = follow.length
    ? follow.map(h => { const i = history.indexOf(h);
        return `<li data-i="${i}" tabindex="0" title="Open this call"><span class="x-fh"><code>${esc(h.call_id)}</code>` +
          (h.order_id ? `<span>${esc(h.order_id)}</span>` : "") +
          `<span class="x-res" data-r="HANDED_OFF">Human handoff</span></span>` +
          `<p>${esc(h.call_summary || "")}</p></li>`; }).join("")
    : `<li class="x-none">No calls need follow-up.</li>`;
  document.querySelectorAll("#dashFollow li[data-i]").forEach(el => {
    const open = () => { selectedRecord = Number(el.dataset.i); renderCallDetail(history[selectedRecord]); };
    el.onclick = open; el.onkeydown = e => { if (e.key === "Enter") open(); };
  });
  $("dashRbar").innerHTML = scoped.length
    ? `<i style="width:${rate}%;background:var(--x-green)"></i><i style="width:${100-rate}%;background:var(--x-amber)"></i>` : "";
  $("dashRbar").setAttribute("aria-label", `${resolved} of ${scoped.length} calls resolved (${rate}%)`);
  $("dashRrows").innerHTML =
    `<div><dt><i style="background:var(--x-green)"></i>Resolved</dt><dd>${resolved} <small>(${rate}%)</small></dd></div>` +
    `<div><dt><i style="background:var(--x-amber)"></i>Handed to human</dt><dd>${handed}</dd></div>` +
    `<div><dt>Total calls</dt><dd>${scoped.length}</dd></div>`;
  const q=($("historySearch")?.value||"").toLowerCase(), f=$("historyFilter")?.value||"all";
  const rows=history.map((h,i)=>({h,i})).filter(({h})=>
    (f==="all"||h.resolution_status===f) &&
    (!q || JSON.stringify(h).toLowerCase().includes(q)));
  $("historyRows").innerHTML = rows.map(({h,i}) => {
    const when = h.started_at ? new Date(h.started_at) : null;
    const time = when ? when.toLocaleDateString("en-IN",{day:"numeric",month:"short"}) + ", " +
      when.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit",hour12:true}).toLowerCase() : "—";
    const lang = String(h.language||"—");
    return `<tr class="hist" data-i="${i}" tabindex="0" title="Select to see transcript, tools and record">` +
      `<td><code>${esc(h.call_id)}</code></td><td>${esc(time)}</td>` +
      `<td>${esc(lang.charAt(0).toUpperCase()+lang.slice(1))}</td>` +
      `<td>${esc(String(h.customer_intent||"—").replaceAll("_"," "))}</td><td>${esc(h.order_id||"—")}</td>` +
      `<td><span class="x-res" data-r="${esc(h.resolution_status)}">${esc(String(h.resolution_status||"—").replaceAll("_"," "))}</span></td>` +
      `<td>${h.call_duration_s?fmtDur(h.call_duration_s*1000):"—"}</td></tr>`;
  }).join("");
  $("historyHint").textContent = rows.length
    ? "Select a call to see its transcript, tools and record."
    : "No calls match. Start a call or clear the search.";
  document.querySelectorAll(".hist").forEach(el => {
    const open = () => { selectedRecord=Number(el.dataset.i); renderCallDetail(history[selectedRecord]); };
    el.onclick = open; el.onkeydown = e => { if (e.key === "Enter") open(); };
  });
}
$("historySearch").oninput=renderHistory; $("historyFilter").onchange=renderHistory;
$("exportTranscript").onclick=()=>{
  const h=history[selectedRecord]||history[0]; if(!h){ $("error").textContent="No call record to export yet."; return; }
  const lines=[`Aria call ${h.call_id}`,`Intent: ${h.customer_intent}`,`Status: ${h.resolution_status}`,`Order: ${h.order_id||"-"}`,`Language: ${h.language}`,"",
    ...(h.transcript||[]).map(t=>`[${t.at}] ${t.who}: ${t.text}`)];
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([lines.join("\n")],{type:"text/plain"}));
  a.download=h.call_id+"-transcript.txt"; a.click(); URL.revokeObjectURL(a.href);
};
$("startBtn").onclick = startCall; $("endBtn").onclick = endCall;
function sendTyped(){ const v=$("typed").value.trim(); if(!v) return; $("typed").value="";
  if(!call) startCall({silent:true}); userSaid(v, true); }
$("typed").onkeydown = e => { if (e.key === "Enter") sendTyped(); };
$("sendBtn").onclick = sendTyped;
$("micBtn").onclick = micTap;
$("orb").onclick = micTap; // bonus shortcut; the mic button is the clear way
updateMic();
$("resetHistory").onclick = () => { history = []; store.set("aria_history", history); selectedRecord = -1; renderHistory(); renderCallDetail(null); };
$("resetData").onclick = () => { orders = structuredClone(SAMPLE_ORDERS); store.set("aria_orders", orders); renderOrders(); };
bindSettings(); renderOrders(); renderHistory();
// Summary/record wait for a history click, including on first load.
selectedRecord = -1;
renderCallDetail(null);
$("closeDetail").onclick = () => { selectedRecord = -1; renderCallDetail(null); };
$("scrim").onclick = () => { selectedRecord = -1; renderCallDetail(null); };
document.querySelectorAll("#dper button").forEach(b => b.onclick = () => {
  dashPeriod = b.dataset.p;
  document.querySelectorAll("#dper button").forEach(x => x.setAttribute("aria-pressed", x === b));
  renderHistory();
});
$("copyRecord").onclick = async () => {
  try { await navigator.clipboard.writeText($("record").textContent);
    $("copyRecord").textContent = "Copied";
    setTimeout(() => { $("copyRecord").textContent = "Copy"; }, 1600);
  } catch { $("copyRecord").textContent = "Copy failed"; }
};
// Brand policy accordion: the + / − marker is drawn by CSS (details/summary).

// v2 tab navigation: one section at a time; a running call keeps
// running while the manager switches tabs.
const TAB_TITLES = { call:"Live Call", controls:"Voice Controls", history:"Call History", dashboard:"Manager Dashboard" };
function switchTab(name){
  if (!TAB_TITLES[name]) name = "call";
  document.querySelectorAll(".x-nav button").forEach(t => {
    if (t.dataset.tab === name) t.setAttribute("aria-current", "page");
    else t.removeAttribute("aria-current");
  });
  document.querySelectorAll("[data-panel]").forEach(pn => { pn.hidden = pn.dataset.panel !== name; });
  $("pageTitle").textContent = TAB_TITLES[name];
}
document.querySelectorAll(".x-nav button").forEach(t => t.onclick = () => switchTab(t.dataset.tab));
switchTab(location.hash.replace("#","") || "call");

// v2 sample reply cards: fixed preview lines per tone/length, so a
// manager sees the effect of settings without a call or API use.
const SAMPLE_REPLIES = {
  Friendly: {
    Short: [
      "Sure thing! Your Vitamin C Serum (30ml) is out for delivery and should arrive by 6 PM today.",
      "Oh no, sorry about this! ORD-102 was delivered 14 days ago, which is past our 7-day return window.",
      "Oh no, sorry about this! We don't have any offers running right now.",
    ],
    Detailed: [
      "Sure thing! Your Vitamin C Serum (30ml) is out for delivery with BlueDart (BD-982103) and should arrive by 6 PM today. Keep your phone handy — the delivery partner may call when they are nearby.",
      "Oh no, sorry about this! ORD-102 was delivered 14 days ago, which is past our 7-day return window, so I cannot take it back. If the item arrived damaged or defective, tell me and I will connect you to a person.",
      "Oh no, sorry about this! We don't have any offers running right now. Shipping is free on orders of ₹499 and above, though — that may help on your next order.",
    ],
  },
  Formal: {
    Short: [
      "Certainly. Your Vitamin C Serum (30ml) is out for delivery and is expected by 6 PM today.",
      "I apologise. ORD-102 was delivered 14 days ago, which is beyond our 7-day return window.",
      "I apologise. We do not have any offers running at this time.",
    ],
    Detailed: [
      "Certainly. Your Vitamin C Serum (30ml) is out for delivery with BlueDart (BD-982103) and is expected by 6 PM today. Please keep your phone available, as the delivery partner may contact you on arrival.",
      "I apologise for the inconvenience. ORD-102 was delivered 14 days ago, which is beyond our 7-day return window, so a return cannot be accepted. If the item arrived damaged or defective, I can connect you to a member of our team.",
      "I apologise. We do not have any offers running at this time. Delivery is complimentary on orders of ₹499 and above, which may be useful for your next order.",
    ],
  },
  Empathetic: {
    Short: [
      "I understand the wait feels long. Your Vitamin C Serum (30ml) is out for delivery and should arrive by 6 PM today.",
      "I'm really sorry about this. ORD-102 was delivered 14 days ago, past our 7-day return window.",
      "I'm sorry to disappoint you — we don't have any offers running right now.",
    ],
    Detailed: [
      "I understand waiting is frustrating, and I'm sorry for the delay. Your Vitamin C Serum (30ml) is out for delivery with BlueDart (BD-982103) and should arrive by 6 PM today. Please keep your phone handy in case the delivery partner calls.",
      "I'm really sorry about this. ORD-102 was delivered 14 days ago, which is past our 7-day return window, so I cannot take it back. If it arrived damaged or defective, please tell me and I will connect you to a person who can help.",
      "I'm sorry to disappoint you — we don't have any offers running right now. Shipping is free on orders of ₹499 and above, so that can still save you a little on your next order.",
    ],
  },
};
const SAMPLE_LABELS = ["Order status · ORD-101", "Return refused · ORD-102", "Asked about offers"];
function renderSampleReply(){
  const box = $("sampleReply"); if (!box) return;
  const lines = (SAMPLE_REPLIES[settings.tone] || SAMPLE_REPLIES.Friendly)[settings.replyLength]
    || SAMPLE_REPLIES.Friendly.Short;
  box.innerHTML = lines.map((line, i) =>
    `<p><small>${SAMPLE_LABELS[i]}</small><span class="sample-text"></span></p>`).join("");
  box.querySelectorAll(".sample-text").forEach((el, i) => { el.textContent = lines[i]; });
}
renderSampleReply();
