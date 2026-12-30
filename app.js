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
let listening = false, userHasSpoken = false; // push-to-talk: mic only on user's tap
const norm = t => t.toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]/g," ").split(/\s+/).filter(w=>w.length>2);
function isEcho(text){ const a=new Set(norm(text)); if(a.size<3) return false;
  return lastAriaTexts.some(prev=>{ const b=norm(prev); if(!b.length) return false;
    const hit=b.filter(w=>a.has(w)).length; return hit/Math.min(a.size,b.length) > 0.55; }); }
function pauseRecog(){ recogWanted=false; listening=false; try{ recog && recog.abort(); }catch{} }
// Push-to-talk: recognition starts ONLY from a mic tap, never automatically
// after Aria finishes speaking (that auto-on surprised the customer and
// fed her own voice back). One tap = one utterance.
function startListening(){
  if(!call || ariaSpeaking) return;
  if(!recog){ $("error").textContent = "⚠️ Speech recognition needs Chrome. You can type below instead."; return; }
  clearTimeout(silenceTimer);
  recogWanted=true; listening=true; setStatus("Listening"); $("orb").className="listening";
  try{ recog.start(); }catch{}
}
function stopListening(){
  recogWanted=false; listening=false; try{ recog && recog.stop(); }catch{}
  if(call && !ariaSpeaking){ setStatus("Your turn"); $("orb").className=""; }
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
// Voice profiles: real browser voices PLUS pitch variants, so there are
// always at least 3 clearly different voices even on a phone that ships
// only one TTS voice (common on Android). Selection is a profile id and
// is never reset by voiceschanged (that reset made every voice sound same).
function rawVoices() { return speechSynthesis.getVoices().filter(v => /^(en|hi)/i.test(v.lang)); }
function voiceProfiles() {
  const vs = rawVoices();
  const rank = v => (/en[-_]IN/i.test(v.lang) ? 0 : /hi/i.test(v.lang) ? 1 : /en/i.test(v.lang) ? 2 : 3);
  const sorted = [...vs].sort((a, b) => rank(a) - rank(b));
  const profiles = sorted.slice(0, 6).map(v => ({
    id: "v:" + v.name, label: `${v.name} (${v.lang})`, voiceName: v.name, pitch: 1, rateMul: 1,
  }));
  // Guaranteed-distinct variants on the best available base voice.
  profiles.push(
    { id: "aria-bright", label: "Aria Bright (higher pitch)", voiceName: null, pitch: 1.4, rateMul: 1.03 },
    { id: "aria-calm", label: "Aria Calm (soft, slower)", voiceName: null, pitch: 0.85, rateMul: 0.92 },
    { id: "aria-deep", label: "Aria Deep (lower pitch)", voiceName: null, pitch: 0.6, rateMul: 0.97 },
  );
  return profiles;
}
function currentProfile() {
  const ps = voiceProfiles();
  // Back-compat: old saved value was a plain voice name.
  return ps.find(p => p.id === settings.voice)
    || ps.find(p => p.voiceName === settings.voice) || ps[0];
}
function fillVoices() {
  const ps = voiceProfiles();
  const sel = $("voice"); if (!sel) return;
  const keep = currentProfile()?.id;
  sel.innerHTML = ps.map(p => `<option value="${p.id}">${p.label}</option>`).join("");
  if (keep) sel.value = keep; // preserve the manager's choice, always
}
speechSynthesis.onvoiceschanged = fillVoices; fillVoices();
function speak(text, done) {
  pauseRecog(); ariaSpeaking = true; const mySeq = ++speakSeq;
  lastAriaTexts = [...lastAriaTexts.slice(-2), text];
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const prof = currentProfile();
  const vs = rawVoices();
  let v = prof?.voiceName ? vs.find(x => x.name === prof.voiceName) : null;
  if (!v) { // pitch-variant profile: best base voice for the text's language
    const hindi = /[\u0900-\u097F]/.test(text);
    v = vs.find(x => hindi ? /^hi/i.test(x.lang) : /en[-_]IN/i.test(x.lang))
      || vs.find(x => /^en/i.test(x.lang)) || vs[0] || null;
  }
  if (v) { u.voice = v; u.lang = v.lang; }
  else u.lang = /[\u0900-\u097F]/.test(text) ? "hi-IN" : "en-IN";
  u.pitch = prof?.pitch ?? 1;
  u.rate = Math.min(2, Math.max(0.5, Number(settings.speed) * (prof?.rateMul ?? 1)));
  setStatus("Speaking"); $("orb").className = "speaking";
  let finished=false;
  u.onend = u.onerror = () => { if(finished || mySeq !== speakSeq) return; finished=true; ariaSpeaking=false;
    // Mic does NOT auto-open here. It is the customer's turn; they tap mic.
    $("orb").className = ""; if (call) setStatus("Your turn"); else updateMic();
    done && done(); };
  speechSynthesis.speak(u);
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
  label.textContent = ariaSpeaking ? "Tap mic to interrupt Aria"
    : listening ? "Listening — speak now (tap again to stop)"
    : call ? "Your turn — tap mic and speak" : "Tap mic to talk";
}
// Push-to-talk: mic opens only on tap. While Aria speaks, tap stops her
// and starts listening (echo guard stays: recognition starts after her
// voice is off). Tap while listening stops listening.
function micTap() {
  if (!call) { startCall(); return; }
  if (ariaSpeaking) {
    speakSeq++; speechSynthesis.cancel(); ariaSpeaking = false;
    clearTimeout(silenceTimer);
    setTimeout(startListening, 250); // let her voice fully stop first
    updateMic(); return;
  }
  if (listening) { stopListening(); armSilence(); return; }
  startListening();
}
function addTurn(who, text, ms) {
  const t = new Date().toLocaleTimeString();
  call.transcript.push({ who, text, at: t, ...(ms ? { response_ms: ms } : {}) });
  $("transcript").innerHTML += `<div class="turn"><b>${who}</b> <small>${t}${ms ? ` · replied in ${(ms/1000).toFixed(1)}s` : ""}</small><br>${text}</div>`;
  $("transcript").scrollTop = 1e6;
}
async function askBrain() {
  setStatus("Thinking"); const t0 = performance.now();
  for (let round = 0; round < 4; round++) {
    let data;
    try {
      const r = await fetch("/api/chat", { method:"POST", headers:{ "Content-Type":"application/json" },
        body: JSON.stringify({ messages: call.messages, settings }) });
      data = await r.json();
      if (!r.ok) throw new Error(data.error || "Provider error");
    } catch (e) {
      $("error").textContent = "⚠️ " + e.message;
      addTurn("Aria", "Sorry, I am having a technical problem. Please try again in a moment.");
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
    addTurn("Aria", text, Math.round(performance.now() - t0));
    speak(text, armSilence);
    return;
  }
}
function userSaid(text, typed=false) {
  if (!call || !text.trim()) return;
  if (!typed && (ariaSpeaking || isEcho(text))) return; // her own voice, ignore
  checkedIn = false; userHasSpoken = true; listening = false; recogWanted = false;
  clearTimeout(silenceTimer); $("error").textContent = "";
  addTurn("Customer", text);
  call.messages.push({ role:"user", content:text });
  speakSeq++; speechSynthesis.cancel(); ariaSpeaking = false; // interruption: stop talking, listen
  askBrain();
}
// Silence check-in (PDF: check in once, then politely end) — but only
// mid-conversation: never right after the greeting, never while the
// customer is speaking/typing, and with a patient 25s wait, not 12s.
function armSilence() {
  clearTimeout(silenceTimer);
  if (!call || !userHasSpoken || listening || ariaSpeaking) return;
  silenceTimer = setTimeout(() => {
    if (!call || listening || ariaSpeaking) return;
    if (!checkedIn) { checkedIn = true;
      addTurn("Aria", "Hello, are you still there? Tap the mic whenever you are ready.");
      speak("Hello, are you still there? Tap the mic whenever you are ready.", armSilence);
    } else { addTurn("Aria", "Thank you for calling Aura Skincare. Goodbye!");
      speak("Thank you for calling Aura Skincare. Goodbye!", endCall); }
  }, 25000);
}
function startCall(opts={}) {
  call = { id:"CALL-" + String(history.length + 1).padStart(4,"0"), started:new Date(),
    messages:[], transcript:[], toolsUsed:[], handedOff:false, orderId:null, verified:false };
  $("transcript").innerHTML = ""; $("handoff").hidden = true; $("error").textContent = "";
  $("startBtn").disabled = true; $("endBtn").disabled = false;
  checkedIn = false; userHasSpoken = false; listening = false; recogWanted = false;
  showMic(true); // mic button animates in only once the call starts
  const greet = "Hello, thank you for calling Aura Skincare. I am Aria. How can I help you today?";
  call.messages.push({ role:"assistant", content:greet }); addTurn("Aria", greet);
  if(!opts.silent) speak(greet); else setStatus("Your turn");
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $("error").textContent = "⚠️ Speech recognition needs Chrome. You can type below instead."; return; }
  recog = new SR(); recog.continuous = false; recog.interimResults = false;
  recog.lang = settings.language === "hi" ? "hi-IN" : "en-IN";
  recog.onresult = e => { if (ariaSpeaking) return; const r = e.results[e.results.length-1];
    if (r.isFinal && r[0].confidence > 0.35) userSaid(r[0].transcript); };
  recog.onerror = e => { listening = false; recogWanted = false;
    if (e.error === "not-allowed")
      $("error").textContent = "⚠️ Microphone is blocked. Allow it in the browser, or type below.";
    else if (e.error === "no-speech" && call)
      $("error").textContent = "I did not hear anything. Tap the mic and speak, or type below.";
    if (call && !ariaSpeaking) setStatus("Your turn"); };
  // One tap = one utterance: when recognition ends, mic closes. No auto-restart.
  recog.onend = () => { if (listening) { listening = false; recogWanted = false;
    if (call && !ariaSpeaking) { setStatus("Your turn"); $("orb").className = ""; armSilence(); } } };
}
function endCall() {
  if (!call) return;
  clearTimeout(silenceTimer); ariaSpeaking=false; recogWanted=false; listening=false;
  userHasSpoken=false; showMic(false); speechSynthesis.cancel();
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
