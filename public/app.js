// Issue #2 test harness. Talks only to our own relay — no AllModels key here.
// Issue #5: mic capture lives in audio.js (provider-agnostic); this file owns Start/Stop.
// Issue #6: the socket (mint, open, one 4401 re-mint) lives in socket.js; both the
// Test clip path and the mic path use the same module instead of a shared raw `ws`.
import { startMic, micErrorMessage } from './audio.js';
import { connect } from './socket.js';

const FRAME_BYTES = 3200; // 100 ms of mono s16le @ 16 kHz
const FRAME_MS = 100;

const $ = (id) => document.getElementById(id);
const captions = $('captions');
const statusEl = $('status');
const micStatsEl = $('micstats');
let partialEl = null;
let socket = null; // handle from socket.js for the active session (clip or mic)
let mic = null; // capture handle from audio.js, non-null only while listening
let micStarting = false; // guards a second Start while the first is still awaiting
let micStatsTimer = null;
let micCloseTimer = null;
let busy = false;
let finals = 0;
let lastFinalAt = 0;

function status(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('err', isError);
}

function scrollDown() {
  captions.scrollTop = captions.scrollHeight;
}

function showPartial(text) {
  if (!partialEl) {
    partialEl = document.createElement('p');
    partialEl.className = 'partial';
    captions.appendChild(partialEl);
  }
  partialEl.textContent = text;
  scrollDown();
}

function clearPartial() {
  partialEl?.remove();
  partialEl = null;
}

function showFinal(sw, en) {
  clearPartial();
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
  scrollDown();
}

/** Ends the active session's UI state. No socket action (callers own those). */
function sessionEnded() {
  clearPartial();
  busy = false;
  clearTimeout(micCloseTimer);
  if (mic) releaseMic(); // socket gone: never leave the mic running against a dead socket
  $('clip').disabled = false;
}

/**
 * Opens a session through socket.js. Resolves once the socket is open.
 * Events from a handle that is no longer the active one are ignored, so a stale
 * close can never overwrite a newer session's status.
 */
function openRelay() {
  // `let`, not `const`: connect() emits its first 'connecting' synchronously, before
  // the assignment below runs; the stale guard simply ignores that one early status.
  let handle;
  handle = connect({
    onEvent(msg) {
      if (socket !== handle) return;
      if (msg.type === 'stt.transcript.partial') showPartial(msg.text || '');
      else if (msg.type === 'translation.final') {
        finals++;
        lastFinalAt = Date.now();
        showFinal(msg.sw, msg.en);
      } else if (msg.type === 'translation.error' || msg.type === 'relay.error') status(msg.error, true);
    },
    onStatus(state, info) {
      if (socket !== handle) return;
      if (state === 'connecting' && info.remint) status('reconnecting…');
      else if (state === 'open') {
        if (mic) status('listening — speak Swahili'); // also after a transparent re-mint
      } else if (state === 'closed') {
        status(`socket closed (${info.code}${info.reason ? ' ' + info.reason : ''})`, info.code !== 1000);
        sessionEnded();
      } else if (state === 'error') {
        status(info.message || 'socket error', true);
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
  try {
    status('fetching test clip…');
    const pcm = new Uint8Array(await fetch('/test/sw16.pcm').then((r) => r.arrayBuffer()));
    status('minting token…');
    const sock = await openRelay();
    status(`streaming ${(pcm.length / 32000).toFixed(2)}s of Swahili PCM…`);
    for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
      if (sock.readyState !== WebSocket.OPEN) break;
      sock.send(pcm.subarray(i, i + FRAME_BYTES));
      await sleep(FRAME_MS);
    }
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify({ type: 'stt.audio.commit' }));
      status('committed — waiting for English…');
      // Close once the English has landed and settled (or after a safety timeout).
      const atCommit = finals;
      const deadline = Date.now() + 20_000;
      while (sock.readyState === WebSocket.OPEN && Date.now() < deadline) {
        await sleep(200);
        if (finals > atCommit && Date.now() - lastFinalAt > 800) break;
      }
      if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: 'stt.session.close' }));
    }
  } catch (err) {
    status(String(err.message || err), true);
    busy = false;
    $('clip').disabled = false;
  }
}

// --- mic path (issue #5) -----------------------------------------------------
// Counters are incremented at the send site, so `chunks`/`bytes` are what actually went
// on the wire: ~10 chunks/s x 3200 B. Exposed for the headless proof harness.
function micStatsLine() {
  const s = window.__micStats;
  const secs = Math.max((Date.now() - s.startedAt) / 1000, 0.001);
  return `${s.chunks} chunks · ${s.bytes} B · ${(s.chunks / secs).toFixed(1)}/s · last ${s.lastChunkBytes} B · ${s.contextSampleRate} Hz → 16000 Hz`;
}

function renderMicStats() {
  if (!window.__micStats) {
    micStatsEl.textContent = '';
    return;
  }
  const line = micStatsLine();
  micStatsEl.textContent = line;
  console.debug(`mic: ${line}`);
}

function onMicFrame(frame) {
  // `mic` is nulled synchronously by releaseMic(), so nothing is sent after Stop.
  if (!mic || socket?.readyState !== WebSocket.OPEN) return;
  socket.send(frame);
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
    window.__micStats.trackReadyState = handle?.tracks[0]?.readyState ?? 'none';
    renderMicStats();
  }
  $('mic').textContent = 'Start mic';
  $('mic').disabled = false;
}

function stopMic() {
  const sock = socket;
  releaseMic();
  $('clip').disabled = false;
  if (sock?.readyState === WebSocket.OPEN) {
    status('stopping — closing session…');
    sock.send(JSON.stringify({ type: 'stt.session.close' }));
    // The relay closes with 1000 once upstream is done; never leave a socket dangling.
    clearTimeout(micCloseTimer);
    micCloseTimer = setTimeout(() => {
      if (sock.readyState === WebSocket.OPEN) sock.close(1000, 'client stop');
    }, 5000);
  } else {
    status('idle');
  }
}

async function toggleMic() {
  if (micStarting) return; // double Start refused
  if (mic) {
    stopMic();
    return;
  }
  if (busy) {
    status('test clip is running — wait for it to finish', true);
    return;
  }
  micStarting = true;
  $('mic').disabled = true; // blocks a second click while startup is awaiting
  let handle = null;
  try {
    status('requesting microphone…');
    handle = await startMic({ onFrame: onMicFrame });
    mic = handle;
    window.__micStats = {
      chunks: 0,
      bytes: 0,
      lastChunkBytes: 0,
      badChunks: 0,
      startedAt: Date.now(),
      contextSampleRate: handle.sampleRate,
      trackReadyState: handle.tracks[0]?.readyState ?? 'none',
    };
    status('minting token…');
    await openRelay();
    $('mic').textContent = 'Stop mic';
    $('clip').disabled = true;
    status('listening — speak Swahili');
    renderMicStats();
    micStatsTimer = setInterval(renderMicStats, 1000);
  } catch (err) {
    releaseMic();
    handle?.stop();
    window.__micStats = null;
    renderMicStats();
    const sock = socket;
    // Detach the UI first: this socket's close must not overwrite the error status.
    socket = null;
    if (sock && (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)) {
      sock.close(1000, 'mic start failed');
    }
    $('clip').disabled = false;
    status(micErrorMessage(err), true);
  } finally {
    micStarting = false;
    $('mic').disabled = false;
  }
}

$('clip').onclick = runClip;
$('mic').onclick = toggleMic;
$('clear').onclick = () => {
  captions.replaceChildren();
  partialEl = null;
  status('idle');
};