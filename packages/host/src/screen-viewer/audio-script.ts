import {
  SCREEN_AUDIO_CHANNELS,
  SCREEN_AUDIO_CODEC_OPUS,
  SCREEN_AUDIO_CODEC_OPUS_MONO,
  SCREEN_AUDIO_CODEC_PCM16,
  SCREEN_AUDIO_CODEC_PCM16_MONO,
  SCREEN_AUDIO_FRAME_MS,
  SCREEN_AUDIO_FRAME_SAMPLES,
  SCREEN_AUDIO_HEADER_BYTES,
  SCREEN_AUDIO_SAMPLE_RATE,
  SCREEN_AUDIO_VERSION,
} from "@linkshell/wire";

/**
 * Browser-side audio receiver ("audio" DataChannel) and microphone sender ("mic" DataChannel).
 * Parses/builds `@linkshell/wire` 8-byte binary audio frames at 48 kHz (stereo downlink, mono uplink).
 */
export const AUDIO_SCRIPT = String.raw`
const AUDIO_VERSION = ${SCREEN_AUDIO_VERSION};
const AUDIO_CODEC_OPUS = ${SCREEN_AUDIO_CODEC_OPUS};
const AUDIO_CODEC_PCM16 = ${SCREEN_AUDIO_CODEC_PCM16};
const AUDIO_CODEC_OPUS_MONO = ${SCREEN_AUDIO_CODEC_OPUS_MONO};
const AUDIO_CODEC_PCM16_MONO = ${SCREEN_AUDIO_CODEC_PCM16_MONO};
const AUDIO_SAMPLE_RATE = ${SCREEN_AUDIO_SAMPLE_RATE};
const AUDIO_CHANNELS = ${SCREEN_AUDIO_CHANNELS};
const AUDIO_FRAME_MS = ${SCREEN_AUDIO_FRAME_MS};
const AUDIO_FRAME_SAMPLES = ${SCREEN_AUDIO_FRAME_SAMPLES};
const AUDIO_HEADER_BYTES = ${SCREEN_AUDIO_HEADER_BYTES};

const audioRequested = query.get("audio") === "1";
let audioEnabled = audioRequested;
let audioCtx = null;
let audioGainNode = null;
let audioNextTime = 0;
let opusDecoder = null;
let opusFailed = false;

function ensureAudioContext() {
  if (audioCtx) return audioCtx;
  const Ctor = typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext);
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor({ sampleRate: AUDIO_SAMPLE_RATE });
  } catch {
    audioCtx = new Ctor();
  }
  audioGainNode = audioCtx.createGain();
  audioGainNode.gain.value = audioEnabled ? 1 : 0;
  audioGainNode.connect(audioCtx.destination);
  return audioCtx;
}

function unlockScreenAudio() {
  const ctx = ensureAudioContext();
  if (!ctx) return null;
  if (audioGainNode) audioGainNode.gain.value = audioEnabled ? 1 : 0;
  if (ctx.state === "suspended" && typeof ctx.resume === "function") {
    Promise.resolve(ctx.resume()).catch(() => {});
  }
  return ctx;
}

function parseScreenAudioPacket(raw) {
  let bytes = null;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (!bytes || bytes.byteLength < AUDIO_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== AUDIO_VERSION) return null;
  const codec = view.getUint8(1);
  if (codec !== AUDIO_CODEC_OPUS && codec !== AUDIO_CODEC_PCM16) return null;
  const seq = view.getUint16(2, false);
  const timestampMs = view.getUint32(4, false);
  const payload = bytes.subarray(AUDIO_HEADER_BYTES);
  return { version, codec, seq, timestampMs, payload };
}

function scheduleAudioChannels(channelArrays, sampleRate) {
  if (!audioEnabled || !channelArrays.length || !channelArrays[0].length) return;
  const ctx = ensureAudioContext();
  if (!ctx || ctx.state === "closed") return;
  // Drop audio frames while AudioContext is suspended/interrupted so AudioBufferSourceNodes
  // never pile up at a frozen currentTime and blast on resume.
  if (ctx.state !== "running") {
    audioNextTime = 0;
    return;
  }
  const frames = channelArrays[0].length;
  const chCount = Math.max(1, channelArrays.length);
  const rate = sampleRate || ctx.sampleRate || AUDIO_SAMPLE_RATE;
  const buffer = ctx.createBuffer(chCount, frames, rate);
  for (let ch = 0; ch < chCount; ch++) {
    const target = buffer.getChannelData(ch);
    target.set(channelArrays[ch]);
  }
  const now = ctx.currentTime;
  if (audioNextTime < now + 0.015 || audioNextTime - now > 0.25) {
    audioNextTime = now + 0.04;
  }
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(audioGainNode || ctx.destination);
  source.start(audioNextTime);
  audioNextTime += frames / rate;
}

function decodePcm16Packet(payload) {
  const frames = Math.floor(payload.byteLength / (AUDIO_CHANNELS * 2));
  if (frames <= 0) return;
  const view = new DataView(payload.buffer, payload.byteOffset, frames * AUDIO_CHANNELS * 2);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const offset = i * 4;
    left[i] = view.getInt16(offset, true) / 32768;
    right[i] = view.getInt16(offset + 2, true) / 32768;
  }
  scheduleAudioChannels([left, right], AUDIO_SAMPLE_RATE);
}

function handleDecodedAudioData(audioData) {
  try {
    if (!audioEnabled) return;
    const frames = audioData.numberOfFrames;
    const channels = Math.max(1, Math.min(AUDIO_CHANNELS, audioData.numberOfChannels || AUDIO_CHANNELS));
    if (!frames) return;
    const planar = [];
    try {
      for (let ch = 0; ch < channels; ch++) {
        const out = new Float32Array(frames);
        audioData.copyTo(out, { planeIndex: ch, format: "f32-planar" });
        planar.push(out);
      }
      scheduleAudioChannels(planar, audioData.sampleRate || AUDIO_SAMPLE_RATE);
      return;
    } catch {
      const interleaved = new Float32Array(frames * channels);
      audioData.copyTo(interleaved, { planeIndex: 0 });
      for (let ch = 0; ch < channels; ch++) planar.push(new Float32Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let ch = 0; ch < channels; ch++) planar[ch][i] = interleaved[i * channels + ch];
      }
      scheduleAudioChannels(planar, audioData.sampleRate || AUDIO_SAMPLE_RATE);
    }
  } finally {
    try { audioData.close(); } catch {}
  }
}

function ensureOpusDecoder() {
  if (opusDecoder || opusFailed) return opusDecoder;
  if (typeof AudioDecoder === "undefined" || typeof EncodedAudioChunk === "undefined") {
    opusFailed = true;
    return null;
  }
  try {
    opusDecoder = new AudioDecoder({
      output: handleDecodedAudioData,
      error: () => {
        try { opusDecoder && opusDecoder.close(); } catch {}
        opusDecoder = null;
        opusFailed = true;
      },
    });
    opusDecoder.configure({
      codec: "opus",
      sampleRate: AUDIO_SAMPLE_RATE,
      numberOfChannels: AUDIO_CHANNELS,
    });
    return opusDecoder;
  } catch {
    opusDecoder = null;
    opusFailed = true;
    return null;
  }
}

function handleAudioMessage(raw) {
  if (!audioEnabled) return;
  if (typeof Blob !== "undefined" && raw instanceof Blob) {
    raw.arrayBuffer().then((buf) => handleAudioMessage(buf)).catch(() => {});
    return;
  }
  const packet = parseScreenAudioPacket(raw);
  if (!packet || !packet.payload.byteLength) return;
  if (packet.codec === AUDIO_CODEC_PCM16) {
    decodePcm16Packet(packet.payload);
    return;
  }
  if (packet.codec === AUDIO_CODEC_OPUS) {
    const dec = ensureOpusDecoder();
    if (!dec || dec.state !== "configured") return;
    try {
      dec.decode(new EncodedAudioChunk({ type: "key", timestamp: packet.timestampMs * 1000, data: packet.payload }));
    } catch {}
  }
}

function resetAudioPlayback() {
  audioNextTime = 0;
  if (opusDecoder) {
    try { opusDecoder.close(); } catch {}
    opusDecoder = null;
  }
  opusFailed = false;
}

function refreshAudioButton() {
  const el = $("audiobar");
  if (!el) return;
  const copy = L();
  el.classList.toggle("on", audioEnabled);
  el.setAttribute("aria-pressed", String(audioEnabled));
  el.setAttribute("aria-label", audioEnabled ? copy.barAudioMuted : copy.barAudioOn);
  if (typeof ICON === "object" && ICON) {
    el.innerHTML = audioEnabled ? ICON.soundOn : ICON.soundOff;
  }
}

function toggleAudio() {
  audioEnabled = !audioEnabled;
  if (audioEnabled) {
    unlockScreenAudio();
    audioNextTime = 0;
    hint(L().audioOnHint, 1800);
  } else {
    if (audioGainNode) audioGainNode.gain.value = 0;
    resetAudioPlayback();
    hint(L().audioMutedHint, 1800);
  }
  refreshAudioButton();
  send({ t: "audio", enabled: audioEnabled });
  if (typeof window !== "undefined" && !window.__linkshellSyncingAudio && window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: "audio", enabled: audioEnabled }));
  }
}

if (audioEnabled && typeof addEventListener === "function") {
  for (const ev of ["pointerdown", "touchstart", "click", "keydown"]) {
    addEventListener(ev, () => {
      if (audioEnabled && (!audioCtx || audioCtx.state === "suspended")) unlockScreenAudio();
    }, { capture: true, passive: true });
  }
}

// ---- Remote Microphone Uplink ("mic" DataChannel) --------------------------

let micStatus = {
  supported: false,
  installed: false,
  installing: false,
  active: false,
  autoSwitch: true,
  deviceName: "LinkShell Microphone",
  inputClients: 0,
  error: "",
};
let micAutoSwitch = true;
try {
  const savedAuto = localStorage.getItem("linkshell.screen.micAutoSwitch");
  if (savedAuto === "0") micAutoSwitch = false;
} catch {}
let micDockOpen = false;
let micMode = "ptt"; // "ptt" | "handsfree"
let micPttHeld = false;
let micNativeActive = false;
let micStream = null;
let micCtx = null;
let micSourceNode = null;
let micProcessorNode = null;
let micSinkNode = null;
let micOpusEncoder = null;
let micOpusFailed = false;
let micFifo = [];
let micSeq = 0;
let micTimestampMs = 0;
let micInputTimestampUs = 0;
let micVadHangoverUntil = 0;
let micDucked = false;

function updateDownlinkDuck(duck) {
  micDucked = !!duck;
  if (audioGainNode) {
    audioGainNode.gain.value = audioEnabled ? (micDucked ? 0.25 : 1) : 0;
  }
}

function isMicTransmitting() {
  if (nativePicture) return micNativeActive;
  if (!micDockOpen || !micStatus.installed) return false;
  return micMode === "handsfree" || micPttHeld;
}

function encodeMicPacket(codec, seq, timestampMs, payload) {
  const out = new Uint8Array(AUDIO_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, AUDIO_VERSION);
  view.setUint8(1, codec);
  view.setUint16(2, seq & 0xffff, false);
  view.setUint32(4, timestampMs >>> 0, false);
  out.set(payload, AUDIO_HEADER_BYTES);
  return out;
}

function sendMicBinaryPacket(bytes) {
  const ch = rtc && rtc.channels && rtc.channels.mic;
  if (!ch || ch.readyState !== "open") return;
  if (ch.bufferedAmount > 65536) return;
  try { ch.send(bytes); } catch {}
}

function ensureMicOpusEncoder() {
  if (micOpusEncoder || micOpusFailed) return micOpusEncoder;
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    micOpusFailed = true;
    return null;
  }
  try {
    micOpusEncoder = new AudioEncoder({
      output: (chunk) => {
        if (!isMicTransmitting()) return;
        const payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
        const seq = micSeq & 0xffff;
        micSeq = (micSeq + 1) & 0xffff;
        const ts = micTimestampMs >>> 0;
        micTimestampMs = (micTimestampMs + AUDIO_FRAME_MS) >>> 0;
        sendMicBinaryPacket(encodeMicPacket(AUDIO_CODEC_OPUS_MONO, seq, ts, payload));
      },
      error: () => {
        try { micOpusEncoder && micOpusEncoder.close(); } catch {}
        micOpusEncoder = null;
        micOpusFailed = true;
      },
    });
    micOpusEncoder.configure({
      codec: "opus",
      sampleRate: AUDIO_SAMPLE_RATE,
      numberOfChannels: 1,
      bitrate: 32000,
    });
    return micOpusEncoder;
  } catch {
    micOpusEncoder = null;
    micOpusFailed = true;
    return null;
  }
}

function sendMicFrameFloat32(frame) {
  const enc = ensureMicOpusEncoder();
  if (enc && enc.state === "configured") {
    try {
      const inputTs = micInputTimestampUs;
      micInputTimestampUs += AUDIO_FRAME_MS * 1000;
      const data = new AudioData({
        format: "f32",
        sampleRate: AUDIO_SAMPLE_RATE,
        numberOfFrames: frame.length,
        numberOfChannels: 1,
        timestamp: inputTs,
        data: frame,
      });
      enc.encode(data);
      data.close();
      return;
    } catch {
      micOpusFailed = true;
    }
  }
  const pcm = new Uint8Array(frame.length * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < frame.length; i++) {
    const clamped = Math.max(-1, Math.min(1, frame[i]));
    const sample = clamped >= 0 ? Math.min(32767, Math.round(clamped * 32767)) : Math.max(-32768, Math.round(clamped * 32768));
    view.setInt16(i * 2, sample, true);
  }
  const seq = micSeq & 0xffff;
  micSeq = (micSeq + 1) & 0xffff;
  const ts = micTimestampMs >>> 0;
  micTimestampMs = (micTimestampMs + AUDIO_FRAME_MS) >>> 0;
  sendMicBinaryPacket(encodeMicPacket(AUDIO_CODEC_PCM16_MONO, seq, ts, pcm));
}

function resampleMonoLinear(input, srcRate, dstRate) {
  if (srcRate === dstRate || !input.length) return input;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[Math.min(idx, input.length - 1)];
    const b = input[Math.min(idx + 1, input.length - 1)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

async function startBrowserMicCapture() {
  if (nativePicture || micStream) return true;
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    hint(L().micDenied, 2500);
    return false;
  }
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) {
    return false;
  }
  // Close any superseded in-flight AudioContext before creating a new one so re-entrant
  // calls while getUserMedia() is pending never leak an AudioContext.
  if (micCtx) {
    try { micCtx.close(); } catch {}
    micCtx = null;
  }
  // Construct and resume AudioContext synchronously inside the user gesture BEFORE awaiting
  // getUserMedia so WebKit/Safari never leaves micCtx stuck in "suspended".
  let createdCtx = null;
  try {
    createdCtx = new Ctor({ sampleRate: AUDIO_SAMPLE_RATE });
  } catch {
    createdCtx = new Ctor();
  }
  micCtx = createdCtx;
  if (createdCtx.state === "suspended" && typeof createdCtx.resume === "function") {
    Promise.resolve(createdCtx.resume()).catch(() => {});
  }
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: AUDIO_SAMPLE_RATE,
      },
    });
  } catch {
    try { createdCtx.close(); } catch {}
    if (micCtx === createdCtx) micCtx = null;
    hint(L().micDenied, 2500);
    return false;
  }
  if (!micDockOpen || micCtx !== createdCtx || micStream) {
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch {}
    }
    try { createdCtx.close(); } catch {}
    if (micCtx === createdCtx) micCtx = null;
    return false;
  }
  micStream = stream;
  if (micCtx.state === "suspended" && typeof micCtx.resume === "function") {
    Promise.resolve(micCtx.resume()).catch(() => {});
  }
  micFifo = [];
  micOpusFailed = false;
  micSourceNode = micCtx.createMediaStreamSource(micStream);
  micProcessorNode = micCtx.createScriptProcessor(1024, 1, 1);
  micSinkNode = micCtx.createGain();
  micSinkNode.gain.value = 0;
  micProcessorNode.onaudioprocess = (ev) => {
    if (!isMicTransmitting()) {
      micFifo.length = 0;
      return;
    }
    const input = ev.inputBuffer.getChannelData(0);
    let sumSq = 0;
    for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
    const rms = Math.sqrt(sumSq / Math.max(1, input.length));
    const pttEl = $("mic-ptt");
    if (pttEl) {
      const scale = (1 + Math.min(0.9, rms * 9)).toFixed(2);
      pttEl.style.setProperty("--mic-scale", scale);
    }
    const now = performance.now();
    if (micMode === "handsfree") {
      if (rms >= 0.005) micVadHangoverUntil = now + 400;
      if (now > micVadHangoverUntil) {
        micFifo.length = 0;
        return;
      }
    }
    const samples = resampleMonoLinear(input, micCtx.sampleRate || AUDIO_SAMPLE_RATE, AUDIO_SAMPLE_RATE);
    for (let i = 0; i < samples.length; i++) micFifo.push(samples[i]);
    while (micFifo.length >= AUDIO_FRAME_SAMPLES) {
      const chunk = new Float32Array(AUDIO_FRAME_SAMPLES);
      for (let i = 0; i < AUDIO_FRAME_SAMPLES; i++) chunk[i] = micFifo[i];
      micFifo.splice(0, AUDIO_FRAME_SAMPLES);
      sendMicFrameFloat32(chunk);
    }
  };
  micSourceNode.connect(micProcessorNode);
  micProcessorNode.connect(micSinkNode);
  micSinkNode.connect(micCtx.destination);
  return true;
}

function stopBrowserMicCapture() {
  micPttHeld = false;
  updateDownlinkDuck(false);
  micFifo = [];
  if (micOpusEncoder) {
    try { micOpusEncoder.close(); } catch {}
    micOpusEncoder = null;
  }
  if (micProcessorNode) {
    micProcessorNode.onaudioprocess = null;
    try { micProcessorNode.disconnect(); } catch {}
    micProcessorNode = null;
  }
  if (micSourceNode) {
    try { micSourceNode.disconnect(); } catch {}
    micSourceNode = null;
  }
  if (micSinkNode) {
    try { micSinkNode.disconnect(); } catch {}
    micSinkNode = null;
  }
  if (micCtx) {
    try { micCtx.close(); } catch {}
    micCtx = null;
  }
  if (micStream) {
    for (const track of micStream.getTracks()) {
      try { track.stop(); } catch {}
    }
    micStream = null;
  }
}

function closeMicDock() {
  const wasOpen = micDockOpen || !!micStream;
  micDockOpen = false;
  micPttHeld = false;
  stopBrowserMicCapture();
  if (wasOpen && !nativePicture) {
    send({ t: "mic", enabled: false, autoSwitch: micAutoSwitch });
  }
  refreshMicUI();
}

function refreshMicUI() {
  const copy = L();
  const barBtn = $("micbar");
  const panel = $("micpanel");
  const dock = $("mic-dock");
  const ptt = $("mic-ptt");
  const pttLabel = $("mic-ptt-label");
  const modeBtn = $("mic-mode");
  const autoTile = $("micautoswitch");
  const installTile = $("micinstall");
  const micSupported = !!micStatus.supported;
  const activeVisual = nativePicture ? micNativeActive : (micDockOpen && (micMode === "handsfree" || micPttHeld));

  if (barBtn) {
    barBtn.classList.toggle("gone", !micSupported);
    barBtn.classList.toggle("on", nativePicture ? micNativeActive : micDockOpen);
    barBtn.setAttribute("aria-pressed", String(nativePicture ? micNativeActive : micDockOpen));
    barBtn.setAttribute("aria-label", activeVisual ? copy.barMicOn : copy.barMicOff);
    if (typeof ICON === "object" && ICON) {
      barBtn.innerHTML = (nativePicture ? micNativeActive : micDockOpen) ? ICON.micOn : ICON.micOff;
    }
  }
  if (panel) {
    panel.classList.toggle("gone", !micSupported);
  }
  if ($("michead")) $("michead").textContent = copy.micHead;
  if (autoTile) {
    autoTile.classList.toggle("on", micAutoSwitch);
    autoTile.setAttribute("aria-pressed", String(micAutoSwitch));
    const b = autoTile.querySelector("b"), s = autoTile.querySelector("span");
    if (b) b.textContent = copy.micAutoSwitch;
    if (s) s.textContent = copy.micAutoSwitchSub;
  }
  if (installTile) {
    installTile.classList.toggle("on", !!micStatus.installed);
    const b = installTile.querySelector("b"), s = installTile.querySelector("span");
    if (b) b.textContent = copy.micInstallTitle;
    if (s) s.textContent = micStatus.installing ? copy.micInstallingSub : micStatus.installed ? copy.micInstalledSub : copy.micNotInstalledSub;
  }
  if (dock) {
    dock.classList.toggle("gone", nativePicture || !micSupported || !micDockOpen);
  }
  if (ptt && pttLabel) {
    if (!micStatus.installed) {
      ptt.classList.remove("live");
      ptt.classList.add("install");
      pttLabel.textContent = micStatus.installing ? copy.micInstallingSub : copy.micInstallBtn;
    } else {
      ptt.classList.remove("install");
      ptt.classList.toggle("live", activeVisual);
      pttLabel.textContent = micMode === "handsfree" ? copy.micHandsfreeLive : micPttHeld ? copy.micSpeaking : copy.micHold;
    }
  }
  if (modeBtn) {
    modeBtn.classList.toggle("gone", !micStatus.installed);
    modeBtn.classList.toggle("on", micMode === "handsfree");
    modeBtn.textContent = micMode === "handsfree" ? copy.micModePtt : copy.micModeHandsfree;
  }
  if (typeof layout === "function") layout();
}

function receiveMicStatus(next) {
  if (!next || typeof next !== "object") return;
  const prevError = micStatus.error;
  micStatus = Object.assign({}, micStatus, next);
  if (typeof next.autoSwitch === "boolean" && !next.installing) {
    // Keep user preference aligned with host state when host confirms active routing.
  }
  if (next.error && next.error !== prevError) {
    hint(next.error, 3200);
  }
  refreshMicUI();
  tellApp({ type: "micStatus", status: micStatus });
}

async function toggleMicDock() {
  if (!micStatus.supported) {
    hint(L().micUnavailable, 2200);
    return;
  }
  if (nativePicture) {
    tellApp({ type: "micToggle" });
    return;
  }
  if (micDockOpen) {
    closeMicDock();
    hint(L().micOffHint, 1600);
    return;
  }
  micDockOpen = true;
  if (!micStatus.installed) {
    refreshMicUI();
    return;
  }
  const ok = await startBrowserMicCapture();
  if (!ok) {
    micDockOpen = false;
    refreshMicUI();
    return;
  }
  send({ t: "mic", enabled: true, autoSwitch: micAutoSwitch });
  hint(L().micReadyHint, 1600);
  refreshMicUI();
}

async function setMicPttPressed(pressed) {
  if (nativePicture || !micDockOpen) return;
  if (!micStatus.installed) {
    if (pressed && !micStatus.installing) {
      send({ t: "mic.install" });
      hint(L().micInstallingSub, 2600);
    }
    return;
  }
  if (micMode === "handsfree") return;
  if (pressed && micCtx && micCtx.state === "suspended" && typeof micCtx.resume === "function") {
    Promise.resolve(micCtx.resume()).catch(() => {});
  }
  if (pressed && !micStream) {
    const ok = await startBrowserMicCapture();
    if (!ok) return;
    send({ t: "mic", enabled: true, autoSwitch: micAutoSwitch });
  }
  micPttHeld = !!pressed;
  updateDownlinkDuck(micPttHeld);
  refreshMicUI();
}

async function toggleMicMode() {
  if (nativePicture || !micStatus.installed) return;
  micMode = micMode === "ptt" ? "handsfree" : "ptt";
  micPttHeld = false;
  updateDownlinkDuck(false);
  if (micMode === "handsfree" && micCtx && micCtx.state === "suspended" && typeof micCtx.resume === "function") {
    Promise.resolve(micCtx.resume()).catch(() => {});
  }
  if (micMode === "handsfree" && !micStream) {
    const ok = await startBrowserMicCapture();
    if (!ok) { micMode = "ptt"; }
    else send({ t: "mic", enabled: true, autoSwitch: micAutoSwitch });
  }
  refreshMicUI();
}

function toggleMicAutoSwitch() {
  micAutoSwitch = !micAutoSwitch;
  try { localStorage.setItem("linkshell.screen.micAutoSwitch", micAutoSwitch ? "1" : "0"); } catch {}
  if (micDockOpen || micStatus.active) {
    send({ t: "mic", enabled: true, autoSwitch: micAutoSwitch });
  }
  tellApp({ type: "micAutoSwitch", autoSwitch: micAutoSwitch });
  refreshMicUI();
}

function requestMicInstall() {
  if (!micStatus.supported || micStatus.installed || micStatus.installing) return;
  send({ t: "mic.install" });
  hint(L().micInstallingSub, 2600);
}

window.linkshellMicState = (state) => {
  if (state && typeof state === "object") {
    if (typeof state.active === "boolean") micNativeActive = state.active;
    if (typeof state.autoSwitch === "boolean") micAutoSwitch = state.autoSwitch;
    refreshMicUI();
  }
};
`;
