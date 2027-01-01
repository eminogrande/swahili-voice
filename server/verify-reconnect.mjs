// Proof harness for issue #10 (network recovery: error badge, one-tap Reconnect,
// app-level heartbeat, invisible 4401 re-mint, one-socket invariant).
// Safe to run twice: fresh Chrome profile, fresh minted tokens, scratch removed on exit.
//
//   node server/verify-reconnect.mjs                                          # live HTTPS relay
//   PUBLIC_URL=http://127.0.0.1:8899 node server/verify-reconnect.mjs         # local relay
//
// Takes ~4 min. Three things run in parallel because they only wait on wall clock:
// the 95 s idle session (node client, no audio) and the two local fixture red runs.
//
// Guards, each with a red run:
//   (a) RED network drop mid-session (Network.emulateNetworkConditions offline)
//       -> phase `error` within 5 s, badge Error, Reconnect visible, reason text present
//   (b) back online -> one tap -> exactly ONE new socket, phase live, English resumes
//   (c) idle session (mic running, nobody speaking) stays open > 90 s; ping/pong counts
//       increase. NOTE: a session with NO audio at all cannot survive — Soniox itself
//       answers `request_timeout` (408) after ~21 s and ends the session. That provider
//       limit is proven separately below, not worked around.
//   (d) RED rapid Stop -> Start x5 and Reconnect x5 -> never more than one OPEN socket;
//       a stale socket's events are ignored (generation guard) and cannot drop the
//       new session's wake lock (#9 parked F2)
//   (e) RED stale/used token -> the transparent re-mint shows NO listening/live flicker
//       (#6 parked F1)
//   (f) RED relay heartbeat: {type:'ping'} is NEVER forwarded upstream (frame count
//       unchanged) and gets exactly one {type:'pong'}; audio still is forwarded
//   (g) RED dead upstream (answers nothing, no pong) -> client closed 1011 with a
//       clear heartbeat reason; the relay pings the upstream on an interval
//
// Writes docs/screenshots/reconnect-error-phone.png (RECONNECT_SHOT to redirect).
//
// UNVERIFIED (human): real airplane mode on GrapheneOS Vanadium / iOS Safari.
//
// Needs: google-chrome-stable on PATH (override CHROME_BIN), the `ws` dependency, a relay.
// No new dependency. Scratch goes to RECONNECT_SCRATCH (default: a temp dir).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startFixtureRelay } from './fake-upstream.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HTTP = (process.env.PUBLIC_URL || 'https://swahili.178.105.82.203.sslip.io').replace(/\/$/, '');
const WS = HTTP.replace(/^http/, 'ws');
const ORIGIN = new URL(HTTP).origin;
const CHROME = process.env.CHROME_BIN || 'google-chrome-stable';
const SHOT = process.env.RECONNECT_SHOT || join(ROOT, 'docs/screenshots/reconnect-error-phone.png');
const FRAME_BYTES = 3200;
const PING_MS = 15_000; // mirrors app.js
const IDLE_MS = 95_000; // > 90 s, the brief's idle requirement
const PROVIDER_IDLE_LIMIT_MS = 45_000; // Soniox request_timeout lands at ~21 s; slack for jitter
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// --- offline: the shell ships the issue #10 pieces -----------------------------
const appSrc = readFileSync(join(ROOT, 'public/app.js'), 'utf8');
const relaySrc = readFileSync(join(ROOT, 'server/relay.mjs'), 'utf8');
const swSrc = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
const htmlSrc = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
const cssSrc = readFileSync(join(ROOT, 'public/style.css'), 'utf8');

check(
  'offline: app.js has an explicit error phase, a three-state badge and a Reconnect handler',
  /setPhase\('error'/.test(appSrc) &&
    /function updateBadge\(\)/.test(appSrc) &&
    /'Connecting'/.test(appSrc) &&
    /'Live'/.test(appSrc) &&
    /'Error'/.test(appSrc) &&
    /\$\('reconnect'\)\.onclick = reconnect/.test(appSrc),
);
check(
  'offline: app.js enters error on abnormal close, terminal auth error and the offline event',
  /enterError\(`error — socket closed/.test(appSrc) &&
    /info\.terminal[\s\S]{0,120}enterError/.test(appSrc) &&
    /addEventListener\('offline'/.test(appSrc),
);
check(
  'offline: app.js guards every callback with the session generation (stale socket cannot deliver)',
  /let generation = 0/.test(appSrc) &&
    (appSrc.match(/if \(gen !== generation\) return;/g) || []).length >= 2 &&
    /function detachSocket\(/.test(appSrc) &&
    /generation\+\+/.test(appSrc),
  `${(appSrc.match(/if \(gen !== generation\) return;/g) || []).length} generation guards`,
);
check(
  'offline: app.js heartbeat is 15 s / 2 missed pongs, and recovery is manual (no auto-retry timer)',
  /const PING_INTERVAL_MS = 15_000/.test(appSrc) &&
    /const MISSED_PONG_LIMIT = 2/.test(appSrc) &&
    /type: 'ping'/.test(appSrc) &&
    !/setTimeout\(\s*reconnect|setInterval\(\s*reconnect|retryDelay|backoff/.test(appSrc),
  'no reconnect timer/backoff in app.js',
);
check(
  'offline: app.js holds `connecting` until a real event or the stability window (#6 parked F1)',
  /const OPEN_STABLE_MS = 500/.test(appSrc) &&
    /function confirmSession\(\)/.test(appSrc) &&
    /stableTimer = setTimeout/.test(appSrc),
);
check(
  'offline: relay answers {type:"ping"} with {type:"pong"} BEFORE any upstream forwarding',
  relaySrc.indexOf("msg?.type === 'ping'") > 0 &&
    relaySrc.indexOf("msg?.type === 'ping'") < relaySrc.indexOf('if (!CONTROL_TYPES.has(msg?.type)) return;') &&
    /send\(\{ type: 'pong' \}\)/.test(relaySrc) &&
    !/CONTROL_TYPES = new Set\(\[[^\]]*'ping'/.test(relaySrc),
);
check(
  'offline: relay pings the upstream on an interval and closes a dead one (no pong)',
  /const UPSTREAM_PING_MS = 20_000/.test(relaySrc) &&
    /upstream\.ping\(\)/.test(relaySrc) &&
    /upstream\.on\('pong'/.test(relaySrc) &&
    /awaitingPong/.test(relaySrc) &&
    /upstream heartbeat timeout/.test(relaySrc),
);
// Issue #12: the cache name is read from sw.js, never pinned to a literal here.
const SW_CACHE = swSrc.match(/const CACHE = '([^']+)'/)?.[1];
check(
  'offline: sw.js carries a versioned cache name (read from sw.js) and still precaches the changed shell files',
  /^swahili-live-shell-v\d+$/.test(SW_CACHE ?? '') &&
    ["'/app.js'", "'/index.html'", "'/style.css'", "'/socket.js'", "'/wakelock.js'"].every((f) => swSrc.includes(f)),
  SW_CACHE,
);
check(
  'offline: index.html ships the badge and a Reconnect button, both hidden at idle',
  /id="badge"[^>]*hidden/.test(htmlSrc) && /id="reconnect"[^>]*hidden/.test(htmlSrc),
);
check(
  'offline: style.css styles the error badge red and the three badge states',
  /\.badge\[data-state="error"\]\s*\{\s*color:\s*var\(--fail\)/.test(cssSrc) &&
    /\.badge\[data-state="connecting"\]/.test(cssSrc) &&
    /\.badge\[data-state="live"\]/.test(cssSrc) &&
    /\.status\[data-phase="error"\]/.test(cssSrc),
);

// --- fake microphone -----------------------------------------------------------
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

// --- tiny CDP client (same shape as verify-socket.mjs) --------------------------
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

// Test-only probe (not app code): keeps every socket so OPEN counts and stale-event
// delivery can be measured from outside, counts mints, and records every #status
// change with a MutationObserver (same recorder as verify-captions.mjs).
const PROBE = `
window.__probe = { ws: 0, mints: 0, socks: [], closes: [], openCounts: [], maxOpen: 0, transient: false };
(() => {
  const OrigWS = window.WebSocket;
  const openNow = () => window.__probe.socks.filter((s) => s.readyState === 1).length;
  window.WebSocket = class extends OrigWS {
    constructor(...a) {
      super(...a);
      window.__probe.ws++;
      window.__probe.socks.push(this);
      this.addEventListener('open', () => {
        const n = openNow();
        // transient = the relay completes the handshake before closing 4401 (#6 parked
        // F1), so a re-mint briefly has the doomed socket and its replacement both OPEN.
        window.__probe.openCounts.push({ n, transient: window.__probe.transient === true });
        if (n > window.__probe.maxOpen) window.__probe.maxOpen = n;
      });
      this.addEventListener('close', (e) => window.__probe.closes.push({ code: e.code, reason: e.reason }));
    }
  };
  setInterval(() => {
    const n = openNow();
    if (n > window.__probe.maxOpen) window.__probe.maxOpen = n;
  }, 25);
  const realFetch = window.fetch.bind(window);
  window.__realFetch = realFetch;
  window.fetch = (url, opts) => {
    if (String(url).includes('/mint')) window.__probe.mints++;
    return realFetch(url, opts);
  };
  window.__probeFetch = window.fetch; // red runs restore THIS, so mint counting survives
})();
window.__phases = [];
(() => {
  const start = () => {
    const el = document.getElementById('status');
    const note = () => {
      const last = window.__phases[window.__phases.length - 1];
      if (last && last.phase === el.dataset.phase && last.text === el.textContent) return;
      window.__phases.push({ t: Math.round(performance.now()), phase: el.dataset.phase, text: el.textContent });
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

/** Real trusted click (mouse events), so getUserMedia/wakeLock see a user gesture. */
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

const READY = `!!window.__probe && !!document.getElementById('mic') && !!document.getElementById('mic').onclick && Array.isArray(window.__phases)`;
const phase = (page) => evaluate(page, `document.getElementById('status').dataset.phase`);
const statusText = (page) => evaluate(page, `document.getElementById('status').textContent`);
const enCount = (page) => evaluate(page, `document.querySelectorAll('#captions .line .en').length`);
/** Truly idle: phase idle AND no socket left OPEN (Stop shows `stopping…` while closing). */
const waitIdle = (page, label) =>
  waitFor(page, `document.getElementById('status').dataset.phase === 'idle' && __probe.socks.filter((s) => s.readyState === 1).length === 0`, 15_000, label);

/** Opens that were NOT inside the documented transient re-mint window must be alone. */
const steadyOpens = (openCounts) => openCounts.filter((o) => !o.transient);
const snap = (page) =>
  evaluate(page, `JSON.parse(JSON.stringify({ ws: __probe.ws, mints: __probe.mints, maxOpen: __probe.maxOpen, openCounts: __probe.openCounts, closes: __probe.closes.length, allClosed: __probe.socks.every((s) => s.readyState === 3) }))`);
const ui = (page) =>
  evaluate(page, `JSON.parse(JSON.stringify({
    phase: document.getElementById('status').dataset.phase,
    text: document.getElementById('status').textContent,
    err: document.getElementById('status').classList.contains('err'),
    badge: document.getElementById('badge').textContent,
    badgeState: document.getElementById('badge').dataset.state,
    badgeHidden: document.getElementById('badge').hidden,
    reconnectHidden: document.getElementById('reconnect').hidden,
    reconnectVisible: !!document.getElementById('reconnect').offsetParent,
    open: __probe.socks.filter((s) => s.readyState === 1).length,
    net: window.__net,
    hb: window.__heartbeat,
    wlHeld: window.__wakeLock ? window.__wakeLock.held : null,
  }))`);
const phases = (page) => evaluate(page, `JSON.parse(JSON.stringify(window.__phases))`);
const setOffline = (page, offline) =>
  page.send('Network.emulateNetworkConditions', {
    offline,
    latency: 0,
    downloadThroughput: offline ? 0 : -1,
    uploadThroughput: offline ? 0 : -1,
  });

// --- node-side relay clients (idle proof + fixture red runs) --------------------
async function mint(base = HTTP, origin = ORIGIN) {
  const res = await fetch(`${base}/mint`, { method: 'POST', headers: { Origin: origin } });
  if (!res.ok) throw new Error(`mint HTTP ${res.status}`);
  return (await res.json()).token;
}

/**
 * (c2) Provider limit, proven not worked around: a session with NO audio at all is
 * ended by Soniox itself (`stt.error` request_timeout / 408) after ~21 s. Our heartbeat
 * keeps the CLIENT hop alive (one pong per ping) but cannot keep the provider session.
 */
async function noAudioLimitProof() {
  let sock = null;
  let timer = null;
  try {
    const token = await mint();
    sock = new WebSocket(`${WS}/stt?token=${encodeURIComponent(token)}`);
    let pings = 0;
    let pongs = 0;
    const events = [];
    const startedAt = Date.now();
    sock.on('message', (raw) => {
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m?.type === 'pong') pongs++;
      else events.push({ t: Date.now() - startedAt, type: m?.type, code: m?.provider_metadata?.error_code, msg: m?.message });
    });
    const closed = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no close within the provider limit window')), PROVIDER_IDLE_LIMIT_MS);
      sock.on('open', () => {
        sock.send(JSON.stringify({ type: 'ping' }));
        pings++;
        timer = setInterval(() => {
          if (sock.readyState === WebSocket.OPEN) {
            sock.send(JSON.stringify({ type: 'ping' }));
            pings++;
          }
        }, PING_MS);
      });
      sock.on('close', (code, reason) => {
        clearTimeout(t);
        res({ code, reason: reason.toString(), at: Date.now() - startedAt });
      });
      sock.on('error', (e) => {
        clearTimeout(t);
        rej(e);
      });
    });
    console.log(`      no-audio session: ${JSON.stringify(closed)} · pings ${pings} / pongs ${pongs} · events ${JSON.stringify(events)}`);
    check(
      '(c2) PROVEN PROVIDER LIMIT: with no audio Soniox ends the session itself (stt.error request_timeout 408), relay closes 1000',
      closed.code === 1000 &&
        events.some((e) => e.type === 'stt.error' && e.code === 408) &&
        closed.at < PROVIDER_IDLE_LIMIT_MS,
      `closed after ${(closed.at / 1000).toFixed(1)}s, ${JSON.stringify(events.filter((e) => e.type === 'stt.error'))}`,
    );
    check(
      '(c2) our heartbeat still answered every ping while the provider session lived (one pong per ping)',
      pings >= 1 && pongs === pings,
      `${pings} pings / ${pongs} pongs`,
    );
  } catch (err) {
    check('(c2) no-audio provider-limit run completed', false, String(err.message || err));
  } finally {
    if (timer) clearInterval(timer);
    try {
      sock?.terminate();
    } catch {}
  }
}

/**
 * (f) RED: the relay must answer {type:'ping'} itself and NEVER forward it upstream.
 * Local fixture relay + a counting fake upstream. Audio must still be forwarded.
 * Also proves the relay sends WebSocket protocol pings upstream on its interval.
 */
async function pingForwardProof(scratchBase) {
  let fx = null;
  let sock = null;
  try {
    fx = await startFixtureRelay('count', { scratchBase });
    const token = await mint(fx.url, fx.origin);
    sock = new WebSocket(`ws://127.0.0.1:${fx.port}/stt?token=${encodeURIComponent(token)}`);
    let pongs = 0;
    sock.on('message', (raw) => {
      try {
        if (JSON.parse(raw.toString())?.type === 'pong') pongs++;
      } catch {}
    });
    await new Promise((res, rej) => {
      sock.on('open', res);
      sock.on('error', rej);
    });
    await sleep(500); // upstream open + pending flush
    // Two audio frames: forwarding must still work.
    sock.send(Buffer.alloc(FRAME_BYTES));
    sock.send(Buffer.alloc(FRAME_BYTES));
    await sleep(400);
    const before = JSON.parse(JSON.stringify(fx.counts));
    for (let i = 0; i < 3; i++) {
      sock.send(JSON.stringify({ type: 'ping' }));
      await sleep(250);
    }
    await sleep(500);
    const after = JSON.parse(JSON.stringify(fx.counts));
    console.log(`      upstream before pings: ${JSON.stringify(before)}`);
    console.log(`      upstream after  pings: ${JSON.stringify(after)} · pongs to client ${pongs}`);
    check(
      '(f) RED relay answers exactly one pong per ping (3 pings -> 3 pongs)',
      pongs === 3,
      `${pongs} pongs`,
    );
    check(
      '(f) RED {type:"ping"} is NEVER forwarded upstream (text frame count unchanged, no ping type)',
      after.text === before.text && !after.types.ping && after.binary === before.binary,
      `text ${before.text} -> ${after.text}, types ${JSON.stringify(after.types)}`,
    );
    check(
      '(f) audio IS still forwarded upstream (2 binary frames arrived)',
      after.binary === 2,
      `binary ${before.binary} -> ${after.binary}`,
    );
    // The relay pings the upstream every 20 s: wait one interval plus slack.
    const deadline = Date.now() + 26_000;
    while (fx.counts.pings < 1 && Date.now() < deadline) await sleep(500);
    check(
      '(g) relay sends WebSocket protocol pings to the upstream on an interval (NAT keepalive)',
      fx.counts.pings >= 1,
      `${fx.counts.pings} upstream pings, ${fx.counts.pongs} pongs seen by the fake upstream`,
    );
    sock.close(1000, 'ping proof done');
  } catch (err) {
    check('(f) ping-forward red run completed', false, String(err.message || err));
  } finally {
    try {
      sock?.terminate();
    } catch {}
    try {
      await fx?.stop();
    } catch {}
  }
}

/**
 * (g) RED: an upstream that completes the handshake but never answers a ping is dead.
 * The relay must close the client with a clear reason instead of hanging on TCP.
 */
async function deadUpstreamProof(scratchBase) {
  let fx = null;
  let sock = null;
  try {
    fx = await startFixtureRelay('nopong', { scratchBase });
    const token = await mint(fx.url, fx.origin);
    sock = new WebSocket(`ws://127.0.0.1:${fx.port}/stt?token=${encodeURIComponent(token)}`);
    const events = [];
    sock.on('message', (raw) => {
      try {
        events.push(JSON.parse(raw.toString()));
      } catch {}
    });
    const closed = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no close within 60 s — the dead upstream was not noticed')), 60_000);
      sock.on('close', (code, reason) => {
        clearTimeout(t);
        res({ code, reason: reason.toString() });
      });
      sock.on('error', (e) => {
        clearTimeout(t);
        rej(e);
      });
    });
    console.log(`      dead upstream: close ${JSON.stringify(closed)} · events ${JSON.stringify(events)}`);
    check(
      '(g) RED dead upstream (no pong) -> client closed 1011 with a clear heartbeat reason',
      closed.code === 1011 && /heartbeat/i.test(closed.reason),
      JSON.stringify(closed),
    );
    check(
      '(g) RED dead upstream -> the client is told why before the close (relay.error)',
      events.some((e) => e?.type === 'relay.error' && /heartbeat/i.test(e.error || '')),
      JSON.stringify(events),
    );
  } catch (err) {
    check('(g) dead-upstream red run completed', false, String(err.message || err));
  } finally {
    try {
      sock?.terminate();
    } catch {}
    try {
      await fx?.stop();
    } catch {}
  }
}

// --- run -------------------------------------------------------------------------
const scratchBase = process.env.RECONNECT_SCRATCH || tmpdir();
const scratch = mkdtempSync(join(scratchBase, 'swahili-reconnect-'));
const wav = join(scratch, 'fake-mic.wav');
fakeWav(wav);
console.log(`relay:   ${HTTP}`);
console.log(`chrome:  ${CHROME}`);
console.log(`scratch: ${scratch}\n`);

// Wall-clock proofs run alongside the browser work (independent relays/clients).
const background = Promise.allSettled([
  noAudioLimitProof(),
  pingForwardProof(scratch),
  deadUpstreamProof(scratch),
]);

let chrome = null;
let page = null;
let errors = [];
try {
  chrome = await launchChrome({ wav, profile: join(scratch, 'profile') });
  ({ page, errors } = await newPage(chrome.browser, chrome.port));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell');

  const idleUi = await ui(page);
  check(
    'idle page: badge hidden, Reconnect hidden, no socket',
    idleUi.phase === 'idle' && idleUi.badgeHidden && idleUi.reconnectHidden && idleUi.open === 0,
    JSON.stringify({ phase: idleUi.phase, badgeHidden: idleUi.badgeHidden, reconnectHidden: idleUi.reconnectHidden }),
  );

  // --- mic session: Connecting -> Live ---------------------------------------
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('badge').textContent === 'Connecting'`, 10_000, 'Connecting badge');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening'`, 20_000, 'listening');
  const liveUi = await ui(page);
  check(
    'mic session: badge shows Live while listening, Reconnect stays hidden, exactly one OPEN socket',
    liveUi.badge === 'Live' && liveUi.badgeState === 'live' && liveUi.reconnectHidden && liveUi.open === 1,
    JSON.stringify({ badge: liveUi.badge, open: liveUi.open, reconnectHidden: liveUi.reconnectHidden }),
  );
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 45_000, 'mic English');
  const enBefore = await enCount(page);

  // --- (a) RED network drop mid-session --------------------------------------
  const dropAt = Date.now();
  await setOffline(page, true);
  await waitFor(page, `document.getElementById('status').dataset.phase === 'error'`, 5_000, 'error phase after the drop');
  const dropMs = Date.now() - dropAt;
  const errUi = await ui(page);
  console.log(`      drop -> error in ${dropMs} ms: ${JSON.stringify(errUi)}`);
  check(
    '(a) RED network drop mid-session -> phase `error` within 5 s',
    errUi.phase === 'error' && dropMs <= 5000,
    `${dropMs} ms`,
  );
  check(
    '(a) RED drop -> badge Error (red), Reconnect button visible, status carries the reason',
    errUi.badge === 'Error' &&
      errUi.badgeState === 'error' &&
      errUi.err &&
      !errUi.reconnectHidden &&
      errUi.reconnectVisible &&
      /offline|closed|lost/i.test(errUi.text),
    JSON.stringify({ badge: errUi.badge, reconnectVisible: errUi.reconnectVisible, text: errUi.text }),
  );
  check(
    '(a) RED drop -> the dead socket is closed and detached, the mic is released, no lock held',
    errUi.open === 0 &&
      (await evaluate(page, `document.getElementById('mic').textContent.trim() === 'Start mic' && !document.getElementById('mic').disabled`)) &&
      errUi.wlHeld === false,
    JSON.stringify({ open: errUi.open, wlHeld: errUi.wlHeld }),
  );
  const errBadgeColor = await evaluate(page, `(() => {
    const d = document.createElement('span');
    d.style.color = 'var(--fail)';
    document.body.appendChild(d);
    const want = getComputedStyle(d).color;
    d.remove();
    return { badge: getComputedStyle(document.getElementById('badge')).color, fail: want, dot: getComputedStyle(document.getElementById('status'), '::before').backgroundColor };
  })()`);
  console.log(`      badge colour ${JSON.stringify(errBadgeColor)}`);
  check(
    '(a) the Error badge and the status dot are rendered in the red (--fail) colour',
    errBadgeColor.badge === errBadgeColor.fail && errBadgeColor.dot === errBadgeColor.fail,
    JSON.stringify(errBadgeColor),
  );
  try {
    const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    mkdirSync(dirname(SHOT), { recursive: true });
    writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));
    console.log(`      screenshot: ${SHOT}`);
  } catch (err) {
    console.log(`      screenshot skipped: ${err.message}`);
  }

  // --- (b) back online -> ONE tap -> one new socket, live, English resumes ----
  await setOffline(page, false);
  await sleep(500);
  const beforeReconnect = await snap(page);
  await click(page, 'reconnect');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening' || document.getElementById('status').dataset.phase === 'live'`, 25_000, 'live again after Reconnect');
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > ${enBefore}`, 45_000, 'English resumes after Reconnect');
  const afterReconnect = await snap(page);
  const recUi = await ui(page);
  console.log(`      reconnect: ${JSON.stringify(recUi)}`);
  check(
    '(b) one tap Reconnect -> exactly ONE new socket, badge Live, Reconnect hidden again, wake lock re-acquired',
    afterReconnect.ws - beforeReconnect.ws === 1 &&
      recUi.open === 1 &&
      recUi.badge === 'Live' &&
      recUi.reconnectHidden &&
      recUi.net.reconnects === 1 &&
      recUi.wlHeld === true,
    `ws +${afterReconnect.ws - beforeReconnect.ws}, open ${recUi.open}, badge ${recUi.badge}, reconnects ${recUi.net.reconnects}, wlHeld ${recUi.wlHeld}`,
  );
  check(
    '(b) English resumes after the reconnect (new caption lines)',
    (await enCount(page)) > enBefore,
    `${enBefore} -> ${await enCount(page)} lines`,
  );
  check(
    '(b) no duplicate OPEN socket at any point so far (every open saw exactly 1)',
    afterReconnect.maxOpen === 1 && steadyOpens(afterReconnect.openCounts).every((o) => o.n === 1),
    `maxOpen ${afterReconnect.maxOpen}, openCounts ${JSON.stringify(afterReconnect.openCounts)}`,
  );

  // --- (c) idle session > 90 s on the heartbeat -------------------------------
  // The fake mic keeps streaming 16 kHz frames (the mic is on, nobody is speaking),
  // so this is a real session that is idle for the USER. It must not close.
  const idleStart = Date.now();
  const hbStart = await evaluate(page, `JSON.parse(JSON.stringify(window.__heartbeat))`);
  const closesStart = (await snap(page)).closes;
  await sleep(IDLE_MS);
  const idleSecs = (Date.now() - idleStart) / 1000;
  const hbEnd = await evaluate(page, `JSON.parse(JSON.stringify(window.__heartbeat))`);
  const hbUi = await ui(page);
  const closesEnd = (await snap(page)).closes;
  console.log(`      idle ${idleSecs.toFixed(1)}s: ${JSON.stringify(hbStart)} -> ${JSON.stringify(hbEnd)} · phase ${hbUi.phase} · closes +${closesEnd - closesStart}`);
  check(
    `(c) idle session (mic on, nobody speaking) stays open > 90 s — no close, still Live`,
    idleSecs > 90 && closesEnd === closesStart && hbUi.open === 1 && hbUi.badge === 'Live' && hbUi.phase !== 'error',
    `${idleSecs.toFixed(1)}s, open ${hbUi.open}, badge ${hbUi.badge}, closes +${closesEnd - closesStart}`,
  );
  check(
    '(c) idle heartbeat: ping/pong counts increased, one pong per ping, nothing declared dead',
    hbEnd.pings >= hbStart.pings + 6 &&
      hbEnd.pongs === hbEnd.pings &&
      hbEnd.dead === false &&
      hbEnd.missed <= 1,
    `${hbStart.pings}->${hbEnd.pings} pings, ${hbStart.pongs}->${hbEnd.pongs} pongs`,
  );

  // --- (d) RED rapid Stop -> Start x5 ----------------------------------------
  const rapidBase = await snap(page);
  const genBase = (await ui(page)).net.generation;
  for (let i = 0; i < 5; i++) {
    // Stop and Start in ONE task: the old socket is still closing when the new one starts.
    await evaluate(page, `document.getElementById('mic').click(); document.getElementById('mic').click();`);
    await waitFor(page, `document.getElementById('mic').textContent.trim() === 'Stop mic' && document.getElementById('status').dataset.phase !== 'connecting'`, 25_000, `rapid round ${i + 1} listening`);
    await sleep(300);
  }
  const rapidAfter = await snap(page);
  const rapidUi = await ui(page);
  console.log(`      rapid x5: ${JSON.stringify(rapidUi)}`);
  check(
    '(d) RED rapid Stop -> Start x5 -> never more than one OPEN socket',
    rapidAfter.maxOpen === 1 && steadyOpens(rapidAfter.openCounts).every((o) => o.n === 1) && rapidUi.open === 1,
    `maxOpen ${rapidAfter.maxOpen}, openCounts ${JSON.stringify(rapidAfter.openCounts.slice(rapidBase.openCounts.length))}`,
  );
  check(
    '(d) RED rapid Stop -> Start x5 -> the session survives (Live, wake lock held, no error phase)',
    rapidUi.badge === 'Live' && rapidUi.phase !== 'error' && rapidUi.wlHeld === true && rapidUi.net.generation >= genBase + 5,
    `badge ${rapidUi.badge}, wlHeld ${rapidUi.wlHeld}, generation ${genBase} -> ${rapidUi.net.generation}`,
  );

  // --- (d) RED stale socket events must be ignored ----------------------------
  const staleProof = await evaluate(page, `(() => {
    const socks = window.__probe.socks;
    const stale = socks[socks.length - 2]; // the socket the last Stop closed
    const before = { lines: document.querySelectorAll('#captions .line').length, text: document.getElementById('status').textContent, gen: window.__net.generation };
    stale.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'translation.final', sw: 'STALE', en: 'STALE LINE MUST NOT APPEAR' }) }));
    stale.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'stt.transcript.partial', text: 'STALE PARTIAL' }) }));
    const after = { lines: document.querySelectorAll('#captions .line').length, text: document.getElementById('status').textContent, gen: window.__net.generation };
    return { before, after, staleState: stale.readyState, body: document.getElementById('captions').textContent };
  })()`);
  console.log(`      stale delivery: ${JSON.stringify(staleProof).slice(0, 300)}`);
  check(
    '(d) RED events from the closed previous socket are ignored (generation guard): no caption, no status change',
    staleProof.before.lines === staleProof.after.lines &&
      staleProof.before.text === staleProof.after.text &&
      !/STALE/.test(staleProof.body),
    `lines ${staleProof.before.lines} -> ${staleProof.after.lines}, stale readyState ${staleProof.staleState}`,
  );
  const staleClose = await evaluate(page, `(async () => {
    const before = { phase: document.getElementById('status').dataset.phase, held: window.__wakeLock.held };
    const stale = window.__probe.socks[window.__probe.socks.length - 2];
    stale.dispatchEvent(new CloseEvent('close', { code: 1006, reason: 'stale abnormal close' }));
    await new Promise((r) => setTimeout(r, 400));
    return { before, after: { phase: document.getElementById('status').dataset.phase, held: window.__wakeLock.held } };
  })()`);
  check(
    '(d) RED a stale abnormal close cannot end the new session or drop its wake lock (#9 parked F2)',
    staleClose.before.phase === staleClose.after.phase && staleClose.after.held === true && staleClose.after.phase !== 'error',
    JSON.stringify(staleClose),
  );

  // --- (d) RED Reconnect x5 ---------------------------------------------------
  const recBase = await snap(page);
  for (let i = 0; i < 5; i++) {
    await setOffline(page, true);
    await waitFor(page, `document.getElementById('status').dataset.phase === 'error'`, 6_000, `reconnect round ${i + 1} error`);
    await setOffline(page, false);
    await sleep(300);
    // Five taps in one task: only the first may start a session.
    await evaluate(page, `(() => { const b = document.getElementById('reconnect'); for (let i = 0; i < 5; i++) b.click(); })()`);
    await waitFor(page, `document.getElementById('mic').textContent.trim() === 'Stop mic' && document.getElementById('status').dataset.phase !== 'connecting'`, 25_000, `reconnect round ${i + 1} live`);
    await sleep(300);
  }
  const recAfter = await snap(page);
  const rec5Ui = await ui(page);
  console.log(`      reconnect x5 (25 taps): ${JSON.stringify(rec5Ui)}`);
  check(
    '(d) RED Reconnect x5 rounds (25 taps) -> exactly 5 new sockets, never two OPEN at once',
    recAfter.ws - recBase.ws === 5 && recAfter.maxOpen === 1 && rec5Ui.open === 1,
    `ws +${recAfter.ws - recBase.ws}, maxOpen ${recAfter.maxOpen}, open ${rec5Ui.open}`,
  );
  check(
    '(d) RED repeated taps are refused: 5 reconnects started, session Live, wake lock held',
    rec5Ui.net.reconnects === 6 && rec5Ui.badge === 'Live' && rec5Ui.wlHeld === true,
    `reconnects ${rec5Ui.net.reconnects}, badge ${rec5Ui.badge}, wlHeld ${rec5Ui.wlHeld}`,
  );

  // --- (e) RED stale token: the re-mint must be invisible ---------------------
  await click(page, 'mic'); // Stop the running session
  await waitIdle(page, 'idle before the stale-token run');
  await evaluate(page, `
    window.__wsUrl = (token) => (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/stt?token=' + encodeURIComponent(token);
    window.__mintStale = async () => {
      const stale = await (await window.__realFetch('/mint', { method: 'POST' })).json();
      await new Promise((res, rej) => {
        const s = new WebSocket(window.__wsUrl(stale.token));
        s.onopen = () => s.close(1000, 'consume');
        s.onclose = res;
        s.onerror = () => rej(new Error('could not consume the stale token'));
      });
      return stale;
    };
    'ready'`);
  const staleToken = await evaluate(page, `window.__mintStale().then((s) => s.token)`);
  const staleBase = await snap(page);
  await evaluate(page, `window.__probe.transient = true; 'transient window open'`);
  await evaluate(page, `(() => {
    window.__phases.length = 0;
    window.__staleMints = 0;
    const stale = ${JSON.stringify(staleToken)};
    window.fetch = (url, opts) => {
      if (String(url).includes('/mint')) {
        window.__staleMints++;
        if (window.__staleMints === 1) {
          return Promise.resolve(new Response(JSON.stringify({ token: stale, expires_at: Date.now() + 60000 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
      }
      return window.__realFetch(url, opts);
    };
  })()`);
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening' || document.getElementById('status').dataset.phase === 'live'`, 30_000, 'live after the transparent re-mint');
  await sleep(600);
  await evaluate(page, `window.fetch = window.__probeFetch; window.__probe.transient = false; 'restored'`);
  const stalePhases = await phases(page);
  const staleMints = await evaluate(page, `window.__staleMints`);
  const staleAfter = await snap(page);
  console.log(`      stale-token phases: ${stalePhases.map((p) => `${p.phase}@"${p.text}"`).join(' -> ')}`);
  const remintIdx = stalePhases.findIndex((p) => /reconnecting/.test(p.text));
  const beforeRemint = remintIdx > 0 ? stalePhases.slice(0, remintIdx) : [];
  check(
    '(e) RED stale/used token -> socket.js re-mints exactly once through the real page (2 mints, 2 sockets)',
    staleMints === 2 && staleAfter.ws - staleBase.ws === 2,
    `mints ${staleMints}, ws +${staleAfter.ws - staleBase.ws}`,
  );
  check(
    '(e) RED no listening/live flicker before the re-mint resolves (#6 parked F1)',
    remintIdx > 0 && !beforeRemint.some((p) => ['listening', 'translating', 'live'].includes(p.phase)),
    `re-mint at index ${remintIdx}, phases before it: ${JSON.stringify(beforeRemint.map((p) => p.phase))}`,
  );
  check(
    '(e) the re-mint ends Live with exactly one OPEN socket; the only 2-open moment was the documented transient re-mint window',
    (await ui(page)).open === 1 &&
      (await ui(page)).badge === 'Live' &&
      staleAfter.openCounts.filter((o) => o.n > 1).every((o) => o.transient),
    `open ${(await ui(page)).open}, badge ${(await ui(page)).badge}, new opens ${JSON.stringify(staleAfter.openCounts.slice(staleBase.openCounts.length))}, overlaps ${JSON.stringify(staleAfter.openCounts.filter((o) => o.n > 1))}`,
  );

  // --- (a2) terminal auth error also lands in the error phase -----------------
  await click(page, 'mic'); // Stop
  await waitIdle(page, 'idle before the double-4401 run');
  await evaluate(page, `(() => {
    window.__dblMints = 0;
    const stale = ${JSON.stringify(staleToken)};
    window.fetch = (url, opts) => {
      if (String(url).includes('/mint')) {
        window.__dblMints++;
        return Promise.resolve(new Response(JSON.stringify({ token: stale, expires_at: Date.now() + 60000 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return window.__realFetch(url, opts);
    };
  })()`);
  await evaluate(page, `window.__probe.transient = true; 'transient window open'`);
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'error'`, 30_000, 'error after two 4401s');
  await evaluate(page, `window.fetch = window.__probeFetch; window.__probe.transient = false; 'restored'`);
  const authUi = await ui(page);
  console.log(`      double-4401: ${JSON.stringify(authUi)}`);
  check(
    '(a) RED terminal auth error (two 4401s) -> error phase, badge Error, Reconnect visible, code in the text',
    authUi.phase === 'error' && authUi.badge === 'Error' && !authUi.reconnectHidden && /4401/.test(authUi.text) && authUi.open === 0,
    JSON.stringify({ phase: authUi.phase, text: authUi.text, open: authUi.open }),
  );
  const quietBase = await snap(page);
  await sleep(8_000);
  const quietAfter = await snap(page);
  check(
    'no automatic retry: no new socket or mint within 8 s of the error (manual tap only)',
    quietAfter.ws === quietBase.ws && quietAfter.mints === quietBase.mints,
    `ws ${quietBase.ws} -> ${quietAfter.ws}, mints ${quietBase.mints} -> ${quietAfter.mints}`,
  );
  // One tap recovers from the auth error too.
  await click(page, 'reconnect');
  await waitFor(page, `document.getElementById('mic').textContent.trim() === 'Stop mic' && document.getElementById('status').dataset.phase !== 'connecting'`, 25_000, 'live after auth-error Reconnect');
  const recovered = await ui(page);
  check(
    'one tap after a terminal auth error -> Live again with exactly one OPEN socket',
    recovered.badge === 'Live' && recovered.open === 1 && recovered.reconnectHidden,
    JSON.stringify({ badge: recovered.badge, open: recovered.open }),
  );
  await click(page, 'mic'); // Stop, leave the page clean
  await waitIdle(page, 'final idle');
  const finalSnap = await snap(page);
  check(
    'whole run: never two OPEN sockets outside the transient re-mint window; every socket closed again',
    finalSnap.maxOpen <= 2 &&
      steadyOpens(finalSnap.openCounts).every((o) => o.n === 1) &&
      finalSnap.openCounts.filter((o) => o.n > 1).every((o) => o.transient) &&
      finalSnap.allClosed &&
      (await ui(page)).open === 0,
    `maxOpen ${finalSnap.maxOpen}, ${finalSnap.openCounts.length} opens, ${finalSnap.closes} close events (one is the synthetic stale close), allClosed ${finalSnap.allClosed}, open now ${(await ui(page)).open}, overlaps ${JSON.stringify(finalSnap.openCounts.map((o, i) => ({ i, ...o })).filter((o) => o.n > 1))}`,
  );

  const consoleErrors = errors.filter((e) => !/favicon|net::ERR_INTERNET_DISCONNECTED|net::ERR_FAILED|net::ERR_NETWORK_CHANGED/i.test(e));
  check('no page console errors', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));
} catch (err) {
  check('harness completed', false, String(err.stack || err));
  if (page) {
    try {
      console.log(`      debug ui: ${JSON.stringify(await ui(page))}`);
      console.log(`      debug phases: ${JSON.stringify((await phases(page)).slice(-12))}`);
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
}

await background;
// Chrome is SIGKILLed above; give it a moment to let go of its profile, then retry the
// delete. Without this the 129 MB profile can survive (ENOTEMPTY) and fill the volume.
await sleep(1000);
try {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
} catch (err) {
  console.log(`      scratch cleanup failed: ${err.message} — remove ${scratch} by hand`);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
