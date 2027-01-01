// One reviewer command for every proof harness (issue #12).
//
//   npm run verify                 # all seven harnesses against the LIVE relay
//   PUBLIC_URL=http://127.0.0.1:8899 npm run verify   # against a local relay
//
// Runs the harnesses SEQUENTIALLY in one node process each, tees their output,
// counts PASS/FAIL lines per harness and exits non-zero if any harness fails.
// Safe to run twice: every harness is individually safe to run twice.
//
// Rate-window spacing: /mint and /tts share a per-IP 60-requests-per-60 s fixed
// window on the live relay. Only verify.mjs deliberately bursts past the limit,
// and it waits the window out itself before exiting (so the next harness starts
// clean). Before ANY harness flagged `bursts`, this runner additionally waits
// out the remaining window since the previous harness ended, and prints the
// wait. The other harnesses use a handful of mints/tts calls each and run for
// over a minute, so their requests age out of the fixed window between runs.
//
// Scratch: set VERIFY_SCRATCH=<dir> to place every harness's scratch dir under
// one base (e.g. the big volume); each harness's own *_SCRATCH var still wins
// if set explicitly. Needs google-chrome-stable on PATH (CHROME_BIN to override).
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RATE_WINDOW_MS = 60_000; // relay default RATE_LIMIT_WINDOW_MS
const SETTLE_MS = 2_000; // let Chrome/relay sockets fully close between harnesses
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HARNESSES = [
  // verify.mjs first: it is the only one that bursts past 60/min, and it leaves
  // a clean window behind it (waits out Retry-After before exiting).
  { name: 'verify', script: 'server/verify.mjs', bursts: true },
  { name: 'verify-mic', script: 'server/verify-mic.mjs', scratch: 'MIC_SCRATCH' },
  { name: 'verify-socket', script: 'server/verify-socket.mjs', scratch: 'SOCKET_SCRATCH' },
  { name: 'verify-captions', script: 'server/verify-captions.mjs', scratch: 'CAPTIONS_SCRATCH' },
  { name: 'verify-wakelock', script: 'server/verify-wakelock.mjs', scratch: 'WAKELOCK_SCRATCH' },
  { name: 'verify-reconnect', script: 'server/verify-reconnect.mjs', scratch: 'RECONNECT_SCRATCH' },
  { name: 'verify-tts', script: 'server/verify-tts.mjs', scratch: 'TTS_SCRATCH' },
];

function runOne(harness) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    if (process.env.VERIFY_SCRATCH && harness.scratch && !env[harness.scratch]) {
      env[harness.scratch] = process.env.VERIFY_SCRATCH;
    }
    const child = spawn(process.execPath, [harness.script], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const started = Date.now();
    const onData = (d) => {
      out += d.toString();
      process.stdout.write(d);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      console.log(`FAIL  ${harness.name} could not start — ${err.message}`);
      resolve({ ...harness, pass: 0, fail: 1, code: 1, seconds: (Date.now() - started) / 1000 });
    });
    child.on('close', (code) => {
      const pass = (out.match(/^PASS {2}/gm) || []).length;
      const fail = (out.match(/^FAIL {2}/gm) || []).length;
      resolve({ ...harness, pass, fail, code: code ?? 1, seconds: (Date.now() - started) / 1000 });
    });
  });
}

console.log(`verify-all: ${HARNESSES.length} harnesses, sequential, target ${process.env.PUBLIC_URL || '(default: live HTTPS relay)'}`);
if (process.env.VERIFY_SCRATCH) {
  mkdirSync(process.env.VERIFY_SCRATCH, { recursive: true });
  console.log(`verify-all: scratch base ${process.env.VERIFY_SCRATCH}`);
}

const results = [];
let lastEnd = 0;
let failed = false;
for (const harness of HARNESSES) {
  // Keep the shared /mint+/tts window clean before a harness that bursts.
  if (harness.bursts && lastEnd) {
    const wait = RATE_WINDOW_MS - (Date.now() - lastEnd);
    if (wait > 0) {
      console.log(`\nverify-all: waiting ${(wait / 1000).toFixed(0)}s so the shared /mint+/tts rate window is clean before ${harness.name}…`);
      await sleep(wait);
    }
  }
  console.log(`\n================ ${harness.name} ================`);
  const result = await runOne(harness);
  results.push(result);
  if (result.code !== 0 || result.fail > 0) failed = true;
  lastEnd = Date.now();
  if (harness !== HARNESSES[HARNESSES.length - 1]) await sleep(SETTLE_MS);
}

console.log('\n================ SUMMARY ================');
for (const r of results) {
  const ok = r.code === 0 && r.fail === 0;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(18)} ${String(r.pass).padStart(3)} passed, ${String(r.fail).padStart(2)} failed, exit ${r.code}, ${r.seconds.toFixed(0)}s`,
  );
}
const totalPass = results.reduce((n, r) => n + r.pass, 0);
const totalFail = results.reduce((n, r) => n + r.fail, 0);
console.log(`verify-all: ${totalPass} passed, ${totalFail} failed across ${results.length} harnesses`);
console.log(failed ? 'verify-all: FAILURES — see the harness sections above' : 'verify-all: ALL HARNESSES PASSED');
process.exit(failed ? 1 : 0);
