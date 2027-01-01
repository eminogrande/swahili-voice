// Proof harness for issue #6 (socket module + auth resilience + iOS zero-gain sink).
// Safe to run twice: fresh Chrome profile, fresh minted tokens, scratch removed on exit.
//
//   node server/verify-socket.mjs                                            # live HTTPS relay
//   PUBLIC_URL=http://127.0.0.1:8899 node server/verify-socket.mjs           # local relay
//
// Drives headless Chrome with a FAKE microphone over CDP (same approach as verify-mic.mjs):
//   (a) Test clip and mic both reach 'open' with zero auth errors (no 4401 close codes)
//   (b) RED stale/used token -> exactly one re-mint -> 'open', English still arrives
//   (c) RED forced double-4401 -> terminal 'error', attempts == 2, no loop within 10 s
//   (d) Stop mic -> clean close 1000; clip session close -> 1000
//   (e) service worker v5 controls the page and /socket.js loads from cache OFFLINE
//   plus the iOS must-have: source -> worklet -> gain(0) -> destination, gain stays 0.
//
// Needs: google-chrome-stable on PATH (override CHROME_BIN), the `ws` dependency, a relay.
// No new dependency. Scratch goes to SOCKET_SCRATCH (default: a temp dir).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HTTP = (process.env.PUBLIC_URL || 'https://swahili.178.105.82.203.sslip.io').replace(/\/$/, '');
const CHROME = process.env.CHROME_BIN || 'google-chrome-stable';
const FRAME_BYTES = 3200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// --- offline: socket.js stays provider-agnostic, sw.js ships it ---------------
const socketSrc = readFileSync(join(ROOT, 'public/socket.js'), 'utf8');
check(
  'offline: socket.js has no DOM access (provider-agnostic module)',
  !/\bdocument\s*\.|\bwindow\s*\.|localStorage|sessionStorage/.test(socketSrc),
  'no document./window./storage references',
);
const swSrc = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
// Issue #12: the cache name is read from sw.js, never pinned to a literal here.
const SW_CACHE = swSrc.match(/const CACHE = '([^']+)'/)?.[1];
check(
  'offline: sw.js shell list includes /socket.js, versioned cache name read from sw.js',
  swSrc.includes("'/socket.js'") && /^swahili-live-shell-v\d+$/.test(SW_CACHE ?? ''),
  SW_CACHE,
);

// --- fake microphone ---------------------------------------------------------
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

// --- tiny CDP client (same shape as verify-mic.mjs) --------------------------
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
  if (!version) throw new Error(`Chrome did not expose CDP on ${port}\n${stderr}`);
  return { child, port, browser: await Cdp.connect(version.webSocketDebuggerUrl) };
}

// Test-only probe: counts sockets + their close codes, mint calls, gain nodes and
// AudioNode connections, so auth errors and the zero-gain sink are visible from outside.
const PROBE = `
window.__probe = { ws: 0, mints: 0, closes: [], gains: [], links: [], socks: [] };
(() => {
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...a) {
      super(...a);
      window.__probe.ws++;
      window.__probe.socks.push(this);
      this.addEventListener('close', (e) => window.__probe.closes.push({ code: e.code, reason: e.reason }));
    }
  };
  const realFetch = window.fetch.bind(window);
  window.__realFetch = realFetch;
  window.fetch = (url, opts) => {
    if (String(url).includes('/mint')) window.__probe.mints++;
    return realFetch(url, opts);
  };
  const OrigCtx = window.AudioContext;
  if (OrigCtx) {
    window.AudioContext = class extends OrigCtx {
      constructor(...a) {
        super(...a);
        const cg = this.createGain.bind(this);
        this.createGain = () => {
          const g = cg();
          window.__probe.gains.push(g);
          return g;
        };
      }
    };
  }
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    window.__probe.links.push({ from: this.constructor.name, to: dest.constructor.name });
    return origConnect.call(this, dest, ...rest);
  };
})();
`;

async function newPage(browser, port) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const targets = await httpJson(port, '/json/list');
  const t = targets.find((x) => x.id === targetId);
  const page = await Cdp.connect(t.webSocketDebuggerUrl);
  const errors = [];
  page.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') errors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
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
  return { page, errors, targetId };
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
    await sleep(200);
  }
}

const READY = `!!window.__probe && !!document.getElementById('mic') && !!document.getElementById('mic').onclick`;
const snapshot = (page) => evaluate(page, 'JSON.parse(JSON.stringify({ ws: __probe.ws, mints: __probe.mints, closes: __probe.closes }))');
const statusText = (page) => evaluate(page, `document.getElementById('status').textContent`);
const englishLines = (page) => evaluate(page, `Array.from(document.querySelectorAll('#captions .line .en')).map(e => e.textContent)`);

// Page-side red-run drivers. They import the real public/socket.js and fake ONLY the
// /mint response (a stale, already-used token). Everything else is the live relay.
const RED_RUNNERS = `
window.__wsUrl = (token) =>
  (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/stt?token=' + encodeURIComponent(token);
window.__mintStale = async () => {
  const stale = await (await window.__realFetch('/mint', { method: 'POST' })).json();
  await new Promise((res, rej) => {
    const s = new WebSocket(window.__wsUrl(stale.token)); // server marks it used at upgrade
    s.onopen = () => s.close(1000, 'consume');
    s.onclose = res;
    s.onerror = () => rej(new Error('could not consume the stale token'));
  });
  return stale;
};
window.__staleResponse = (stale) =>
  Promise.resolve(new Response(JSON.stringify(stale), { status: 200, headers: { 'Content-Type': 'application/json' } }));

// RED (b): first mint returns a used token; later mints are real.
window.__runStale = async () => {
  const { connect } = await import('/socket.js');
  const stale = await window.__mintStale();
  let mints = 0;
  window.fetch = (url, opts) => {
    if (String(url).includes('/mint')) {
      mints++;
      if (mints === 1) return window.__staleResponse(stale);
    }
    return window.__realFetch(url, opts);
  };
  const statuses = [];
  let english = null;
  let handle;
  try {
    handle = connect({
      onStatus: (s, i) => statuses.push(Object.assign({ state: s }, i)),
      onEvent: (m) => { if (m.type === 'translation.final' && !english) english = m.en; },
    });
    const deadline = Date.now() + 30000;
    while (!statuses.some((s) => s.state === 'open' && s.attempts === 2)) {
      if (Date.now() > deadline) throw new Error('no second open after the re-mint: ' + JSON.stringify(statuses));
      await new Promise((r) => setTimeout(r, 100));
    }
    const pcm = new Uint8Array(await (await window.__realFetch('/test/sw16.pcm')).arrayBuffer());
    for (let i = 0; i < pcm.length; i += ${FRAME_BYTES}) {
      handle.send(pcm.subarray(i, i + ${FRAME_BYTES}));
      await new Promise((r) => setTimeout(r, 100));
    }
    handle.send(JSON.stringify({ type: 'stt.audio.commit' }));
    const enDeadline = Date.now() + 45000;
    while (!english) {
      if (Date.now() > enDeadline) throw new Error('no English after the re-mint: ' + JSON.stringify(statuses));
      await new Promise((r) => setTimeout(r, 200));
    }
    handle.send(JSON.stringify({ type: 'stt.session.close' }));
    await new Promise((r) => setTimeout(r, 500));
    return { mints, attempts: handle.attempts, statuses, english };
  } finally {
    window.fetch = window.__realFetch;
  }
};

// RED (c): every mint returns the same used token -> two 4401 closes, then stop.
window.__runDouble = async () => {
  const { connect } = await import('/socket.js');
  const stale = await window.__mintStale();
  let mints = 0;
  window.fetch = (url, opts) => {
    if (String(url).includes('/mint')) {
      mints++;
      return window.__staleResponse(stale);
    }
    return window.__realFetch(url, opts);
  };
  const statuses = [];
  let terminal;
  const failed = new Promise((res) => { terminal = res; });
  const handle = connect({
    onStatus: (s, i) => {
      statuses.push(Object.assign({ state: s }, i));
      if (s === 'error' && i.terminal) terminal(i);
    },
    onEvent: () => {},
  });
  const info = await Promise.race([
    failed,
    new Promise((_, rej) => setTimeout(() => rej(new Error('no terminal error after two 4401s: ' + JSON.stringify(statuses))), 30000)),
  ]);
  window.fetch = window.__realFetch;
  return { mints, attempts: handle.attempts, statuses, error: info };
};
`;

// --- run ---------------------------------------------------------------------
const scratchBase = process.env.SOCKET_SCRATCH || tmpdir();
const scratch = mkdtempSync(join(scratchBase, 'swahili-socket-'));
const wav = join(scratch, 'fake-mic.wav');
fakeWav(wav);
console.log(`relay:   ${HTTP}`);
console.log(`chrome:  ${CHROME}`);
console.log(`scratch: ${scratch}\n`);

let chrome = null;
let page = null;
let errors = [];
try {
  chrome = await launchChrome({ wav, profile: join(scratch, 'profile') });
  ({ page, errors } = await newPage(chrome.browser, chrome.port));
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell');
  await waitFor(page, '!!navigator.serviceWorker.controller', 15_000, 'service worker control');
  await page.send('Page.reload');
  await waitFor(page, READY, 20_000, 'SW-controlled shell');

  // --- (e, part 1) the current SW cache controls the page and caches /socket.js
  const cacheInfo = await evaluate(page, `(async () => ({
    names: await caches.keys(),
    shell: (await (await caches.open(${JSON.stringify(SW_CACHE)})).keys()).map(r => new URL(r.url).pathname),
    controlled: !!navigator.serviceWorker.controller,
  }))()`);
  check(
    'SW (cache name read from sw.js) controls the page, older caches deleted, /socket.js precached',
    cacheInfo.controlled &&
      cacheInfo.names.includes(${JSON.stringify(SW_CACHE)}) &&
      !cacheInfo.names.some((n) => n !== ${JSON.stringify(SW_CACHE)}) &&
      cacheInfo.shell.includes('/socket.js'),
    JSON.stringify(cacheInfo.names),
  );

  // --- (a)+(d) Test clip: opens with zero auth errors, closes 1000 -----------
  const clipBase = await snapshot(page);
  await click(page, 'clip');
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 60_000, 'clip English');
  await waitFor(page, `__probe.closes.length > ${clipBase.closes.length}`, 30_000, 'clip socket close');
  const clipAfter = await snapshot(page);
  const clipCloses = clipAfter.closes.slice(clipBase.closes.length);
  const clipEn = await englishLines(page);
  console.log(`      clip: en=${JSON.stringify(clipEn)} closes=${JSON.stringify(clipCloses)}`);
  check(
    '(a) clip path: one socket, one mint, open with zero auth errors',
    clipAfter.ws - clipBase.ws === 1 &&
      clipAfter.mints - clipBase.mints === 1 &&
      clipCloses.every((c) => c.code !== 4401) &&
      clipEn.length > 0,
    `ws +${clipAfter.ws - clipBase.ws}, mints +${clipAfter.mints - clipBase.mints}, closes ${JSON.stringify(clipCloses)}`,
  );
  check('(d) clip session ends with clean close 1000', clipCloses.some((c) => c.code === 1000), JSON.stringify(clipCloses));

  // --- (a)+(d) mic path + iOS zero-gain sink ---------------------------------
  await click(page, 'clear'); // clip captions must not count as mic English
  const micBase = await snapshot(page);
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('mic').textContent.trim() === 'Stop mic'`, 20_000, 'mic listening');
  await sleep(4000);
  const micStats = await evaluate(page, 'window.__micStats ? JSON.parse(JSON.stringify(window.__micStats)) : null');
  const micElapsed = micStats ? (Date.now() - micStats.startedAt) / 1000 : 0;
  const micRate = micStats ? micStats.chunks / micElapsed : 0;
  check(
    'mic frames still flow with the zero-gain sink (~10 chunks/s, 3200 B)',
    !!micStats && micRate >= 8 && micRate <= 12 && micStats.bytes === micStats.chunks * FRAME_BYTES && !micStats.badChunks,
    micStats ? `${micStats.chunks} chunks in ${micElapsed.toFixed(1)}s = ${micRate.toFixed(2)}/s, bad=${micStats.badChunks}` : 'no stats',
  );
  const graph = await evaluate(page, `JSON.parse(JSON.stringify({
    links: __probe.links,
    gains: __probe.gains.map(g => g.gain.value),
  }))`);
  console.log(`      audio graph: ${JSON.stringify(graph)}`);
  check(
    'iOS must-have: source -> worklet -> gain -> destination chain exists',
    graph.links.some((l) => l.from === 'MediaStreamAudioSourceNode' && l.to === 'AudioWorkletNode') &&
      graph.links.some((l) => l.from === 'AudioWorkletNode' && l.to === 'GainNode') &&
      graph.links.some((l) => l.from === 'GainNode' && l.to === 'AudioDestinationNode'),
    JSON.stringify(graph.links),
  );
  check(
    'iOS must-have: sink gain is exactly 0 (no audible output)',
    graph.gains.length > 0 && graph.gains.every((g) => g === 0),
    `gain values ${JSON.stringify(graph.gains)}`,
  );
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 45_000, 'mic English');
  await click(page, 'mic'); // Stop
  await waitFor(page, `__probe.closes.length > ${micBase.closes.length}`, 15_000, 'mic socket close');
  const micAfter = await snapshot(page);
  const micCloses = micAfter.closes.slice(micBase.closes.length);
  const micStatus = await statusText(page);
  console.log(`      mic: closes=${JSON.stringify(micCloses)} status="${micStatus}"`);
  check(
    '(a) mic path: one socket, one mint, open with zero auth errors, English arrives',
    micAfter.ws - micBase.ws === 1 &&
      micAfter.mints - micBase.mints === 1 &&
      micCloses.every((c) => c.code !== 4401) &&
      (await englishLines(page)).length > 0,
    `ws +${micAfter.ws - micBase.ws}, mints +${micAfter.mints - micBase.mints}, closes ${JSON.stringify(micCloses)}`,
  );
  check(
    '(d) Stop mic -> clean close 1000',
    micCloses.some((c) => c.code === 1000) && /socket closed \(1000/.test(micStatus),
    micStatus,
  );

  // --- red runs against the real socket module --------------------------------
  await evaluate(page, RED_RUNNERS);

  // (b) stale token -> exactly one re-mint -> live
  await evaluate(page, `window.__staleResult = null; window.__runStale().then(
    (r) => { window.__staleResult = { ok: true, ...r }; },
    (e) => { window.__staleResult = { ok: false, error: String(e && e.message || e) }; },
  ), 'started'`);
  await waitFor(page, '!!window.__staleResult', 120_000, 'stale-token red run');
  const stale = await evaluate(page, 'window.__staleResult');
  console.log(`      stale run: ${JSON.stringify(stale)}`);
  check(
    '(b) RED stale token -> exactly one re-mint (2 mints, 2 attempts) -> open',
    !!stale?.ok && stale.mints === 2 && stale.attempts === 2 &&
      stale.statuses.filter((s) => s.state === 'connecting').length === 2 &&
      stale.statuses.some((s) => s.state === 'open' && s.attempts === 2) &&
      !stale.statuses.some((s) => s.state === 'error'),
    stale?.ok ? `mints=${stale.mints} attempts=${stale.attempts}` : stale?.error,
  );
  check('(b) RED stale token -> English still arrives after the re-mint', typeof stale?.english === 'string' && stale.english.length > 0, JSON.stringify(stale?.english));

  // (c) persistent 4401 -> terminal error, attempts == 2, no loop within 10 s
  await evaluate(page, `window.__doubleResult = null; window.__runDouble().then(
    (r) => { window.__doubleResult = { ok: true, ...r }; },
    (e) => { window.__doubleResult = { ok: false, error: String(e && e.message || e) }; },
  ), 'started'`);
  await waitFor(page, '!!window.__doubleResult', 60_000, 'double-4401 red run');
  const dbl = await evaluate(page, 'window.__doubleResult');
  console.log(`      double-4401 run: ${JSON.stringify(dbl)}`);
  check(
    '(c) RED double 4401 -> terminal error status with code 4401, attempts == 2',
    !!dbl?.ok && dbl.attempts === 2 && dbl.mints === 2 &&
      dbl.error?.code === 4401 && dbl.error?.terminal === true &&
      dbl.statuses.filter((s) => s.state === 'connecting').length === 2,
    dbl?.ok ? `attempts=${dbl.attempts} error=${JSON.stringify(dbl.error)}` : dbl?.error,
  );
  const quietBase = await snapshot(page);
  await sleep(10_000);
  const quietAfter = await snapshot(page);
  check(
    '(c) no retry storm: no new socket/mint within 10 s after the terminal error',
    quietAfter.ws === quietBase.ws && quietAfter.mints === quietBase.mints,
    `ws ${quietBase.ws} -> ${quietAfter.ws}, mints ${quietBase.mints} -> ${quietAfter.mints}`,
  );

  // --- (e, part 2) offline reload: the shell, incl. /socket.js, comes from cache
  await page.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await page.send('Page.reload');
  await waitFor(page, READY, 20_000, 'offline shell from the SW cache');
  const offlineProof = await evaluate(page, `(async () => ({
    controlled: !!navigator.serviceWorker.controller,
    connectType: await import('/socket.js').then((m) => typeof m.connect),
  }))()`);
  check(
    '(e) offline reload: the SW serves the shell and /socket.js from cache',
    offlineProof.controlled && offlineProof.connectType === 'function',
    JSON.stringify(offlineProof),
  );
  await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });

  const consoleErrors = errors.filter((e) => !/favicon|net::ERR_FAILED|net::ERR_INTERNET_DISCONNECTED/i.test(e));
  check('no page console errors', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));
} catch (err) {
  check('harness completed', false, String(err.stack || err));
  if (page) {
    try {
      console.log(`      debug status: "${await statusText(page)}"`);
      console.log(`      debug probe: ${JSON.stringify(await snapshot(page))}`);
      console.log(`      debug captions: ${JSON.stringify(await evaluate(page, `document.getElementById('captions').textContent`))}`);
      console.log(`      debug errors: ${JSON.stringify(errors.slice(0, 8))}`);
    } catch {}
  }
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
