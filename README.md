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

- `server/relay.mjs` — issue #2 thin relay: token mint, `/stt` WebSocket bridge, `/tts` proxy, static files.
- `server/verify.mjs` — proof harness (`PORT=8787 node server/verify.mjs`), safe to run repeatedly.
- `public/` — static harness (`index.html`, `app.js`, `style.css`, `pcm-worklet.js`), `public/test/sw16.pcm` test clip.
- `docs/INVESTIGATION.md` — API probe proof + route decision.
- `docs/WORKERS.md` — how workers pick up and run the issue backlog.
- `assets/` — icon.
- App code lands per issue (PWA shell, mic, socket, captions, …). Static build, Capacitor-wrap-ready.

## Run the relay (issue #2)

```bash
npm install
npm start            # http://localhost:8787  (PORT=8801 npm start to change port)
```

Open <http://localhost:8787> (loopback is a secure context) and press **Test clip** — it streams the
bundled Swahili clip through the relay and renders the English translation. No mic needed.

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
- Binds **127.0.0.1** only; issue #3 puts it behind an HTTPS host for phones.
- The relay secret is random per boot unless `RELAY_SECRET` is set (tokens then survive restarts).

### Verify (offline + live)

```bash
node server/verify.mjs      # ~65 s: mint, stream clip, reuse/no-token/forged/expired red runs
```

## Build checklist (GitHub issues, one at a time)

1. Verify API path — **done** (see INVESTIGATION; decision: AllModels 2-hop).
2. Token mint endpoint — short-lived client token, master key never in browser.
3. HTTPS host — Cloudflare Pages or similar, phone opens clean.
4. PWA shell — manifest, icons, service worker, installs full-screen.
5. Mic capture — Start/Stop, 16 kHz mono PCM chunks.
6. Socket connect — fetch token, open WebSocket, Swahili hint + English target.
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
