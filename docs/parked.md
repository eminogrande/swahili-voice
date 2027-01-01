# Parked findings

Small issues noticed while working, not fixed (must-haves only per `docs/WORKERS.md`). One line each,
with the trigger that should bring them back.

- **No WebSocket ping/pong heartbeat on the relay bridge** — a dead phone connection is noticed only
  when TCP times out. Revisit in issue #10 (network recovery / reconnect).
- **Token TTL is a fixed 60 s constant** — no knob. Revisit only if a slow phone cold start ever needs longer.
- **No `/tts` length guard on the upstream response** — text is capped at 2000 chars, response size is not.
- **Mic path (`getUserMedia` + `pcm-worklet.js`) is unverified** — no microphone in the build environment.
  Verify on a real phone in issue #5.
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
