# Parked findings

Small issues noticed while working, not fixed (must-haves only per `docs/WORKERS.md`). One line each,
with the trigger that should bring them back.

- **`handle.opened` can resolve for a doomed first attempt** — the relay completes the WebSocket
  handshake before closing 4401, so a stale-token attempt emits `open` and then retries. **#10 folded the
  UI side (#6 parked F1):** `app.js` stays on `connecting` until the first real event or a 500 ms stability
  window, so the user never sees a flicker (proven in `verify-reconnect.mjs`). What remains is only the
  module's own semantics: `opened` still resolves on the doomed attempt. Revisit if a caller ever needs
  `opened` to mean "settled session".
- **The 500 ms stability window is a fixed constant** — if a 4401 close ever took longer than 500 ms to
  arrive (very slow link), the doomed attempt could still show `listening` briefly. Measured locally and
  live: the close lands in single-digit ms. Revisit if a phone on a slow network shows the flicker.
- **`connect()` emits the first `connecting` synchronously** — before the caller's handle variable is
  assigned, so `onStatus` must not touch the handle yet (app.js uses `let` + a stale-event guard).
  Revisit in #10 if statuses should be queued to a microtask instead.
- **No WebSocket ping/pong heartbeat on the relay bridge** — **done in #10**: the client sends
  `{type:'ping'}` every 15 s (relay answers `{type:'pong'}`, never forwarded upstream) and the relay pings
  the upstream every 20 s, closing a dead one with 1011. Kept here as a pointer only.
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
- **Service worker cache is cache-first with a fixed cache name** (currently `swahili-live-shell-v8`)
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
- **An installed PWA keeps the old shell until its next load** — the cache name bump (`v8`) installs
  and activates on the next navigation, but the already-open page keeps its old `app.js`/`style.css`
  until reloaded. #10 did not add a "new version" prompt (out of scope). Revisit if a user reports a
  stale badge/reconnect button after a deploy.
- **No "jump to latest" affordance** when the reader is scrolled up and auto-scroll has yielded — the
  newest line simply arrives off-screen. Propose for a later UI issue (needs Emin's go).
- **(#9) Stale-socket close during a rapid Stop → Start can drop the NEW session's wake lock** —
  **fixed in #10** by the session generation counter: `detachSocket()` closes and detaches the old socket
  synchronously before the first await of a new session, and every callback drops older generations.
  Proven: `verify-reconnect.mjs` delivers a stale abnormal close and the new session keeps its phase and
  its wake lock; `verify-wakelock.mjs`'s rapid Stop+Start red run still passes.
- **(#9) Platform-initiated release while visible is not retried** — Android battery saver / low battery makes
  the browser release the lock with the page still visible; `wakelock.js` only re-requests on
  `visibilitychange` (`public/wakelock.js:88-91`), not on the sentinel's `release` event, to avoid a
  request/release loop. Revisit if a phone on battery saver shows the screen sleeping while listening.
- **(#9) Harnesses pin the SW cache name literally** — now **seven strings across five harnesses**:
  `verify-socket.mjs` (3), `verify-captions.mjs` (1), `verify-wakelock.mjs` (1), `verify-reconnect.mjs` (1),
  `verify-tts.mjs` (1) assert `swahili-live-shell-v8`;
  the #10 and #11 bumps edited them all. Reading `const CACHE` from `sw.js` with a regex would make them bump-proof.
  Revisit at the next bump.
- **(#11) Session end cuts the current TTS item mid-sentence** — `sessionEnded()` calls
  `voiceOut.stop()` (drop queue + cut current) so no stale audio can gate a new session. With Speak on,
  Test clip's last sentence or a Stop mic can be cut mid-word; toggle OFF deliberately lets the current
  item finish, only session end cuts. Revisit if a user wants the last sentence to finish after Stop.
- **(#10) A provider-initiated clean 1000 close mid-session shows `idle`, not `Error`** — Soniox ends a
  session with **no audio at all** after ~21 s (`stt.error` `request_timeout`, error_code 408 →
  `stt.session.ended`); the relay maps upstream 1000 to client 1000, so the badge goes idle with
  `idle — socket closed (1000 upstream 1000)` and no Reconnect button. Proven in `verify-reconnect.mjs`
  check (c2). The brief defines Error as "any code other than a clean 1000", so this is in-spec today.
  Revisit if a user leaves the mic on in silence and expects to be told the session ended — proposed fix:
  treat a 1000 close that the user did not ask for as Error, or surface `stt.error` as a non-fatal note.
- **(#10) Mic permission failure keeps phase `idle`** — red text, no badge and no Reconnect button, because
  the brief lists only socket/offline/heartbeat triggers. `verify-mic.mjs`'s denied-permission red run
  depends on that text. Revisit if a phone user wants one tap to retry a blocked mic.
- **(#10) `Clear` while in the error phase resets to `idle`** and hides Reconnect (`app.js` Clear handler
  only guards on `!mic && !busy`). Truthful but it removes the recovery affordance. Revisit if a user
  clears captions after a drop and cannot find Reconnect.
- **(#10) No automatic reconnect/backoff** — deliberate: the brief says manual tap only. Proposed for a
  later issue: exponential backoff (1 s → 30 s cap) while `navigator.onLine`, stopped on the first user
  action. Needs Emin's go before it is built.
- **(#10) The Reconnect button's white-on-red label is 3.35:1** — measured at 390 px dark: Reconnect
  3.35:1 (16 px/600), the existing Start mic button 3.75:1, badge text 5.65:1, status text 5.65:1
  (`public/style.css:110` uses `--fail` as the button background, the same pattern `--accent` buttons
  already use). Below WCAG AA 4.5:1 for normal text, but consistent with the #8 button palette; changing
  it is a design call. Revisit with Emin's go on a button-palette pass.
- **(#10) `offline` during mic startup flickers back to `connecting`** — `startMicSession()` awaits
  `startMic()` (`public/app.js:696`) with no generation re-check afterwards; if the `offline` handler
  (`app.js:779-781`) enters Error inside that await, the resolved capture still sets `connecting` and
  calls `openRelay()`, whose mint then fails offline and re-enters Error. Self-correcting and never opens
  a second socket, so cosmetic. Proposed fix: re-check the captured generation after the await and abort.
  Revisit if a phone shows the flicker when airplane mode is toggled during Start.
