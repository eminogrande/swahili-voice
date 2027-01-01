// Issue #2 test harness. Talks only to our own relay — no AllModels key here.
// Issue #5: mic capture lives in audio.js (provider-agnostic); this file owns Start/Stop.
// Issue #6: the socket (mint, open, one 4401 re-mint) lives in socket.js; both the
// Test clip path and the mic path use the same module instead of a shared raw `ws`.
// Issue #7: window.__latency measures liveness from the FIRST FRAME SENT, and the
// diagnostics line shows it so a phone needs no console.
// Issue #8: one truthful status phase shared by both paths (idle -> connecting ->
// listening -> translating -> live -> idle; `#status[data-phase]`), a readable caption
// list capped at MAX_LINES (oldest removed for real) that only auto-scrolls while the
// reader is near the bottom, and a diagnostics line that shows the counters of the
// active path only (mic chunks or clip frames, never both).
// Issue #9: the screen stays lit while a session runs — wakelock.js is acquired when a
// mic or clip session starts (inside the click, the user gesture) and released when it
// ends: Stop at the press, socket close/error via sessionEnded(), or a start failure.
// The module re-acquires itself on visibilitychange while the session runs.
import { startMic, micErrorMessage } from './audio.js';
import { connect } from './socket.js';
import * as wakeLock from './wakelock.js';

const FRAME_BYTES = 3200; // 100 ms of mono s16le @ 16 kHz
const FRAME_MS = 100;
const MAX_LINES = 50; // rendered finals kept in the DOM; the oldest is removed past this
const NEAR_BOTTOM_PX = 120; // auto-scroll only while the reader is this close to the end
// Latency tiers, same numbers as the harnesses: target per metric, FAIL above FAIL_MS.
const TARGET_MS = { firstPartialMs: 2500, enMs: 1500 };
const FAIL_MS = 3000;
// Clip path: after a translation lands, wait this long for another final before closing.
const ENGLISH_QUIET_MS = 800;
const ENGLISH_DEADLINE_MS = 20_000; // safety: never hang the button on a missing English

const $ = (id) => document.getElementById(id);
const captions = $('captions');
const statusEl = $('status');
const micStatsEl = $('micstats');
let partialEl = null;
let lineCount = 0; // .line elements currently in #captions
let socket = null; // handle from socket.js for the active session (clip or mic)
let mic = null; // capture handle from audio.js, non-null only while listening
let micStarting = false; // guards a second Start while the first is still awaiting
let micStatsTimer = null;
let micCloseTimer = null;
let busy = false;
let finals = 0; // English lines shown since the last Clear
let outstanding = 0; // finals whose English has not landed yet (> 0 => phase 'translating')
const finalQueue = []; // { sw, at } in arrival order, to time each final -> its English
let lastEnMs = null; // final -> English of the most recent landed sentence
let phase = 'idle';
let errorNote = null; // when set, the status shows this error until the phase changes
let diagKind = null; // 'mic' | 'clip': whose counters the diagnostics line shows
let clipSent = 0;
let clipTotal = 0;
let englishWaiter = null; // clip path: resolved once the English landed and settled
let pendingPartial = null;
let pendingScroll = false;
let renderQueued = false;

// --- latency (issue #7) ------------------------------------------------------
// Every stamp is taken at the send/receive site, not after an await. `firstFrameAt`
// is the first audio frame that actually went on the wire (dropped frames do not count).
function resetLatency() {
  window.__latency = {
    firstFrameAt: 0,
    lastFrameAt: 0,
    firstPartialAt: 0,
    finalAt: 0,
    enAt: 0,
    framesSent: 0,
    firstPartialMs: null,
    finalMs: null,
    enMs: null,
    streamEndMs: null,
    firstPartialBeforeStreamEnd: false,
    droppedFrames: 0,
    bufferedAmount: 0,
    relay: null, // last relay.timing payload (server-side attribution)
  };
}
resetLatency();

function updateLatency() {
  const L = window.__latency;
  if (!L) return;
  L.droppedFrames = socket?.droppedFrames ?? L.droppedFrames;
  L.bufferedAmount = socket?.bufferedAmount ?? 0;
  L.firstPartialMs = L.firstPartialAt && L.firstFrameAt ? L.firstPartialAt - L.firstFrameAt : null;
  L.finalMs = L.finalAt && L.firstFrameAt ? L.finalAt - L.firstFrameAt : null;
  L.enMs = L.enAt && L.finalAt ? L.enAt - L.finalAt : null;
  L.streamEndMs = L.lastFrameAt && L.firstFrameAt ? L.lastFrameAt - L.firstFrameAt : null;
  // True only when the first partial landed while frames were still going out.
  L.firstPartialBeforeStreamEnd = !!(L.firstPartialAt && L.firstPartialAt < L.lastFrameAt);
}

/** Called at the send site, only for frames the socket accepted. */
function noteFrameSent() {
  const L = window.__latency;
  const now = Date.now();
  if (!L.firstFrameAt) L.firstFrameAt = now;
  L.lastFrameAt = now;
  L.framesSent++;
  updateLatency();
}

/** Harness tiers: ok up to the target, warn up to FAIL_MS, fail above. '' while unknown. */
function tier(ms, target) {
  if (ms == null) return '';
  return ms <= target ? 'ok' : ms <= FAIL_MS ? 'warn' : 'fail';
}

/** Latency readout: one span per metric, coloured by its tier. */
function latencySpans() {
  const L = window.__latency;
  if (!L || !L.firstFrameAt) return [];
  const s = (ms) => `${(ms / 1000).toFixed(2)}s`;
  const live = L.firstPartialBeforeStreamEnd ? 'live' : L.firstPartialAt ? 'AFTER stream end' : 'no partial yet';
  const first = document.createElement('span');
  first.className = `lat ${tier(L.firstPartialMs, TARGET_MS.firstPartialMs)}`;
  first.textContent = `first token ${L.firstPartialMs == null ? '…' : s(L.firstPartialMs)} (${live})`;
  const en = document.createElement('span');
  let enTier = tier(L.enMs, TARGET_MS.enMs);
  if (L.droppedFrames && (!enTier || enTier === 'ok')) enTier = 'warn';
  en.className = `lat ${enTier}`;
  en.textContent = `English ${L.enMs == null ? '…' : '+' + s(L.enMs)}${L.droppedFrames ? ` · dropped ${L.droppedFrames}` : ''}`;
  return [first, en];
}

// --- status line (issue #8) --------------------------------------------------
// `#status[data-phase]` is the single source of truth: idle | connecting | listening |
// translating | live. The text carries the live numbers of that phase.
function setPhase(p, text, isError = false) {
  phase = p;
  errorNote = null;
  statusEl.dataset.phase = p;
  statusEl.textContent = text;
  statusEl.classList.toggle('err', isError);
}

/** An error that does not end the session: shown in red until the phase changes again. */
function showError(text, p = phase) {
  errorNote = text;
  statusEl.dataset.phase = p;
  statusEl.textContent = text;
  statusEl.classList.add('err');
}

/** Mic chunk rate over the capture so far (frozen after Stop). '…' during the first second. */
function rateText() {
  const s = window.__micStats;
  if (!s) return '…';
  const secs = ((s.endedAt || Date.now()) - s.startedAt) / 1000;
  return secs >= 1 ? (s.chunks / secs).toFixed(1) : '…';
}

function phaseText(p) {
  switch (p) {
    case 'listening':
      return mic ? `listening — ${rateText()} chunks/s` : `listening — test clip, frame ${clipSent}/${clipTotal}`;
    case 'translating':
      return 'translating — Swahili final in, waiting for English';
    case 'live':
      return `live — ${finals} ${finals === 1 ? 'sentence' : 'sentences'} · last English +${((lastEnMs ?? 0) / 1000).toFixed(1)} s`;
    default:
      return statusEl.textContent; // idle / connecting: text set by the caller
  }
}

/** Re-writes the text of the current phase (chunk rate, frame count, sentence count). */
function renderStatus() {
  if (errorNote) return;
  statusEl.textContent = phaseText(phase);
}

/** listening/translating/live follow the counters; connecting and idle are set explicitly. */
function refreshSessionPhase() {
  if (phase !== 'listening' && phase !== 'translating' && phase !== 'live') return;
  const p = outstanding > 0 ? 'translating' : finals > 0 ? 'live' : 'listening';
  if (p === phase) renderStatus();
  else setPhase(p, phaseText(p));
}

// --- captions (issue #8) -----------------------------------------------------
function nearBottom() {
  return captions.scrollHeight - captions.scrollTop - captions.clientHeight < NEAR_BOTTOM_PX;
}

/** Call BEFORE appending: asks for one scroll to the end, only if the reader is there. */
function stick() {
  if (nearBottom()) pendingScroll = true;
}

/** One write per animation frame: the newest partial text and at most one scroll. */
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (pendingPartial != null && partialEl) {
      partialEl.textContent = pendingPartial;
      pendingPartial = null;
    }
    if (pendingScroll) {
      captions.scrollTop = captions.scrollHeight;
      pendingScroll = false;
    }
  });
}

function dropHint() {
  captions.querySelector('.hint')?.remove();
}

function showPartial(text) {
  if (!partialEl) {
    dropHint();
    stick();
    partialEl = document.createElement('p');
    partialEl.className = 'partial';
    partialEl.textContent = text;
    captions.appendChild(partialEl);
  } else {
    pendingPartial = text; // updated once per frame, not once per token
  }
  queueRender();
}

function clearPartial() {
  partialEl?.remove();
  partialEl = null;
  pendingPartial = null;
}

function showFinal(sw, en) {
  clearPartial();
  dropHint();
  stick();
  const line = document.createElement('p');
  line.className = 'line';
  const enEl = document.createElement('span');
  enEl.className = 'en';
  enEl.textContent = en;
  const swEl = document.createElement('span');
  swEl.className = 'sw';
  swEl.textContent = sw;
  line.append(enEl, swEl);
  captions.appendChild(line);
  lineCount++;
  // Bounded DOM: the oldest line is removed for real (not hidden).
  while (lineCount > MAX_LINES) {
    const oldest = captions.querySelector('.line');
    if (!oldest) break;
    oldest.remove();
    lineCount--;
  }
  queueRender();
}

/** Matches a landed translation (or error) to its final and times it. */
function settleFinal(sw, translated) {
  outstanding = Math.max(0, outstanding - 1);
  let i = sw ? finalQueue.findIndex((f) => f.sw === sw) : 0;
  if (i < 0) i = 0;
  const f = finalQueue.splice(i, 1)[0];
  if (translated && f) lastEnMs = Date.now() - f.at;
}

// --- clip path: wait for the English on the event, not on a timer ------------
// The waiter resolves 800 ms after the last translation lands (or right after the
// commit when nothing is outstanding), on close, or at the safety deadline.
function armEnglishWaiter() {
  if (!englishWaiter) return;
  clearTimeout(englishWaiter.quiet);
  englishWaiter.quiet = setTimeout(finishEnglishWaiter, ENGLISH_QUIET_MS);
}

function finishEnglishWaiter() {
  const w = englishWaiter;
  if (!w) return;
  englishWaiter = null;
  clearTimeout(w.quiet);
  clearTimeout(w.deadline);
  w.resolve();
}

function waitEnglish() {
  return new Promise((resolve) => {
    englishWaiter = { resolve, quiet: null, deadline: setTimeout(finishEnglishWaiter, ENGLISH_DEADLINE_MS) };
    armEnglishWaiter();
  });
}

/** Ends the active session's UI state. No socket action (callers own those). */
function sessionEnded() {
  clearPartial();
  busy = false;
  clearTimeout(micCloseTimer);
  finishEnglishWaiter();
  if (mic) releaseMic(); // socket gone: never leave the mic running against a dead socket
  wakeLock.release(); // no session: the screen may sleep again
  $('clip').disabled = false;
  $('mic').disabled = false;
}

/**
 * Opens a session through socket.js. Resolves once the socket is open.
 * Events from a handle that is no longer the active one are ignored, so a stale
 * close can never overwrite a newer session's status.
 */
function openRelay() {
  resetLatency();
  outstanding = 0;
  finalQueue.length = 0;
  lastEnMs = null;
  setPhase('connecting', 'connecting — minting token…');
  // `let`, not `const`: connect() emits its first 'connecting' synchronously, before
  // the assignment below runs; the stale guard simply ignores that one early status.
  let handle;
  handle = connect({
    onEvent(msg) {
      if (socket !== handle) return;
      const L = window.__latency;
      if (msg.type === 'stt.transcript.partial') {
        if (!L.firstPartialAt) L.firstPartialAt = Date.now();
        updateLatency();
        showPartial(msg.text || '');
      } else if (msg.type === 'stt.transcript.final') {
        if (!L.finalAt) L.finalAt = Date.now();
        updateLatency();
        outstanding++;
        finalQueue.push({ sw: msg.text, at: Date.now() });
        clearTimeout(englishWaiter?.quiet); // a new final is waiting: hold the close
        refreshSessionPhase();
      } else if (msg.type === 'translation.final') {
        if (!L.enAt) L.enAt = Date.now();
        updateLatency();
        settleFinal(msg.sw, true);
        finals++;
        showFinal(msg.sw, msg.en);
        refreshSessionPhase();
        armEnglishWaiter();
      } else if (msg.type === 'translation.error') {
        settleFinal(msg.sw, false);
        refreshSessionPhase(); // audio is still flowing: back to listening/live
        showError(msg.error);
        armEnglishWaiter();
      } else if (msg.type === 'relay.timing') {
        L.relay = msg;
      } else if (msg.type === 'relay.error') {
        showError(msg.error);
      }
      renderDiagnostics();
    },
    onStatus(state, info) {
      if (socket !== handle) return;
      if (state === 'connecting') {
        if (info.remint) setPhase('connecting', 'reconnecting — re-minting token…');
      } else if (state === 'open') {
        setPhase('listening', phaseText('listening')); // also after a transparent re-mint
      } else if (state === 'closed') {
        const why = `${info.code}${info.reason ? ' ' + info.reason : ''}`;
        if (info.code === 1000) setPhase('idle', `idle — socket closed (${why})`);
        else setPhase('idle', `socket closed (${why})`, true);
        sessionEnded();
        renderDiagnostics();
      } else if (state === 'error') {
        showError(info.message || 'socket error', info.terminal ? 'idle' : phase);
        if (info.terminal) sessionEnded(); // no 'closed' follows a terminal error
      }
    },
  });
  socket = handle;
  return handle.opened;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runClip() {
  if (busy) return;
  busy = true;
  $('clip').disabled = true;
  $('mic').disabled = true;
  diagKind = 'clip'; // the diagnostics line shows clip frames from here on, never mic chunks
  clipSent = 0;
  clipTotal = 0;
  wakeLock.acquire(); // this click is the user gesture the API requires
  renderDiagnostics();
  try {
    setPhase('connecting', 'connecting — fetching test clip…');
    const pcm = new Uint8Array(await fetch('/test/sw16.pcm').then((r) => r.arrayBuffer()));
    clipTotal = Math.ceil(pcm.length / FRAME_BYTES);
    const sock = await openRelay();
    for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
      if (sock.readyState !== WebSocket.OPEN) break;
      if (sock.send(pcm.subarray(i, i + FRAME_BYTES))) {
        noteFrameSent();
        clipSent++;
      }
      renderStatus();
      renderDiagnostics();
      await sleep(FRAME_MS);
    }
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify({ type: 'stt.audio.commit' }));
      await waitEnglish(); // resolved by translation.final (+ quiet), close or deadline
      if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: 'stt.session.close' }));
    }
  } catch (err) {
    showError(String(err.message || err), 'idle');
    busy = false;
    wakeLock.release();
    $('clip').disabled = false;
    $('mic').disabled = false;
  }
}

// --- mic path (issue #5) -----------------------------------------------------
// Counters are incremented at the send site, so `chunks`/`bytes` are what actually went
// on the wire: ~10 chunks/s x 3200 B. Exposed for the headless proof harness.
function micStatsLine(compact = false) {
  const s = window.__micStats;
  const secs = Math.max(((s.endedAt || Date.now()) - s.startedAt) / 1000, 0.001);
  const base = `${s.chunks} chunks · ${s.bytes} B · ${(s.chunks / secs).toFixed(1)}/s · last ${s.lastChunkBytes} B`;
  return compact ? base : `${base} · ${s.contextSampleRate} Hz → 16000 Hz`;
}

/** One compact line: the ACTIVE path's counters (mic chunks or clip frames) + latency tiers. */
function renderDiagnostics() {
  const parts = [];
  if (diagKind === 'mic' && window.__micStats) {
    const el = document.createElement('span');
    el.className = 'mic';
    el.textContent = micStatsLine(true);
    parts.push(el);
  } else if (diagKind === 'clip') {
    const el = document.createElement('span');
    el.className = 'clip';
    el.textContent = `clip ${clipSent}/${clipTotal} frames`;
    parts.push(el);
  }
  parts.push(...latencySpans());
  const sep = () => document.createTextNode(' · ');
  micStatsEl.replaceChildren(...parts.flatMap((el, i) => (i ? [sep(), el] : [el])));
}

/** Once per second while the mic runs: refresh the lines, echo the cadence to the console. */
function renderMicStats() {
  renderDiagnostics();
  renderStatus();
  if (window.__micStats) console.debug(`mic: ${micStatsLine()}`);
}

function onMicFrame(frame) {
  // `mic` is nulled synchronously by releaseMic(), so nothing is sent after Stop.
  if (!mic || socket?.readyState !== WebSocket.OPEN) return;
  if (!socket.send(frame)) return; // dropped by backpressure: not on the wire, not counted
  noteFrameSent();
  const s = window.__micStats;
  s.chunks++;
  s.bytes += frame.byteLength;
  s.lastChunkBytes = frame.byteLength;
  if (frame.byteLength !== FRAME_BYTES) s.badChunks++;
}

/** Releases capture + mic UI. No status write, no socket action (callers own those). */
function releaseMic() {
  const handle = mic;
  mic = null;
  handle?.stop(); // tracks ended, worklet disconnected, AudioContext closed
  clearInterval(micStatsTimer);
  micStatsTimer = null;
  if (window.__micStats) {
    const s = window.__micStats;
    s.trackReadyState = handle?.tracks[0]?.readyState ?? 'none';
    if (!s.endedAt) s.endedAt = Date.now(); // freezes the rate in the line
    renderMicStats();
  }
  $('mic').textContent = 'Start mic';
  $('mic').disabled = false;
  renderDiagnostics();
}

function stopMic() {
  const sock = socket;
  releaseMic();
  wakeLock.release(); // at the Stop press, not at the later socket close: no re-acquire in between
  $('clip').disabled = false;
  if (sock?.readyState === WebSocket.OPEN) {
    setPhase('idle', 'stopping — closing session…');
    sock.send(JSON.stringify({ type: 'stt.session.close' }));
    // The relay closes with 1000 once upstream is done; never leave a socket dangling.
    clearTimeout(micCloseTimer);
    micCloseTimer = setTimeout(() => {
      if (sock.readyState === WebSocket.OPEN) sock.close(1000, 'client stop');
    }, 5000);
  } else {
    setPhase('idle', 'idle');
  }
}

async function toggleMic() {
  if (micStarting) return; // double Start refused
  if (mic) {
    stopMic();
    return;
  }
  if (busy) return; // the button is disabled during a clip; this is the guard behind it
  micStarting = true;
  $('mic').disabled = true; // blocks a second click while startup is awaiting
  let handle = null;
  try {
    setPhase('connecting', 'connecting — requesting microphone…');
    handle = await startMic({ onFrame: onMicFrame });
    mic = handle;
    diagKind = 'mic'; // the diagnostics line shows mic chunks from here on, never clip frames
    window.__micStats = {
      chunks: 0,
      bytes: 0,
      lastChunkBytes: 0,
      badChunks: 0,
      startedAt: Date.now(),
      endedAt: 0,
      contextSampleRate: handle.sampleRate,
      trackReadyState: handle.tracks[0]?.readyState ?? 'none',
    };
    setPhase('connecting', 'connecting — minting token…');
    await openRelay();
    $('mic').textContent = 'Stop mic';
    $('clip').disabled = true;
    renderMicStats();
    micStatsTimer = setInterval(renderMicStats, 1000);
  } catch (err) {
    releaseMic();
    wakeLock.release(); // never started listening: no lock held past the failure
    handle?.stop();
    window.__micStats = null;
    diagKind = null;
    renderDiagnostics();
    const sock = socket;
    // Detach the UI first: this socket's close must not overwrite the error status.
    socket = null;
    if (sock && (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)) {
      sock.close(1000, 'mic start failed');
    }
    $('clip').disabled = false;
    showError(micErrorMessage(err), 'idle');
  } finally {
    micStarting = false;
    $('mic').disabled = false;
  }
}

// Acquired here, inside the click handler, so the request carries the user gesture
// (Safari requires it); it is NOT awaited so Start never waits on it.
const toggleMicWithLock = () => {
  if (!mic && !busy && !micStarting) wakeLock.acquire();
  toggleMic();
};

$('clip').onclick = runClip;
$('mic').onclick = toggleMicWithLock;
$('clear').onclick = () => {
  captions.replaceChildren();
  partialEl = null;
  pendingPartial = null;
  lineCount = 0;
  finals = 0;
  // Counters belong to a session: only an idle page forgets them (a running mic keeps writing).
  if (!mic && !busy) {
    diagKind = null;
    window.__micStats = null;
    resetLatency();
    renderDiagnostics();
    setPhase('idle', 'idle');
  }
};
