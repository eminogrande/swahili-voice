// Issue #2 test harness. Talks only to our own relay — no AllModels key here.
const FRAME_BYTES = 3200; // 100 ms of mono s16le @ 16 kHz
const FRAME_MS = 100;

const $ = (id) => document.getElementById(id);
const captions = $('captions');
const statusEl = $('status');
let partialEl = null;
let ws = null;
let mic = null;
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

async function openRelay() {
  const minted = await fetch('/mint', { method: 'POST' }).then((r) => {
    if (!r.ok) throw new Error(`mint HTTP ${r.status}`);
    return r.json();
  });
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(`${scheme}://${location.host}/stt?token=${encodeURIComponent(minted.token)}`);
  sock.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'stt.transcript.partial') showPartial(msg.text || '');
    else if (msg.type === 'translation.final') {
      finals++;
      lastFinalAt = Date.now();
      showFinal(msg.sw, msg.en);
    }
    else if (msg.type === 'translation.error' || msg.type === 'relay.error') status(msg.error, true);
  };
  sock.onclose = (ev) => {
    status(`socket closed (${ev.code}${ev.reason ? ' ' + ev.reason : ''})`, ev.code !== 1000);
    clearPartial();
    busy = false;
    $('clip').disabled = false;
  };
  sock.onerror = () => status('socket error', true);
  await new Promise((resolve, reject) => {
    sock.onopen = resolve;
    setTimeout(() => reject(new Error('socket open timeout')), 10_000);
  });
  return sock;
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
    ws = await openRelay();
    status(`streaming ${(pcm.length / 32000).toFixed(2)}s of Swahili PCM…`);
    for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
      if (ws.readyState !== WebSocket.OPEN) break;
      ws.send(pcm.subarray(i, i + FRAME_BYTES));
      await sleep(FRAME_MS);
    }
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stt.audio.commit' }));
      status('committed — waiting for English…');
      // Close once the English has landed and settled (or after a safety timeout).
      const atCommit = finals;
      const deadline = Date.now() + 20_000;
      while (ws.readyState === WebSocket.OPEN && Date.now() < deadline) {
        await sleep(200);
        if (finals > atCommit && Date.now() - lastFinalAt > 800) break;
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stt.session.close' }));
    }
  } catch (err) {
    status(String(err.message || err), true);
    busy = false;
    $('clip').disabled = false;
  }
}

// --- optional mic path (unverified: no microphone in the build environment) ---
async function toggleMic() {
  if (mic) {
    mic.stop();
    mic = null;
    $('mic').textContent = 'Start mic';
    $('clip').disabled = false;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stt.session.close' }));
    return;
  }
  try {
    status('requesting microphone…');
    const stream = await getUserMedia();
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule('/pcm-worklet.js');
    const node = new AudioWorkletNode(ctx, 'pcm16k');
    ctx.createMediaStreamSource(stream).connect(node);
    ws = await openRelay();
    node.port.onmessage = (ev) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(ev.data);
    };
    mic = {
      stop() {
        node.disconnect();
        stream.getTracks().forEach((t) => t.stop());
        ctx.close();
      },
    };
    $('mic').textContent = 'Stop mic';
    $('clip').disabled = true;
    status('listening — speak Swahili');
  } catch (err) {
    status(String(err.message || err), true);
  }
}

function getUserMedia() {
  return navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
}

$('clip').onclick = runClip;
$('mic').onclick = toggleMic;
$('clear').onclick = () => {
  captions.replaceChildren();
  partialEl = null;
  status('idle');
};