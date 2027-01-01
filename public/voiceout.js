// Swahili Live — optional voice out (issue #11). Speaks finalized English sentences
// through the relay's POST /tts (mp3), one at a time, never overlapping.
//
// Plain browser module, no dependency, no socket. The app owns the toggle button and
// the mic frame gate; this module owns the queue, the fetch and the playback:
//
//   import * as voiceOut from './voiceout.js';
//   voiceOut.subscribe(render);        // called on every state change
//   voiceOut.setErrorHandler(showError); // TTS failures never touch the session
//   voiceOut.setEnabled(true);         // from the toggle CLICK (the autoplay gesture)
//   voiceOut.enqueue(en);              // every translation.final.en; ignored while muted
//   voiceOut.isSpeaking();             // the echo gate: playing OR inside the tail
//   voiceOut.stop();                   // session over: drop queue + current at once
//
// Playback engine: ONE reused HTMLAudioElement fed with blob: URLs. Justification:
// the browser decodes the mp3 and gives real 'play'/'ended' events and `duration`
// (what the proof harness observes) with no Web Audio graph to build; reusing a single
// element also lets the silent unlock inside the toggle click carry autoplay permission
// to every later item on iOS Safari, where sticky page activation alone is not enough.
//
// Echo-loop guard (must-have): isSpeaking() is true from the moment an item starts
// playing until TAIL_MS after it ends. app.js gates mic FRAMES off while it is true
// (tracks stay live) so the speaker output can never re-enter the mic, be transcribed
// and trigger more TTS. Speech spoken during playback is intentionally dropped (MVP).
//
// Toggle OFF stops fetching new items and lets the current one finish; stop() (session
// end) drops the queue AND cuts the current item so no stale audio can gate a new
// session. Errors (429/502/network) are reported through the error handler and skipped;
// they never stop captions or the mic session.
const TAIL_MS = 300; // mic stays gated this long after playback ends (speaker/room tail)
const MAX_EVENTS = 500; // bounded proof log

const supported = typeof Audio !== 'undefined';
const audio = supported ? new Audio() : null;
if (audio) audio.preload = 'auto';

let enabled = false; // default Muted: no voice out until the user asks
let pumping = false; // one sequential pump loop at a time
let playing = false; // an item is actually playing right now
let tailUntil = 0; // epoch ms: the gate stays shut until this instant after 'ended'
let tailTimer = null;
let unlocking = false; // the silent gesture-unlock is on the element (not a real item)
let unlocked = false;
let currentText = null;
let currentUrl = null;
let stopSeq = 0; // bumped by stop(): an in-flight fetch from before it must not play
let finishCurrent = null; // resolves the pump's await for the playing item
const queue = []; // finalized English strings waiting to be spoken, in arrival order
const listeners = new Set();
let errorHandler = null;

// Read-only counters + a bounded event log for the proof harness (server/verify-tts.mjs)
// and a phone with no console. `droppedForSpeaking` is incremented by app.js at the
// frame send site (the gate lives there); everything else is counted here.
if (typeof window !== 'undefined') {
  window.__voice = {
    supported,
    enabled: false,
    queue: 0,
    playing: false,
    speaking: false,
    fetched: 0,
    played: 0,
    ended: 0,
    errors: 0,
    droppedForSpeaking: 0,
    tailMs: TAIL_MS,
    events: [], // { ev: 'fetch'|'play'|'ended'|'error', at: epoch ms, text, duration?, error? }
  };
}

function pushEvent(ev, extra = {}) {
  if (typeof window === 'undefined') return;
  const log = window.__voice.events;
  log.push({ ev, at: Date.now(), text: currentText, ...extra });
  if (log.length > MAX_EVENTS) log.splice(0, log.length - MAX_EVENTS);
}

/** The echo gate: true while an item plays and for TAIL_MS after it ends. */
export function isSpeaking() {
  return playing || Date.now() < tailUntil;
}

export const isSupported = supported;

function emit() {
  if (typeof window !== 'undefined') {
    const v = window.__voice;
    v.enabled = enabled;
    v.queue = queue.length;
    v.playing = playing;
    v.speaking = isSpeaking();
  }
  for (const cb of listeners) {
    try {
      cb();
    } catch {}
  }
}

/** State-change subscription (the app re-renders the status line + indicator). */
export function subscribe(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** TTS failures go here (showError in the app); they never end the session. */
export function setErrorHandler(cb) {
  errorHandler = cb;
}

function fail(text, why) {
  if (typeof window !== 'undefined') window.__voice.errors++;
  pushEvent('error', { text, error: why });
  try {
    errorHandler?.(why);
  } catch {}
}

/** A 50 ms silent WAV built byte-by-byte (RIFF header + zeros): the autoplay unlock. */
function silentWavUrl() {
  const n = 800; // samples of silence, 16 kHz mono s16le
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const wstr = (o, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  wstr(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  wstr(8, 'WAVE');
  wstr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  wstr(36, 'data');
  v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

/**
 * Called from the toggle click (a user gesture): play a silent clip on the SAME element
 * the real items will use, so every later async play() is autoplay-safe (iOS Safari
 * unlocks per element, not per page). Best effort — a refusal is not an error.
 */
function unlock() {
  if (!audio || unlocked || unlocking) return;
  unlocking = true;
  const url = silentWavUrl();
  audio.src = url;
  audio
    .play()
    .then(() => {
      unlocked = true;
      audio.pause();
      audio.currentTime = 0;
    })
    .catch(() => {})
    .finally(() => {
      unlocking = false;
      URL.revokeObjectURL(url);
    });
}

function releaseCurrent() {
  if (currentUrl) {
    URL.revokeObjectURL(currentUrl);
    currentUrl = null;
  }
  const done = finishCurrent;
  finishCurrent = null;
  currentText = null;
  done?.();
}

if (audio) {
  audio.addEventListener('play', () => {
    if (unlocking) return; // the silent unlock is not a spoken item
    unlocked = true;
    if (typeof window !== 'undefined') window.__voice.played++;
    pushEvent('play');
    emit();
  });
  audio.addEventListener('ended', () => {
    if (unlocking) return;
    const duration = audio.duration;
    playing = false;
    tailUntil = Date.now() + TAIL_MS; // the gate stays shut for the tail
    if (typeof window !== 'undefined') window.__voice.ended++;
    pushEvent('ended', { duration });
    clearTimeout(tailTimer);
    tailTimer = setTimeout(() => {
      tailUntil = 0;
      emit(); // gate open again: the app restores the listening/live status
    }, TAIL_MS);
    releaseCurrent();
    emit();
    pump(); // next queued item, strictly after this one ended
  });
  audio.addEventListener('error', () => {
    if (unlocking || !finishCurrent) return;
    playing = false;
    tailUntil = 0; // nothing was audible: no tail needed
    fail(currentText, 'voice: audio decode/playback failed');
    releaseCurrent();
    emit();
    pump();
  });
}

/** Plays one fetched item; resolves when it ends (or fails). Sets the echo gate. */
function playItem(text, blob) {
  return new Promise((resolve) => {
    finishCurrent = resolve;
    currentText = text;
    currentUrl = URL.createObjectURL(blob);
    audio.src = currentUrl;
    playing = true; // gate shut from here until 'ended' + TAIL_MS
    emit();
    audio.play().catch((err) => {
      playing = false;
      tailUntil = 0;
      fail(text, `voice: ${String(err?.message || err)}`);
      releaseCurrent();
      emit();
      pump();
    });
  });
}

/** One sequential loop: fetch -> play -> ended -> next. Never two items at once. */
async function pump() {
  if (pumping || !enabled || !audio) return;
  pumping = true;
  try {
    while (enabled && queue.length > 0) {
      const text = queue.shift();
      const seq = stopSeq;
      emit();
      let blob;
      try {
        if (typeof window !== 'undefined') window.__voice.fetched++;
        currentText = text; // so a fetch error is logged against its sentence
        pushEvent('fetch');
        const res = await fetch('/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        if (!res.ok) throw new Error(`tts HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        blob = new Blob([buf], { type: res.headers.get('content-type') || 'audio/mpeg' });
      } catch (err) {
        fail(text, `voice: ${String(err?.message || err)}`);
        currentText = null;
        emit();
        continue; // skip this sentence; captions and the mic session are untouched
      }
      currentText = null;
      // Muted (or the session ended) while the fetch was in flight: do not start it.
      if (!enabled || seq !== stopSeq) break;
      await playItem(text, blob);
    }
  } finally {
    pumping = false;
  }
}

/** Queue a finalized English sentence. Ignored while muted (default). */
export function enqueue(text) {
  if (!enabled || !audio || typeof text !== 'string' || !text.trim()) return;
  queue.push(text);
  emit();
  pump();
}

/** The Mute/Speak toggle. OFF clears the queue; the current item finishes. */
export function setEnabled(on) {
  enabled = !!on && supported;
  if (!enabled) queue.length = 0;
  else unlock(); // inside the click: the gesture that makes every later play() legal
  emit();
  if (enabled) pump();
}

/** Session over: drop the queue AND cut the current item, so no stale audio gates a new session. */
export function stop() {
  queue.length = 0;
  stopSeq++;
  clearTimeout(tailTimer);
  tailTimer = null;
  tailUntil = 0;
  if (audio && (playing || finishCurrent)) {
    playing = false;
    audio.pause();
    releaseCurrent();
  }
  emit();
}