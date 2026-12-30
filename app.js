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
const norm = t => t.toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]/g," ").split(/\s+/).filter(w=>w.length>2);
function isEcho(text){ const a=new Set(norm(text)); if(a.size<3) return false;
  return lastAriaTexts.some(prev=>{ const b=norm(prev); if(!b.length) return false;
    const hit=b.filter(w=>a.has(w)).length; return hit/Math.min(a.size,b.length) > 0.55; }); }
function pauseRecog(){ recogWanted=false; try{ recog && recog.abort(); }catch{} }
function resumeRecog(){ if(!call || ariaSpeaking || !recog) return; recogWanted=true;
  setTimeout(()=>{ if(call && !ariaSpeaking && recogWanted) try{ recog.start(); }catch{} }, 400); }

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
function voices() { return speechSynthesis.getVoices().filter(v => /en|hi/i.test(v.lang)); }
function fillVoices() {
  const vs = voices(); if (!vs.length) return;
  $("voice").innerHTML = vs.slice(0, 12).map(v => `<option value="${v.name}">${v.name} (${v.lang})</option>`).join("");
  if (settings.voice && vs.some(v => v.name === settings.voice)) $("voice").value = settings.voice;
  settings.voice = $("voice").value;
}
speechSynthesis.onvoiceschanged = fillVoices; fillVoices();
function speak(text, done) {
  pauseRecog(); ariaSpeaking = true; const mySeq = ++speakSeq;
  lastAriaTexts = [...lastAriaTexts.slice(-2), text];
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = Number(settings.speed); u.lang = /[\u0900-\u097F]/.test(text) ? "hi-IN" : "en-IN";
  const v = voices().find(x => x.name === settings.voice); if (v) u.voice = v;
  setStatus("Speaking"); $("orb").className = "speaking";
  let finished=false;
  u.onend = u.onerror = () => { if(finished || mySeq !== speakSeq) return; finished=true; ariaSpeaking=false;
    $("orb").className = call ? "listening" : ""; if (call) setStatus("Listening"); else updateMic();
    resumeRecog(); done && done(); };
  speechSynthesis.speak(u);
}

// ---------- call flow ----------
function setStatus(s) { $("status").textContent = s; updateMic(); }
// Mic button shows what a tap will do right now.
function updateMic() {
  const btn = $("micBtn"), label = $("micLabel"); if (!btn) return;
  btn.className = ariaSpeaking ? "interrupt" : (call ? "listening" : "");
  label.textContent = ariaSpeaking ? "Tap mic to interrupt Aria"
    : call ? "Listening — speak now" : "Tap mic to talk";
}
// Tap-to-talk: while Aria speaks, stop her and listen (echo guard stays:
// recognition only resumes after her voice is off). No call yet: start one.
function micTap() {
  if (ariaSpeaking) {
    speakSeq++; speechSynthesis.cancel(); ariaSpeaking = false;
    $("orb").className = call ? "listening" : "";
    if (call) { setStatus("Listening"); resumeRecog(); armSilence(); }
    else updateMic();
    return;
  }
  if (!call) { startCall(); return; }
  setStatus("Listening"); resumeRecog(); armSilence();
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
  checkedIn = false; $("error").textContent = "";
  addTurn("Customer", text);
  call.messages.push({ role:"user", content:text });
  speakSeq++; speechSynthesis.cancel(); ariaSpeaking = false; // interruption: stop talking, listen
  askBrain();
}
function armSilence() {
  clearTimeout(silenceTimer);
  silenceTimer = setTimeout(() => {
    if (!call) return;
    if (!checkedIn) { checkedIn = true;
      addTurn("Aria", "Hello, are you still there?");
      speak("Hello, are you still there?", armSilence);
    } else { addTurn("Aria", "Thank you for calling Aura Skincare. Goodbye!");
      speak("Thank you for calling Aura Skincare. Goodbye!", endCall); }
  }, 12000);
}
function startCall(opts={}) {
  call = { id:"CALL-" + String(history.length + 1).padStart(4,"0"), started:new Date(),
    messages:[], transcript:[], toolsUsed:[], handedOff:false, orderId:null, verified:false };
  $("transcript").innerHTML = ""; $("handoff").hidden = true; $("error").textContent = "";
  $("startBtn").disabled = true; $("endBtn").disabled = false;
  const greet = "Hello, thank you for calling Aura Skincare. I am Aria. How can I help you today?";
  call.messages.push({ role:"assistant", content:greet }); addTurn("Aria", greet); if(!opts.silent) speak(greet, armSilence);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $("error").textContent = "⚠️ Speech recognition needs Chrome. You can type below instead."; return; }
  recog = new SR(); recog.continuous = true; recog.interimResults = false;
  recog.lang = settings.language === "hi" ? "hi-IN" : "en-IN";
  recog.onresult = e => { if (ariaSpeaking) return; const r = e.results[e.results.length-1];
    if (r.isFinal && r[0].confidence > 0.35) userSaid(r[0].transcript); };
  recog.onerror = e => { if (e.error === "not-allowed")
    $("error").textContent = "⚠️ Microphone is blocked. Allow it in the browser, or type below."; };
  recog.onend = () => { if (call && recogWanted && !ariaSpeaking) try { recog.start(); } catch {} };
  recogWanted = true; if (!ariaSpeaking) try { recog.start(); } catch {}
  setStatus("Listening"); $("orb").className = "listening"; if (opts.silent) armSilence();
}
function endCall() {
  if (!call) return;
  clearTimeout(silenceTimer); ariaSpeaking=false; recogWanted=false; speechSynthesis.cancel();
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
    $(id).oninput = e => { settings[key] = id === "speed" ? Number(e.target.value) : e.target.value;
      $("speedVal").textContent = Number(settings.speed).toFixed(2).replace(/0$/,"") + "x";
      store.set("aria_settings", settings); };
  }
  $("speedVal").textContent = Number(settings.speed).toFixed(2).replace(/0$/,"") + "x";
  $("previewVoice").onclick = () => speak("Hello, I am Aria from Aura Skincare. How can I help you today?");
  $("resetSettings").onclick = () => { settings = { speed:1, tone:"Friendly", voice:settings.voice, language:"auto", replyLength:"Short", customInstructions:"" };
    store.set("aria_settings", settings); bindSettings(); };
}
function renderOrders() {
  $("orders").innerHTML = orders.map(o =>
    `<div>${o.order_id} · ${o.customer} · phone …${o.phone_last4} · ${o.item} · <b>${o.status}</b></div>`).join("");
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
