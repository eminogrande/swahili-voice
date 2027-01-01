// Swahili Live — thin relay (issue #2).
//
// Holds the AllModels master key server-side. The browser gets only a short-lived,
// single-use relay token from POST /mint, and opens /stt?token=... with it.
//
//   browser --PCM--> relay --PCM(Bearer master key)--> AllModels /v1/stt
//   browser <--JSON-- relay <--JSON-- AllModels
//                     relay --final Swahili--> fast LLM --> translation.final
//
// Only dependency: ws. Static frontend lives in ../public.
import { createServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const PORT = Number(process.env.PORT || 8787);
// Loopback only: issue #3 fronts this with Caddy over HTTPS for phones.
const HOST = '127.0.0.1';
// Comma-separated Origin allowlist for /mint and /tts. Default keeps local dev working.
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || `http://localhost:${PORT},http://127.0.0.1:${PORT}`)
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean),
);
// Per-IP limit shared by /mint and /tts (in memory, fixed window).
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 60);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000);
const KEY_FILE = '/root/.local/share/allmodels-io/api_key';
const API = 'https://api.allmodels.io';
const STT_URL =
  'wss://api.allmodels.io/v1/stt?model=soniox/stt-rt-v6&audio_format=pcm_16000' +
  '&language=sw&provider_options[enable_endpoint_detection]=true';
const LLM_MODEL = 'deepseek/deepseek-v4.1-flash-ultrafast';
const TTS_MODEL = 'soniox/tts-rt-v2';
const TTS_VOICE = 'Adrian';
const TOKEN_TTL_MS = 60_000;
const SECRET = process.env.RELAY_SECRET || randomBytes(32).toString('hex');
const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const CONTROL_TYPES = new Set(['stt.audio.commit', 'stt.audio.clear', 'stt.session.close']);
// Issue #7 backpressure: audio is dropped, never queued without bound. 256 KiB is
// ~80 frames = 8 s of audio, far more than any live jitter needs. Constants, not knobs.
const UPSTREAM_BUFFER_LIMIT = 256 * 1024;
const PENDING_LIMIT = 256 * 1024;
// Issue #10 heartbeat: WebSocket protocol pings to the upstream keep NAT bindings alive
// on an idle session. A ping still unanswered when the next one is due means the upstream
// is dead (two intervals, ~40 s): the client is closed with a clear reason instead of
// waiting for a TCP timeout. Constant, not a knob.
const UPSTREAM_PING_MS = 20_000;
let sessionSeq = 0;

// --- master key (never logged, never sent to a client) -----------------------
let MASTER_KEY = '';
try {
  MASTER_KEY = readFileSync(KEY_FILE, 'utf8').trim();
} catch (err) {
  console.error(`relay: cannot read master key at ${KEY_FILE}: ${err.code || err.message}`);
  process.exit(1);
}
if (!MASTER_KEY) {
  console.error(`relay: master key file ${KEY_FILE} is empty`);
  process.exit(1);
}

// --- single-use tokens -------------------------------------------------------
/** id -> { expires: epoch ms, used: boolean } */
const tokens = new Map();

function mintToken() {
  const id = randomBytes(16).toString('hex');
  const expires = Date.now() + TOKEN_TTL_MS;
  const payload = `${id}.${expires}`;
  const sig = createHmac('sha256', SECRET).update(payload).digest('base64url');
  tokens.set(id, { expires, used: false });
  return { token: `${payload}.${sig}`, expires_at: expires };
}

/** Returns null when the token is accepted (and marks it used), else a reason. */
function consumeToken(token) {
  if (typeof token !== 'string' || !token) return 'missing token';
  const parts = token.split('.');
  if (parts.length !== 3) return 'malformed token';
  const [id, exp, sig] = parts;
  const expected = createHmac('sha256', SECRET).update(`${id}.${exp}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return 'bad signature';
  const rec = tokens.get(id);
  if (!rec) return 'unknown token';
  if (rec.used) return 'token already used';
  if (Number(exp) !== rec.expires || Date.now() > rec.expires) return 'token expired';
  rec.used = true; // synchronous: two racing upgrades cannot both pass
  return null;
}

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [id, rec] of tokens) if (now > rec.expires) tokens.delete(id);
  for (const [ip, rec] of rate) if (now >= rec.reset) rate.delete(ip);
}, 30_000);
sweeper.unref();

// --- abuse guard for the unauthenticated endpoints (/mint, /tts) ------------
/** ip -> { count, reset } fixed-window counter */
const rate = new Map();

function requestOrigin(req) {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin) return origin.replace(/\/$/, '');
  const referer = req.headers.referer;
  if (typeof referer !== 'string' || !referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function clientIp(req) {
  // Behind the loopback Caddy front, Caddy overwrites X-Forwarded-For with the
  // real client IP (Caddyfile sets header_up X-Forwarded-For {remote_host}).
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',');
    return parts[parts.length - 1].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

/** Returns 0 when allowed, else Retry-After seconds. */
function rateLimit(req) {
  const now = Date.now();
  const ip = clientIp(req);
  let rec = rate.get(ip);
  if (!rec || now >= rec.reset) {
    rec = { count: 0, reset: now + RATE_LIMIT_WINDOW_MS };
    rate.set(ip, rec);
  }
  rec.count++;
  if (rec.count > RATE_LIMIT_MAX) return Math.max(1, Math.ceil((rec.reset - now) / 1000));
  return 0;
}

/** Origin allowlist then per-IP rate limit; writes 403/429 and returns false when blocked. */
function guarded(req, res) {
  const origin = requestOrigin(req);
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    json(res, 403, { error: 'origin not allowed' });
    return false;
  }
  const retry = rateLimit(req);
  if (retry) {
    res.setHeader('Retry-After', String(retry));
    json(res, 429, { error: 'rate limit exceeded' });
    return false;
  }
  return true;
}

// --- AllModels HTTP hops -----------------------------------------------------
async function translate(sw) {
  const res = await fetch(`${API}/oai/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${MASTER_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [
        { role: 'system', content: 'Translate Swahili to English. Output only the English translation.' },
        { role: 'user', content: sw },
      ],
      temperature: 0,
      max_tokens: 1024, // reasoning model: keep headroom so English is not truncated
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`translate HTTP ${res.status}`);
  const json = await res.json();
  const en = json?.choices?.[0]?.message?.content?.trim();
  if (!en) throw new Error('translate returned empty content');
  return en;
}

async function speech(text) {
  const res = await fetch(`${API}/oai/audio/speech`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${MASTER_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: TTS_MODEL, voice: TTS_VOICE, input: text }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`tts HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// --- static files ------------------------------------------------------------
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.pcm': 'application/octet-stream',
  '.mp3': 'audio/mpeg',
  '.md': 'text/plain; charset=utf-8',
};

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return json(res, 400, { error: 'bad path' });
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = join(PUBLIC_DIR, normalize(rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + sep)) return json(res, 403, { error: 'forbidden' });
  let data;
  try {
    data = await readFile(file);
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

// --- HTTP --------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'POST' && url.pathname === '/mint') {
      if (!guarded(req, res)) return;
      return json(res, 200, mintToken());
    }
    if (req.method === 'POST' && url.pathname === '/tts') {
      if (!guarded(req, res)) return;
      let body;
      try {
        body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'invalid JSON body' });
      }
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > 2000) return json(res, 400, { error: 'text required (1..2000 chars)' });
      let mp3;
      try {
        mp3 = await speech(text);
      } catch (err) {
        return json(res, 502, { error: String(err.message || err) });
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length, 'Cache-Control': 'no-store' });
      return res.end(mp3);
    }
    if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(req, res, url.pathname);
    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    console.error('relay: request failed:', err.message);
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
    else res.end();
  }
});

// --- WebSocket bridge --------------------------------------------------------
// perMessageDeflate is off on both hops: PCM frames are incompressible-ish and zlib
// per 100 ms frame only burns CPU and adds a flush stall. (ws CLIENTS default to true.)
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/stt') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const token = url.searchParams.get('token');
  if (!token) {
    // No credential at all: reject before the WebSocket handshake.
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const rejected = consumeToken(token);
  // Complete the handshake even on rejection so the client sees close code 4401.
  wss.handleUpgrade(req, socket, head, (client) => {
    if (rejected) {
      client.close(4401, rejected);
      return;
    }
    bridge(client);
  });
});

function bridge(client) {
  const session = `s${++sessionSeq}`;
  // Issue #7: one timing record per session. Epoch ms; `rel` derives the spans.
  const t = {
    client_open: Date.now(),
    upstream_open: null,
    first_audio_in: null,
    first_partial_out: null,
    final_out: null,
    translation_out: null,
  };
  const frames = { in: 0, up: 0, dropped_upstream: 0, dropped_pending: 0, peak_upstream_buffered: 0 };
  let pendingBytes = 0;
  let logged = false;
  const upstream = new WebSocket(STT_URL, {
    headers: { Authorization: `Bearer ${MASTER_KEY}` },
    handshakeTimeout: 10_000,
    perMessageDeflate: false,
  });
  const pending = [];
  let upstreamOpen = false;
  let closed = false;
  let tail = Promise.resolve(); // keep translations in sentence order
  // Issue #10: one outstanding upstream ping at a time; a pong clears it.
  let awaitingPong = false;
  let pingTimer = null;

  const send = (obj) => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(obj));
  };
  const span = (a, b) => (a != null && b != null ? a - b : null);
  const rel = () => ({
    upstream_open_ms: span(t.upstream_open, t.client_open),
    first_audio_in_ms: span(t.first_audio_in, t.client_open),
    // How long the first audio frame sat in the pending queue before upstream opened.
    upstream_queue_ms:
      t.first_audio_in != null && t.upstream_open != null
        ? Math.max(0, t.upstream_open - t.first_audio_in)
        : null,
    first_partial_ms: span(t.first_partial_out, t.first_audio_in),
    final_ms: span(t.final_out, t.first_audio_in),
    translation_ms: span(t.translation_out, t.first_audio_in),
    llm_ms: span(t.translation_out, t.final_out),
  });
  const timing = (phase) => ({
    type: 'relay.timing',
    phase,
    session,
    t: { ...t },
    rel: rel(),
    frames: { ...frames },
    upstream_buffered: upstream.bufferedAmount,
  });
  /** Exactly one line per session, whatever ended it. */
  const logSession = (endedBy) => {
    if (logged) return;
    logged = true;
    console.log(
      `relay.timing ${JSON.stringify({
        session,
        ended_by: endedBy,
        t,
        rel: rel(),
        frames,
        duration_ms: Date.now() - t.client_open,
      })}`,
    );
  };
  const dropAudio = (kind, buffered) => {
    frames[kind]++;
    const n = frames[kind];
    if (n === 1 || n % 50 === 0) {
      console.warn(
        `relay: ${session} dropped audio (${kind}=${n}, buffered=${buffered} B, limit=${kind === 'dropped_upstream' ? UPSTREAM_BUFFER_LIMIT : PENDING_LIMIT} B)`,
      );
    }
  };
  const dropUpstream = () => {
    if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
    else if (upstream.readyState === WebSocket.OPEN) {
      // A backed-up socket would hold the close frame for up to 30 s; cut it instead.
      if (upstream.bufferedAmount > 0) upstream.terminate();
      else upstream.close(1000, 'client gone');
    }
  };
  const shutdown = (code, reason, endedBy) => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    dropUpstream();
    logSession(endedBy || reason);
    if (client.readyState === WebSocket.OPEN) client.close(code, reason);
    else if (client.readyState === WebSocket.CONNECTING) client.terminate();
  };

  upstream.on('pong', () => {
    awaitingPong = false;
  });

  upstream.on('open', () => {
    upstreamOpen = true;
    t.upstream_open = Date.now();
    // Keep the upstream reachable while the user is silent (issue #10).
    pingTimer = setInterval(() => {
      if (closed || upstream.readyState !== WebSocket.OPEN) return;
      if (awaitingPong) {
        const why = 'upstream heartbeat timeout (no pong)';
        send({ type: 'relay.error', error: why });
        shutdown(1011, why, 'upstream heartbeat timeout');
        return;
      }
      awaitingPong = true;
      try {
        upstream.ping();
      } catch {
        shutdown(1011, 'upstream ping failed', 'upstream ping failed');
      }
    }, UPSTREAM_PING_MS);
    // Flush immediately, in order, before anything else can be sent.
    for (const item of pending) {
      upstream.send(item);
      if (typeof item !== 'string') frames.up++;
    }
    pending.length = 0;
    pendingBytes = 0;
  });

  upstream.on('message', (data, isBinary) => {
    if (isBinary || closed) return;
    const text = data.toString();
    if (client.readyState === WebSocket.OPEN) client.send(text);
    let ev;
    try {
      ev = JSON.parse(text);
    } catch {
      return;
    }
    if (ev?.type === 'stt.transcript.partial' && t.first_partial_out == null) {
      t.first_partial_out = Date.now();
      send(timing('first_partial'));
    }
    if (ev?.type === 'stt.transcript.final' && typeof ev.text === 'string' && ev.text.trim()) {
      const sw = ev.text;
      if (t.final_out == null) t.final_out = Date.now();
      tail = tail.then(async () => {
        try {
          const en = await translate(sw);
          const first = t.translation_out == null;
          if (first) t.translation_out = Date.now();
          send({ type: 'translation.final', sw, en });
          if (first) send(timing('translation'));
        } catch (err) {
          send({ type: 'translation.error', sw, error: String(err.message || err) });
        }
      });
    }
  });

  upstream.on('close', (code, reason) => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    // 1005/1006/1015 cannot be sent on the wire; map anything unusual to 1011.
    const out = code === 1000 ? 1000 : 1011;
    const why = `upstream ${code} ${reason}`.slice(0, 120);
    // Mid-stream failure: tell the client what happened before closing (issue #7).
    if (out !== 1000) send({ type: 'relay.error', error: why });
    logSession(`upstream close ${code}`);
    if (client.readyState === WebSocket.OPEN) client.close(out, why);
  });

  upstream.on('error', (err) => {
    const why = String(err.message || err);
    send({ type: 'relay.error', error: `upstream error: ${why}` });
    shutdown(1011, `upstream error: ${why}`.slice(0, 120), 'upstream error');
  });

  client.on('message', (data, isBinary) => {
    if (closed) return;
    if (isBinary) {
      frames.in++;
      if (t.first_audio_in == null) t.first_audio_in = Date.now();
      if (upstreamOpen) {
        const buffered = upstream.bufferedAmount;
        if (buffered > frames.peak_upstream_buffered) frames.peak_upstream_buffered = buffered;
        // Slow upstream: drop this frame rather than grow an unbounded queue.
        if (buffered > UPSTREAM_BUFFER_LIMIT) {
          dropAudio('dropped_upstream', buffered);
          return;
        }
        frames.up++;
        upstream.send(data);
      } else if (pendingBytes + data.length > PENDING_LIMIT) {
        dropAudio('dropped_pending', pendingBytes);
      } else {
        pending.push(data);
        pendingBytes += data.length;
      }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    // Issue #10 app-level keepalive: answered here, NEVER forwarded upstream.
    if (msg?.type === 'ping') {
      send({ type: 'pong' });
      return;
    }
    if (!CONTROL_TYPES.has(msg?.type)) return;
    const frame = JSON.stringify({ type: msg.type });
    if (upstreamOpen) upstream.send(frame);
    else pending.push(frame);
  });

  client.on('close', () => shutdown(1000, 'client closed', 'client closed'));
  client.on('error', () => shutdown(1011, 'client error', 'client error'));
}

server.listen(PORT, HOST, () => {
  console.log(`relay listening on http://${HOST}:${PORT}`);
  console.log(`master key loaded from ${KEY_FILE} (server-side only), token TTL ${TOKEN_TTL_MS / 1000}s`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const ws of wss.clients) ws.terminate();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}