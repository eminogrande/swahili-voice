// Proof harness for issue #9 (Screen Wake Lock: screen stays lit while listening).
// Safe to run twice: fresh Chrome profile, fresh minted tokens, scratch removed on exit.
//
//   node server/verify-wakelock.mjs                                           # live HTTPS relay
//   PUBLIC_URL=http://127.0.0.1:8899 node server/verify-wakelock.mjs          # local relay
//
// Drives headless Chrome over CDP (no fake mic needed: the mic path is covered by
// clicking Start on a page where getUserMedia is auto-granted) against the real page.
// Headless Chrome implements navigator.wakeLock (isSupported true) and a REAL
// visibilitychange round-trip is produced by activating another target (tab) and back.
//
// Checks:
//   offline: wakelock.js feature-detects, is in the SW shell list, cache bumped to v8
//   mic:   Start -> lock requested once, held (released === false) while listening
//          hide -> show while listening -> re-acquired EXACTLY once (counted)
//          Stop -> sentinel released (released === true), nothing held afterwards
//   RED:   hide -> Stop while hidden -> show: NO re-acquire (want flag cleared)
//   RED:   double Start -> still one request; double release -> one release event
//   clip:  Test clip -> held during the run, released when the clip finishes (idle)
//   unsupported engine: navigator.wakeLock stubbed away -> acquire() returns false,
//          nothing throws, a mic session still runs (chunks flow), no console errors
// Then the page is left in a clean idle state; console errors fail the run.
//
// Needs: google-chrome-stable on PATH (override CHROME_BIN), the `ws` dependency, a relay.
// No new dependency. Scratch goes to WAKELOCK_SCRATCH (default: a temp dir).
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// --- offline: the shell ships the issue #9 pieces -------------------------------
const wlSrc = readFileSync(join(ROOT, 'public/wakelock.js'), 'utf8');
const appSrc = readFileSync(join(ROOT, 'public/app.js'), 'utf8');
const swSrc = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
check(
  'offline: wakelock.js feature-detects navigator.wakeLock and exports acquire/release/isSupported',
  /navigator\.wakeLock/.test(wlSrc) && /export async function acquire\(\)/.test(wlSrc) && /export function release\(\)/.test(wlSrc) && /export const isSupported/.test(wlSrc),
);
check(
  'offline: wakelock.js has no dependency, no artificial keep-awake fallback (no video/audio/timeout loop)',
  !/^\s*import\s/m.test(wlSrc) && !/<video|createElement\('video'\)|play\(\)|setInterval/.test(wlSrc),
  'no imports, no video, no interval',
);
check(
  'offline: wakelock.js re-acquires on visibilitychange only while a session is active',
  /addEventListener\('visibilitychange'/.test(wlSrc) && /want && !sentinel && !pending/.test(wlSrc),
);
check(
  'offline: app.js acquires on session start and releases on session end / start failure',
  /wakeLock\.acquire\(\)/.test(appSrc) && (appSrc.match(/wakeLock\.release\(\)/g) || []).length >= 3,
  `${(appSrc.match(/wakeLock\.acquire\(\)/g) || []).length} acquire, ${(appSrc.match(/wakeLock\.release\(\)/g) || []).length} release sites`,
);
// Issue #12: the cache name is read from sw.js, never pinned to a literal here.
const SW_CACHE = swSrc.match(/const CACHE = '([^']+)'/)?.[1];
check(
  'offline: sw.js shell list includes /wakelock.js, versioned cache name read from sw.js',
  swSrc.includes("'/wakelock.js'") && /^swahili-live-shell-v\d+$/.test(SW_CACHE ?? ''),
  SW_CACHE,
);

// --- tiny CDP client (same shape as verify-captions.mjs) --------------------------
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

async function launchChrome({ profile }) {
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
      // A microphone without hardware: Chrome's fake device, auto-granted. The mic path
      // only needs getUserMedia to succeed so Start reaches `listening`.
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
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

// Test-only probe, injected by the harness (not app code). It wraps navigator.wakeLock
// so every request/release is COUNTED and each sentinel is inspectable; the real
// browser implementation still does the work (headless Chrome honours the API).
const PROBE = `
window.__wl = { requests: [], releases: [], denied: 0 };
if (navigator.wakeLock) {
  const real = navigator.wakeLock.request.bind(navigator.wakeLock);
  navigator.wakeLock.request = async (type) => {
    const rec = { type, at: performance.now(), vis: document.visibilityState, state: 'pending', sentinel: null };
    window.__wl.requests.push(rec);
    try {
      const s = await real(type);
      rec.state = 'resolved';
      rec.sentinel = s;
      s.addEventListener('release', () => { rec.released = true; window.__wl.releases.push(rec); });
      return s;
    } catch (e) {
      rec.state = 'rejected';
      rec.error = e.name;
      window.__wl.denied++;
      throw e;
    }
  };
}
window.__wlVis = [];
document.addEventListener('visibilitychange', () => window.__wlVis.push(document.visibilityState));
`;

// Injected BEFORE the page on the unsupported-engine red run: no navigator.wakeLock at all.
const UNSUPPORTED = `
Object.defineProperty(navigator, 'wakeLock', { value: undefined, configurable: true });
`;

const STATS = `JSON.stringify(window.__wakeLock)`;

async function newPage(browser, port, extraProbe = '') {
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
  await page.send('Log.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE + extraProbe });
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

/** Real trusted click (mouse events), so getUserMedia/AudioContext see a user gesture. */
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

const READY = `!!document.getElementById('mic') && !!document.getElementById('mic').onclick`;
const phase = (page) => evaluate(page, `document.getElementById('status').dataset.phase`);
const statusText = (page) => evaluate(page, `document.getElementById('status').textContent`);
const wl = (page) => evaluate(page, `JSON.stringify({ ...window.__wakeLock, req: window.__wl.requests.map(r => r.state + '@' + r.vis + (r.released ? '/released' : '')), vis: window.__wlVis })`);

/** One hide -> show round-trip through a second tab, waiting for the page to see both. */
async function visibilityRoundTrip(browser, targetId, page, label) {
  const before = await evaluate(page, `window.__wlVis.length`);
  const { targetId: other } = await browser.send('Target.createTarget', { url: 'about:blank' });
  await browser.send('Target.activateTarget', { targetId: other });
  await waitFor(page, `document.visibilityState === 'hidden' && window.__wlVis.length > ${before}`, 10_000, `${label}: hidden`);
  await browser.send('Target.activateTarget', { targetId });
  await waitFor(page, `document.visibilityState === 'visible' && window.__wlVis.length > ${before + 1}`, 10_000, `${label}: visible again`);
  await browser.send('Target.closeTarget', { targetId: other });
  return evaluate(page, `window.__wlVis.slice(${before})`);
}

// --- run -------------------------------------------------------------------------
const scratchBase = process.env.WAKELOCK_SCRATCH || tmpdir();
const scratch = mkdtempSync(join(scratchBase, 'swahili-wakelock-'));
console.log(`relay:   ${HTTP}`);
console.log(`chrome:  ${CHROME}`);
console.log(`scratch: ${scratch}\n`);

let chrome = null;
let page = null;
let errors = [];
try {
  chrome = await launchChrome({ profile: join(scratch, 'profile') });
  let targetId;
  ({ page, errors, targetId } = await newPage(chrome.browser, chrome.port));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell');
  const engine = await evaluate(page, `({ supported: typeof navigator.wakeLock?.request === 'function', secure: isSecureContext, vis: document.visibilityState })`);
  check('engine: headless Chrome exposes navigator.wakeLock on the live HTTPS origin', engine.supported && engine.secure && engine.vis === 'visible', JSON.stringify(engine));
  check('idle page: nothing requested, nothing held', (await evaluate(page, `window.__wakeLock.requested === 0 && window.__wakeLock.held === false`)), await wl(page));

  // --- mic: Start acquires, hide/show re-acquires exactly once, Stop releases ----
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening'`, 20_000, 'mic listening');
  await waitFor(page, `window.__wakeLock.held === true`, 5_000, 'wake lock held');
  await sleep(500);
  let s = JSON.parse(await wl(page));
  check(
    'mic: Start requests the screen lock exactly once and it is held (not released) while listening',
    s.requested === 1 && s.acquired === 1 && s.released === 0 && s.held === true && s.req[0] === 'resolved@visible',
    await wl(page),
  );
  check(
    'mic: the sentinel is a real WakeLockSentinel of type screen, released === false',
    await evaluate(page, `(() => { const r = window.__wl.requests[0]; return r.sentinel?.type === 'screen' && r.sentinel.released === false; })()`),
  );
  const trips = await visibilityRoundTrip(chrome.browser, targetId, page, 'mic');
  await waitFor(page, `window.__wakeLock.reacquired === 1`, 5_000, 're-acquire after show');
  await sleep(300);
  s = JSON.parse(await wl(page));
  console.log(`      visibility: ${JSON.stringify(trips)} · ${await wl(page)}`);
  check(
    'mic: hide -> show while listening re-acquires EXACTLY once (2 requests total, 1 re-acquire)',
    s.requested === 2 && s.acquired === 2 && s.reacquired === 1 && s.held === true,
    await wl(page),
  );
  check(
    'mic: the hidden tab never holds the lock: the hidden request (if any) is not held and nothing was asked while hidden',
    s.req.every((r) => !r.endsWith('@hidden')) && s.held === true,
    JSON.stringify(s.req),
  );
  const trips2 = await visibilityRoundTrip(chrome.browser, targetId, page, 'mic #2');
  await waitFor(page, `window.__wakeLock.reacquired === 2`, 5_000, 'second re-acquire');
  s = JSON.parse(await wl(page));
  check('mic: a second round-trip re-acquires once more (3 requests, 2 re-acquires)', s.requested === 3 && s.reacquired === 2 && s.held === true, await wl(page));

  await click(page, 'mic'); // Stop
  await waitFor(page, `document.getElementById('status').dataset.phase === 'idle'`, 15_000, 'mic idle');
  await waitFor(page, `window.__wakeLock.held === false`, 5_000, 'lock released');
  s = JSON.parse(await wl(page));
  check(
    'mic: Stop releases the sentinel (released === true), no new request, nothing held',
    s.held === false && s.requested === 3 && (await evaluate(page, `window.__wl.requests.every(r => r.released === true)`)) === true,
    await wl(page),
  );
  const afterStop = await visibilityRoundTrip(chrome.browser, targetId, page, 'idle');
  await sleep(500);
  s = JSON.parse(await wl(page));
  check(
    'RED idle: hide -> show with NO session never requests a lock',
    s.requested === 3 && s.held === false && JSON.stringify(afterStop) === '["hidden","visible"]',
    `${JSON.stringify(afterStop)} · ${await wl(page)}`,
  );

  // --- RED: Stop while hidden, then show -> no re-acquire ----------------------
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening' && window.__wakeLock.held === true`, 20_000, 'mic listening again');
  const before = await evaluate(page, `window.__wakeLock.requested`);
  const { targetId: other } = await chrome.browser.send('Target.createTarget', { url: 'about:blank' });
  await chrome.browser.send('Target.activateTarget', { targetId: other });
  await waitFor(page, `document.visibilityState === 'hidden'`, 10_000, 'hidden');
  await waitFor(page, `window.__wakeLock.held === false`, 5_000, 'released on hide');
  await click(page, 'mic'); // Stop while hidden
  await waitFor(page, `document.getElementById('status').dataset.phase === 'idle'`, 15_000, 'idle while hidden');
  await chrome.browser.send('Target.activateTarget', { targetId });
  await waitFor(page, `document.visibilityState === 'visible'`, 10_000, 'visible again');
  await sleep(800);
  await chrome.browser.send('Target.closeTarget', { targetId: other });
  s = JSON.parse(await wl(page));
  check(
    'RED hide -> Stop while hidden -> show: released on hide, NOT re-acquired on return (still the same request count)',
    s.held === false && s.requested === before && s.reacquired === 2,
    `${await wl(page)} (before hide: ${before} requests)`,
  );

  // --- RED: rapid Stop + Start, then module-level duplicate guards ---------------
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening' && window.__wakeLock.held === true`, 20_000, 'listening (rapid toggles)');
  const dblBase = await evaluate(page, `window.__wakeLock.requested`);
  await evaluate(page, `document.getElementById('mic').click(); document.getElementById('mic').click();`); // Stop + Start in one task
  await waitFor(page, `document.getElementById('status').dataset.phase === 'listening' && window.__wakeLock.held === true`, 20_000, 'listening again after Stop+Start');
  await sleep(800); // past any in-flight request
  s = JSON.parse(await wl(page));
  check(
    'RED rapid Stop + Start: the old sentinel is released and the new session asks EXACTLY once (no duplicate, no leak)',
    s.requested === dblBase + 1 && s.acquired === dblBase + 1 && s.released === dblBase && s.held === true && (await evaluate(page, `window.__wl.requests.slice(0, ${dblBase}).every(r => r.released === true)`)) === true,
    `${await wl(page)} · base ${dblBase}`,
  );
  await click(page, 'mic'); // Stop
  await waitFor(page, `document.getElementById('status').dataset.phase === 'idle' && window.__wakeLock.held === false`, 15_000, 'idle, released');
  await sleep(1500); // the socket close follows: sessionEnded() calls release() a second time
  const guard = await evaluate(page, `(async () => {
    const m = await import('/wakelock.js');
    const b = { ...window.__wakeLock };
    const a = [await m.acquire(), await m.acquire(), await m.acquire()]; // 3 asks -> 1 request
    const heldAfterAsks = window.__wakeLock.held;
    m.release(); m.release(); m.release(); // 3 releases -> 1 release
    await new Promise(r => setTimeout(r, 300));
    const e = { ...window.__wakeLock };
    return { a, heldAfterAsks, dReq: e.requested - b.requested, dRel: e.released - b.released, held: e.held };
  })()`);
  check(
    'RED duplicate guards: acquire() x3 -> exactly 1 request (held), release() x3 -> exactly 1 release, nothing held, no throw (also: the idle socket-close double release was a no-op)',
    guard.a[0] === true && guard.a[1] === true && guard.a[2] === true && guard.heldAfterAsks === true && guard.dReq === 1 && guard.dRel === 1 && guard.held === false,
    JSON.stringify(guard),
  );

  // --- clip: held during the run, released when the clip finishes ----------------
  await evaluate(page, `window.__wl.requests.length = 0; window.__wl.releases.length = 0; window.__wakeLock = { supported: true, requested: 0, acquired: 0, released: 0, reacquired: 0, held: false }; 'reset'`);
  await click(page, 'clip');
  await waitFor(page, `window.__wakeLock.held === true`, 5_000, 'clip: lock held');
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 60_000, 'clip English');
  const heldMidClip = await evaluate(page, `window.__wakeLock.held`);
  await waitFor(page, `document.getElementById('status').dataset.phase === 'idle'`, 30_000, 'clip idle');
  await waitFor(page, `window.__wakeLock.held === false`, 5_000, 'clip: lock released');
  s = JSON.parse(await wl(page));
  check(
    'clip: Test clip holds the lock while streaming (English landed under the lock) and releases it when the clip finishes',
    heldMidClip === true && s.requested === 1 && s.acquired === 1 && s.held === false && (await evaluate(page, `window.__wl.requests.every(r => r.released === true)`)) === true,
    `${await wl(page)} · status "${await statusText(page)}"`,
  );

  const consoleErrors = errors.filter((e) => !/favicon|net::ERR_FAILED.*favicon/i.test(e));
  check('no page console errors or unhandled exceptions (supported run)', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));
  page.close();

  // --- unsupported engine: silent no-op -------------------------------------------
  ({ page, errors } = await newPage(chrome.browser, chrome.port, UNSUPPORTED));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell (unsupported engine)');
  const unsupported = await evaluate(page, `({ wakeLock: typeof navigator.wakeLock, supported: window.__wakeLock.supported })`);
  check('RED unsupported: navigator.wakeLock is absent and wakelock.js reports isSupported false', unsupported.wakeLock === 'undefined' && unsupported.supported === false, JSON.stringify(unsupported));
  const moduleResult = await evaluate(page, `(async () => { const m = await import('/wakelock.js'); const a = await m.acquire(); m.release(); m.release(); return { isSupported: m.isSupported, acquire: a }; })()`);
  check('RED unsupported: acquire() resolves false, release() is a safe no-op, nothing throws', moduleResult.isSupported === false && moduleResult.acquire === false, JSON.stringify(moduleResult));
  await click(page, 'mic');
  await waitFor(page, `/^listening — \\d+\\.\\d chunks\\/s$/.test(document.getElementById('status').textContent) && window.__micStats?.chunks >= 20`, 20_000, 'mic listening with a live chunk rate (unsupported engine)');
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'idle'`, 15_000, 'idle (unsupported engine)');
  const unsupportedErrors = errors.filter((e) => !/favicon|net::ERR_FAILED.*favicon/i.test(e));
  check(
    'RED unsupported: Start/Stop mic still runs a real listening session (chunks flowed), no lock, no console error',
    unsupportedErrors.length === 0 && (await evaluate(page, `window.__micStats.chunks >= 20 && window.__wakeLock.requested === 0 && window.__wakeLock.held === false`)),
    `${JSON.stringify(unsupportedErrors.slice(0, 5))} · chunks ${await evaluate(page, `window.__micStats.chunks`)}`,
  );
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
