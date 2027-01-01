// Proof harness for issue #5 (mic capture). Safe to run twice: fresh Chrome profile,
// fresh minted token, scratch removed on exit.
//
//   node server/verify-mic.mjs                                            # live HTTPS relay
//   PUBLIC_URL=http://127.0.0.1:8899 node server/verify-mic.mjs           # local relay
//
// Drives headless Chrome with a FAKE microphone (the bundled Swahili clip wrapped in a
// WAV header) over CDP, and measures the PCM frames on the wire, not just in the page:
//   Start mic -> ~10 frames/s, every frame exactly 3200 bytes, English captions arrive
//   Stop mic  -> tracks ended, chunk count frozen, socket closed 1000, no trailing frames
// Red runs: double Start refused, denied permission shows a clear error, Test clip still works.
// Issue #7: window.__latency proves liveness (first partial BEFORE the stream ends) for the
// mic and the clip; a local fixture relay with a stalled upstream proves the page shows a
// clear error (server/fake-upstream.mjs; no live service involved).
//
// Needs: google-chrome-stable on PATH (override CHROME_BIN), the `ws` dependency, a relay.
// No new dependency. Scratch goes to MIC_SCRATCH (default: a temp dir).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startFixtureRelay } from './fake-upstream.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FRAME_SAMPLES = 1600;
const HTTP = (process.env.PUBLIC_URL || process.env.MIC_URL || 'https://swahili.178.105.82.203.sslip.io').replace(/\/$/, '');
const ORIGIN = new URL(HTTP).origin;
const CHROME = process.env.CHROME_BIN || 'google-chrome-stable';
const LISTEN_SECONDS = Number(process.env.MIC_SECONDS || 6);
const FRAME_BYTES = 3200;
// Issue #7 targets: first partial after first frame, final -> English.
// firstPartialMs is ours + Soniox and stable: hard FAIL over target. enMs is the DeepSeek
// hop alone (0.6-1.75 s observed): WARN over target, FAIL only at 2x.
const FIRST_PARTIAL_TARGET_MS = 2500;
const EN_TARGET_MS = 1500;
const EN_HARD_MS = 2 * EN_TARGET_MS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

/** Target miss that is the provider's variance, not a regression: visible, not fatal. */
function warn(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'WARN'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// --- fake microphone ---------------------------------------------------------
// Canonical 44-byte RIFF/WAVE header on the bundled headerless PCM. Written here rather
// than with ffmpeg so the data chunk always starts at byte 44 (see public/test/NOTE.md).
function fakeWav(path) {
  const pcm = readFileSync(join(ROOT, 'public/test/sw16.pcm'));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); // fmt chunk size
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(16000, 24); // sample rate
  h.writeUInt32LE(32000, 28); // byte rate
  h.writeUInt16LE(2, 32); // block align
  h.writeUInt16LE(16, 34); // bits per sample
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

// --- tiny CDP client ---------------------------------------------------------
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

async function launchChrome({ wav, profile, fakeUi }) {
  const port = await freePort();
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${wav}`,
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ];
  if (fakeUi) args.splice(6, 0, '--use-fake-ui-for-media-stream');
  const child = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] });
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
  if (!version) throw new Error(`Chrome did not expose CDP on ${port}\n${stderr}`);
  return { child, port, browser: await Cdp.connect(version.webSocketDebuggerUrl) };
}

// Test-only probe: counts capture/socket construction so double-start and dangling
// sockets are visible from outside the app. Injected by the harness, not app code.
const PROBE = `
window.__probe = { gum: 0, ctx: 0, ws: 0, tracks: [], ctxs: [], socks: [], gumErrors: [], closes: [] };
(() => {
  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    const orig = md.getUserMedia.bind(md);
    md.getUserMedia = async (c) => {
      window.__probe.gum++;
      try {
        const s = await orig(c);
        window.__probe.tracks.push(...s.getTracks());
        return s;
      } catch (e) {
        window.__probe.gumErrors.push(e.name + ': ' + e.message);
        throw e;
      }
    };
  }
  const OrigCtx = window.AudioContext;
  if (OrigCtx) {
    window.AudioContext = class extends OrigCtx {
      constructor(...a) { super(...a); window.__probe.ctx++; window.__probe.ctxs.push(this); }
    };
  }
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...a) {
      super(...a);
      window.__probe.ws++;
      window.__probe.socks.push(this);
      this.addEventListener('close', (e) => window.__probe.closes.push({ code: e.code, reason: e.reason }));
    }
  };
})();
`;

async function newPage(browser, port) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const targets = await httpJson(port, '/json/list');
  const t = targets.find((x) => x.id === targetId);
  const page = await Cdp.connect(t.webSocketDebuggerUrl);
  const wire = []; // binary frames actually sent on /stt
  const logs = [];
  const errors = [];
  page.on('Network.webSocketFrameSent', (p) => {
    if (p.response?.opcode === 2) {
      wire.push({ t: p.timestamp, bytes: Buffer.from(p.response.payloadData, 'base64').length });
    }
  });
  page.on('Runtime.consoleAPICalled', (p) => {
    const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
    logs.push(`${p.type}: ${text}`);
    if (p.type === 'error') errors.push(text);
  });
  page.on('Runtime.exceptionThrown', (p) => {
    errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
  });
  page.on('Log.entryAdded', (p) => {
    if (p.entry.level === 'error') errors.push(`${p.entry.source}: ${p.entry.text}`);
  });
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Network.enable');
  await page.send('Log.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
  return { page, wire, logs, errors, targetId };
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

/** Real trusted click (mouse events), so getUserMedia/AudioContext see a user gesture. */
async function click(page, id) {
  const box = await evaluate(page, `(() => {
    const el = document.getElementById(${JSON.stringify(id)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: el.disabled };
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
  return box;
}

async function waitFor(page, expression, ms, label) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await evaluate(page, expression)) return true;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(200);
  }
}

const stats = (page) => evaluate(page, 'window.__micStats ? JSON.parse(JSON.stringify(window.__micStats)) : null');
const latency = (page) => evaluate(page, 'window.__latency ? JSON.parse(JSON.stringify(window.__latency)) : null');
const latencyLine = (page) => evaluate(page, 'document.getElementById("micstats").textContent');

/** Issue #7: liveness + latency from window.__latency, for the mic path or the clip. */
function latencyChecks(label, L, line) {
  const brief = L
       ? `first partial ${L.firstPartialMs} ms, sw final ${L.finalMs} ms, en +${L.enMs} ms, stream ${L.streamEndMs} ms, frames ${L.framesSent}, dropped ${L.droppedFrames}, live=${L.firstPartialBeforeStreamEnd}`
    : 'no window.__latency';
  console.log(`      __latency (${label}): ${brief}`);
  console.log(`      diagnostics (${label}): "${line}"`);
  check(
    `liveness (${label}): first partial arrives BEFORE the stream ends`,
    !!L && L.firstPartialBeforeStreamEnd === true && L.framesSent > 10,
    brief,
  );
  check(
    `latency (${label}): first partial <= ${FIRST_PARTIAL_TARGET_MS} ms, no dropped frames, relay.timing received`,
    !!L &&
      L.firstPartialMs != null && L.firstPartialMs <= FIRST_PARTIAL_TARGET_MS &&
      L.droppedFrames === 0 &&
      typeof L.relay?.rel?.first_partial_ms === 'number',
    brief,
  );
  warn(
    `latency (${label}): final -> English <= ${EN_TARGET_MS} ms target (FAIL above ${EN_HARD_MS} ms)`,
    !!L && L.enMs != null && L.enMs <= EN_TARGET_MS,
    L ? `${L.enMs} ms${L.enMs > EN_TARGET_MS ? ' (over target: LLM hop)' : ''}` : brief,
  );
  check(`latency (${label}): final -> English below ${EN_HARD_MS} ms (regression guard)`, !!L && L.enMs != null && L.enMs <= EN_HARD_MS, L ? `${L.enMs} ms` : brief);
  check(
    `diagnostics (${label}): latency readout on the diagnostics line`,
    /first token \d\.\d\ds \(live\)/.test(line),
    line,
  );
}
// The shell is only ready once app.js has wired the click handlers (module scripts are deferred).
const READY = `!!window.__probe && !!document.getElementById('mic') && !!document.getElementById('mic').onclick`;
const statusText = (page) => evaluate(page, `document.getElementById('status').textContent`);
const englishLines = (page) => evaluate(page, `Array.from(document.querySelectorAll('#captions .line .en')).map(e => e.textContent)`);
const probe = (page) =>
  evaluate(page, `(() => {
    const p = window.__probe;
    return {
      gum: p.gum, ctx: p.ctx, ws: p.ws, gumErrors: p.gumErrors,
      tracks: p.tracks.map(t => t.readyState),
      ctxStates: p.ctxs.map(c => c.state),
      sockStates: p.socks.map(s => s.readyState),
      sampleRates: p.ctxs.map(c => c.sampleRate),
    };
  })()`);

// --- offline: the worklet's resampling maths, at rates headless Chrome cannot give us ---
// Loads public/pcm-worklet.js with a stub AudioWorkletProcessor and feeds it synthetic
// quanta. Reference = continuous linear interpolation over the whole signal, computed
// independently of the block logic, so a break at a render-quantum boundary shows up.
function loadWorklet(rate) {
  const src = readFileSync(join(ROOT, 'public/pcm-worklet.js'), 'utf8');
  let Ctor = null;
  // eslint-disable-next-line no-new-func -- the worklet is a classic script, not a module
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', src)(
    rate,
    class {
      constructor() {
        this.port = { postMessage() {} };
      }
    },
    (_name, C) => {
      Ctor = C;
    },
  );
  return Ctor;
}

function runWorklet(rate, channels, seconds) {
  const Ctor = loadWorklet(rate);
  const proc = new Ctor();
  const frames = [];
  proc.port.postMessage = (buf) => frames.push(new Int16Array(buf));
  const total = Math.floor(rate * seconds);
  const signal = [];
  for (let c = 0; c < channels.length; c++) {
    const a = new Float32Array(total);
    for (let n = 0; n < total; n++) a[n] = channels[c](n / rate, n);
    signal.push(a);
  }
  let alive = true;
  let fed = 0;
  for (let off = 0; off + 128 <= total; off += 128) {
    alive = proc.process([signal.map((a) => a.subarray(off, off + 128))]) && alive;
    fed = off + 128;
  }
  const samples = new Int16Array(frames.flatMap((f) => Array.from(f)));
  return { frames, samples, alive, signal, fed };
}

function referenceResample(input, rate) {
  const ratio = rate / 16000;
  const out = [];
  for (let j = 0; j * ratio < input.length - 1; j++) {
    const p = j * ratio;
    const i = Math.floor(p);
    const v = input[i] + (input[i + 1] - input[i]) * (p - i);
    const clamped = v < -1 ? -1 : v > 1 ? 1 : v;
    out.push(Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff));
  }
  return out;
}

function offlineWorkletChecks() {
  const sine = (t) => 0.6 * Math.sin(2 * Math.PI * 440 * t);
  for (const rate of [16000, 44100, 48000, 96000]) {
    const { frames, samples, alive, signal, fed } = runWorklet(rate, [sine], 2);
    const ref = referenceResample(signal[0].subarray(0, fed), rate);
    const sizes = [...new Set(frames.map((f) => f.byteLength))];
    const secs = samples.length / 16000;
    // Every complete frame is emitted; the trailing partial frame is deliberately withheld.
    check(
      `offline worklet @${rate} Hz: only 3200-byte frames, ~10/s`,
      alive &&
        sizes.length === 1 &&
        sizes[0] === FRAME_BYTES &&
        frames.length === Math.floor(ref.length / FRAME_SAMPLES) &&
        Math.abs(frames.length / 2 - 10) <= 0.6,
      `${frames.length} frames / 2 s = ${(frames.length / 2).toFixed(2)}/s, sizes ${sizes.join('/')}, ${ref.length % FRAME_SAMPLES} samples withheld`,
    );
    const n = Math.min(ref.length, samples.length);
    let maxDiff = 0;
    let diffs = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(ref[i] - samples[i]);
      if (d) diffs++;
      if (d > maxDiff) maxDiff = d;
    }
    check(
      `offline worklet @${rate} Hz: matches continuous linear interpolation (no block-boundary break)`,
      maxDiff <= 1 && diffs <= n * 0.001 && samples.length % FRAME_SAMPLES === 0,
      `${n} samples compared, max diff ${maxDiff} LSB, ${diffs} differing`,
    );
    // 440 Hz must survive the rate change: count positive-going zero crossings.
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) if (samples[i - 1] <= 0 && samples[i] > 0) crossings++;
    const hz = crossings / secs;
    check(`offline worklet @${rate} Hz: 440 Hz tone preserved`, Math.abs(hz - 440) < 5, `${hz.toFixed(1)} Hz over ${secs.toFixed(2)}s`);
  }
  // mono downmix: L = +sine, R = -sine must cancel; identical channels must not halve.
  const anti = runWorklet(48000, [sine, (t) => -sine(t)], 1);
  const peak = anti.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  check('offline worklet: stereo downmix averages channels (L=-R cancels)', peak <= 1, `peak ${peak} LSB`);
  const same = runWorklet(48000, [sine, sine], 1);
  const mono = runWorklet(48000, [sine], 1);
  const samePeak = same.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const monoPeak = mono.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  check('offline worklet: identical stereo channels keep full level', Math.abs(samePeak - monoPeak) <= 1, `stereo ${samePeak} vs mono ${monoPeak} LSB`);
  // a disconnected input must stay alive and emit nothing
  const Ctor = loadWorklet(48000);
  const idle = new Ctor();
  let emitted = 0;
  idle.port.postMessage = () => emitted++;
  const keptAlive = idle.process([[]]) && idle.process([]) && idle.process([[]]);
  check('offline worklet: disconnected input stays alive, emits nothing', keptAlive === true && emitted === 0, `alive=${keptAlive} frames=${emitted}`);
}

// --- run ---------------------------------------------------------------------
const scratchBase = process.env.MIC_SCRATCH || tmpdir();
const scratch = mkdtempSync(join(scratchBase, 'swahili-mic-'));
const wav = join(scratch, 'fake-mic.wav');
const pcmBytes = fakeWav(wav);
console.log(`relay:   ${HTTP}`);
console.log(`chrome:  ${CHROME}`);
console.log(`fake mic:${wav} (${pcmBytes} PCM bytes = ${(pcmBytes / 32000).toFixed(2)}s, loops)`);
console.log(`scratch: ${scratch}\n`);

offlineWorkletChecks();
console.log('');

let chrome = null;
let page = null;
let wire = [];
let logs = [];
let errors = [];
try {
  chrome = await launchChrome({ wav, profile: join(scratch, 'profile'), fakeUi: true });
  ({ page, wire, logs, errors } = await newPage(chrome.browser, chrome.port));
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell');

  // The service worker must not interfere: run the mic test on a SW-controlled load.
  let controlled = false;
  try {
    await waitFor(page, '!!navigator.serviceWorker.controller', 10_000, 'service worker control');
    controlled = true;
    await page.send('Page.reload');
    await waitFor(page, READY, 20_000, 'reloaded shell');
  } catch {
    console.log('      (service worker did not control the page; continuing on a network load)');
  }
  check(
    'service worker controls the page and the shell still loads',
    controlled && (await evaluate(page, '!!navigator.serviceWorker.controller')),
    `controller=${await evaluate(page, '!!navigator.serviceWorker.controller')}`,
  );
  check('secure context + mediaDevices present', await evaluate(page, 'window.isSecureContext && !!navigator.mediaDevices'));

  // --- red run: double Start must be refused ---------------------------------
  await evaluate(page, `(() => { const b = document.getElementById('mic'); b.click(); b.click(); })()`);
  await sleep(1500);
  const afterDouble = await probe(page);
  check(
    'RED double Start refused (one getUserMedia, one AudioContext, one socket)',
    afterDouble.gum === 1 && afterDouble.ctx === 1 && afterDouble.ws === 1,
    JSON.stringify({ gum: afterDouble.gum, ctx: afterDouble.ctx, ws: afterDouble.ws }),
  );

  // --- Start: cadence + exact frame size, measured on the wire ---------------
  const t0 = Date.now();
  await waitFor(page, `document.getElementById('mic').textContent.trim() === 'Stop mic'`, 20_000, 'mic listening');
  const startStats = await stats(page);
  check('window.__micStats exposed', !!startStats, JSON.stringify(startStats));
  await sleep(LISTEN_SECONDS * 1000);
  const s = await stats(page);
  const elapsed = s ? (Date.now() - s.startedAt) / 1000 : (Date.now() - t0) / 1000;
  console.log(`      __micStats after ${elapsed.toFixed(1)}s of capture: ${JSON.stringify(s)}`);
  check(
    `page counters: ~10 chunks/s over ${LISTEN_SECONDS}s`,
    !!s && s.chunks / elapsed >= 9 && s.chunks / elapsed <= 11,
    s ? `${s.chunks} chunks in ${elapsed.toFixed(1)}s = ${(s.chunks / elapsed).toFixed(2)}/s` : 'no stats',
  );
  check('page counters: bytes == chunks * 3200', !!s && s.bytes === s.chunks * FRAME_BYTES, s ? `${s.bytes} B` : 'no stats');
  check('page counters: every chunk exactly 3200 B', !!s && s.lastChunkBytes === FRAME_BYTES && !s.badChunks, s ? `last=${s.lastChunkBytes} bad=${s.badChunks}` : 'no stats');

  // --- English captions through the real relay -------------------------------
  let en = [];
  try {
    await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 40_000, 'English caption');
    en = await englishLines(page);
  } catch (err) {
    console.log(`      ${err.message}; status="${await statusText(page)}"`);
  }
  check('live: English caption from the fake mic through the relay', en.length > 0, JSON.stringify(en));
  const swLines = await evaluate(page, `Array.from(document.querySelectorAll('#captions .line .sw')).map(e => e.textContent)`);
  console.log(`      sw: ${JSON.stringify(swLines)}`);
  latencyChecks('mic', await latency(page), await latencyLine(page));

  // --- Stop: no trailing chunks, tracks ended, clean close -------------------
  const beforeStop = await stats(page);
  const wireBeforeStop = wire.length;
  await click(page, 'mic');
  await sleep(2500);
  const afterStop = await stats(page);
  const p2 = await probe(page);
  const st = await statusText(page);
  console.log(`      status after Stop: "${st}"`);
  console.log(`      probe after Stop: ${JSON.stringify(p2)}`);
  check(
    'Stop: chunk count frozen (no trailing chunks)',
    !!beforeStop && !!afterStop && afterStop.chunks === beforeStop.chunks,
    `${beforeStop?.chunks} -> ${afterStop?.chunks}`,
  );
  check('Stop: wire frames frozen', wire.length === wireBeforeStop, `${wireBeforeStop} -> ${wire.length}`);
  check('Stop: all mic tracks ended', p2.tracks.length > 0 && p2.tracks.every((t) => t === 'ended'), JSON.stringify(p2.tracks));
  check('Stop: AudioContext closed', p2.ctxStates.every((c) => c === 'closed'), JSON.stringify(p2.ctxStates));
  check('Stop: no dangling socket', p2.sockStates.every((x) => x === 3), JSON.stringify(p2.sockStates));
  check('Stop: status shows clean close 1000', /socket closed \(1000/.test(st), st);
  check('Stop: button back to "Start mic"', (await evaluate(page, `document.getElementById('mic').textContent.trim()`)) === 'Start mic');
  const counterText = await evaluate(page, `document.getElementById('micstats').textContent`);
  check('diagnostics: on-page chunk/byte counter (readable on a phone)', /chunks/.test(counterText), counterText);

  const wireStats = summarizeWire(wire);
  console.log(`      wire: ${JSON.stringify(wireStats)}`);
  check('wire: every binary /stt frame is exactly 3200 B', wire.length > 0 && wireStats.sizes.join() === '3200', `${wire.length} frames, sizes ${wireStats.sizes.join('/')}`);
  check(
    'wire: ~10 frames/s',
    wireStats.rate >= 8 && wireStats.rate <= 12,
    `${wireStats.rate.toFixed(2)}/s over ${wireStats.span.toFixed(2)}s`,
  );

  // --- red run: permission denied (separate Chrome without the auto-accept flag) ---
  await runDeniedPermission({ wav, profile: join(scratch, 'profile-denied') });

  // --- restart after Stop: no stale state -----------------------------------
  const wireBeforeRestart = wire.length;
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('mic').textContent.trim() === 'Stop mic'`, 20_000, 'mic restart');
  await sleep(2000);
  const restarted = await stats(page);
  check(
    'restart after Stop: frames flow again on a fresh socket',
    !!restarted && restarted.chunks >= 12 && wire.length > wireBeforeRestart,
    `${restarted?.chunks} chunks, wire +${wire.length - wireBeforeRestart}`,
  );
  await click(page, 'mic');
  await sleep(2000);
  const p4 = await probe(page);
  check(
    'second Stop: all tracks ended, all contexts closed, no socket open',
    p4.tracks.every((t) => t === 'ended') && p4.ctxStates.every((c) => c === 'closed') && p4.sockStates.every((x) => x === 3),
    JSON.stringify(p4),
  );

  // --- regression: Test clip still works after a mic session -----------------
  await click(page, 'clear');
  await click(page, 'clip');
  let clipEn = [];
  try {
    await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 45_000, 'Test clip English');
    clipEn = await englishLines(page);
  } catch (err) {
    console.log(`      ${err.message}; status="${await statusText(page)}"`);
  }
  check('regression: Test clip still produces English after a mic session', clipEn.length > 0, JSON.stringify(clipEn));
  latencyChecks('clip', await latency(page), await latencyLine(page));

  // --- red run: stalled upstream (local fixture relay, page must show a clear error) ---
  await runStalledUpstream({ wav, profile: join(scratch, 'profile-stalled'), scratchBase });

  const consoleErrors = errors.filter((e) => !/favicon|net::ERR_FAILED.*favicon/i.test(e));
  check('no page console errors', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));
  const cadenceLogs = logs.filter((l) => /mic/i.test(l) && /chunks/i.test(l));
  console.log(`      cadence logs (last 3): ${JSON.stringify(cadenceLogs.slice(-3))}`);
  check('diagnostics: chunk/byte cadence logged', cadenceLogs.length > 0, `${cadenceLogs.length} log lines`);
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

function summarizeWire(frames) {
  const sizes = [...new Set(frames.map((f) => f.bytes))].sort((a, b) => a - b);
  const span = frames.length > 1 ? frames[frames.length - 1].t - frames[0].t : 0;
  const rate = span > 0 ? (frames.length - 1) / span : 0;
  return { count: frames.length, sizes, span, rate };
}

/**
 * RED run: microphone permission denied. Needs its own Chrome without
 * --use-fake-ui-for-media-stream (that flag auto-accepts and overrides content settings),
 * plus an explicit denied permission for the origin.
 */
async function runDeniedPermission({ wav, profile }) {
  let c = null;
  let p = null;
  try {
    c = await launchChrome({ wav, profile, fakeUi: false });
    ({ page: p } = await newPage(c.browser, c.port));
    await c.browser.send('Browser.setPermission', {
      permission: { name: 'microphone' },
      setting: 'denied',
      origin: ORIGIN,
    });
    await p.send('Page.navigate', { url: `${HTTP}/` });
    await waitFor(p, READY, 20_000, 'denied-run shell');
    await click(p, 'mic');
    await sleep(2000);
    const text = await statusText(p);
    const pr = await probe(p);
    const isErr = await evaluate(p, `document.getElementById('status').classList.contains('err')`);
    const label = await evaluate(p, `document.getElementById('mic').textContent.trim()`);
    const disabled = await evaluate(p, `document.getElementById('mic').disabled`);
    console.log(`      denied status: "${text}"`);
    console.log(`      getUserMedia errors: ${JSON.stringify(pr.gumErrors)}`);
    check(
      'RED denied permission -> clear error, no AudioContext/socket, button usable again',
      pr.gum === 1 &&
        pr.ctx === 0 &&
        pr.ws === 0 &&
        pr.tracks.length === 0 &&
        /blocked|denied|allow/i.test(text) &&
        isErr &&
        label === 'Start mic' &&
        !disabled,
      `gum=${pr.gum} ctx=${pr.ctx} ws=${pr.ws} err=${isErr} label="${label}"`,
    );
  } catch (err) {
    check('RED denied permission run completed', false, String(err.message || err));
  } finally {
    try {
      p?.close();
      c?.browser.close();
    } catch {}
    try {
      c?.child.kill('SIGKILL');
    } catch {}
  }
}

/**
 * RED run (issue #7): mid-stream upstream failure. The page is loaded from a LOCAL
 * fixture relay (server/fake-upstream.mjs) whose upstream accepts TCP and never
 * completes the upgrade. Expected: the relay's 10 s handshake timeout surfaces as
 * relay.error, the page shows a clear error status, and the socket closes 1011 with
 * the reason. No live service is involved.
 */
async function runStalledUpstream({ wav, profile, scratchBase }) {
  let fx = null;
  let c = null;
  let p = null;
  try {
    fx = await startFixtureRelay('stalled', { scratchBase });
    c = await launchChrome({ wav, profile, fakeUi: true });
    ({ page: p } = await newPage(c.browser, c.port));
    await p.send('Page.navigate', { url: `${fx.url}/` });
    await waitFor(p, READY, 20_000, 'stalled-run shell');
    await click(p, 'mic');
    await waitFor(p, `document.getElementById('mic').textContent.trim() === 'Stop mic'`, 20_000, 'mic listening on the fixture');
    // The upstream never opens; the relay gives up after its 10 s handshake timeout.
    const deadline = Date.now() + 14_000;
    let text = '';
    let isErr = false;
    while (Date.now() < deadline) {
      text = await statusText(p);
      isErr = await evaluate(p, `document.getElementById('status').classList.contains('err')`);
      if (/upstream/i.test(text)) break;
      await sleep(250);
    }
    await sleep(500); // let the close event land
    const closes = await evaluate(p, 'JSON.parse(JSON.stringify(__probe.closes))');
    const st = await stats(p);
    const lat = await latency(p);
    console.log(`      stalled status: "${text}" err=${isErr}`);
    console.log(`      stalled closes: ${JSON.stringify(closes)} · frames sent ${lat?.framesSent ?? st?.chunks}, dropped ${lat?.droppedFrames}`);
    check(
      'RED stalled upstream -> page shows a clear upstream error within the open timeout (+4 s)',
      isErr && /upstream/i.test(text),
      `"${text}"`,
    );
    check(
      'RED stalled upstream -> socket closed 1011 with the upstream reason, mic released, button usable',
      closes.some((x) => x.code === 1011 && /upstream/.test(x.reason)) &&
        (await evaluate(p, `document.getElementById('mic').textContent.trim() === 'Start mic' && !document.getElementById('mic').disabled`)),
      JSON.stringify(closes),
    );
  } catch (err) {
    check('RED stalled upstream run completed', false, String(err.stack || err));
  } finally {
    try {
      p?.close();
      c?.browser.close();
    } catch {}
    try {
      c?.child.kill('SIGKILL');
    } catch {}
    await sleep(300);
    try {
      await fx?.stop();
    } catch {}
  }
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);