// Proof harness for issue #8 (caption UI: truthful status, bounded DOM, auto-scroll
// yields, separated diagnostics, readable phone-width layout). Safe to run twice:
// fresh Chrome profile, fresh minted tokens, scratch removed on exit.
//
//   node server/verify-captions.mjs                                            # live HTTPS relay
//   PUBLIC_URL=http://127.0.0.1:8899 node server/verify-captions.mjs           # local relay
//
// Drives headless Chrome over CDP at a phone viewport (390x844, DPR 2) with a FAKE mic.
// Red runs (every #8 guard gets one):
//   1. status phase is truthful at every transition, recorded by a MutationObserver on
//      #status: idle -> connecting -> listening -> translating -> live (mic AND clip);
//      nothing is stuck on "waiting for English" once the English is on screen
//   2. RED long session: 100 finals delivered through the page's LIVE socket event path
//      -> DOM stays at the cap, the newest line is the last rendered, the oldest removed
//   3. RED reader mid-history: scrolled away from the bottom, a new final must not move
//      scrollTop; back within the band it follows again
//   4. RED cross-contamination: a clip run's diagnostics never print mic counters, a mic
//      run's never print clip frames; Clear empties the line
//   5. mic run shows a real chunk rate (~10/s) on the diagnostics line and in the status
// Then Page.captureScreenshot of the page -> docs/screenshots/captions-phone.png.
//
// Needs: google-chrome-stable on PATH (override CHROME_BIN), the `ws` dependency, a relay.
// No new dependency. Scratch goes to CAPTIONS_SCRATCH (default: a temp dir).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HTTP = (process.env.PUBLIC_URL || 'https://swahili.178.105.82.203.sslip.io').replace(/\/$/, '');
const CHROME = process.env.CHROME_BIN || 'google-chrome-stable';
const SHOT = process.env.CAPTIONS_SHOT || join(ROOT, 'docs/screenshots/captions-phone.png');
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }; // small phone
const MAX_LINES = 50; // mirrors app.js
const NEAR_BOTTOM_PX = 120; // mirrors app.js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// --- offline: the shell ships the issue #8 pieces -------------------------------
const appSrc = readFileSync(join(ROOT, 'public/app.js'), 'utf8');
const cssSrc = readFileSync(join(ROOT, 'public/style.css'), 'utf8');
const swSrc = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
check(
  'offline: app.js caps the DOM and removes the oldest line with a real remove()',
  /const MAX_LINES = \d+/.test(appSrc) && /while \(lineCount > MAX_LINES\)/.test(appSrc) && /oldest\.remove\(\)/.test(appSrc),
  appSrc.match(/const MAX_LINES = \d+/)?.[0],
);
check(
  'offline: app.js auto-scrolls only while the reader is near the bottom',
  /const NEAR_BOTTOM_PX = \d+/.test(appSrc) && /if \(nearBottom\(\)\) pendingScroll = true/.test(appSrc),
  appSrc.match(/const NEAR_BOTTOM_PX = \d+/)?.[0],
);
check(
  'offline: style.css has no framework/import, uses a system font stack and a 44 px tap target',
  !/@import|url\(/.test(cssSrc) && /system-ui/.test(cssSrc) && /min-height: 44px/.test(cssSrc),
);
// Issue #12: the cache name is read from sw.js, never pinned to a literal here.
const SW_CACHE = swSrc.match(/const CACHE = '([^']+)'/)?.[1];
check(
  'offline: sw.js ships the shell under a versioned cache name (bump-proof: read from sw.js)',
  /^swahili-live-shell-v\d+$/.test(SW_CACHE ?? ''),
  SW_CACHE,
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

// --- tiny CDP client (same shape as verify-mic.mjs) ------------------------------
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

// Test-only probe, injected by the harness (not app code). It keeps the page's sockets so
// the long-session red run can deliver synthetic `translation.final` messages through the
// app's REAL socket event handler, and records every #status change with a MutationObserver.
const PROBE = `
window.__probe = { socks: [], closes: [] };
(() => {
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...a) {
      super(...a);
      window.__probe.socks.push(this);
      this.addEventListener('close', (e) => window.__probe.closes.push({ code: e.code, reason: e.reason }));
    }
  };
})();
window.__phases = [];
(() => {
  const start = () => {
    const el = document.getElementById('status');
    const note = () => {
      const last = window.__phases[window.__phases.length - 1];
      if (last && last.phase === el.dataset.phase && last.text === el.textContent) return; // same state, re-written
      window.__phases.push({ t: performance.now(), phase: el.dataset.phase, text: el.textContent });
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
const statusText = (page) => evaluate(page, `document.getElementById('status').textContent`);
const phase = (page) => evaluate(page, `document.getElementById('status').dataset.phase`);
const diagText = (page) => evaluate(page, `document.getElementById('micstats').textContent`);
const enCount = (page) => evaluate(page, `document.querySelectorAll('#captions .line .en').length`);
const CAPTIONS = `document.getElementById('captions')`;
const MIC_RE = /\d+ chunks/;
const CLIP_RE = /clip \d+\/\d+ frames/;
// The #3 review F1 stuck text was 'committed — waiting for English…'; 'translating — … waiting for English' is the truthful phase.
const STUCK_RE = /committed/i;
const ORDER = ['connecting', 'listening', 'translating', 'live'];
/** First occurrence of each phase, starting at the first `connecting`. */
const firstIndexOf = (run) => {
  const walk = run.slice(run.findIndex((s) => s.phase === 'connecting'));
  return ORDER.map((p) => walk.findIndex((s) => s.phase === p));
};
const inOrder = (idx) => idx.every((i, k) => i >= 0 && (k === 0 || i > idx[k - 1]));

// Delivers n synthetic finals through the app's live socket handler (same JSON shape as
// the relay's translation.final). The app does all the DOM work.
const FEED = (from, to) => `(() => {
  const sock = window.__probe.socks[window.__probe.socks.length - 1];
  for (let i = ${from}; i <= ${to}; i++) {
    sock.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'translation.final', sw: 'Mstari wa jaribio ' + i, en: 'English line ' + i }) }));
  }
  return true;
})()`;
const lineAt = (i) => `document.querySelectorAll('#captions .line')[${i}]?.querySelector('.en')?.textContent`;
const scrollState = (page) =>
  evaluate(page, `(() => { const el = ${CAPTIONS}; return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }; })()`);
const lineCount = (page) => evaluate(page, `document.querySelectorAll('#captions .line').length`);
const childCount = (page) => evaluate(page, `${CAPTIONS}.children.length`);
const contrastAt = (page) =>
  evaluate(page, `(() => {
    const lum = (c) => { const m = c.match(/\\d+(\\.\\d+)?/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)]; return ((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)).toFixed(2); };
    const bg = getComputedStyle(document.body).backgroundColor;
    return { bg, en: ratio(getComputedStyle(document.querySelector('.line .en')).color, bg), sw: ratio(getComputedStyle(document.querySelector('.line .sw')).color, bg), partial: document.querySelector('.partial') ? ratio(getComputedStyle(document.querySelector('.partial')).color, bg) : null };
  })()`);
// Issue #12 (must-have): interactive text >= 4.5:1 in BOTH themes at 390 px.
// Measured on computed styles: foreground vs the button's own background (ghost
// buttons are transparent, so the body background is the real backdrop).
const buttonContrast = (page) =>
  evaluate(page, `(() => {
    const lum = (c) => { const m = c.match(/\\d+(\\.\\d+)?/g).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]); };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)]; return +(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)).toFixed(2)); };
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const out = {};
    const recon = document.getElementById('reconnect');
    const wasHidden = recon.hidden; recon.hidden = false; // measurable while hidden-only-at-idle
    const voice = document.getElementById('voice');
    const wasPressed = voice.getAttribute('aria-pressed');
    const grab = (name, el) => {
      const cs = getComputedStyle(el);
      const bg = /rgba\\(0, 0, 0, 0\\)|transparent/.test(cs.backgroundColor) ? bodyBg : cs.backgroundColor;
      out[name] = { fg: cs.color, bg, ratio: ratio(cs.color, bg) };
    };
    grab('Test clip', document.getElementById('clip'));
    grab('Start mic', document.getElementById('mic'));
    grab('Reconnect', recon);
    grab('Muted', voice);
    voice.setAttribute('aria-pressed', 'true');
    grab('Speak', voice);
    voice.setAttribute('aria-pressed', wasPressed);
    recon.hidden = wasHidden;
    return out;
  })()`);
const checkButtons = (theme, res) => {
  console.log(
    `      buttons ${theme}: ${Object.entries(res).map(([n, r]) => `${n} ${r.ratio}:1`).join(' · ')}`,
  );
  check(
    `readable (issue #12): every interactive button label >= 4.5:1, ${theme} scheme at 390 px`,
    Object.values(res).every((r) => r.ratio >= 4.5),
    Object.entries(res).map(([n, r]) => `${n} ${r.ratio}:1`).join(', '),
  );
};

// --- run -------------------------------------------------------------------------
const scratchBase = process.env.CAPTIONS_SCRATCH || tmpdir();
const scratch = mkdtempSync(join(scratchBase, 'swahili-captions-'));
const wav = join(scratch, 'fake-mic.wav');
fakeWav(wav);
console.log(`relay:   ${HTTP}`);
console.log(`chrome:  ${CHROME}`);
console.log(`viewport:${PHONE.width}x${PHONE.height} @${PHONE.deviceScaleFactor}x (mobile)`);
console.log(`scratch: ${scratch}\n`);

let chrome = null;
let page = null;
let errors = [];
try {
  chrome = await launchChrome({ wav, profile: join(scratch, 'profile') });
  ({ page, errors } = await newPage(chrome.browser, chrome.port));
  await page.send('Emulation.setDeviceMetricsOverride', PHONE);
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }); // the default tone
  await page.send('Page.navigate', { url: `${HTTP}/` });
  await waitFor(page, READY, 20_000, 'app shell');
  await waitFor(page, `Array.isArray(window.__phases) && window.__phases.length > 0`, 5_000, 'status recorder');
  check('initial phase is idle', (await phase(page)) === 'idle' && (await statusText(page)) === 'idle');
  check('diagnostics empty at idle', (await diagText(page)) === '');
  const shell = await evaluate(page, `({ font: getComputedStyle(document.body).fontFamily.split(',')[0], buttons: ['clip', 'mic', 'clear'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return Math.round(r.height) + 'x' + Math.round(r.width); }), hOverflow: document.documentElement.scrollWidth > innerWidth })`);
  check(
    'readable: system font stack, 44 px+ buttons, no horizontal overflow at 390 px',
    shell.font === 'system-ui' && shell.buttons.every((r) => parseInt(r) >= 44) && !shell.hOverflow,
    `font ${shell.font}, buttons ${shell.buttons.join(' ')}, overflow ${shell.hOverflow}`,
  );

  // --- mic run: truthful phases + real chunk rate on the line ------------------
  await click(page, 'mic');
  await waitFor(page, `document.getElementById('mic').textContent.trim() === 'Stop mic'`, 20_000, 'mic listening');
  await waitFor(page, `/^listening — \\d+\\.\\d chunks\\/s$/.test(document.getElementById('status').textContent)`, 20_000, 'listening status with a live chunk rate');
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 45_000, 'mic English');
  await sleep(1500);
  const micRun = await evaluate(page, `JSON.parse(JSON.stringify(window.__phases))`);
  const micDiag = await diagText(page);
  const micSt = await statusText(page);
  console.log(`      mic phases: ${micRun.map((s) => `${s.phase}@"${s.text}"`).join(' -> ')}`);
  console.log(`      mic status: "${micSt}" · diagnostics: "${micDiag}"`);
  const micIdx = firstIndexOf(micRun);
  check(
    'status (mic): idle -> connecting -> listening -> translating -> live, first occurrence of each in order',
    inOrder(micIdx) && micRun[0].phase === 'idle',
    JSON.stringify(micIdx),
  );
  check(
    'status (mic): listening text carries the live chunk rate; live carries sentence count + last English',
    micRun.some((s) => s.phase === 'listening' && /^listening — \d+\.\d chunks\/s$/.test(s.text)) &&
      (await phase(page)) === 'live' &&
      /^live — \d+ sentences? · last English \+\d\.\d s$/.test(micSt),
    micSt,
  );
  check(
    'status (mic): nothing stuck on "waiting for English" once English is on screen; last state is live',
    micRun.at(-1).phase === 'live' && !micRun.some((s) => s.phase === 'live' && STUCK_RE.test(s.text)),
    micRun.at(-1).text,
  );
  check(
    'RED diagnostics: mic run prints chunk counters and NO clip-frame text',
    MIC_RE.test(micDiag) && !CLIP_RE.test(micDiag),
    micDiag,
  );
  const micRate = parseFloat(/(\d+\.\d)\/s/.exec(micDiag)?.[1] ?? '0');
  check(
    'RED diagnostics: mic run shows a real ~10/s chunk rate on the line',
    Math.abs(micRate - 10) <= 1.5 && /last 3200 B/.test(micDiag),
    `${micRate}/s`,
  );
  check(
    'diagnostics: latency readout kept from #7 (first token live + English)',
    /first token \d\.\d\ds \(live\)/.test(micDiag) && /English \+\d\.\d\ds/.test(micDiag),
    micDiag,
  );

  // --- readability at phone width, measured on real captions (computed styles) ----
  const style = await evaluate(page, `(() => {
    const c = getComputedStyle(document.querySelector('.line .en'));
    return { size: parseFloat(c.fontSize), weight: Number(c.fontWeight), lh: parseFloat(c.lineHeight), swSize: parseFloat(getComputedStyle(document.querySelector('.line .sw')).fontSize) };
  })()`);
  const dark = await contrastAt(page);
  console.log(`      computed: ${JSON.stringify(style)} · contrast dark: ${JSON.stringify(dark)}`);
  check(
    'readable: English >= 20px bold with line-height >= 1.4, Swahili smaller and muted',
    style.size >= 20 && style.weight >= 600 && style.lh >= style.size * 1.4 && style.swSize < style.size,
    `en ${style.size}px/${style.weight}/${style.lh}px, sw ${style.swSize}px`,
  );
  check(
    'readable: English on background >= 7:1 (AAA), muted Swahili >= 4.5:1 (AA), dark scheme',
    parseFloat(dark.en) >= 7 && parseFloat(dark.sw) >= 4.5 && (dark.partial == null || parseFloat(dark.partial) >= 4.5),
    `en ${dark.en}:1, sw ${dark.sw}:1${dark.partial ? `, partial ${dark.partial}:1` : ''}`,
  );
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await sleep(200);
  const light = await contrastAt(page);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  check(
    'readable: light scheme keeps English >= 7:1 and Swahili >= 4.5:1',
    light.bg !== dark.bg && parseFloat(light.en) >= 7 && parseFloat(light.sw) >= 4.5,
    `bg ${dark.bg} -> ${light.bg}, en ${light.en}:1, sw ${light.sw}:1`,
  );
  checkButtons('dark', await buttonContrast(page));
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await sleep(200);
  checkButtons('light', await buttonContrast(page));
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });

  // --- RED long session: 100 finals through the page's live socket handler -----
  await evaluate(page, `${CAPTIONS}.scrollTop = ${CAPTIONS}.scrollHeight`); // reader at the bottom
  await evaluate(page, FEED(1, 100));
  await sleep(400); // past the queued animation frame
  const after100 = { count: await lineCount(page), children: await childCount(page), newest: await evaluate(page, lineAt(49)) };
  const s100 = await scrollState(page);
  console.log(`      100 finals -> ${after100.count} .line (${after100.children} children), newest "${after100.newest}", ${JSON.stringify(s100)}`);
  check(
    'RED long session: 100 finals -> DOM capped at 50 lines, newest line is the last one rendered',
    after100.count === MAX_LINES && after100.newest === 'English line 100',
    `${after100.count} lines, newest "${after100.newest}"`,
  );
  const kept = await evaluate(page, `Array.from(document.querySelectorAll('#captions .line .en')).map((e) => e.textContent)`);
  check(
    'RED long session: the oldest 50 (and the 2 real mic lines) were removed for real — exactly 50 .line nodes + at most the live partial, nothing hidden',
    after100.children <= MAX_LINES + 1 &&
      !kept.some((t) => /real|Habari|market/.test(t) || /^English line ([1-9]|[1-4][0-9]|50)$/.test(t)) &&
      kept[0] === 'English line 51',
    `${after100.count} lines, ${after100.children} children (${after100.children - after100.count} partial), first "${kept[0]}"`,
  );
  check(
    'auto-scroll follows while the reader is at the bottom (100 finals)',
    s100.scrollHeight - s100.scrollTop - s100.clientHeight <= 2,
    `${s100.scrollHeight - s100.scrollTop - s100.clientHeight} px from the end`,
  );
  check(
    'status (mic): sentence count follows the rendered finals',
    /^live — 10[0-9] sentences? · last English/.test(await statusText(page)),
    await statusText(page),
  );

  // --- RED reader mid-history: a new final must not yank the scroll ------------
  await evaluate(page, `${CAPTIONS}.scrollTop = 0`); // top of the history, far from the end
  const before101 = await scrollState(page);
  await evaluate(page, FEED(101, 101));
  await sleep(400);
  const after101 = await scrollState(page);
  check(
    `RED reader mid-history: a new final does NOT move scrollTop (reader > ${NEAR_BOTTOM_PX}px from the end)`,
    after101.scrollTop === before101.scrollTop && after101.scrollHeight - after101.clientHeight - after101.scrollTop > NEAR_BOTTOM_PX,
    `scrollTop ${before101.scrollTop} -> ${after101.scrollTop}, ${after101.scrollHeight - after101.clientHeight - after101.scrollTop} px from the end`,
  );
  check(
    'RED reader mid-history: the new line is still rendered and the cap holds',
    (await lineCount(page)) === MAX_LINES && (await evaluate(page, lineAt(49))) === 'English line 101' && (await evaluate(page, lineAt(0))) === 'English line 52',
    `${await evaluate(page, lineAt(0))} .. ${await evaluate(page, lineAt(49))}`,
  );
  await evaluate(page, `(() => { const el = ${CAPTIONS}; el.scrollTop = el.scrollHeight - el.clientHeight - 40; window.__feed102 = true; })()`);
  await evaluate(page, FEED(102, 102)); // 40 px from the end: inside the band -> follows
  await sleep(400);
  const s102 = await scrollState(page);
  check(
    `RED reader back within ${NEAR_BOTTOM_PX} px of the end -> the next final follows to the bottom`,
    s102.scrollHeight - s102.scrollTop - s102.clientHeight <= 2 && (await evaluate(page, lineAt(49))) === 'English line 102',
    `${s102.scrollHeight - s102.scrollTop - s102.clientHeight} px from the end, newest "${await evaluate(page, lineAt(49))}"`,
  );

  await click(page, 'mic'); // Stop
  await sleep(2500);
  check(
    'status (mic): after Stop the phase is idle with the clean close; the mic counters stay on the line',
    (await phase(page)) === 'idle' && /socket closed \(1000/.test(await statusText(page)) && MIC_RE.test(await diagText(page)),
    `"${await statusText(page)}" · "${await diagText(page)}"`,
  );

  // --- Clear, then clip run: truthful phases + clip frames, never mic counters --
  await click(page, 'clear');
  check('Clear empties the captions and the diagnostics line', (await lineCount(page)) === 0 && (await diagText(page)) === '' && (await phase(page)) === 'idle');
  await evaluate(page, `window.__phases.length = 0`);
  await click(page, 'clip');
  await waitFor(page, `document.querySelectorAll('#captions .line .en').length > 0`, 60_000, 'clip English');
  await waitFor(page, `document.getElementById('status').dataset.phase === 'idle'`, 30_000, 'clip idle');
  const clipRun = await evaluate(page, `JSON.parse(JSON.stringify(window.__phases))`);
  const clipDiag = await diagText(page);
  console.log(`      clip phases: ${clipRun.map((s) => `${s.phase}@"${s.text}"`).join(' -> ')}`);
  console.log(`      clip diagnostics: "${clipDiag}"`);
  const clipIdx = firstIndexOf(clipRun);
  check(
    'status (clip): connecting -> listening -> translating -> live -> idle, in order',
    inOrder(clipIdx) && clipRun.at(-1).phase === 'idle' && /socket closed \(1000/.test(clipRun.at(-1).text),
    JSON.stringify(clipIdx),
  );
  const clipListening = clipRun.find((s) => s.phase === 'listening')?.text ?? '';
  check(
    'status (clip): listening text carries the streamed frame count',
    /^listening — test clip, frame \d+\/\d+$/.test(clipListening),
    clipListening,
  );
  const lastBeforeIdle = clipRun.slice(0, -1).at(-1);
  check(
    'status (clip): the state right before idle is live (English landed), never "committed/waiting"; no "committed" text at all',
    lastBeforeIdle?.phase === 'live' && !STUCK_RE.test(lastBeforeIdle.text) && !clipRun.some((s) => STUCK_RE.test(s.text)),
    lastBeforeIdle?.text,
  );
  check(
    'RED diagnostics: clip run (right after a mic session) prints clip frames and NO mic counters',
    CLIP_RE.test(clipDiag) && /clip 45\/45 frames/.test(clipDiag) && !MIC_RE.test(clipDiag),
    clipDiag,
  );
  check(
    'diagnostics: latency readout on the clip line (tier spans present)',
    /first token \d\.\d\ds \(live\)/.test(clipDiag) && (await evaluate(page, `document.querySelectorAll('#micstats .lat').length`)) === 2,
    clipDiag,
  );

  const consoleErrors = errors.filter((e) => !/favicon|net::ERR_FAILED.*favicon/i.test(e));
  check('no page console errors', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));
} catch (err) {
  check('harness completed', false, String(err.stack || err));
} finally {
  // Screenshot at phone width (Page.captureScreenshot): whatever is on screen last.
  try {
    const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    mkdirSync(dirname(SHOT), { recursive: true });
    writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));
    console.log(`      screenshot: ${SHOT}`);
  } catch (err) {
    console.log(`      screenshot skipped: ${err.message}`);
  }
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
