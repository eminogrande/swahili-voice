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
- `server/verify.mjs` — proof harness (issues #2/#3/#7; default target is the live relay, `PORT=<n>` for a local one), safe to run repeatedly.
- `server/verify-mic.mjs` — mic proof harness (issue #5, #7): offline worklet maths + headless Chrome with a fake microphone, latency/liveness, safe to run repeatedly.
- `server/verify-socket.mjs` — socket proof harness (issue #6): clip/mic auth, 4401 re-mint red runs, zero-gain sink, offline service-worker shell.
- `server/verify-captions.mjs` — caption UI proof harness (issue #8): truthful status phases, bounded DOM, auto-scroll yields, separated diagnostics, phone-width contrast; writes `docs/screenshots/captions-phone.png`.
- `server/verify-wakelock.mjs` — wake-lock proof harness (issue #9): lock requested once on Start, re-acquired exactly once per hide → show while listening, released on Stop / clip end / Stop-while-hidden, duplicate guards, unsupported-engine no-op; real `visibilitychange` round-trips via a second tab.
- `server/verify-reconnect.mjs` — network-recovery proof harness (issue #10): error badge + one-tap Reconnect, app-level ping/pong heartbeat, 95 s idle session, rapid Stop→Start / Reconnect one-socket invariant, invisible 4401 re-mint, and the relay heartbeat red runs.
- `server/verify-tts.mjs` — voice-out proof harness (issue #11): Muted-by-default, real sequential TTS playback (`play`/`ended`, duration > 0, audio/mpeg > 1 KB), the mic echo gate (wire frames frozen during playback, risen after the 300 ms tail), no echo loop, toggle-off drain, forced 429 / network-failure red runs and back-to-back ordering.
- `server/verify-all.mjs` — **one reviewer command** (`npm run verify`, issue #12): runs all seven harnesses sequentially with rate-window spacing, aggregates pass/fail per harness, exits non-zero on any failure.
- `server/fake-upstream.mjs` — test-only fixture for the #7/#10 red runs: a scratch copy of the relay pointed at a local fake AllModels socket (slow / stalled / no-pong / counting upstream). Never touches the live service.
- `public/` — static harness (`index.html`, `app.js`, `socket.js` relay socket, `audio.js` mic capture, `pcm-worklet.js` resampler, `wakelock.js` screen wake lock, `voiceout.js` TTS queue/playback, `style.css`), `public/icons/` PWA icons, `public/manifest.webmanifest`, `public/sw.js`, `public/test/sw16.pcm` test clip.
- `deploy.sh` — deploys the current checkout to `/srv/swahili-voice` and restarts `swahili-relay`.
- `docs/INVESTIGATION.md` — API probe proof + route decision.
- `docs/CAPACITOR.md` — exact later Capacitor wrap steps (issue #12; `webDir: 'public'`, no native project added).
- `docs/parked.md` — open small findings with revisit triggers.
- `docs/WORKERS.md` — how workers pick up and run the issue backlog.
- `docs/screenshots/` — phone-width proof captures from the harnesses.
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

**Untracked guard (issue #12):** only git-tracked files are synced, so an untracked file under
`public/` or `server/` would silently be missing live. `./deploy.sh` **refuses (exit 1) with the
offending `git status --porcelain` lines** when any exist; commit/delete them, or override
deliberately with `./deploy.sh --allow-untracked` (warns and continues). Red run proven: a temp
untracked `public/__untracked-guard-test.js` made deploy refuse; removing it made deploy succeed.

### PWA / install

- `public/manifest.webmanifest` — name/short_name `Swahili Live`, `start_url`/`scope` `/`,
  `display: standalone`, 192/512 PNG icons (512 also maskable), theme/background `#0d1117`.
- `public/sw.js` — caches the static shell (`/`, `index.html`, `app.js`, `socket.js`, `audio.js`,
  `style.css`, `pcm-worklet.js`, manifest, icons) cache-first. Passes everything else to the network
  and never intercepts `/mint`, `/stt`, `/tts`. Registered from `index.html` when `serviceWorker`
  exists and `window.isSecureContext`. Cache name is `swahili-live-shell-v9` (bumped in issue #12 for the AA-contrast
  button backgrounds in `style.css`; v8 was issue #11, v7 #10, v6 #9, v5 #8, v4 #7, v3 #6). Since #12 every harness
  reads the name from `sw.js` by regex, so a bump never touches the harnesses. An installed client picks the new shell up on its
  next load (the script is re-fetched; the old cache is deleted on activate).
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
- `POST /tts {text}` → `audio/mpeg` (used by the client's Speak toggle, issue #11).
- Binds **127.0.0.1** only; fronted by Caddy over public HTTPS (see above).
- The relay secret is random per boot unless `RELAY_SECRET` is set (tokens then survive restarts).
- **Backpressure (issue #7):** audio frames are dropped, never queued without bound — the pending
  queue while the upstream connects and the upstream socket's send buffer are each capped at 256 KiB
  (`dropped_pending` / `dropped_upstream`, counted and logged). A stalled upstream surfaces as
  `relay.error` then close **1011** with the reason; a backed-up upstream is terminated, not waited on.
- **Heartbeat (issue #10):** `{type:'ping'}` from the client is answered with `{type:'pong'}` by the relay
  itself and never forwarded upstream. The relay sends WebSocket protocol pings to the upstream every
  20 s; a ping unanswered when the next is due closes the client with `relay.error` + **1011**.
- `permessage-deflate` is off on both hops (the `ws` client default is on; PCM frames gained nothing
  from zlib).

### Streaming latency & liveness (issue #7)

The relay keeps one timing record per session — `client_open, upstream_open, first_audio_in,
first_partial_out, final_out, translation_out` (epoch ms + relative spans) — logs **one
`relay.timing {json}` line per session** (journald), and sends `{type:'relay.timing', phase:
'first_partial' | 'translation', t, rel, frames}` to the client at those two moments. The page
exposes `window.__latency = {firstPartialMs, finalMs, enMs, streamEndMs, firstPartialBeforeStreamEnd,
droppedFrames, framesSent, relay}` measured at the send/receive sites (first **frame sent** → first
partial; final → `translation.final`), and shows a compact readout in the diagnostics line.

Measured live (details and the full table in `docs/INVESTIGATION.md`, section *Latency*):

| | first partial | final → English |
|---|---|---|
| direct, no relay | 1.24–1.31 s | — |
| relay, node client (cold / warm) | 1.29–1.47 s / 1.24–1.29 s | 0.6–1.43 s |
| relay, fake mic in headless Chrome | 1.23–1.48 s | 0.57–1.04 s |

Target: first partial ≤ 2.5 s (met with ~1 s margin), final → English ≤ 1.5 s (met in most samples;
the DeepSeek hop alone varies 0.57–1.75 s — relay adds ~0 ms). The first partial lands **before
the 4.5 s clip has finished streaming** in every run (asserted in both harnesses). The earlier
"5–6 s first token" was a measurement bug in `verify.mjs` (printed after the English arrived).

The browser socket (`socket.js`) drops audio frames when `bufferedAmount` exceeds 256 KiB
(`handle.droppedFrames`, `MAX_BUFFERED_BYTES`); JSON control frames always go so a Stop can never be
swallowed. Unverified (human): real phone / iOS Safari on cellular.

### Socket module (issue #6)

`public/socket.js` owns the whole credential/socket lifecycle, provider-agnostic, no DOM:

```js
const handle = connect({ onEvent, onStatus });
await handle.opened;        // resolves once the socket is open, rejects on terminal failure
handle.send(frame);         // true if it went to the socket; false if not open or dropped (issue #7)
handle.droppedFrames;       // audio frames dropped by backpressure (issue #7)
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
within 10 s; SW v4 controls the page and serves the shell incl. `/socket.js` on an **offline reload**.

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
  Since #8 the on-page line shows the **active path only** (mic chunks or clip frames, never both)
  and the rate freezes at Stop; `Clear` on an idle page forgets the counters and the latency.

Proven (see the harness below): wire-level **10.00 frames/s, every frame 3200 B**; the fake Swahili
mic produces the same English as the direct clip — `How are you? I want to go to the market today to
buy fruit.`; after Stop the chunk count and the wire frame count are frozen, all tracks are `ended`,
the `AudioContext` is `closed`, no socket is left open and the status reads
`idle — socket closed (1000 upstream 1000 client_requested_close)` (phase `idle`). Offline, the worklet matches continuous
linear interpolation **bit-exactly (0 LSB)** at 16 / 44.1 / 48 / 96 kHz.

**Unverified (human phone test):** real microphone on GrapheneOS Vanadium and iOS Safari — the
permission prompt, real Swahili speech, echo behaviour, and whether iOS Safari now actually pulls
the graph through the zero-gain sink (the chain and gain 0 are machine-verified in Chrome only).

### Caption UI (issue #8)

`public/app.js` + `public/style.css` (plain CSS, system font stack, no framework).

- **Status line** (`#status[data-phase]`) is one truthful phase for both the Test clip and the mic:
  `idle → connecting → listening → translating → live → idle`. `listening` carries the live chunk
  rate (`listening — 9.9 chunks/s`) or the clip's streamed frames (`listening — test clip, frame 12/45`);
  `translating` means a Swahili final is in and its English has not landed; `live — 2 sentences ·
  last English +0.9 s` follows the counters. The clip path waits for `translation.final` (plus an
  800 ms quiet window for a second sentence), not on a timer, so nothing stays on
  "committed — waiting for English…" once the English is on screen (#3 review F1).
- **Captions**: solid bold English (20 px / 600 / 1.45) over muted Swahili (15 px), partials muted,
  system font, 44 px buttons, dark default with a light `prefers-color-scheme` variant. Measured
  contrast at 390 px: English 16.0:1, muted 7.8:1 (dark) / 15.8:1 and 6.1:1 (light).
- **Bounded DOM**: the last 50 finals are kept; the oldest is removed with a real `remove()`.
- **Auto-scroll yields**: the list follows the newest line only while the reader is within 120 px of
  the bottom; scrolled up, `scrollTop` is left alone. Writes are batched one per animation frame.
- **Diagnostics** (`#micstats`, one compact line): the active path's counters — mic: `76 chunks ·
  243200 B · 9.9/s · last 3200 B`; clip: `clip 45/45 frames` — plus the #7 latency readout as two
  tiered spans: `first token 1.30s (live)` (target ≤ 2.5 s) and `English +0.98s` (target ≤ 1.5 s);
  **warn** above the target, **fail** above 3 s (the harness numbers). A clip run never prints mic
  counters and a mic run never prints clip frames.

### Wake lock (issue #9)

`public/wakelock.js` — Screen Wake Lock, plain module, no dependency. The screen stays lit while a listening
session runs so a long conversation does not die because the screen slept.

- `wakeLock.acquire()` when a **mic or Test clip session starts**, from the click handler (the user gesture
  Safari requires); `wakeLock.release()` when it ends: **Stop mic** (at the press, not at the later socket close),
  socket closed / terminal error (`sessionEnded()`), mic start failure, clip error.
- Feature-detected: `navigator.wakeLock` present → `isSupported` true. Missing (older engines, insecure
  context) → `acquire()` resolves `false`, nothing throws, no console noise, no artificial keep-awake fallback.
- **Visibility:** the browser itself drops the lock when the page is hidden; on the way back, if a session is
  still active, the lock is re-acquired **exactly once per return**. While hidden nothing is requested or held.
  Stop while hidden → nothing is re-acquired on return.
- Guards: one request per session (`acquire()` while held or in flight is a no-op), `release()` idempotent, a
  request that resolves after the session ended (or the page went hidden) is released immediately. Every
  request/release is a `console.debug('[wakelock] …')` line; `window.__wakeLock = {supported, requested,
  acquired, released, reacquired, held}` exposes the counters for the harness.

Proven (`server/verify-wakelock.mjs`, headless Chrome, real hide/show through a second tab): Start → 1 request,
`WakeLockSentinel.type === 'screen'`, `released === false` while listening; hide → show → exactly +1 request
(`reacquired === 1`), twice; Stop → every sentinel `released === true`, nothing held; hide → show with no
session → no request; **RED** hide → Stop while hidden → show → no re-acquire; **RED** rapid Stop + Start → the old
sentinel released, exactly one new request; **RED** `acquire()` ×3 / `release()` ×3 → 1 request / 1 release;
Test clip → held while the English lands, released at idle; **RED unsupported engine** (`navigator.wakeLock`
stubbed away) → `isSupported` false, `acquire()` false, mic session still runs, no console errors.

**Unverified (human phone test):** the screen actually staying lit past 2 minutes on GrapheneOS Vanadium and
iOS Safari 16.4+ (headless Chrome cannot show screen timeout), and standalone-PWA mode on iOS.

### Network recovery (issue #10)

`public/app.js` + `public/index.html` + `public/style.css` + `server/relay.mjs`.

- **Badge** (`#badge`): exactly three user-facing states — **Connecting** (`connecting`), **Live**
  (`listening`/`translating`/`live`), **Error** (`error`, red). Hidden at idle. The detailed `#status`
  line from #8 is unchanged; the badge is the one-glance summary.
- **Error phase** (`#status[data-phase="error"]`, red dot + red text) is entered on: an abnormal socket
  close (any code other than a clean 1000), a terminal auth error from `socket.js` (`info.terminal`),
  a dead heartbeat, and the window `offline` event. The text carries the reason and the close code,
  e.g. `error — socket closed (1011 upstream heartbeat timeout (no pong))`. A non-terminal socket
  error is always followed by `closed` (socket.js contract), which enters Error. Cleared by a
  successful reconnect.
- **One-tap Reconnect** (`#reconnect`, visible only in `error`): closes and detaches the old socket,
  re-mints and reopens through `socket.js`, re-acquires the wake lock inside the tap (the user gesture),
  and restarts the last path (mic or Test clip) → `connecting` → `live` when events resume. **Manual
  only — there is no automatic retry, timer or backoff anywhere in `app.js`.**
- **One socket invariant:** every session takes a **generation** number; `detachSocket()` closes and
  detaches the previous socket *synchronously before the first await* of a new session, and every
  `onEvent`/`onStatus` callback drops anything from an older generation. A stale socket can therefore
  neither deliver a caption nor end the new session nor release its wake lock (closes #9 parked F2).
- **Heartbeat (parked from #2):** the client sends `{type:'ping'}` at open and then every **15 s**;
  the relay answers `{type:'pong'}` itself and **never forwards a ping upstream**. Two consecutive
  unanswered pings (~30 s) → the session is declared dead → close → Error + Reconnect. The relay also
  sends **WebSocket protocol pings to the upstream every 20 s** (NAT keepalive); a ping still unanswered
  when the next is due (~40 s) closes the client with `relay.error` + **1011 `upstream heartbeat timeout
  (no pong)`**. Counters: `window.__heartbeat = {pings, pongs, missed, dead, intervalMs}` and
  `window.__net = {generation, reconnects, errors, stableMs}`.
- **Invisible re-mint (#6 parked F1):** the relay completes the WS handshake before closing 4401, so
  `open` can fire on a doomed attempt. The UI now stays on `connecting` until the **first real event**
  (`stt.session.started` / a transcript event / `translation.final`) or a **500 ms** stability window
  after open, so a stale-token re-mint never flickers into listening/live.

Proven (`server/verify-reconnect.mjs`, 43 checks, live HTTPS): **RED** network drop mid-session
(`Network.emulateNetworkConditions offline`) → `error` in **19 ms**, badge Error in the `--fail` colour,
Reconnect visible, reason text present, socket closed, mic released, no wake lock held; back online →
one tap → **exactly one** new socket, badge Live, English resumes, lock re-acquired; **idle 95 s** (mic
on, nobody speaking) → no close, 7 pings / 7 pongs; **RED** rapid Stop→Start ×5 and Reconnect ×5 rounds
(25 taps) → `maxOpen === 1`, exactly 5 new sockets, 5 reconnects started (repeated taps refused); **RED**
events and an abnormal close delivered on the closed previous socket are ignored (no caption, no status
change, wake lock still held); **RED** stale/used token → 2 mints, 2 sockets, phase sequence
`connecting → connecting → connecting(re-mint) → listening` with **no listening/live before the re-mint**;
**RED** two 4401s → Error with the code in the text and **no new socket or mint within 8 s**; **RED**
against a local counting fake upstream: 3 pings → **3 pongs**, upstream text-frame count **unchanged**
(no `ping` type ever forwarded) while 2 audio frames **are** forwarded, and ≥1 upstream protocol ping
observed; **RED** a no-pong upstream → close **1011 `upstream heartbeat timeout (no pong)`** with a
preceding `relay.error`.

**Known limit (proven, not worked around):** a session with **no audio at all** cannot stay open —
Soniox itself answers `stt.error` `request_timeout` (408) after **~21 s** and ends the session; the relay
maps that to a clean 1000. Our heartbeat keeps the client hop alive (one pong per ping) but cannot keep
the provider session alive. The 95 s idle proof therefore runs with the mic streaming (a session that is
idle for the *user*). See `docs/parked.md`.

**Unverified (human phone test):** real airplane mode on GrapheneOS Vanadium and iOS Safari — the
`offline` event timing, the badge/reconnect tap on a real touchscreen, and cellular NAT behaviour.

The error state at phone width (390×844) is written by the harness to
`docs/screenshots/reconnect-error-phone.png`:

![Error badge and one-tap Reconnect at phone width](docs/screenshots/reconnect-error-phone.png)

### Voice out (issue #11)

`public/voiceout.js` + the Mute/Speak toggle in `public/app.js`/`index.html`/`style.css`. Optional spoken
English, **default Muted** — nothing is fetched or played until the user turns Speak on.

- **Toggle** (`#voice`, beside Start mic / Test clip): `Muted` ⇄ `Speak` (`aria-pressed`). While audio
  plays, a small indicator (`#voicestate`) shows `speaking · queue N`. The toggle click is the user
  gesture: `voiceout.js` plays a 50 ms silent WAV on the SAME `HTMLAudioElement` the real items use,
  so every later async `play()` is autoplay-safe (iOS Safari unlocks per element, not per page).
- **Playback engine:** one reused `HTMLAudioElement` fed with `blob:` URLs from `POST /tts {text}`
  (mp3). The browser decodes the mp3 and gives real `play`/`ended` events and `duration` with no Web
  Audio graph to build. Every `translation.final.en` is queued while Speak is on and played
  **sequentially** — one pump loop, the next item starts only after the previous `ended`.
- **Echo-loop guard (must-have):** while an item plays **and for 300 ms after it ends**, mic *frames*
  are gated off in the send site (`onMicFrame` → `voiceOut.isSpeaking()`); the tracks stay live and
  dropped frames are counted (`window.__voice.droppedForSpeaking`). The status reads
  `speaking — mic paused`. The speaker output therefore never reaches the mic → STT → TTS path.
  **MVP trade-off: speech spoken during playback is intentionally dropped** (the mic is deaf while
  the phone speaks). `echoCancellation:true` alone was rejected: it is engine/room-dependent and
  cannot *prove* the loop is closed; the frame gate is observable on the wire.
- **Toggle OFF** stops fetching new items and lets the current one finish. **Session end**
  (`sessionEnded()`) drops the queue and cuts the current item, so no stale audio can gate a new
  session. TTS errors (429/502/network) surface via `showError` and skip the sentence — they never
  stop captions or the mic session.
- Counters for the harness / a phone with no console: `window.__voice = {supported, enabled, queue,
  playing, speaking, fetched, played, ended, errors, droppedForSpeaking, tailMs, events}` (bounded
  event log of `fetch`/`play`/`ended`/`error`).

Proven (`server/verify-tts.mjs`, headless Chrome, fake mic, live HTTPS): default Muted lands a full
sentence with **zero** `/tts` fetches; Speak on → every finalized English sentence is fetched
(`200 audio/mpeg`, > 1 KB, ID3 mp3 magic) and really played (`play` + `ended`, duration > 0),
strictly sequential (0 overlaps over 4 pairs, arrival order preserved); the mic wire-frame counter
is **frozen during playback** (0 frames in every play→ended window) and **rises again after the
300 ms tail**, with `speaking — mic paused` shown meanwhile and tracks still live; **no echo loop**
(played == finalized English received while Speak was on, no extras; zero mic audio on the wire
during playback means the TTS voice physically cannot be transcribed; Swahili finals keep the
fake-mic cadence); toggle OFF mid-play → no further `/tts` fetches, the current item finishes,
captions keep landing; **RED** forced `/tts` 429 and a forced network failure → `showError` red,
session stays live, mic + captions continue, next sentence plays after recovery; **RED** two
finals dispatched back-to-back → played in order, never overlapped.

**Unverified (human phone test):** real speaker + mic acoustics on a phone — feedback/echo in a real
room, and whether 300 ms is enough tail for a loud speaker. Headless Chrome has no speaker; the gate
is proven at the wire level instead. Also unverified: iOS Safari autoplay unlock on a real device.

### Verify (offline + live)

```bash
node server/verify.mjs                                              # LIVE relay (default since #7)
PORT=8899 node server/verify.mjs                                   # local relay on that port
PUBLIC_URL=https://swahili.178.105.82.203.sslip.io node server/verify.mjs
```

Starts with a preflight: if `POST /mint` does not answer like our relay it **refuses with a clear
message** (on this box `127.0.0.1:8787` is a different service that returns 405). Covers ~150 s:
master-key absence in `public/`, mint, the clip streamed **cold then warm** with the #7 liveness and
latency assertions (`firstPartialBeforeStreamEnd`, first partial ≤ 2.5 s, final → English vs the
1.5 s target, `relay.timing` events, no drops), reused/no-token/forged/expired token red runs,
disallowed/missing origin → 403 on `/mint` + `/tts`, burst past the per-IP limit → 429 on both, and
the #7 red runs: a **slow consumer** on the browser socket (real `socket.js` in Node with a stub
socket that drains slowly → audio dropped and counted, control frames still sent, nothing queued past
the limit) and a **local fixture relay** (`server/fake-upstream.mjs`) against a slow upstream (drops
counted, peak queue ≤ 256 KiB + 1 frame) and a stalled upstream (`relay.error` + close 1011 within
the 10 s open timeout; pending queue capped). Safe to run twice (waits out TTL and rate window).

Mic capture (issue #5, #7), ~90 s, needs `google-chrome-stable` on PATH:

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
load, and that **Test clip** still produces English afterwards. Issue #7 adds `window.__latency`
liveness/latency checks for the mic and the clip and a red run against a **local fixture relay** with
a stalled upstream: the page must show a clear upstream error and close 1011. Safe to run twice:
fresh Chrome profile, fresh token, scratch deleted on exit (`MIC_SCRATCH` to place it on the volume).

Socket module (issue #6), ~2 min, needs `google-chrome-stable` on PATH:

```bash
node server/verify-socket.mjs                                                # live HTTPS relay
PUBLIC_URL=http://127.0.0.1:8899 node server/verify-socket.mjs               # local relay
```

Offline first: `socket.js` has no DOM references and `sw.js` precaches it as v5. Then headless
Chrome (fake mic) checks clip + mic auth (one mint, one socket, no 4401, close 1000), the
zero-gain sink chain, the stale-token and double-4401 red runs above, and an offline reload served
by the service worker. Safe to run twice (`SOCKET_SCRATCH` to place scratch on the volume).

Caption UI (issue #8), ~70 s, needs `google-chrome-stable` on PATH:

```bash
node server/verify-captions.mjs   # live HTTPS relay (PUBLIC_URL=… for a local one)
```

Headless Chrome at a 390×844 phone viewport (fake mic) records every `#status` change with a
MutationObserver and walks the phases for the mic and the clip; a **long session** red run delivers
100 synthetic `translation.final` events through the page's live socket handler and asserts the DOM
stays at 50 lines with the oldest removed for real; a **reader mid-history** red run asserts a new
final leaves `scrollTop` untouched when the reader is >120 px from the end and follows again inside
the band; a **cross-contamination** red run asserts the clip diagnostics never print mic counters and
vice versa (also `Clear` empties the line). Computed styles/contrast are measured at phone width,
including **every interactive button label ≥ 4.5:1 in dark AND light** (issue #12: Test clip, Start mic,
Reconnect, Muted, Speak). Writes `docs/screenshots/captions-phone.png` (`CAPTIONS_SHOT` to redirect).
Safe to run twice (`CAPTIONS_SCRATCH` to place scratch on the volume).

Wake lock (issue #9), ~70 s, needs `google-chrome-stable` on PATH:

```bash
node server/verify-wakelock.mjs   # live HTTPS relay (PUBLIC_URL=… for a local one)
```

Offline first: `wakelock.js` feature-detects and has no keep-awake fallback, re-acquires only while a session is
active, `app.js` wires acquire/release, `sw.js` ships `/wakelock.js` as v7. Then headless Chrome (fake mic,
auto-granted) drives the real page: Start → one request held; **real** `visibilitychange` round-trips (a second
tab is activated and closed over CDP) → exactly one re-acquire each; Stop → `released === true`; the red runs
above; Test clip; then a second page with `navigator.wakeLock` removed → silent no-op, mic still works, no
console errors. Safe to run twice (`WAKELOCK_SCRATCH` to place scratch on the volume).

Network recovery (issue #10), ~4 min, needs `google-chrome-stable` on PATH:

```bash
node server/verify-reconnect.mjs   # live HTTPS relay (PUBLIC_URL=… for a local one)
```

Offline first: `app.js` has the error phase, the three-state badge, the generation guards, the 15 s / 2-missed-pong
heartbeat and **no** auto-retry timer; `relay.mjs` answers `ping` before any forwarding and pings the upstream on an
interval; `sw.js` is v7; `index.html`/`style.css` ship the badge and the red error style. Then headless Chrome (fake
mic) drives the real page through every red run listed above, while three wall-clock proofs run in parallel: a
no-audio session (the proven Soniox 408 limit), a **counting** fake upstream (ping never forwarded, one pong per ping,
audio still forwarded, upstream protocol pings) and a **no-pong** fake upstream (close 1011 with the heartbeat reason).
preceding `relay.error`. Writes `docs/screenshots/reconnect-error-phone.png` (`RECONNECT_SHOT` to redirect).
Safe to run twice (`RECONNECT_SCRATCH` to place scratch on the volume).

Voice out (issue #11), ~2 min, needs `google-chrome-stable` on PATH:

```bash
node server/verify-tts.mjs   # live HTTPS relay (PUBLIC_URL=… for a local one)
```

Offline first: `voiceout.js` is a plain module (default muted, one sequential pump, 300 ms tail),
`app.js` gates mic frames while speaking and stops voice at session end, `index.html` ships the
Muted-by-default toggle, `sw.js` is v8 with `/voiceout.js`. Then a node-side `POST /tts` proof
(audio/mpeg, > 1 KB, mp3 magic) and headless Chrome (fake mic) drives every check and red run listed
in the Voice out section above, observing the wire (binary `/stt` frames, received JSON events, every
`POST /tts`) rather than only the page. Safe to run twice (`TTS_SCRATCH` to place scratch on the volume).

## Build checklist (GitHub issues, one at a time)

1. Verify API path — **done** (see INVESTIGATION; decision: AllModels 2-hop).
2. Token mint endpoint — short-lived client token, master key never in browser.
3. HTTPS host — done (#3): public HTTPS relay behind Caddy; phone test pending.
4. PWA shell — done (#4): manifest, icons, service worker, iOS meta; phone install test pending.
5. Mic capture — done (#5): Start/Stop, 16 kHz mono s16le, exact 3200-byte frames; phone mic test pending.
6. Socket connect — done (#6): `socket.js`, one transparent 4401 re-mint, zero-gain worklet sink; phone test pending.
7. Stream audio — done (#7): piping proven live; first partial 1.2–1.5 s after the first frame (before the clip ends), final → English 0.6–1.75 s; backpressure + timing instrumentation; phone test pending.
8. Live caption UI — done (#8): truthful status phases, readable dark/light captions, capped DOM, auto-scroll that yields, separated diagnostics; phone reading test pending.
9. Wake lock — done (#9): Screen Wake Lock on Start (mic + clip), released on Stop/close, re-acquired once per return; no-op where unsupported; phone screen-on test pending.
10. Network recovery — done (#10): Connecting/Live/Error badge, one-tap Reconnect, app-level heartbeat + upstream keepalive, one-socket generation guard, invisible 4401 re-mint; phone airplane-mode test pending.
11. Optional voice out — done (#11): Mute/Speak toggle (default Muted), sequential TTS of finalized English, mic frame gate during playback + 300 ms tail (no echo loop); phone speaker/mic acoustics test pending.
12. App wrapper ready — done (#12): `public/` is the static build (static-purity proof), AA button contrast both themes, deploy untracked guard, `npm run verify` single runner, bump-proof cache pins, Capacitor wrap documented (no native project added).

## Secrets

No keys in this repo. AllModels master key lives on the VPS at
`/root/.local/share/allmodels-io/api_key`; the relay reads it at boot, keeps it server-side, and
never logs it or sends it to a client. The browser only ever sees a short-lived, single-use relay
token from `POST /mint` (issue 2).
