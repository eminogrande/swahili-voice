// Proof harness for issue #2. Safe to run twice: every run mints fresh tokens.
//   node server/verify.mjs            # uses PORT or 8787
//   PORT=8801 node server/verify.mjs
// Takes ~65 s because the expired-token red run waits out the real 60 s TTL.
// Requires the relay to be running and the master key file to exist (for the offline grep).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const PORT = Number(process.env.PORT || 8787);
const HTTP = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FRAME_BYTES = 3200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function mint() {
  const res = await fetch(`${HTTP}/mint`, { method: 'POST' });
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

// --- mint -------------------------------------------------------------------
const expiryRun = await mint(); // minted first, tested last (waits out the TTL)
const happy = await mint();
check(
  'mint returns token + expires_at',
  typeof happy.token === 'string' && happy.expires_at > Date.now(),
  `ttl ${Math.round((happy.expires_at - Date.now()) / 1000)}s`,
);

// --- happy path: stream the bundled Swahili clip ------------------------------
const pcm = readFileSync(join(ROOT, 'public/test/sw16.pcm'));
const sock = open(happy.token);
const partials = [];
let swFinal = null;
let english = null;
const done = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout waiting for translation.final')), 45_000);
  sock.on('message', (data) => {
    let ev;
    try {
      ev = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (ev.type === 'stt.transcript.partial') partials.push(ev.text);
    if (ev.type === 'stt.transcript.final') swFinal = ev.text;
    if (ev.type === 'translation.final') {
      english = ev.en;
      clearTimeout(t);
      resolve();
    }
    if (ev.type === 'translation.error' || ev.type === 'relay.error') {
      clearTimeout(t);
      reject(new Error(ev.error));
    }
  });
  sock.on('error', reject);
});
await new Promise((r, j) => {
  sock.on('open', r);
  sock.on('error', j);
});
const t0 = Date.now();
for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
  sock.send(pcm.subarray(i, i + FRAME_BYTES));
  await sleep(100);
}
sock.send(JSON.stringify({ type: 'stt.audio.commit' }));
await done;
console.log(`      partials: ${partials.length} (first "${partials[0] ?? ''}" at ${Date.now() - t0} ms)`);
console.log(`      sw final: ${swFinal}`);
console.log(`      en final: ${english}`);
check('live: Swahili partials + final', partials.length > 0 && !!swFinal);
check('live: translation.final English', typeof english === 'string' && english.length > 0);
const closed = outcome(sock);
sock.send(JSON.stringify({ type: 'stt.session.close' }));
const closeInfo = await closed;
check('clean close after session.close', closeInfo.code === 1000, JSON.stringify(closeInfo));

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

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);