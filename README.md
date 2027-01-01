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

- `docs/INVESTIGATION.md` — API probe proof + route decision.
- `docs/WORKERS.md` — how workers pick up and run the issue backlog.
- `assets/` — icon.
- App code lands per issue (PWA shell, mic, socket, captions, …). Static build, Capacitor-wrap-ready.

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
`/root/.local/share/allmodels-io/api_key`; the browser only ever sees a short-lived minted token (issue 2).
