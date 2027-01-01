<img src="assets/icon.svg" width="64" height="64" alt="">

# swahili-voice

**Swahili Live** — a phone web app that listens to Swahili audio and auto-translates everything into
English as fast as possible. Live captions, installable PWA, optional spoken English output.

## Route decision (proven)

**2-hop on AllModels, one billing account:** `soniox/stt-rt-v6` live Swahili STT → fast LLM English translation.

The AllModels Soniox route does **not** expose native translation (no `translation`/`target_language`
option; nested passthrough is rejected 400, flat passthrough is silently dropped). True 1-hop native
translation needs **Soniox direct** with a separate Soniox key. The audio/socket/caption layer is kept
provider-agnostic so Soniox direct can be swapped in later as a config change.

Full evidence and reproduce commands: [`docs/INVESTIGATION.md`](docs/INVESTIGATION.md).

```mermaid
flowchart LR
  Mic[Phone mic 16kHz PCM] --> WS[AllModels /v1/stt WebSocket]
  WS -->|Swahili partials + finals| Cap[Live caption UI]
  WS -->|finalized sentence| LLM[Fast LLM translate]
  LLM -->|English| Cap
  Cap -. optional .-> TTS[TTS voice out]
```

## Layout

- `server/relay.mjs` — thin relay: token mint, `/stt` WebSocket bridge, `/tts` proxy, static files, origin/rate guard.
- `server/verify.mjs` — proof harness (`node server/verify.mjs` local or `PUBLIC_URL=https://… node server/verify.mjs`), safe to run repeatedly.
- `server/verify-mic.mjs` — mic proof harness (issue #5): offline worklet maths + headless Chrome with a fake microphone, safe to run repeatedly.
- `server/verify-socket.mjs` — socket proof harness (issue #6): clip/mic auth, 4401 re-mint red runs, zero-gain sink, offline service-worker shell.
- `public/` — static harness (`index.html`, `app.js`, `socket.js` relay socket, `audio.js` mic capture, `pcm-worklet.js` resampler, `style.css`), `public/icons/` PWA icons, `public/manifest.webmanifest`, `public/sw.js`, `public/test/sw16.pcm` test clip.
- `deploy.sh` — deploys the current checkout to `/srv/swahili-voice` and restarts `swahili-relay`.
- `docs/INVESTIGATION.md` — API probe proof + route decision.
- `docs/WORKERS.md` — how workers pick up and run the issue backlog.
- `assets/` — icon.
- App code lands per issue (PWA shell, mic, socket, captions, …). Static build, Capacitor-wrap-ready.

## Public HTTPS URL (issue #3)

**URL:** <https://swahili.178.105.82.203.sslip.io/> (stable across restarts; not an ephemeral tunnel).

How it is fronted:
- Existing **Caddy** on the VPS (ports 80/443, also fronts emin.de / passkey.nuri.com) has one added
  site block for `swahili.178.105.82.203.sslip.io`, reverse-proxying to `127.0.0.1:8801` with automatic
  Let's Encrypt TLS (TLS 1.3) and WebSocket upgrade passthrough. Other sites are untouched.
- The relay runs as the **systemd** unit `swahili-relay.service` (enabled, logs to journald) from
  `/srv/swahili-voice`, bound to loopback `127.0.0.1:8801` only.
- Hostname uses the public `sslip.io` wildcard DNS (`<name>.<box-ip>.sslip.io` → `178.105.82.203`);
  this avoids adding DNS/CDN credentials to the box and does not change on restart. Known limit: it
  depends on `sslip.io` resolving and on this VPS keeping `178.105.82.203`. If a first-party name is
  wanted later, point `swahili.emin.de` at the box and rename the Caddy site/hostname + README URL.

Abuse guard on the unauthenticated browser-facing endpoints (`POST /mint`, `POST /tts`):
- **Origin/Referer allowlist** — `ALLOWED_ORIGINS` (comma-separated, exact origins; default for local
  dev is `http://localhost:${PORT},http://127.0.0.1:${PORT}`). Missing/disallowed origin → **403**.
  Production service sets `ALLOWED_ORIGINS=https://swahili.178.105.82.203.sslip.io`.
- **Per-IP rate limit** — shared by `/mint` and `/tts`, in-memory fixed window (no new dependency):
  `RATE_LIMIT_MAX` (default 60) requests per `RATE_LIMIT_WINDOW_MS` (default 60000 ms) per client IP,
  over limit → **429** with `Retry-After`. Client IP is the last `X-Forwarded-For` entry; the relay is
  loopback-only and its Caddy block sets `X-Forwarded-For` to the real remote host, so spoofed headers
  do not bypass the limit.
- Relay tokens remain HMAC-signed, single-use, 60 s TTL.

Proven for #3: `curl -I` → HTTP 200 + valid Let's Encrypt cert (issuer `YE2`, SAN matches host);
headless Chrome load shows `https:`, `window.isSecureContext === true`, `navigator.mediaDevices`
present, TLS 1.3 h2 200, no certificate/mixed-content/network-failure errors; red runs below; and the
full harness over the public URL (mint → WS `/stt` → Swahili partials/final → English) passes, with
`en final: How are you? I want to go to the market today to buy fruit.`

Unverified: real phone test on GrapheneOS Vanadium and iOS Safari (no phone in build environment).
Mic capture over public HTTPS is machine-verified in issue #5 (see below); the real phone mic is not.

### Run the relay locally / dev

```bash
npm install
npm start            # http://localhost:8787  (PORT=8801 npm start to change port)
```

Open <http://localhost:8787> (loopback is a secure context) and press **Test clip** — it streams the
bundled Swahili clip through the relay and renders the English translation. No mic needed.
For local dev no env is needed (localhost origin allowed by default); to run with a custom public
origin set `ALLOWED_ORIGINS=https://your.host`.

### Deploy

```bash
./deploy.sh
```

Syncs git-tracked files from the current checkout to `/srv/swahili-voice` (preserving `.git` and
`node_modules`), runs `npm ci --omit=dev` there, restarts `systemctl restart swahili-relay`, and
smoke-checks the public URL (`curl` expecting HTTP 200). Safe to run twice.

### PWA / install

- `public/manifest.webmanifest` — name/short_name `Swahili Live`, `start_url`/`scope` `/`,
  `display: standalone`, 192/512 PNG icons (512 also maskable), theme/background `#0d1117`.
- `public/sw.js` — caches the static shell (`/`, `index.html`, `app.js`, `socket.js`, `audio.js`,
  `style.css`, `pcm-worklet.js`, manifest, icons) cache-first. Passes everything else to the network
  and never intercepts `/mint`, `/stt`, `/tts`. Registered from `index.html` when `serviceWorker`
  exists and `window.isSecureContext`. Cache name is `swahili-live-shell-v3` (bumped in issue #6 so
  installed clients pick up `socket.js` and the refactored `app.js` + `audio.js`).
- `index.html` — manifest link, favicon links (fixes the old 404), `apple-touch-icon` (180x180), and
  iOS web-app meta tags (`apple-mobile-web-app-capable`, status bar style, title).
- Proven: manifest + icons served 200 with correct types, SW registers/controls page, Test clip still
  produces English with the SW active, no console errors (headless Chrome).
- **Unverified:** actual "Install app" on GrapheneOS Vanadium and "Add to Home Screen" on iOS Safari
  launching full-screen (needs a human phone).

### Relay architecture

```mermaid
flowchart LR
  B[Browser public/] -->|POST /mint| R[relay.mjs]
  B -->|WS /stt?token=…| R
  R -->|WS /v1/stt Bearer master key| STT[AllModels soniox/stt-rt-v6]
  STT -->|final Swahili| R
  R -->|POST /oai/chat/completions| LLM[fast LLM]
  R -->|translation.final| B
  B -->|POST /tts| R
  R -->|POST /oai/audio/speech| TTS[soniox/tts-rt-v2]
```

- `POST /mint` → `{token, expires_at}`: HMAC-signed, single-use, 60 s TTL, tracked in memory.
- `GET /stt?token=…` (WebSocket): accepted only for a live unused token (else close **4401**; no token =
  HTTP **401**). Pipes binary 3200-byte PCM frames upstream, forwards `stt.*` events, and on each
  `stt.transcript.final` calls the LLM and emits `{"type":"translation.final","sw","en"}`.
- `POST /tts {text}` → `audio/mpeg` (issue #11 will use it).
- Binds **127.0.0.1** only; fronted by Caddy over public HTTPS (see above).
- The relay secret is random per boot unless `RELAY_SECRET` is set (tokens then survive restarts).

### Socket module (issue #6)

`public/socket.js` owns the whole credential/socket lifecycle, provider-agnostic, no DOM:

```js
const handle = connect({ onEvent, onStatus });
await handle.opened;        // resolves once the socket is open, rejects on terminal failure
handle.send(frame);         // no-op unless OPEN
handle.close(1000, 'done'); // user stop: never triggers the re-mint
```

- Mints **immediately before every open** (`POST /mint` → `wss://…/stt?token=…`).
- `onStatus(state, info)`: `connecting | open | closed | error`; `info.attempts` always present,
  `closed` carries `{code, reason}`, `error` carries `{message, terminal}` (+ `{code, reason}` for
  auth failures). A non-terminal `error` is always followed by `closed`; a terminal one is not.
- **4401 → re-mint and reconnect exactly once, transparently.** A second 4401 is a terminal error
  (`authentication failed twice (4401 …)`), `attempts == 2`, no retry storm. Both the Test clip and
  the mic path go through this module (the shared raw `ws` duplication from #16 F4 is gone).
- 10 s open timeout per attempt; a user `close()` never triggers a re-mint.

Proven (`server/verify-socket.mjs`, live HTTPS): clip and mic each open with one mint, one socket,
zero 4401s and close 1000; RED stale/used token → exactly one re-mint → open → English arrives;
RED forced double-4401 → terminal `error` with code 4401, `attempts == 2`, no new socket or mint
within 10 s; SW v3 controls the page and serves the shell incl. `/socket.js` on an **offline reload**.

### Mic capture (issue #5)

**Start mic** → `getUserMedia({audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}})`
→ `AudioWorklet` → mono downmix → continuous-phase linear resampling to 16 kHz → signed 16-bit LE
→ frames of **exactly 3200 bytes (100 ms)** → `POST /mint` → WS `/stt`. **Stop mic** releases the
tracks, disconnects the worklet, closes the `AudioContext` and sends `stt.session.close`.

- `public/audio.js` — capture module, provider-agnostic (no socket, no DOM). `startMic({onFrame})`
  resolves with `{stop, tracks, sampleRate}`; `stop()` is synchronous and idempotent and drops any
  frame already in flight, so **no chunk can be sent after Stop**. Any startup failure releases
  everything it acquired. `micErrorMessage()` turns `NotAllowedError` & co. into a clear status.
- `public/audio.js` also wires `source → worklet → gain(0) → ctx.destination` (issue #6, #16 review
  F1): Safari only runs a worklet whose output is pulled by the destination, and the zero gain keeps
  it inaudible. Proven in headless Chrome: the connection chain exists, every gain value is 0, and
  the wire cadence stays ~10 frames/s × 3200 B.
- `public/pcm-worklet.js` — resampler. Keeps the fractional read position across render quanta and
  the last sample of the previous quantum as look-behind, so interpolation never breaks at a block
  boundary. Averages all input channels (mono downmix). Only ever posts full 1600-sample frames;
  the trailing partial frame is withheld (and discarded on Stop).
- `public/app.js` — Start/Stop, double-start guard (`micStarting` + disabled button), mic refused
  while the test clip is streaming, counters at the send site: `window.__micStats = {chunks, bytes,
  lastChunkBytes, badChunks, startedAt, contextSampleRate, trackReadyState}` plus a `console.debug`
  line and an on-page counter (`#micstats`) once per second — readable on a phone with no console.

Proven (see the harness below): wire-level **10.00 frames/s, every frame 3200 B**; the fake Swahili
mic produces the same English as the direct clip — `How are you? I want to go to the market today to
buy fruit.`; after Stop the chunk count and the wire frame count are frozen, all tracks are `ended`,
the `AudioContext` is `closed`, no socket is left open and the status reads
`socket closed (1000 upstream 1000 client_requested_close)`. Offline, the worklet matches continuous
linear interpolation **bit-exactly (0 LSB)** at 16 / 44.1 / 48 / 96 kHz.

**Unverified (human phone test):** real microphone on GrapheneOS Vanadium and iOS Safari — the
permission prompt, real Swahili speech, echo behaviour, and whether iOS Safari now actually pulls
the graph through the zero-gain sink (the chain and gain 0 are machine-verified in Chrome only).

### Verify (offline + live)

```bash
node server/verify.mjs                                              # local relay on PORT (default 8787)
PUBLIC_URL=https://swahili.178.105.82.203.sslip.io node server/verify.mjs   # public HTTPS relay
```

Covers ~125 s: master-key absence in `public/`, mint, clip stream to English, reused/no-token/forged/
expired token red runs, disallowed/missing origin → 403 on `/mint` + `/tts`, and burst past the
per-IP limit → 429 on `/mint` + `/tts`. Safe to run twice (waits out TTL and rate window).

Mic capture (issue #5), ~60 s, needs `google-chrome-stable` on PATH:

```bash
node server/verify-mic.mjs                                                   # live HTTPS relay
PUBLIC_URL=http://127.0.0.1:8899 node server/verify-mic.mjs                   # local relay
```

Offline first (no browser): loads `pcm-worklet.js` with a stub `AudioWorkletProcessor` and checks
frame size/cadence, bit-exactness against an independent continuous-interpolation reference, pitch
preservation and mono downmix at 16/44.1/48/96 kHz. Then headless Chrome with a fake microphone (the
bundled clip wrapped in a WAV header, generated in scratch) drives the real page over CDP and counts
the binary frames **on the wire**, not just in the page. Red runs: double Start refused (one
`getUserMedia`, one `AudioContext`, one socket), denied permission → clear error and no context or
socket, Stop freezes the chunk count. Also re-checks restart-after-Stop, the service-worker-controlled
load, and that **Test clip** still produces English afterwards. Safe to run twice: fresh Chrome
profile, fresh token, scratch deleted on exit (`MIC_SCRATCH` to place it on the volume).

Socket module (issue #6), ~2 min, needs `google-chrome-stable` on PATH:

```bash
node server/verify-socket.mjs                                                # live HTTPS relay
PUBLIC_URL=http://127.0.0.1:8899 node server/verify-socket.mjs               # local relay
```

Offline first: `socket.js` has no DOM references and `sw.js` precaches it as v3. Then headless
Chrome (fake mic) checks clip + mic auth (one mint, one socket, no 4401, close 1000), the
zero-gain sink chain, the stale-token and double-4401 red runs above, and an offline reload served
by the service worker. Safe to run twice (`SOCKET_SCRATCH` to place scratch on the volume).

## Build checklist (GitHub issues, one at a time)

1. Verify API path — **done** (see INVESTIGATION; decision: AllModels 2-hop).
2. Token mint endpoint — short-lived client token, master key never in browser.
3. HTTPS host — done (#3): public HTTPS relay behind Caddy; phone test pending.
4. PWA shell — done (#4): manifest, icons, service worker, iOS meta; phone install test pending.
5. Mic capture — done (#5): Start/Stop, 16 kHz mono s16le, exact 3200-byte frames; phone mic test pending.
6. Socket connect — done (#6): `socket.js`, one transparent 4401 re-mint, zero-gain worklet sink; phone test pending.
7. Stream audio — 100 ms PCM chunks, live tokens back.
8. Live caption UI — muted provisional + solid finalized English, auto-scroll, <1 s.
9. Wake lock — screen stays lit while listening.
10. Network recovery — status badge + one-tap reconnect.
11. Optional voice out — Mute/Speak toggle, TTS, no mic echo loop.
12. App wrapper ready — plain JS modules, static build, Capacitor-ready.

## Secrets

No keys in this repo. AllModels master key lives on the VPS at
`/root/.local/share/allmodels-io/api_key`; the relay reads it at boot, keeps it server-side, and
never logs it or sends it to a client. The browser only ever sees a short-lived, single-use relay
token from `POST /mint` (issue 2).
