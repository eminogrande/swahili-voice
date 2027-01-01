// Proof harness for issues #2/#3 and the #7 latency/liveness/backpressure guards.
// Safe to run twice: every run mints fresh tokens.
//   node server/verify.mjs                                               # live relay (default)
//   PUBLIC_URL=https://swahili.178.105.82.203.sslip.io node server/verify.mjs
//   PORT=8899 node server/verify.mjs                                     # local relay on a port
// Takes ~150 s: expired-token red run waits out the 60 s TTL, burst red run waits
// out the rate-limit window so an immediate second run starts clean, and the stalled
// upstream red run waits out the relay's 10 s upstream handshake timeout.
// Requires the master key file to exist (offline grep + the fixture relay copy).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { connect as socketConnect, MAX_BUFFERED_BYTES } from '../public/socket.js';
import { startFixtureRelay, timingLines } from './fake-upstream.mjs';

const LIVE = 'https://swahili.178.105.82.203.sslip.io';
// Default target is the live relay. PORT=<n> targets a local relay on that port instead.
const HTTP = (process.env.PUBLIC_URL || (process.env.PORT ? `http://127.0.0.1:${Number(process.env.PORT)}` : LIVE)).replace(/\/$/, '');
const WS = HTTP.replace(/^http/, 'ws');
const ORIGIN = new URL(HTTP).origin;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 60);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FRAME_BYTES = 3200;
// Issue #7 targets (from the re-scope): first partial after first frame, final -> English.
// firstPartialMs is ours + Soniox and stable (measured 1.24-1.48 s): hard FAIL over target.
// enMs is the DeepSeek hop alone (relay adds ~0 ms; measured 0.6-1.75 s, reasoning model):
// WARN over target, FAIL only at 2x, so provider variance cannot flake the harness.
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

async function mint() {
  const res = await fetch(`${HTTP}/mint`, { method: 'POST', headers: { Origin: ORIGIN } });
  if (!res.ok) throw new Error(`mint HTTP ${res.status}`);
  return res.json();
}

function open(token) {
  return new WebSocket(`${WS}/stt${token ? `?token=${encodeURIComponent(token)}` : ''}`);
}

/** Resolves with {code, reason} on close, or {http} when the upgrade is refused. */
function outcome(sock, ms = 20_000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for close')), ms);
    sock.on('close', (code, reason) => {
      clearTimeout(t);
      resolve({ code, reason: reason.toString() });
    });
    sock.on('unexpected-response', (_req, res) => {
      clearTimeout(t);
      resolve({ http: res.statusCode });
    });
    sock.on('error', (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
}

console.log(`relay:   ${HTTP}`);

// --- preflight: refuse clearly when /mint is not our relay (#7 DX) ------------
// On this box 127.0.0.1:8787 is a different service (405 on POST /mint).
{
  let res = null;
  let body = null;
  try {
    res = await fetch(`${HTTP}/mint`, { method: 'POST', headers: { Origin: ORIGIN } });
    body = await res.text();
  } catch (err) {
    console.error(`\nrefusing to continue: POST ${HTTP}/mint failed: ${err.message}`);
    console.error(`Set PUBLIC_URL=${LIVE} (live) or PORT=<relay port> for a local relay.`);
    process.exit(2);
  }
  let json = null;
  try { json = JSON.parse(body); } catch {}
  if (res.status !== 200 || typeof json?.token !== 'string' || typeof json?.expires_at !== 'number') {
    console.error(`\nrefusing to continue: POST ${HTTP}/mint returned HTTP ${res.status} ${body.slice(0, 80)} — this does not look like the Swahili Live relay.`);
    console.error(`(405 = another service on that port.) Set PUBLIC_URL=${LIVE} (live) or PORT=<relay port>.`);
    process.exit(2);
  }
  check('preflight: /mint answers like our relay (token + expires_at)', true, `HTTP ${res.status}, ttl ${Math.round((json.expires_at - Date.now()) / 1000)}s`);
}

// --- offline: master key must not appear anywhere in public/ -----------------
function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const key = readFileSync('/root/.local/share/allmodels-io/api_key', 'utf8').trim();
const files = walk(join(ROOT, 'public'));
const hits = files.filter((f) => readFileSync(f).includes(key));
check('offline: master key absent from public/', hits.length === 0, `${files.length} files scanned, ${hits.length} hits`);

// --- offline RED run: slow consumer on the browser socket (socket.js) --------
// Loads the real public/socket.js in Node with a stub WebSocket whose bufferedAmount
// only drains slowly, and pushes 2000 frames at once. Audio must be dropped and
// counted; control frames must still go; nothing may queue past the limit.
{
  const realWS = globalThis.WebSocket;
  const realFetch = globalThis.fetch;
  let sent = [];
  class SlowSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) {
      this.url = url; this.readyState = SlowSocket.CONNECTING; this.bufferedAmount = 0; SlowSocket.last = this;
      setTimeout(() => { this.readyState = SlowSocket.OPEN; this.onopen?.(); }, 0);
    }
    send(d) { sent.push(typeof d === 'string' ? d : d.byteLength); }
    close(code = 1000, reason = '') { this.readyState = SlowSocket.CLOSED; setTimeout(() => this.onclose?.({ code, reason }), 0); }
  }
  globalThis.WebSocket = SlowSocket;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ token: 'a.1.sig', expires_at: Date.now() + 60_000 }) });
  try {
    const handle = socketConnect({ socketUrl: 'ws://fixture/stt', mintUrl: '/mint', onEvent() {}, onStatus() {} });
    await handle.opened;
    const sock = SlowSocket.last;
    const frame = new Uint8Array(FRAME_BYTES);
    const control = JSON.stringify({ type: 'stt.session.close' });
    sent = [];
    const cleanOk = handle.send(frame) && handle.droppedFrames === 0;
    sock.bufferedAmount = MAX_BUFFERED_BYTES + 1;
    sent = [];
    const audioDropped = handle.send(frame) === false && handle.droppedFrames === 1 && sent.length === 0;
    const controlSent = handle.send(control) === true && sent.length === 1 && handle.droppedFrames === 1;
    // 2000 frames arrive at once; the "network" drains one frame every ms from now on.
    sock.bufferedAmount = 0;
    sent = [];
    const before = handle.droppedFrames;
    for (let i = 0; i < 2000; i++) if (handle.send(frame)) sock.bufferedAmount += FRAME_BYTES;
    const audioSent = sent.filter((n) => n === FRAME_BYTES).length;
    const peak = sock.bufferedAmount;
    const dropped = handle.droppedFrames - before;
    check(
      'RED slow consumer: clean socket sends, backed-up socket drops audio (counted) but still sends control frames',
      cleanOk && audioDropped && controlSent,
      `clean=${cleanOk} audioDropped=${audioDropped} controlSent=${controlSent}`,
    );
    check(
      'RED slow consumer: 2000 frames at once -> audio dropped, counted, never queued past the limit',
      audioSent + dropped === 2000 && dropped > 1800 && peak <= MAX_BUFFERED_BYTES + FRAME_BYTES && handle.bufferedAmount === peak,
      `sent ${audioSent}, dropped ${dropped}, peak buffered ${peak} B (limit ${MAX_BUFFERED_BYTES} + 1 frame)`,
    );
    handle.close(1000, 'done');
  } finally {
    globalThis.WebSocket = realWS;
    globalThis.fetch = realFetch;
  }
}

// --- mint -------------------------------------------------------------------
const expiryRun = await mint(); // minted first, tested last (waits out the TTL)
const happy = await mint();
check(
  'mint returns token + expires_at',
  typeof happy.token === 'string' && happy.expires_at > Date.now(),
  `ttl ${Math.round((happy.expires_at - Date.now()) / 1000)}s`,
);

// --- happy path: stream the bundled Swahili clip, cold then warm (#7) -------
// Stamps are taken in the message handler, never after an await, so `firstPartialMs`
// is really first frame -> first partial (the old line printed total-to-English).
const pcm = readFileSync(join(ROOT, 'public/test/sw16.pcm'));

async function streamClip(token, label) {
  const sock = open(token);
  const partials = [];
  const timings = [];
  const t = { firstFrame: 0, lastFrame: 0, firstPartial: 0, final: 0, en: 0 };
  let swFinal = null;
  let english = null;
  let error = null;
  const done = new Promise((resolve) => {
    const timeout = setTimeout(() => resolve('timeout'), 45_000);
    sock.on('message', (data) => {
      const now = Date.now();
      let ev;
      try {
        ev = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (ev.type === 'stt.transcript.partial') {
        partials.push(ev.text);
        if (!t.firstPartial) t.firstPartial = now;
      }
      if (ev.type === 'stt.transcript.final') {
        if (!t.final) t.final = now;
        swFinal = ev.text;
      }
      if (ev.type === 'translation.final' && !english) {
        english = ev.en;
        t.en = now;
        clearTimeout(timeout);
        resolve('ok');
      }
      if (ev.type === 'relay.timing') timings.push(ev);
      if (ev.type === 'translation.error' || ev.type === 'relay.error') {
        error = ev.error;
        clearTimeout(timeout);
        resolve('error');
      }
    });
    sock.on('error', (err) => {
      error = err.message;
      clearTimeout(timeout);
      resolve('error');
    });
  });
  await new Promise((r, j) => {
    sock.on('open', r);
    sock.on('error', j);
  });
  for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
    const now = Date.now();
    if (!t.firstFrame) t.firstFrame = now;
    t.lastFrame = now;
    sock.send(pcm.subarray(i, i + FRAME_BYTES));
    await sleep(100);
  }
  sock.send(JSON.stringify({ type: 'stt.audio.commit' }));
  const how = await done;
  const closed = outcome(sock);
  sock.send(JSON.stringify({ type: 'stt.session.close' }));
  const closeInfo = await closed;
  const L = {
    label,
    firstPartialMs: t.firstPartial ? t.firstPartial - t.firstFrame : null,
    finalMs: t.final ? t.final - t.firstFrame : null,
    enMs: t.en && t.final ? t.en - t.final : null,
    streamEndMs: t.lastFrame - t.firstFrame,
    firstPartialBeforeStreamEnd: !!(t.firstPartial && t.firstPartial < t.lastFrame),
    partials: partials.length,
    firstPartialText: partials[0] ?? null,
    swFinal,
    english,
    error: how === 'error' ? error : how === 'timeout' ? 'timeout waiting for translation.final' : null,
    timings,
    closeInfo,
  };
  const fp = timings.find((x) => x.phase === 'first_partial');
  const tr = timings.find((x) => x.phase === 'translation');
  console.log(
    `      ${label}: first partial "${L.firstPartialText ?? ''}" at ${L.firstPartialMs} ms (stream ${L.streamEndMs} ms, live=${L.firstPartialBeforeStreamEnd})` +
      ` · sw final ${L.finalMs} ms · en +${L.enMs} ms after final` +
      (fp ? ` · relay: upstream open ${fp.rel.upstream_open_ms} ms, first frame queued ${fp.rel.upstream_queue_ms} ms, first partial ${fp.rel.first_partial_ms} ms` : '') +
      (tr ? ` · llm ${tr.rel.llm_ms} ms` : ''),
  );
  return L;
}

const cold = await streamClip(happy.token, 'cold');
console.log(`      sw final: ${cold.swFinal}`);
console.log(`      en final: ${cold.english}`);
check('live: Swahili partials + final', cold.partials > 0 && !!cold.swFinal);
check('live: translation.final English', typeof cold.english === 'string' && cold.english.length > 0, cold.error ?? '');
check(
  'liveness (cold): first partial arrives BEFORE the clip finishes streaming',
  cold.firstPartialBeforeStreamEnd === true,
  `first partial ${cold.firstPartialMs} ms vs stream end ${cold.streamEndMs} ms`,
);
check(
  `latency (cold): first partial <= ${FIRST_PARTIAL_TARGET_MS} ms after first frame`,
  cold.firstPartialMs != null && cold.firstPartialMs <= FIRST_PARTIAL_TARGET_MS,
  `${cold.firstPartialMs} ms`,
);
warn(
  `latency (cold): final -> English <= ${EN_TARGET_MS} ms target (FAIL above ${EN_HARD_MS} ms)`,
  cold.enMs != null && cold.enMs <= EN_TARGET_MS,
  `${cold.enMs} ms${cold.enMs > EN_TARGET_MS ? ' (over target: LLM hop, see relay llm_ms)' : ''}`,
);
check(`latency (cold): final -> English below ${EN_HARD_MS} ms (regression guard)`, cold.enMs != null && cold.enMs <= EN_HARD_MS, `${cold.enMs} ms`);
check(
  'relay.timing: first_partial and translation events carry the per-session record',
  cold.timings.some((x) => x.phase === 'first_partial' && typeof x.rel?.first_partial_ms === 'number' && typeof x.session === 'string') &&
    cold.timings.some((x) => x.phase === 'translation' && typeof x.rel?.llm_ms === 'number'),
  cold.timings.map((x) => `${x.phase}:${x.phase === 'translation' ? x.rel.llm_ms : x.rel.first_partial_ms}ms`).join(' '),
);
check(
  'relay.timing: relay saw every audio frame (none dropped on a healthy path)',
  cold.timings.at(-1)?.frames?.in === Math.ceil(pcm.length / FRAME_BYTES) && cold.timings.at(-1)?.frames?.dropped_upstream === 0 && cold.timings.at(-1)?.frames?.dropped_pending === 0,
  JSON.stringify(cold.timings.at(-1)?.frames),
);
check('clean close after session.close', cold.closeInfo.code === 1000, JSON.stringify(cold.closeInfo));

const warmToken = await mint();
const warm = await streamClip(warmToken.token, 'warm');
check(
  'liveness (warm): first partial arrives BEFORE the clip finishes streaming',
  warm.firstPartialBeforeStreamEnd === true,
  `first partial ${warm.firstPartialMs} ms vs stream end ${warm.streamEndMs} ms`,
);
check(
  `latency (warm): first partial <= ${FIRST_PARTIAL_TARGET_MS} ms after first frame`,
  warm.firstPartialMs != null && warm.firstPartialMs <= FIRST_PARTIAL_TARGET_MS,
  `${warm.firstPartialMs} ms`,
);
warn(
  `latency (warm): final -> English <= ${EN_TARGET_MS} ms target (FAIL above ${EN_HARD_MS} ms)`,
  warm.enMs != null && warm.enMs <= EN_TARGET_MS,
  `${warm.enMs} ms${warm.enMs > EN_TARGET_MS ? ' (over target: LLM hop, see relay llm_ms)' : ''}`,
);
check(`latency (warm): final -> English below ${EN_HARD_MS} ms (regression guard)`, warm.enMs != null && warm.enMs <= EN_HARD_MS, `${warm.enMs} ms`);
check('live (warm): English still exact', warm.english === cold.english, JSON.stringify(warm.english));

// --- red run: reused token ---------------------------------------------------
const reuse = await outcome(open(happy.token));
check('RED reused token -> 4401', reuse.code === 4401, JSON.stringify(reuse));

// --- red run: no token -------------------------------------------------------
const noToken = await outcome(open(null));
check('RED /stt without token -> HTTP 401', noToken.http === 401, JSON.stringify(noToken));

// --- red run: forged signature ----------------------------------------------
const forged = `${happy.token.split('.')[0]}.${happy.expires_at}.${'A'.repeat(43)}`;
const badSig = await outcome(open(forged));
check('RED forged signature -> 4401', badSig.code === 4401, JSON.stringify(badSig));

// --- red run: expired token (wait out the real TTL) --------------------------
const wait = expiryRun.expires_at - Date.now() + 1500;
if (wait > 0) {
  console.log(`      waiting ${Math.ceil(wait / 1000)}s for the TTL to lapse…`);
  await sleep(wait);
}
const expired = await outcome(open(expiryRun.token));
check('RED expired token -> 4401', expired.code === 4401, JSON.stringify(expired));

// --- red run: disallowed / missing origin on /mint and /tts ------------------
for (const path of ['/mint', '/tts']) {
  const body = path === '/tts' ? JSON.stringify({ text: 'x' }) : undefined;
  const bad = await fetch(`${HTTP}${path}`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body,
  });
  check(`RED ${path} disallowed origin -> 403`, bad.status === 403, `HTTP ${bad.status}`);
  const none = await fetch(`${HTTP}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  check(`RED ${path} missing origin -> 403`, none.status === 403, `HTTP ${none.status}`);
}

// --- red run: burst over the per-IP rate limit -> 429 ------------------------
let burstStatus = 0;
let burstAt = 0;
for (let i = 1; i <= RATE_LIMIT_MAX + 2; i++) {
  const res = await fetch(`${HTTP}/mint`, { method: 'POST', headers: { Origin: ORIGIN } });
  if (res.status !== 200) {
    burstStatus = res.status;
    burstAt = i;
    break;
  }
}
check(
  `RED burst /mint over ${RATE_LIMIT_MAX}/window -> 429`,
  burstStatus === 429 && burstAt === RATE_LIMIT_MAX + 1,
  `HTTP ${burstStatus} at request ${burstAt}`,
);
const ttsLimited = await fetch(`${HTTP}/tts`, {
  method: 'POST',
  headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
  body: JSON.stringify({ text: 'x' }),
});
check('RED /tts over shared per-IP limit -> 429', ttsLimited.status === 429, `HTTP ${ttsLimited.status}`);
const retryAfter = Number(ttsLimited.headers.get('retry-after') || 1);
console.log(`      waiting ${retryAfter}s for the rate-limit window to reset…`);
await sleep(retryAfter * 1000 + 500);

// --- red runs against a LOCAL fixture relay (#7): no live service involved ----
// server/fake-upstream.mjs runs a scratch copy of relay.mjs whose upstream URL
// points at a fake AllModels socket, so the drop paths can be driven for real.
const LIMIT = 256 * 1024; // mirrors UPSTREAM_BUFFER_LIMIT / PENDING_LIMIT in relay.mjs
{
  // (1) slow upstream: handshake ok, then never reads -> relay drops audio upstream.
  const fx = await startFixtureRelay('slow');
  try {
    const m = await (await fetch(`${fx.url}/mint`, { method: 'POST', headers: { Origin: fx.origin } })).json();
    const sock = new WebSocket(`${fx.url}/stt?token=${encodeURIComponent(m.token)}`, { perMessageDeflate: false });
    await new Promise((r, j) => { sock.on('open', r); sock.on('error', j); });
    const frame = Buffer.alloc(FRAME_BYTES);
    const N = 8000; // 25.6 MB in ~1.5 s, far more than any kernel socket buffer holds
    for (let i = 0; i < N; i++) {
      sock.send(frame);
      if (i % 200 === 0) await sleep(0);
    }
    await sleep(1000);
    sock.close(1000, 'done');
    await new Promise((r) => sock.on('close', r));
    await sleep(500);
    const rec = timingLines(fx.logs()).at(-1);
    const f = rec?.frames;
    console.log(`      slow fixture: ${JSON.stringify(f)} · warn lines: ${(fx.logs().match(/dropped audio/g) || []).length}`);
    check(
      'RED slow upstream: relay drops audio (counted + logged), every frame accounted for',
      !!f && f.in === N && f.dropped_upstream > 0 && f.dropped_upstream + f.dropped_pending + f.up === N && /dropped audio \(dropped_upstream=/.test(fx.logs()),
      f ? `in ${f.in} = up ${f.up} + dropped_upstream ${f.dropped_upstream} + dropped_pending ${f.dropped_pending}` : 'no relay.timing line',
    );
    check(
      'RED slow upstream: upstream queue never grows past the limit (peak <= 256 KiB + 1 frame)',
      !!f && f.peak_upstream_buffered <= LIMIT + FRAME_BYTES,
      `peak ${f?.peak_upstream_buffered} B`,
    );
  } finally {
    await fx.stop();
  }
}
{
  // (2) stalled upstream: accepts TCP, never completes the upgrade -> the relay's
  // handshake timeout must surface as relay.error + a clear close within the timeout.
  const fx = await startFixtureRelay('stalled');
  try {
    const m = await (await fetch(`${fx.url}/mint`, { method: 'POST', headers: { Origin: fx.origin } })).json();
    const sock = new WebSocket(`${fx.url}/stt?token=${encodeURIComponent(m.token)}`, { perMessageDeflate: false });
    const t0 = Date.now();
    const events = [];
    sock.on('message', (d) => events.push({ t: Date.now() - t0, ev: JSON.parse(d.toString()) }));
    const closed = new Promise((r) => sock.on('close', (code, reason) => r({ t: Date.now() - t0, code, reason: reason.toString() })));
    await new Promise((r, j) => { sock.on('open', r); sock.on('error', j); });
    for (let i = 0; i < 300; i++) sock.send(Buffer.alloc(FRAME_BYTES)); // 960 KB while upstream is still connecting
    const c = await closed;
    await sleep(300);
    const rec = timingLines(fx.logs()).at(-1);
    const err = events.find((e) => e.ev.type === 'relay.error');
    console.log(`      stalled fixture: relay.error at ${err?.t} ms "${err?.ev.error}" · close ${JSON.stringify(c)} · frames ${JSON.stringify(rec?.frames)}`);
    check(
      'RED stalled upstream: relay.error forwarded, then close 1011 with a clear reason, within the 10 s open timeout (+2 s)',
      !!err && typeof err.ev.error === 'string' && /upstream/i.test(err.ev.error) && err.t < c.t && c.code === 1011 && /upstream/.test(c.reason) && c.t <= 12_000,
      JSON.stringify(c),
    );
    check(
      'RED stalled upstream: audio queued while upstream connects is capped (pending drops counted)',
      !!rec && rec.frames.dropped_pending > 0 && rec.frames.up === 0 && rec.frames.in === 300,
      JSON.stringify(rec?.frames),
    );
  } finally {
    await fx.stop();
  }
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
