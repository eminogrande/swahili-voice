# Parked findings

Small issues noticed while working, not fixed (must-haves only per `docs/WORKERS.md`). One line each,
with the trigger that should bring them back.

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
- **Worklet output is not connected to `destination`** — Chrome pulls the graph anyway (proven); a
  silent sink may be needed on Safari. Revisit at the phone test.
- **One shared `ws` for the clip and mic paths** — mic Start is refused while the clip streams, and a
  socket close releases the mic. Revisit when #6/#10 own the socket lifecycle.
- **Mic button stays enabled during a clip run** (clicking it shows "test clip is running") and the
  `#micstats` line is not cleared by **Clear**. Cosmetic; revisit with #8's caption UI.
- **Service worker cache is cache-first with a fixed cache name** (`swahili-live-shell-v1`) — shell
  changes need `CACHE` bumped in `public/sw.js` or installed clients keep the old shell. Revisit when
  the shell changes often or move to stale-while-revalidate if approved.
- **`/stt` WebSocket upgrade has no Origin check** — tokens are single-use 60 s and minted only via the
  guarded `/mint`; a leaked live token could be used cross-origin from a browser. Revisit if tokens
  ever get logged or shared.
- **Public hostname is `swahili.178.105.82.203.sslip.io`** — stable across restarts but depends on
  `sslip.io` and the box IP `178.105.82.203`; move to `swahili.emin.de` DNS record when convenient.
- **Caddy config has a harmless warning** for the explicit `header_up X-Forwarded-For {remote_host}`
  guard on the swahili site; keep it explicit so spoofed headers cannot change the rate-limit key.
- **Relay restart invalidates in-flight tokens** (in-memory store; `RELAY_SECRET` only keeps signatures
  valid, not the used-flag). Fine for 60 s tokens, revisit if restarts become frequent.
