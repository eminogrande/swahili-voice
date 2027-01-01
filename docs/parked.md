# Parked findings

Small issues noticed while working, not fixed (must-haves only per `docs/WORKERS.md`). One line each,
with the trigger that should bring them back.

- **`POST /mint` and `POST /tts` are unauthenticated** — by design in issue #2 (the browser has no other
  credential and the relay binds loopback only). Revisit before issue #3 exposes the relay publicly:
  needs an origin allowlist and/or rate limit, or Emin accepts the exposure.
- **No WebSocket ping/pong heartbeat on the relay bridge** — a dead phone connection is noticed only
  when TCP times out. Revisit in issue #10 (network recovery / reconnect).
- **Token TTL is a fixed 60 s constant** — no knob. Revisit only if a slow phone cold start ever needs longer.
- **No `/tts` length guard on the upstream response** — text is capped at 2000 chars, response size is not.
- **Mic path (`getUserMedia` + `pcm-worklet.js`) is unverified** — no microphone in the build environment.
  Verify on a real phone in issue #5.
- **Relay restart invalidates in-flight tokens** (in-memory store; `RELAY_SECRET` only keeps signatures
  valid, not the used-flag). Fine for 60 s tokens, revisit if restarts become frequent.
