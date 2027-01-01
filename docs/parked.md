# Parked findings

Small issues noticed while working, not fixed (must-haves only per `docs/WORKERS.md`). One line each,
with the trigger that should bring them back.

- **`handle.opened` can resolve for a doomed first attempt** — the relay completes the WebSocket
  handshake before closing 4401, so a stale-token attempt emits `open` and then retries (proven in
  the #6 stale red run: `open attempts=1` precedes `connecting attempts=2`). Only the status stream
  shows the final outcome. Revisit in #10 if `opened` should resolve only on a settled session.
- **`connect()` emits the first `connecting` synchronously** — before the caller's handle variable is
  assigned, so `onStatus` must not touch the handle yet (app.js uses `let` + a stale-event guard).
  Revisit in #10 if statuses should be queued to a microtask instead.
- **No WebSocket ping/pong heartbeat on the relay bridge** — a dead phone connection is noticed only
  when TCP times out. Revisit in issue #10 (network recovery / reconnect).
- **Token TTL is a fixed 60 s constant** — no knob. Revisit only if a slow phone cold start ever needs longer.
- **No `/tts` length guard on the upstream response** — text is capped at 2000 chars, response size is not.
- **Mic path is machine-verified only** (`server/verify-mic.mjs`, fake microphone in headless Chrome);
  the real phone mic, permission prompt and echo behaviour are still unverified. Human phone test.
- **No anti-alias low-pass before decimation** — `public/pcm-worklet.js` interpolates linearly, so
  content above 8 kHz folds back. Not blocking: the fake-mic run returns the same English as the
  direct clip. Revisit if real speech recognises worse than the clip.
- **Stop discards the trailing partial frame** (up to 99 ms) and sends `stt.session.close` without
  `stt.audio.commit` — exact 3200-byte frames were the requirement. Revisit in #8 if the last words
  of an utterance get lost.
- **Service worker cache is cache-first with a fixed cache name** (currently `swahili-live-shell-v3`)
  — shell changes need `CACHE` bumped in `public/sw.js` or installed clients keep the old shell.
  Revisit when the shell changes often or move to stale-while-revalidate if approved.
- **`/stt` WebSocket upgrade has no Origin check** — tokens are single-use 60 s and minted only via the
  guarded `/mint`; a leaked live token could be used cross-origin from a browser. Revisit if tokens
  ever get logged or shared.
- **Public hostname is `swahili.178.105.82.203.sslip.io`** — stable across restarts but depends on
  `sslip.io` and the box IP `178.105.82.203`; move to `swahili.emin.de` DNS record when convenient.
- **Caddy config has a harmless warning** for the explicit `header_up X-Forwarded-For {remote_host}`
  guard on the swahili site; keep it explicit so spoofed headers cannot change the rate-limit key.
- **Relay restart invalidates in-flight tokens** (in-memory store; `RELAY_SECRET` only keeps signatures
  valid, not the used-flag). Fine for 60 s tokens, revisit if restarts become frequent.
- **Relay → client JSON events are not backpressured** — only audio is dropped (issue #7). Transcript
  events are a few hundred bytes each; revisit if a flood of partials ever backs up a slow phone.
- **Cold first token pays the upstream open (240–500 ms) inside the session** — opening the upstream at
  `/mint` would overlap it but holds an idle Soniox session per mint (bills). Proposed in
  `docs/INVESTIGATION.md`; revisit only with Emin's go on cost.
- **Final → English tail up to 1.75 s** is the DeepSeek hop (reasoning model; 61 of 78 output tokens are
  reasoning). `reasoning_effort`, streaming and `:nitro` measured as no help; a non-reasoning model is a
  quality call. Revisit when #8 wants sub-second English.
- **Drop warn log fires every 50 dropped frames** (≈ once per 5 s of sustained drop). Bounded; revisit
  only if journald gets noisy under a real slow network.
- **`verify.mjs` enMs is WARN over 1.5 s, FAIL over 3 s** — the target is the provider's variance, not a
  regression signal. Revisit if a tighter English SLA is agreed.
- **Idle status carries the close reason** (`idle — socket closed (1000 upstream 1000
  client_requested_close)`) — truthful but long on a phone; the harnesses match `socket closed (1000`.
  Revisit if a human finds it noisy; a short `idle — stopped` plus the reason on the diagnostics line
  would do.
- **Status text re-writes once per second while listening** (chunk rate) even when the text is
  unchanged — `textContent =` replaces the text node each time. Harmless (one node); revisit only if a
  screen reader complains (`#status` has no `aria-live`, by design so far).
- **An installed PWA keeps the old shell until its next load** — the cache name bump (`v5`) installs
  and activates on the next navigation, but the already-open page keeps its old `app.js`/`style.css`
  until reloaded. Revisit in #10 (status badge / reconnect) if a "new version" prompt is wanted.
- **No "jump to latest" affordance** when the reader is scrolled up and auto-scroll has yielded — the
  newest line simply arrives off-screen. Propose for a later UI issue (needs Emin's go).
- **(#9) Stale-socket close during a rapid Stop → Start can drop the NEW session's wake lock** — `stopMic()`
  keeps `socket` pointing at the closing handle (`public/app.js:480-486`); a Start pressed right after awaits
  `startMic()` (`app.js:509`) and, if the old socket's `closed` lands inside that await, the stale guard
  `if (socket !== handle)` (`app.js:351`) still passes → `sessionEnded()` → `wakeLock.release()` (`app.js:296`)
  sets `want=false`, so the new session's in-flight request is released as stale and it listens with no lock
  until the next visibility change. Pre-existing race (also flickers the status to idle mid-connect); not hit
  in the headless run (fast fake mic). Revisit in #10 (session state machine) or when a phone shows
  "listening" with `__wakeLock.held === false` after a quick Stop → Start.
- **(#9) Platform-initiated release while visible is not retried** — Android battery saver / low battery makes
  the browser release the lock with the page still visible; `wakelock.js` only re-requests on
  `visibilitychange` (`public/wakelock.js:88-91`), not on the sentinel's `release` event, to avoid a
  request/release loop. Revisit if a phone on battery saver shows the screen sleeping while listening.
- **(#9) Two harnesses pin the SW cache name literally** — `verify-socket.mjs` (3 sites) and
  `verify-captions.mjs` (1 site) assert `swahili-live-shell-v6`; every bump edits four strings (done in #9).
  Reading `const CACHE` from `sw.js` with a regex would make them bump-proof. Revisit at the next bump.
