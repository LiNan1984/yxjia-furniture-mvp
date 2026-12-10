// AI 语音导购 · 实时通话模式（Realtime WS + /api/voice/ask 一次性兜底）
// 由 src/index.html 以 <script src="/voice-guide.js" defer> 加载，挂全局函数供按钮调用
let rtWs = null, rtState = 'idle', rtStream = null, rtCtx = null, rtProcessor = null, rtBuf = [], rtSendTimer = null;
let rtPlaying = false, rtPlayCtx = null, rtNextPlayAt = 0, rtCallTimer = null;
let rtNoise = 0.005, rtSpeechMs = 0, rtSilentMs = 0, rtListenStart = 0, rtTurnSeq = 0;
let rtNoSpeechHinted = false, rtStarting = false, rtInputRate = 16000, rtLastAudioUrl = null;
const RT_MAX_CALL_MS = 3 * 60 * 1000;

function rtSetStatus(t) { setVoiceStatus(t); }
function rtSetMicIcon(mode) {
  const useEl = document.getElementById('voiceMicUse');
  if (useEl) useEl.setAttribute('href', mode === 'stop' ? '#i-stop' : '#i-mic');
}

let rtCurGuideBubble = null;
function voiceChatShow() { document.getElementById('voiceChat').classList.add('open'); }
function voiceChatClear() { document.getElementById('voiceChat').innerHTML = ''; rtCurGuideBubble = null; voiceChatShow(); }
function voiceChatScroll() { const c = document.getElementById('voiceChat'); c.scrollTop = c.scrollHeight; }
function voiceAddBubble(role, text) {
  voiceChatShow();
  const b = document.createElement('div');
  b.className = 'bubble ' + role;
  b.textContent = text || '';
  document.getElementById('voiceChat').appendChild(b);
  voiceChatScroll();
  return b;
}
function rtAppendReply(t) {
  if (!rtCurGuideBubble || !rtCurGuideBubble.isConnected) rtCurGuideBubble = voiceAddBubble('guide', '');
  rtCurGuideBubble.textContent += t;
  voiceChatScroll();
}

function rtPlayChunk(b64) {
  if (!rtPlayCtx) rtPlayCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (rtPlayCtx.state === 'suspended') rtPlayCtx.resume();
  const bin = atob(b64), i16 = new Int16Array(bin.length / 2);
  for (let i = 0; i < i16.length; i++) i16[i] = (bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) << 16 >> 16;
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
  const buf = rtPlayCtx.createBuffer(1, f32.length, 16000);
  buf.copyToChannel(f32, 0);
  const src = rtPlayCtx.createBufferSource();
  src.buffer = buf; src.connect(rtPlayCtx.destination);
  const now = rtPlayCtx.currentTime;
  rtNextPlayAt = Math.max(rtNextPlayAt, now + 0.05);
  src.start(rtNextPlayAt);
  src.onended = () => { if (rtPlayCtx && rtNextPlayAt <= rtPlayCtx.currentTime + 0.05) rtPlaying = false; };
  rtNextPlayAt += buf.duration; rtPlaying = true;
}
function rtStopPlayback() {
  if (rtPlayCtx) { rtPlayCtx.close().catch(() => {}); rtPlayCtx = null; }
  rtNextPlayAt = 0; rtPlaying = false;
}
function rtResetVad() { rtNoise = 0.005; rtSpeechMs = 0; rtSilentMs = 0; rtListenStart = Date.now(); }

function rtSendAudio() {
  if (!rtBuf.length) return;
  const flat = rtBuf; rtBuf = [];
  const total = flat.reduce((n, c) => n + c.length, 0), mono = new Float32Array(total);
  let off = 0;
  for (const c of flat) { mono.set(c, off); off += c.length; }
  let sum = 0;
  for (let i = 0; i < mono.length; i++) sum += mono[i] * mono[i];
  const rms = Math.sqrt(sum / mono.length), chunkMs = (mono.length / rtInputRate) * 1000;
  if (rms < rtNoise * 1.5) rtNoise = rtNoise * 0.9 + rms * 0.1;
  const isSpeech = rms > Math.max(rtNoise * 3.5, 0.018);
  if (isSpeech) { rtSpeechMs += chunkMs; rtSilentMs = 0; }
  else if (rtSpeechMs > 0) { rtSilentMs += chunkMs; }

  if (rtState === 'listening') {
    if (rtSpeechMs > 600 && rtSilentMs >= 900) { rtEndTurn(); return; }
    if (rtSpeechMs === 0 && Date.now() - rtListenStart > 8000) {
      if (!rtNoSpeechHinted) { rtNoSpeechHinted = true; rtSetStatus('没听到您说话，请靠近手机说（点话筒挂断）'); }
    }
    if (!rtWs || rtWs.readyState !== WebSocket.OPEN) return;
    const ratio = rtCtx.sampleRate / 16000, outLen = Math.max(1, Math.floor(mono.length / ratio));
    const i16 = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio, i0 = Math.floor(pos), i1 = Math.min(mono.length - 1, i0 + 1);
      const s = Math.max(-1, Math.min(1, mono[i0] + (mono[i1] - mono[i0]) * (pos - i0)));
      i16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    let bin = '';
    const u8 = new Uint8Array(i16.buffer);
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    rtWs.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: btoa(bin) }));
  } else if (rtState === 'thinking' || rtState === 'speaking') {
    if (rtSpeechMs > 600) { rtInterrupt(); }
  }
}
function rtSend(ev) { if (rtWs && rtWs.readyState === WebSocket.OPEN) rtWs.send(JSON.stringify(ev)); }

function rtOpen(onReady, onFail) {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const ws = new WebSocket(proto + location.host + '/api/voice/realtime');
  let ready = false;
  ws.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch (_) { return; }
    switch (ev.type) {
      case 'session.updated': if (!ready) { ready = true; if (onReady) onReady(); } break;
      case 'response.audio.delta':
        if (rtState !== 'thinking' && rtState !== 'speaking') break;
        if (rtState === 'thinking') { rtState = 'speaking'; rtSetStatus('我在说… 您随时可以打断'); }
        rtPlayChunk(ev.delta); break;
      case 'response.audio_transcript.delta': rtAppendReply(ev.delta); break;
      case 'conversation.item.input_audio_transcription.completed':
        voiceAddBubble('user', ev.transcript || ''); rtCurGuideBubble = null; break;
      case 'response.done': {
        rtCurGuideBubble = null;
        if (rtState !== 'thinking' && rtState !== 'speaking') break;
        const seq = rtTurnSeq;
        const delay = rtPlayCtx ? Math.max(0, (rtNextPlayAt - rtPlayCtx.currentTime) * 1000) : 0;
        setTimeout(() => { if (rtTurnSeq === seq && (rtState === 'thinking' || rtState === 'speaking')) rtStartListening('您还需要什么？请继续说'); }, delay + 30);
        break;
      }
      case 'error': {
        const msg = (ev.error && ev.error.message) || '连接出了点问题';
        if (/no ongoing response/i.test(msg)) break;
        rtSetStatus(msg + '，可拨打 13359140982'); break;
      }
    }
  };
  ws.onclose = () => {
    if (rtWs !== ws) return;
    rtWs = null;
    if (!ready && onFail) { onFail(); return; }
    if (rtState !== 'idle') rtHangup('连接断开了，点话筒重新开始');
  };
  ws.onerror = () => {};
  rtWs = ws; ws.readyFlag = () => ready; ws.onFail = onFail;
}

function rtStartListening(msg) {
  if (!rtStream) return;
  rtStopPlayback(); rtState = 'listening'; rtResetVad();
  document.getElementById('voiceMic').classList.add('recording');
  rtSetStatus(msg || '请讲… 说完停一下我就回答');
}
function rtEndTurn() {
  if (rtState !== 'listening') return;
  rtState = 'thinking'; rtSpeechMs = 0; rtSilentMs = 0; rtNoSpeechHinted = false; rtTurnSeq += 1;
  document.getElementById('voiceMic').classList.remove('recording');
  rtSetStatus('听清了，正在想…');
  rtSend({ type: 'input_audio_buffer.commit' });
  rtSend({ type: 'response.create' });
  setTimeout(() => { if (rtState === 'thinking' && !rtPlaying) rtSetStatus('还在想… 您也可以直接拨 13359140982'); }, 10000);
}
function rtInterrupt() {
  rtStopPlayback(); rtSend({ type: 'response.cancel' }); rtSend({ type: 'input_audio_buffer.clear' });
  rtStartListening('好的您说，我在听');
}

async function toggleVoiceRecording() {
  if (voiceRecording) { stopVoiceCapture(); return; }
  if (rtState !== 'idle') { rtHangup('通话已结束，再点话筒重新开始'); return; }
  if (rtStarting) return;
  rtStarting = true;
  try {
    rtStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (_) { rtStarting = false; rtSetStatus('无法使用麦克风，请检查浏览器权限，或直接拨 13359140982'); return; }
  if (rtLastAudioUrl) { URL.revokeObjectURL(rtLastAudioUrl); rtLastAudioUrl = null; }
  voiceChatClear(); rtSetMicIcon('stop');
  const start = () => {
    rtCtx = new (window.AudioContext || window.webkitAudioContext)();
    rtInputRate = rtCtx.sampleRate;
    const src = rtCtx.createMediaStreamSource(rtStream);
    rtProcessor = rtCtx.createScriptProcessor(4096, 1, 1);
    rtProcessor.onaudioprocess = (e) => { rtBuf.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
    src.connect(rtProcessor); rtProcessor.connect(rtCtx.destination);
    clearInterval(rtSendTimer); rtSendTimer = setInterval(rtSendAudio, 100);
    rtCallTimer = setTimeout(() => rtHangup('本次通话已达 3 分钟，自动挂断'), RT_MAX_CALL_MS);
    rtStarting = false; rtStartListening('请讲… 说完停一下我就回答');
  };
  const failToLegacy = () => {
    rtStarting = false;
    try { if (rtStream) { rtStream.getTracks().forEach(t => t.stop()); rtStream = null; } } catch (_) {}
    rtSetMicIcon('mic'); legacyToggleVoiceRecording();
  };
  if (rtWs && rtWs.readyState === WebSocket.OPEN) { start(); return; }
  rtSetStatus('正在接通语音导购…');
  rtOpen(() => {
    start(); rtState = 'speaking'; rtSetStatus('已接通，导购正在和您打招呼…');
    rtSend({ type: 'response.create', response: { modalities: ['text', 'audio'], instructions: '请用一句不超过15字的简短问候欢迎顾客，例如：您好，银杏家具，想看点什么家具？' } });
  }, failToLegacy);
  setTimeout(() => {
    if (rtState === 'idle' && rtStarting && !(rtWs && rtWs.readyFlag && rtWs.readyFlag())) {
      if (rtWs) { try { rtWs.onFail = null; rtWs.close(); } catch (_) {} rtWs = null; }
      failToLegacy();
    }
  }, 5000);
}

function rtHangup(msg) {
  rtState = 'idle'; rtStarting = false;
  clearInterval(rtSendTimer); clearTimeout(rtCallTimer);
  rtSend({ type: 'response.cancel' }); rtStopPlayback();
  if (rtProcessor) { rtProcessor.disconnect(); rtProcessor = null; }
  if (rtStream) { rtStream.getTracks().forEach(t => t.stop()); rtStream = null; }
  if (rtCtx) { rtCtx.close().catch(() => {}); rtCtx = null; }
  if (rtWs) { try { rtWs.close(); } catch (_) {} rtWs = null; }
  document.getElementById('voiceMic').classList.remove('recording');
  rtSetMicIcon('mic'); rtSetStatus(msg || '通话已结束，再点话筒重新开始');
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && rtState !== 'idle') rtHangup('页面切到后台，通话已结束');
  if (document.hidden && voiceRecording) stopVoiceCapture(true);
});

let voiceStream = null, voiceCtx = null, voiceProcessor = null, voiceChunks = [], voiceRecording = false, voiceMaxTimer = null;
async function legacyToggleVoiceRecording() {
  if (voiceRecording) { stopVoiceCapture(); return; }
  try { voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (_) { setVoiceStatus('无法使用麦克风，请检查浏览器权限，或直接拨 13359140982'); return; }
  if (rtLastAudioUrl) { URL.revokeObjectURL(rtLastAudioUrl); rtLastAudioUrl = null; }
  voiceCtx = new (window.AudioContext || window.webkitAudioContext)();
  const src = voiceCtx.createMediaStreamSource(voiceStream);
  voiceProcessor = voiceCtx.createScriptProcessor(4096, 1, 1);
  voiceChunks = [];
  voiceProcessor.onaudioprocess = (e) => { if (voiceRecording) voiceChunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
  src.connect(voiceProcessor); voiceProcessor.connect(voiceCtx.destination);
  voiceRecording = true;
  document.getElementById('voiceMic').classList.add('recording');
  rtSetMicIcon('stop'); setVoiceStatus('正在听您说话… 说完点一下话筒结束');
  voiceMaxTimer = setTimeout(() => { if (voiceRecording) stopVoiceCapture(); }, 30000);
}

function stopVoiceCapture(discard) {
  voiceRecording = false; clearTimeout(voiceMaxTimer);
  const rate = voiceCtx ? voiceCtx.sampleRate : 48000;
  if (voiceProcessor) { voiceProcessor.disconnect(); voiceProcessor = null; }
  if (voiceStream) { voiceStream.getTracks().forEach(t => t.stop()); voiceStream = null; }
  if (voiceCtx) { try { voiceCtx.close(); } catch (_) {} voiceCtx = null; }
  document.getElementById('voiceMic').classList.remove('recording');
  rtSetMicIcon('mic');
  const chunks = voiceChunks; voiceChunks = [];
  if (discard) { setVoiceStatus(''); return; }
  if (chunks.length) { setVoiceStatus('正在识别…'); askVoiceGuide(encodeWav16k(chunks, rate)); }
  else { setVoiceStatus('没有录到声音，再点一下话筒试试'); }
}

function setVoiceStatus(t) { document.getElementById('voiceStatus').textContent = t || ''; }
function openVoicePanel() { document.getElementById('voicePanel').classList.add('open'); }
function closeVoicePanel() {
  if (rtState !== 'idle' || rtWs || rtStarting) rtHangup();
  if (voiceRecording) stopVoiceCapture(true);
  document.getElementById('voicePanel').classList.remove('open');
}

function encodeWav16k(chunks, fromRate) {
  const target = 16000, total = chunks.reduce((n, c) => n + c.length, 0), mono = new Float32Array(total);
  let off = 0; for (const c of chunks) { mono.set(c, off); off += c.length; }
  const ratio = fromRate / target, outLen = Math.max(1, Math.floor(mono.length / ratio)), down = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio, i0 = Math.floor(pos), i1 = Math.min(mono.length - 1, i0 + 1);
    down[i] = mono[i0] + (mono[i1] - mono[i0]) * (pos - i0);
  }
  const buf = new ArrayBuffer(44 + outLen * 2), v = new DataView(buf);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, 36 + outLen * 2, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, target, true); v.setUint32(28, target * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  wstr(36, 'data'); v.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i++) { const s = Math.max(-1, Math.min(1, down[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

async function askVoiceGuide(wavBlob) {
  try {
    const f = new FormData(); f.append('audio', wavBlob, 'question.wav');
    const r = await fetch('/api/voice/ask', { method: 'POST', body: f });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.success) { setVoiceStatus(d.error || '语音导购暂时不可用，请拨打 13359140982'); return; }
    const { userText, reply, audioBase64, audioMime } = d.data || {};
    voiceAddBubble('user', userText || '');
    rtCurGuideBubble = voiceAddBubble('guide', reply || '');
    setVoiceStatus('点话筒可以继续问');
    if (audioBase64) {
      rtLastAudioUrl = URL.createObjectURL(new Blob([Uint8Array.from(atob(audioBase64), c => c.charCodeAt(0))], { type: audioMime || 'audio/mpeg' }));
      new Audio(rtLastAudioUrl).play().catch(() => {});
    }
  } catch (_) { setVoiceStatus('网络不太顺畅，请再试一次或拨打 13359140982'); }
}
