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
- **Mic button stays enabled during a clip run** (clicking it shows "test clip is running") and the
  `#micstats` line is not cleared by **Clear**. Cosmetic; revisit with #8's caption UI.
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
- **Diagnostics line mixes a stale mic counter with the clip's latency** — after a mic session
  `window.__micStats` survives (Clear does not reset it, pre-#7), so the Test clip's latency readout is
  appended to the old chunk line. Cosmetic; revisit with #8's caption/diagnostics UI.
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
