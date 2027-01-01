// Test-only fixture for the issue #7 red runs (used by verify.mjs and verify-mic.mjs).
// No new dependency: node:net + node:crypto + the relay's own `ws`.
//
// Starts a COPY of server/relay.mjs whose STT_URL points at a local fake AllModels
// upstream, so the relay's drop and failure paths can be driven deterministically
// without touching the real provider or the live service. The copy is written to a
// scratch dir (never the repo) and killed on stop().
//
//   mode 'stalled': the fake upstream accepts TCP and never answers the upgrade.
//                   -> relay: handshake timeout -> relay.error + close 1011.
//   mode 'slow':    the fake upstream completes the WebSocket handshake and then
//                   never reads. -> relay: upstream.bufferedAmount grows -> drops.
//   mode 'nopong':  completes the handshake, reads and discards, never answers a ping.
//                   -> relay (issue #10): upstream heartbeat timeout -> close 1011.
//   mode 'count':   a real `ws` server that completes the handshake, answers pings and
//                   COUNTS what the relay forwards (binary frames, JSON types, pings).
//                   -> issue #10 red run: {type:'ping'} must never appear upstream.
//
// The master key is still read by the copied relay (same file, same rules); the fake
// upstream never sees it because it never completes a real session.
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RELAY_SRC = join(ROOT, 'server/relay.mjs');
const PUBLIC_DIR = join(ROOT, 'public');
const UPSTREAM_LITERAL = "'wss://api.allmodels.io/v1/stt?model=soniox/stt-rt-v6&audio_format=pcm_16000'";
const VOLUME_SCRATCH = '/mnt/HC_Volume_107808644/scratch';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** WebSocket accept key for a client's Sec-WebSocket-Key (RFC 6455). */
function acceptKey(key) {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

/**
 * Issue #10: a counting upstream. A real `ws` server (so it answers protocol pings)
 * that records every frame the relay forwards, by kind and JSON type.
 */
function startCountingUpstream() {
  return new Promise((resolve, reject) => {
    const connections = new Set();
    const counts = { binary: 0, text: 0, types: {}, pings: 0, pongs: 0 };
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
    wss.on('error', reject);
    wss.on('connection', (ws, req) => {
      connections.add(req.socket);
      req.socket.on('close', () => connections.delete(req.socket));
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          counts.binary++;
          return;
        }
        counts.text++;
        try {
          const type = JSON.parse(data.toString())?.type ?? '(no type)';
          counts.types[type] = (counts.types[type] || 0) + 1;
        } catch {
          counts.types['(unparsable)'] = (counts.types['(unparsable)'] || 0) + 1;
        }
      });
      ws.on('ping', () => counts.pings++);
      ws.on('pong', () => counts.pongs++);
    });
    wss.on('listening', () =>
      resolve({
        port: wss.address().port,
        connections,
        counts,
        close: () => new Promise((r) => wss.close(() => r())),
      }),
    );
  });
}

/**
 * Starts the fake upstream in `mode`. Resolves with { port, close, connections }.
 */
export function startFakeUpstream(mode) {
  if (mode === 'count') return startCountingUpstream();
  return new Promise((resolve, reject) => {
    const connections = new Set();
    const server = createServer((sock) => {
      connections.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => connections.delete(sock));
      if (mode === 'stalled') return; // accept, then silence: the upgrade never completes
      // 'slow': answer the upgrade once, then stop reading so the sender backs up.
      // 'nopong': answer it and keep reading, but never write anything back (no pong).
      let answered = false;
      sock.once('data', (chunk) => {
        if (answered) return;
        answered = true;
        const m = /Sec-WebSocket-Key:\s*(\S+)/i.exec(chunk.toString());
        sock.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${acceptKey(m ? m[1] : '')}\r\n` +
            '\r\n',
        );
        if (mode === 'nopong') sock.resume(); // read and discard, never answer a ping
        else sock.pause(); // never read another byte
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        connections,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    );
  });
}

/**
 * Runs a patched copy of the relay against the fake upstream.
 * Resolves with { url, origin, port, logs(), stop() }.
 */
export async function startFixtureRelay(mode, { scratchBase } = {}) {
  const base = scratchBase || (existsSync(VOLUME_SCRATCH) ? VOLUME_SCRATCH : tmpdir());
  const scratch = mkdtempSync(join(base, 'swahili-fixture-'));
  const upstream = await startFakeUpstream(mode);
  const port = await freePort();

  // Patch ONLY the upstream URL literal. Fail loudly if the relay source moved on.
  const src = readFileSync(RELAY_SRC, 'utf8');
  if (!src.includes(UPSTREAM_LITERAL)) {
    throw new Error(`fixture: STT_URL literal not found in server/relay.mjs; update fake-upstream.mjs`);
  }
  const patched = src.replace(UPSTREAM_LITERAL, `'ws://127.0.0.1:${upstream.port}/stt'`);
  mkdirSync(join(scratch, 'server'));
  writeFileSync(join(scratch, 'server/relay.mjs'), patched);
  symlinkSync(PUBLIC_DIR, join(scratch, 'public'));
  // The copy lives in scratch, so give it a symlink to the repo's node_modules for `ws`.
  symlinkSync(join(ROOT, 'node_modules'), join(scratch, 'node_modules'));

  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [join(scratch, 'server/relay.mjs')], {
    cwd: scratch,
    env: { ...process.env, PORT: String(port), ALLOWED_ORIGINS: origin },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  for (let i = 0; i < 100; i++) {
    if (/relay listening/.test(logs)) break;
    if (child.exitCode != null) break;
    await sleep(100);
  }
  if (!/relay listening/.test(logs)) {
    try { child.kill('SIGKILL'); } catch {}
    throw new Error(`fixture relay did not start:\n${logs}`);
  }

  const stop = async () => {
    for (const c of upstream.connections) c.destroy();
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { child.kill('SIGKILL'); } catch {}
    await upstream.close();
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  };
  return { url: origin, origin, port, upstreamPort: upstream.port, counts: upstream.counts, logs: () => logs, stop };
}

/** Parses the per-session `relay.timing {...}` lines out of the fixture's stdout. */
export function timingLines(logs) {
  const out = [];
  for (const line of logs.split('\n')) {
    const i = line.indexOf('relay.timing {');
    if (i < 0) continue;
    try {
      out.push(JSON.parse(line.slice(i + 'relay.timing '.length)));
    } catch {}
  }
  return out;
}
