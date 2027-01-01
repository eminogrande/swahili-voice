// Proof harness for issue #11 (optional voice out: Mute/Speak toggle, TTS, echo gate).
// Safe to run twice: fresh Chrome profile, fresh minted tokens, scratch removed on exit.
//
//   node server/verify-tts.mjs                                           # live HTTPS relay
//   PUBLIC_URL=http://127.0.0.1:8899 node server/verify-tts.mjs          # local relay
//
// Drives headless Chrome with a FAKE microphone (the bundled Swahili clip wrapped in a
// WAV header, loops) over CDP against the real page, and observes the WIRE, not just the
// page: binary /stt frames sent, JSON events received, and every POST /tts request.
//
// Checks:
//   offline: voiceout.js is a plain module (default muted, sequential, 300 ms tail),
//            app.js gates mic frames while speaking, sw.js ships it as v8
//   node:    POST /tts answers audio/mpeg, > 1 KB, real mp3 bytes (ID3 / frame sync)
//   default: Muted — a full mic sentence lands with ZERO /tts fetches
//   speak:   every finalized English sentence is fetched and REALLY played ('play' and
//            'ended' events, duration > 0), strictly sequential, never overlapping
//   echo:    mic wire frames FROZEN during playback, RISEN again after ended + 300 ms
//            tail; status 'speaking — mic paused' during playback; drop counter > 0
//   no loop: played items == finalized English count (no extra TTS from the TTS voice);
//            zero mic audio on the wire during playback => the TTS audio cannot reach
//            STT at all; Swahili finals keep the fake-mic cadence (no runaway)
//   mute:    toggle OFF mid-queue -> no further /tts fetches, current item finishes,
//            captions keep landing
//   RED:     /tts forced to 429 (CDP Fetch interception) -> showError, captions + mic
//            keep working, no loop; recovery plays the next sentence. Same for a
//            network failure (Fetch.failRequest).
//   RED:     two sentences finalized back-to-back (synthetic translation.final through
//            the live socket handler) -> played in order, not overlapped
//
// UNVERIFIED (human): real speaker + mic acoustics on a phone (feedback/echo in a real
// room). Headless Chrome has no speaker; the gate is proven at the wire level instead.
//
// Needs: google-chrome-stable on PATH (override CHROME_BIN), the `ws` dependency, a relay.
// No new dependency. Scratch goes to TTS_SCRATCH (default: a temp dir).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HTTP = (process.env.PUBLIC_URL || 'https://swahili.178.105.82.203.sslip.io').replace(/\/$/, '');
const ORIGIN = new URL(HTTP).origin;
const CHROME = process.env.CHROME_BIN || 'google-chrome-stable';
const TAIL_MS = 300; // must match voiceout.js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// --- offline: the shell ships the issue #11 pieces ------------------------------
const voSrc = readFileSync(join(ROOT, 'public/voiceout.js'), 'utf8');
const appSrc = readFileSync(join(ROOT, 'public/app.js'), 'utf8');
const swSrc = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
const htmlSrc = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
check(
  'offline: voiceout.js is a plain module, default muted, one sequential pump, 300 ms tail',
  !/^\s*import\s/m.test(voSrc) &&
    /let enabled = false/.test(voSrc) &&
    /const TAIL_MS = 300/.test(voSrc) &&
    /async function pump\(\)/.test(voSrc) &&
    /if \(pumping \|\| !enabled \|\| !audio\) return/.test(voSrc) &&
    /await playItem\(text, blob\)/.test(voSrc),
);
check(
  'offline: voiceout.js gate is playing OR the tail; OFF clears the queue but finishes the current item',
  /return playing \|\| Date\.now\(\) < tailUntil/.test(voSrc) &&
    /if \(!enabled\) queue\.length = 0/.test(voSrc) &&
    !/audio\.pause\(\)[\s\S]{0,80}queue\.length = 0/.test(voSrc.match(/export function setEnabled[\s\S]*?\n}/)?.[0] || ''),
);
check(
  'offline: app.js gates mic FRAMES while speaking (tracks stay live) and counts the drops',
  /if \(voiceOut\.isSpeaking\(\)\)\s*\{\s*window\.__voice\.droppedForSpeaking\+\+;\s*return;\s*\}/.test(appSrc) &&
    appSrc.indexOf('voiceOut.isSpeaking()', appSrc.indexOf('function onMicFrame')) > appSrc.indexOf('function onMicFrame'),
);
check(
  'offline: app.js enqueues translation.final.en, stops voice at session end, shows the speaking status',
  /voiceOut\.enqueue\(msg\.en\)/.test(appSrc) &&
    /voiceOut\.stop\(\)/.test(appSrc) &&
    /speaking — mic paused/.test(appSrc) &&
    /voiceOut\.setErrorHandler\(\(msg\) => showError\(msg\)\)/.test(appSrc),
);
check(
  'offline: index.html ships the Muted-by-default toggle and the speaking indicator',
  /id="voice"[^>]*>Muted</.test(htmlSrc) && /id="voicestate"[^>]*hidden/.test(htmlSrc),
);
// Issue #12: the cache name is read from sw.js, never pinned to a literal here.
const SW_CACHE = swSrc.match(/const CACHE = '([^']+)'/)?.[1];
check(
  'offline: sw.js shell list includes /voiceout.js, versioned cache name read from sw.js',
  swSrc.includes("'/voiceout.js'") && /^swahili-live-shell-v\d+$/.test(SW_CACHE ?? ''),
  SW_CACHE,
);

// --- node-side: the relay's /tts really returns valid mp3 -----------------------
async function nodeTtsProof() {
  const res = await fetch(`${HTTP}/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ text: 'Hello. This is a voice out proof.' }),
  });
  const ct = res.headers.get('content-type') || '';
  const bytes = Buffer.from(await res.arrayBuffer());
  const mp3 = bytes.subarray(0, 3).toString('latin1') === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
  check(
    'node: POST /tts -> 200 audio/mpeg, > 1 KB, real mp3 bytes (ID3 tag or MPEG frame sync)',
    res.status === 200 && /audio\/mpeg/.test(ct) && bytes.length > 1024 && mp3,
    `HTTP ${res.status}, ${ct}, ${bytes.length} B, head ${bytes.subarray(0, 3).toString('hex')}`,
  );
}

// --- fake microphone (same canonical WAV as verify-mic.mjs) ---------------------
function fakeWav(path) {
  const pcm = readFileSync(join(ROOT, 'public/test/sw16.pcm'));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([h, pcm]));
  return pcm.length;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// --- tiny CDP client (same shape as the other harnesses) ------------------------
class Cdp {
  constructor(sock) {
    this.sock = sock;
    this.id = 0;
    this.waiters = new Map();
    this.handlers = new Map();
    sock.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.waiters.has(msg.id)) {
        const { resolve, reject } = this.waiters.get(msg.id);
        this.waiters.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const cb of this.handlers.get(msg.method) || []) cb(msg.params);
      }
    });
  }
  static async connect(url) {
    const sock = new WebSocket(url, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => {
      sock.on('open', res);
      sock.on('error', rej);
    });
    return new Cdp(sock);
  }
  on(method, cb) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(cb);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this.sock.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.waiters.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 30_000);
    });
  }
  close() {
    try {
      this.sock.close();
    } catch {}
  }
}

async function httpJson(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return res.json();
}

async function launchChrome({ wav, profile }) {
  const port = await freePort();
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${wav}`,
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });
  let version = null;
  for (let i = 0; i < 100; i++) {
    try {
      version = await httpJson(port, '/json/version');
      break;
    } catch {
      await sleep(200);
    }
  }
  if (!version) {
    child.kill('SIGKILL');
    throw new Error(`Chrome did not expose CDP on ${port}\n${stderr}`);
  }
  return { child, port, browser: await Cdp.connect(version.webSocketDebuggerUrl) };
}

// Test-only probe (injected by the harness, not app code): keeps the page's sockets so
// the back-to-back red run can deliver synthetic translation.final messages through the
// app's REAL handler, and records every #status change with a MutationObserver.
const PROBE = `
window.__probe = { socks: [] };
(() => {
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...a) { super(...a); window.__probe.socks.push(this); }
  };
})();
window.__phases = [];
(() => {
  const start = () => {
    const el = document.getElementById('status');
    const note = () => {
      const last = window.__phases[window.__phases.length - 1];
      if (last && last.phase === el.dataset.phase && last.text === el.textContent) return;
      window.__phases.push({ t: Date.now(), phase: el.dataset.phase, text: el.textContent });
    };
    new MutationObserver(note).observe(el, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['data-phase'] });
    note();
  };
  if (document.getElementById('status')) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
`;

async function newPage(browser, port) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const targets = await httpJson(port, '/json/list');
  const t = targets.find((x) => x.id === targetId);
  const page = await Cdp.connect(t.webSocketDebuggerUrl);
  const wire = []; // binary /stt frames SENT, wall-clock ms at receipt
  const events = { swFinals: 0, enFinals: 0, partials: 0, swList: [], enList: [] }; // JSON events RECEIVED on /stt
  const tts = []; // { at, requestId, status?, mimeType?, bytes? } per POST /tts
  const errors = [];
  page.on('Network.webSocketFrameSent', (p) => {
    if (p.response?.opcode === 2) wire.push({ t: Date.now(), bytes: Buffer.from(p.response.payloadData, 'base64').length });
  });
  page.on('Network.webSocketFrameReceived', (p) => {
    if (p.response?.opcode !== 1) return;
    let msg;
    try {
      msg = JSON.parse(p.response.payloadData);
    } catch {
      return;
    }
    if (msg?.type === 'stt.transcript.final') {
      events.swFinals++;
      events.swList.push({ at: Date.now(), sw: msg.text });
    } else if (msg?.type === 'translation.final') {
      events.enFinals++;
      events.enList.push({ at: Date.now(), en: msg.en });
    } else if (msg?.type === 'stt.transcript.partial') events.partials++;
  });
  page.on('Network.requestWillBeSent', (p) => {
    if (p.request?.method === 'POST' && new URL(p.request.url).pathname === '/tts') {
      tts.push({ at: Date.now(), requestId: p.requestId });
    }
  });
  page.on('Network.responseReceived', (p) => {
    const rec = tts.find((x) => x.requestId === p.requestId);
    if (rec) {
      rec.status = p.response.status;
      rec.mimeType = p.response.mimeType;
      rec.contentLength = Number(p.response.headers?.['content-length'] ?? p.response.headers?.['Content-Length'] ?? 0);
    }
  });
  page.on('Network.loadingFinished', (p) => {
    const rec = tts.find((x) => x.requestId === p.requestId);
    if (rec) rec.bytes = p.encodedDataLength;
  });
  page.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') errors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
  });
  page.on('Runtime.exceptionThrown', (p) => {
    errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
  });
  page.on('Log.entryAdded', (p) => {
    if (p.entry.level === 'error') errors.push(`${p.entry.source}: ${p.entry.text} ${p.entry.url || ''}`);
  });
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Network.enable');
  await page.send('Log.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
  return { page, wire, events, tts, errors, targetId };
}

async function evaluate(page, expression) {
  const r = await page.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

/** Real trusted click (mouse events): the toggle click must be a user gesture. */
async function click(page, id) {
  const box = await evaluate(page, `(() => {
    const el = document.getElementById(${JSON.stringify(id)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!box) throw new Error(`no #${id}`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      buttons: type === 'mousePressed' ? 1 : 0,
      clickCount: 1,
    });
  }
}

async function waitFor(page, expression, ms, label) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await evaluate(page, expression)) return true;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(150);
  }
}

const READY = `!!window.__voice && !!document.getElementById('mic')?.onclick && !!document.getElementById('voice')?.onclick`;
const voice = (page) => evaluate(page, 'JSON.parse(JSON.stringify(window.__voice))');
const statusText = (page) => evaluate(page, `document.getElementById('status').textContent`);
const enCount = (page) => evaluate(page, `document.querySelectorAll('#captions .line .en').length`);
const wireBetween = (wire, a, b) => wire.filter((f) => f.t >= a && f.t <= b).length;

/** Play/ended pairs from the module's event log, in order. */
function playPairs(v) {
  const pairs = [];
  let open = null;
  for (const e of v.events) {
    if (e.ev === 'play') open = { text: e.text, playAt: e.at };
    else if (e.ev === 'ended' && open) {
      pairs.push({ ...open, endedAt: e.at, duration: e.duration });
      open = null;
    }
  }
  return { pairs, open };
}

// --- run -------------------------------------------------------------------------
const scratchBase = process.env.TTS_SCRATCH || tmpdir();
const scratch = mkdtempSync(join(scratchBase, 'swahili-tts-'));
const wav = join(scratch, 'fake-mic.wav');
const pcmBytes = fakeWav(wav);
console.log(`relay:   ${HTTP}`);
console.log(`chrome:  ${CHROME}`);
console.log(`fake mic:${wav} (${pcmBytes} PCM bytes = ${(pcmBytes / 32000).toFixed(2)}s, loops)`);
console.log(`scratch: ${scratch}\n`);

await nodeTtsProof();
console.log('');

let chrome = null;
let page = null;
let errors = [];
try {
  chrome = await launchChrome({ wav, profile: join(scratch, 'profile') });
  let wire, events, tts;
  ({ page, wire, events, tts, errors } = await newPage(chrome.browser, chrome.port));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell');

  // --- default Muted: a full sentence lands with zero /tts ----------------------
  let v = await voice(page);
  check(
    'default: toggle is Muted (aria-pressed false), voice out disabled, nothing fetched',
    v.enabled === false && v.fetched === 0 && (await evaluate(page, `document.getElementById('voice').textContent.trim() === 'Muted' && document.getElementById('voice').getAttribute('aria-pressed') === 'false'`)),
    JSON.stringify({ enabled: v.enabled, fetched: v.fetched }),
  );
  await click(page, 'mic');
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 45_000, 'first English (muted)');
  v = await voice(page);
  check(
    'default Muted: a finalized English sentence lands with ZERO /tts fetches and nothing played',
    v.fetched === 0 && v.played === 0 && tts.length === 0 && (await enCount(page)) > 0,
    `fetched ${v.fetched}, played ${v.played}, wire /tts ${tts.length}`,
  );

  // --- Speak ON: real playback, echo gate, wire freeze --------------------------
  const speakAt = Date.now();
  await click(page, 'voice');
  check('toggle: Speak ON (aria-pressed true)', await evaluate(page, `document.getElementById('voice').textContent.trim() === 'Speak' && document.getElementById('voice').getAttribute('aria-pressed') === 'true'`));
  await waitFor(page, `window.__voice.playing === true`, 30_000, 'first TTS playback');
  const playStatus = await statusText(page);
  const wireAtPlay = wire.length;
  const droppedAtPlay = (await voice(page)).droppedForSpeaking;
  check('speak: status reads "speaking — mic paused" during playback', /speaking — mic paused/.test(playStatus), `"${playStatus}"`);
  const indicator = await evaluate(page, `(() => { const el = document.getElementById('voicestate'); return { hidden: el.hidden, text: el.textContent }; })()`);
  check('speak: the speaking indicator is visible with a queue length', indicator.hidden === false && /speaking · queue \d+/.test(indicator.text), JSON.stringify(indicator));
  await waitFor(page, `window.__voice.ended >= 1`, 30_000, 'first item ended');
  v = await voice(page);
  const first = playPairs(v).pairs[0];
  const ttsRec = tts.find((x) => x.status === 200);
  check(
    'speak: POST /tts answered 200 audio/mpeg with > 1 KB of audio',
    !!ttsRec && ttsRec.mimeType === 'audio/mpeg' && (ttsRec.bytes ?? ttsRec.contentLength) > 1024,
    JSON.stringify(ttsRec),
  );
  check(
    'speak: a real audio element played and ended (play + ended events, duration > 0)',
    !!first && first.duration > 0 && v.played >= 1 && v.ended >= 1,
    JSON.stringify(first),
  );
  // The gate: zero mic frames on the wire while the item played (50 ms boundary slack).
  const during = wireBetween(wire, first.playAt + 50, first.endedAt - 50);
  check(
    'echo gate: mic wire frames FROZEN during playback (0 frames between play and ended)',
    during === 0 && v.droppedForSpeaking > droppedAtPlay,
    `${during} frames in [${first.playAt + 50}, ${first.endedAt - 50}], dropped-for-speaking ${droppedAtPlay} -> ${v.droppedForSpeaking}`,
  );
  check(
    'echo gate: mic tracks stayed live during playback (capture not stopped)',
    await evaluate(page, `!!window.__micStats && window.__micStats.trackReadyState !== 'ended' && document.getElementById('mic').textContent.trim() === 'Stop mic'`),
  );
  // Resume proof needs a REAL gate-open gap: with the fake mic looping, the next
  // sentence can start playing immediately after the first item ends (+300 ms tail),
  // and frames then legitimately STAY frozen and the status STAYS on "speaking".
  // A single fixed 1 s sample therefore flaked (found in #12, identical app code
  // FAIL/PASS across runs). Poll until a gate-open interval shows frames flowing
  // again AND the status caught up (the status line re-renders on a 1 s tick).
  await sleep(TAIL_MS + 100); // past the first item's tail before looking for a gap
  let gapAt = 0;
  let gapWire = 0;
  let gapFrames = 0;
  let gapStatus = '';
  const gapDeadline = Date.now() + 20_000;
  while (Date.now() < gapDeadline) {
    const speakingNow = await evaluate(page, 'window.__voice.speaking');
    if (!speakingNow) {
      if (!gapAt) { gapAt = Date.now(); gapWire = wire.length; }
      gapStatus = await statusText(page);
      gapFrames = wireBetween(wire, gapAt, Date.now());
      if (gapFrames > 0 && !/speaking — mic paused/.test(gapStatus)) break;
    } else {
      gapAt = 0; // the gate shut again (next item): need a fresh gap
    }
    await sleep(200);
  }
  check(
    'echo gate: mic wire frames RISE again once the gate opens after playback + the 300 ms tail',
    gapAt > 0 && gapFrames > 0 && wire.length > wireAtPlay,
    gapAt > 0
      ? `${gapWire} frames at the gap -> +${gapFrames} frames inside it; status "${gapStatus}"`
      : 'no gate-open gap within 20 s of the first item ending',
  );
  check(
    'echo gate: status leaves "speaking — mic paused" after the tail',
    gapAt > 0 && gapFrames > 0 && !/speaking — mic paused/.test(gapStatus),
    `"${gapStatus}"`,
  );

  // --- let several sentences accumulate: sequential, in order, no overlap -------
  const observeUntil = Date.now() + 25_000;
  while (Date.now() < observeUntil) {
    v = await voice(page);
    if (v.ended >= 3) break; // enough pairs to prove ordering
    await sleep(500);
  }
  // Toggle OFF while an item is playing: no new fetches, the current item finishes,
  // captions continue. Wait for a playing item so the finish check is meaningful.
  await waitFor(page, `window.__voice.playing === true`, 30_000, 'an item playing at mute time');
  v = await voice(page);
  const playingAtMute = v.playing;
  const queueAtMute = v.queue;
  const inFlightAtMute = Math.max(0, v.fetched - v.played - v.errors); // fetching, not yet playing
  const enAtMute = await enCount(page);
  const muteAt = Date.now();
  await click(page, 'voice');
  await waitFor(page, `window.__voice.enabled === false && window.__voice.playing === false && window.__voice.queue === 0`, 30_000, 'mute drained');
  v = await voice(page);
  const newFetches = tts.filter((x) => x.at > muteAt).length;
  check(
    'mute: toggle OFF -> no further /tts fetches, queue emptied, current item finished',
    newFetches === 0 && v.queue === 0 && v.playing === false,
    `${newFetches} fetches after the toggle, queue ${queueAtMute} -> ${v.queue}, ended ${v.ended}`,
  );
  const endedAfterMute = playPairs(v).pairs.some((p) => p.endedAt >= muteAt);
  check(
    'mute: the item playing at the toggle was allowed to finish (ended after the toggle)',
    !playingAtMute || endedAfterMute,
    `playing at toggle: ${playingAtMute}, an ended event at/after the toggle: ${endedAfterMute}`,
  );
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > ${enAtMute}`, 30_000, 'captions continue after mute');
  check('mute: captions keep landing after the toggle (mic session untouched)', (await enCount(page)) > enAtMute, `${enAtMute} -> ${await enCount(page)}`);

  // --- sequential ordering + no echo loop over everything played ----------------
  v = await voice(page);
  const { pairs, open } = playPairs(v);
  const fetchTexts = v.events.filter((e) => e.ev === 'fetch').map((e) => e.text);
  let overlap = 0;
  for (let i = 1; i < pairs.length; i++) if (pairs[i].playAt < pairs[i - 1].endedAt) overlap++;
  if (open && pairs.length && open.playAt < pairs[pairs.length - 1].endedAt) overlap++;
  check(
    'sequential: items played one after another, NEVER two playing at once',
    pairs.length >= 2 && overlap === 0 && pairs.every((p) => p.duration > 0),
    `${pairs.length} completed pairs, ${overlap} overlaps, durations ${pairs.map((p) => p.duration?.toFixed(2)).join('/')}`,
  );
  const playedTexts = pairs.map((p) => p.text);
  check(
    'sequential: played in arrival order (the fetch order of the queue)',
    JSON.stringify(playedTexts) === JSON.stringify(fetchTexts.slice(0, playedTexts.length)),
    JSON.stringify({ playedTexts, fetchTexts }),
  );
  // No echo loop: every played item came from a finalized English sentence, no extras;
  // and zero mic audio reached the wire during ANY playback window, so the TTS voice
  // physically could not be transcribed. Swahili finals keep the fake-mic cadence.
  // Accounting: en finals received while Speak was ON are all enqueued; at the mute
  // click, queued-but-unfetched items and an in-flight fetch are dropped, the rest play.
  const enWhileOn = events.enList.filter((e) => e.at >= speakAt && e.at <= muteAt);
  const expectedPlayed = enWhileOn.length - queueAtMute - inFlightAtMute;
  let gatedFrames = 0;
  for (const p of pairs) gatedFrames += wireBetween(wire, p.playAt + 50, p.endedAt - 50);
  const enTexts = new Set(events.enList.map((e) => e.en));
  check(
    'no echo loop: played items == finalized English received while Speak was ON (minus the mute-boundary drops), no extras',
    v.played >= expectedPlayed - 1 && v.played <= expectedPlayed && v.played <= events.enFinals && pairs.every((p) => enTexts.has(p.text)) && v.errors === 0,
    `played ${v.played}, en finals while ON ${enWhileOn.length}, queue at mute ${queueAtMute}, in flight ${inFlightAtMute}, expected ${expectedPlayed}, total en ${events.enFinals}, errors ${v.errors}`,
  );
  check(
    'no echo loop: ZERO mic frames on the wire during any playback window (TTS audio cannot reach STT)',
    gatedFrames === 0,
    `${gatedFrames} frames across ${pairs.length} playback windows`,
  );
  const swWhileOn = events.swList.filter((e) => e.at >= speakAt);
  const onSeconds = (Date.now() - speakAt) / 1000;
  const loopSeconds = pcmBytes / 32000;
  check(
    'no echo loop: Swahili finals keep the fake-mic cadence while Speak is ON (no acceleration from playback)',
    swWhileOn.length >= 1 && swWhileOn.length <= Math.ceil(onSeconds / loopSeconds) + 2,
    `${swWhileOn.length} sw finals over ~${onSeconds.toFixed(0)}s of Speak (clip loop ${loopSeconds.toFixed(1)}s), ${events.partials} partials total`,
  );
  console.log(`      events: sw ${events.swFinals}, en ${events.enFinals}, partials ${events.partials} · voice: fetched ${v.fetched}, played ${v.played}, ended ${v.ended}, dropped-for-speaking ${v.droppedForSpeaking}`);

  // --- Stop: session end cuts voice, nothing plays afterwards -------------------
  await click(page, 'voice'); // Speak ON again so Stop has something to cut
  await waitFor(page, `window.__voice.enabled === true`, 5_000, 'speak on again');
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'idle'`, 15_000, 'idle after Stop');
  await sleep(1500);
  v = await voice(page);
  check(
    'stop: session end drops the queue and cuts playback (nothing plays after Stop)',
    v.queue === 0 && v.playing === false && v.speaking === false,
    JSON.stringify({ queue: v.queue, playing: v.playing, speaking: v.speaking }),
  );
  const consoleErrors = errors.filter((e) => !/favicon|net::ERR_FAILED.*favicon/i.test(e));
  check('no page console errors or unhandled exceptions (main run)', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));
  page.close();

  // --- RED runs on a fresh page: forced /tts failures + back-to-back sentences ---
  ({ page, wire, events, tts, errors } = await newPage(chrome.browser, chrome.port));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell (red runs)');
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening' || document.querySelectorAll('#captions .line .en').length > 0`, 30_000, 'mic listening (red runs)');

  // RED 1: /tts forced to 429 via CDP Fetch interception (a real rate-limit answer).
  // One handler, switchable mode: '429' fulfills, 'fail' rejects the fetch, null continues.
  let intercept = null;
  let intercepted = 0;
  page.on('Fetch.requestPaused', async (p) => {
    if (new URL(p.request.url).pathname !== '/tts') {
      await page.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
      return;
    }
    intercepted++;
    if (intercept === '429') {
      await page
        .send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 429,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: 'rate limit exceeded' })).toString('base64'),
        })
        .catch(() => {});
    } else if (intercept === 'fail') {
      await page.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Failed' }).catch(() => {});
    } else {
      await page.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
    }
  });
  intercept = '429';
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/tts*', requestStage: 'Request' }] });
  await click(page, 'voice'); // Speak ON
  await waitFor(page, `window.__voice.errors >= 1`, 45_000, 'forced 429 surfaced');
  const errStatus = await statusText(page);
  const errPhase = await evaluate(page, `document.getElementById('status').dataset.phase`);
  const errIsRed = await evaluate(page, `document.getElementById('status').classList.contains('err')`);
  const chunksAtErr = await evaluate(page, `window.__micStats.chunks`);
  check(
    'RED /tts 429: showError shown (red, mentions tts/429) but the session is NOT in the error phase',
    intercepted >= 1 && errIsRed && /tts|429/i.test(errStatus) && errPhase !== 'error',
    `intercepted ${intercepted}, phase "${errPhase}", status "${errStatus}"`,
  );
  const enAtErr = await enCount(page);
  await waitFor(page, `window.__micStats.chunks > ${chunksAtErr + 10}`, 15_000, 'mic keeps streaming after 429');
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > ${enAtErr}`, 45_000, 'captions continue after 429');
  check(
    'RED /tts 429: mic frames keep flowing and captions keep landing (no session stop, no loop)',
    (await evaluate(page, `window.__micStats.chunks`)) > chunksAtErr && (await enCount(page)) > enAtErr && (await voice(page)).played === 0,
    `chunks ${chunksAtErr} -> ${await evaluate(page, `window.__micStats.chunks`)}, en ${enAtErr} -> ${await enCount(page)}`,
  );
  await page.send('Fetch.disable');
  intercept = null;
  // Recovery: the next finalized sentence plays once the interception is gone.
  await waitFor(page, `window.__voice.played >= 1`, 45_000, 'recovery playback after 429');
  check('RED /tts 429 recovery: the next sentence plays once /tts works again', (await voice(page)).played >= 1);

  // RED 2: network failure on /tts (fetch rejects) — same guarantees.
  const errsBefore = (await voice(page)).errors;
  intercept = 'fail';
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/tts*', requestStage: 'Request' }] });
  await waitFor(page, `window.__voice.errors > ${errsBefore}`, 45_000, 'forced network failure surfaced');
  const netErrStatus = await statusText(page);
  check(
    'RED /tts network failure: showError shown, session not in the error phase',
    /voice|fetch|failed/i.test(netErrStatus) && (await evaluate(page, `document.getElementById('status').dataset.phase`)) !== 'error',
    `"${netErrStatus}"`,
  );
  await page.send('Fetch.disable');
  intercept = null;

  // RED 3: two sentences finalized back-to-back -> played in order, not overlapped.
  // They are dispatched in ONE task, so they sit adjacent in the queue; any later real
  // mic final queues behind them and cannot finish before both synthetics have ended.
  const playedBefore = (await voice(page)).played;
  await evaluate(page, `(() => {
    const sock = window.__probe.socks[window.__probe.socks.length - 1];
    for (const [sw, en] of [['Sentensi ya kwanza.', 'Back to back one.'], ['Sentensi ya pili.', 'Back to back two.']]) {
      sock.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'translation.final', sw, en }) }));
    }
    return true;
  })()`);
  await waitFor(page, `window.__voice.played >= ${playedBefore + 2} && window.__voice.ended >= ${playedBefore + 2}`, 60_000, 'both back-to-back items played');
  v = await voice(page);
  const bb = playPairs(v).pairs.slice(-2);
  check(
    'RED back-to-back: two finals in one task -> both fetched and played, in order, never overlapping',
    bb.length === 2 &&
      bb[0].text === 'Back to back one.' &&
      bb[1].text === 'Back to back two.' &&
      bb[1].playAt >= bb[0].endedAt &&
      bb.every((p) => p.duration > 0),
    JSON.stringify(bb),
  );
  // The forced /tts failures log 'Failed to load resource' (429 / net::ERR_FAILED) —
  // expected network noise, not unhandled app errors. Everything else must be clean.
  const redErrors = errors.filter(
    (e) => !/favicon/i.test(e) && !/Failed to load resource|net::ERR_FAILED/i.test(e),
  );
  check('RED runs: no unhandled page console errors (the forced /tts failures are handled)', redErrors.length === 0, JSON.stringify(redErrors.slice(0, 5)));
} catch (err) {
  check('harness completed', false, String(err.stack || err));
} finally {
  try {
    page?.close();
    chrome?.browser.close();
  } catch {}
  try {
    chrome?.child.kill('SIGKILL');
  } catch {}
  await sleep(500);
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {}
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);