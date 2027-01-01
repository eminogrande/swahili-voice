# Investigation — Swahili → English live translation route

Date: probe run on this VPS. Key: AllModels master key at
`/root/.local/share/allmodels-io/api_key` (never printed; referenced as `$KEY`).
Base URL: `https://api.allmodels.io` — auth `Authorization: Bearer $KEY`.

## Catch (confirmed)

**The AllModels Soniox route does NOT expose native translation.** Verified three ways:

1. **Model catalog** `GET /v1/models` → `soniox/stt-rt-v6` streaming `portableOptions`:
   `commit_strategy, turn_detection, include_timestamps, keyterms, context, diarization,
   silence_duration_ms, turn_timeout_ms`. No `translation`, no `target_language`, no `language_hints`
   at the portable layer.
2. **OpenAPI schema** `https://api.allmodels.io/openapi.yaml` → `SonioxSttOptions` (lines ~1070–1112):
   `audio_format, sample_rate, num_channels, language_hints, context, enable_endpoint_detection,
   enable_speaker_diarization, commit_strategy, vad_silence_threshold_secs, min_silence_duration_ms,
   keyterms`. **No translation field.**
3. **Live WebSocket probes** (`wss://api.allmodels.io/v1/stt`):
   - `provider_options[translation][type]=one_way&provider_options[translation][target_language]=en`
     → **HTTP 400** `unknown_stt_parameter`: "Provider-native parameters must use provider_options[<name>]."
   - Flat `provider_options[translation]={"type":"one_way","target_language":"en"}` (URL-encoded)
     → socket **opens**, streams Swahili tokens, but **zero translation tokens** returned.
     The option is accepted by the router (`additionalProperties`) and **silently dropped** — not forwarded to Soniox.

Conclusion: 1-hop native translation is **not reachable through AllModels**.

## What DOES work on AllModels (proof)

### Live Swahili STT (normalized events)
```
wss://api.allmodels.io/v1/stt?model=soniox/stt-rt-v6&audio_format=pcm_16000&language=sw&provider_options[enable_endpoint_detection]=true
```
- Send raw mono s16le 16 kHz PCM, 3200-byte (100 ms) binary frames.
- Events: `stt.session.started`, `stt.transcript.partial` (word-by-word: "Hab" → "Habari" → "Habari yako?" …),
  `stt.transcript.final`.
- Result on a 4.23 s Swahili clip: final = `Habari yako? Ninataka kwenda sokoni leo kununua matunda.` (exact).
- First token ≈ 1.6 s after start (includes real-time audio pacing); connect ≈ 0.3 s.
- Controls: `stt.audio.commit`, `stt.audio.clear`, `stt.session.close`.
- Note: `interim_results=true` is **rejected** for soniox (`unsupported_stt_option`); partials are on by default.

### File STT (HTTP, OpenAI-compat)
```
POST /oai/audio/transcriptions  (multipart: file, model=soniox/stt-async-v6, language=sw, response_format=verbose_json)
```
→ `{"language":"sw","text":"Habari yako? Ninataka kwenda sokoni leo kununua matunda.", words:[…timestamps…]}`
in ≈ 2.9 s for 4.23 s audio.

### Fast LLM translation (2nd hop)
```
POST /oai/chat/completions
{"model":"deepseek/deepseek-v4.1-flash-ultrafast","messages":[{system:"Translate Swahili to English. Output only English."},{user:"<swahili>"}],"temperature":0}
```
→ English in ≈ 1.1 s for a short sentence. **Caveat:** this is a reasoning model
(`reasoning_tokens: 52` on a 60-token cap) — set a generous `max_tokens` and/or low reasoning effort,
or pick a non-reasoning fast model, so the translation is not truncated.
Other fast options in catalog: `deepseek/deepseek-v4.1-flash-ultrafast:nitro`, `z-ai/glm-5.3-flash-abliterated:nitro`,
`qwen/qwen4-35b-a3b-abliterated:nitro`.

### TTS voice-out (Task 11)
```
POST /oai/audio/speech  {"model":"soniox/tts-rt-v2","voice":"Adrian","input":"<english>"}
```
→ mp3 (44.1 kHz mono). Soniox TTS speaks Swahili too (used to generate the test clip).
Streaming TTS: `GET /v1/tts` WebSocket. OpenAI-compat TTS takes complete text per request.

## Soniox direct (the 1-hop alternative)

Soniox native real-time STT **translation** streams transcript + translation tokens over one WebSocket,
tagged `translation_status: original|translation`, mid-sentence (docs:
https://soniox.com/docs/stt/rt/real-time-translation). Lowest latency, but requires a **separate Soniox
API key/account** — we only have the AllModels key today.

## Decision

**Build the 2-hop path on AllModels now: `soniox/stt-rt-v6` live STT → fast LLM translation, one billing account.**
- Works today with the key we hold; no second vendor account needed.
- Keep the audio-capture + WebSocket + caption layer **provider-agnostic** (plain JS modules) so swapping in
  **Soniox direct 1-hop** later is a config/endpoint change, not a rewrite — do this if/when a Soniox key is provided
  and lower latency is worth the second account.
- Latency budget: STT partials are near-real-time; the LLM hop adds ~1 s per finalized sentence. Translate on
  **finalized** sentences (or stable partial chunks) to keep captions readable under ~1 s after each sentence ends.

## Latency — where the time goes (issue #7)

Measured 2027-01-01 on this VPS against the live relay and directly against AllModels.
All numbers are **first audio frame sent → first `stt.transcript.partial`** (the clip is
4.47 s; frames are 3200 B at 100 ms), and **final received → `translation.final` received**.
Harness: `server/verify.mjs` (node client, cold + warm session), `server/verify-mic.mjs`
(headless Chrome, fake mic = the clip looping, and the Test clip in the page), direct probe
= scratch `ws` script with the key read at runtime. Full runs: the PR for issue #7.

| Path | first partial (cold) | first partial (warm) | final → English |
|---|---|---|---|
| Direct `/v1/stt`, no relay (endpoint detection on, deflate off) | 1243–1292 ms | 1238–1301 ms | — |
| Direct, endpoint detection **off** | 1292 ms | 1238 ms | — |
| Direct, permessage-deflate **on** (what the relay used to negotiate) | 1244 ms | 1277–1299 ms | — |
| Relay, node client (`verify.mjs`, live) | 1285–1472 ms | 1238–1289 ms | 605–1429 ms (relay `llm_ms` ≈ page `enMs`) |
| Relay, fake mic in headless Chrome (`verify-mic.mjs`, live) | 1231–1481 ms | — | 566–1044 ms |
| Relay, Test clip in the page (`verify-mic.mjs`, live) | 1294–1370 ms | — | 558–1752 ms |

Before #7 the old relay measured the same (1472 / 1287 ms live): **the "5–6 s first token" was
a measurement bug** — `verify.mjs` printed `Date.now() - t0` *after* `await done` (the English),
so it reported total-to-English and labelled it "first partial".

Attribution (from the relay's `relay.timing` record, live):
- **client → relay:** 4–17 ms (`first_audio_in_ms`). The `/mint` round-trip (60–760 ms over
  HTTPS/Caddy) happens before the socket opens and is not on the audio path.
- **relay upstream open:** 240–500 ms (TLS + upgrade to `api.allmodels.io`). The first frame waits
  exactly that long in `pending` (`upstream_queue_ms` 240–397 ms) and is flushed as a burst the
  instant upstream opens. Cost on the first token: ≈ +50–200 ms cold vs direct. Warm ≈ direct.
- **Soniox first token:** ≈ 1.0–1.2 s of audio before `"Hab"` (includes real-time pacing). Dominant,
  provider-side, identical cold vs warm — there is no Soniox cold-start to fix.
- **permessage-deflate:** `ws` **clients default to `perMessageDeflate: true`** (ws 8, `lib/websocket.js`
  `initAsClient`), so the relay used to offer it and AllModels accepted (`ws.extensions ===
  'permessage-deflate'`, probed). Every 3200 B PCM frame was zlib-deflated on the relay. No measurable
  first-token effect (within noise above), but pure waste per frame; now off on both hops.
- **`enable_endpoint_detection`:** no first-token effect; finals arrive on a pause without `commit` in
  both modes (142 ms on / 123 ms off after speech end). Kept **on** (documented endpointing control).
- **final → English:** entirely the DeepSeek call (relay adds ~0 ms: page `enMs` == relay `llm_ms`).
  13 samples 0.57–1.75 s, median ≈ 1.1 s. Direct probe: 519–800 ms typical, `reasoning_effort: low`
  changes nothing (59 vs 61 reasoning tokens of 78 — the model reasons before it answers), streaming
  gives no earlier first token (TTFT ≈ total), `:nitro` variant 512–572 ms (same model).

What was fixed (ours): deflate off, pending/upstream queues capped at 256 KiB (drops counted,
logged, surfaced), `relay.timing` events + one `relay.timing` log line per session, `window.__latency`
in the page, stalled upstream → `relay.error` + close 1011 with the reason.

Proposed, **not** done (bills or changes behaviour):
- Open the upstream socket at `/mint` time (overlap the 240–500 ms upstream open with the mint round-trip):
  would cut the cold first token by ~0.2–0.5 s, but every mint would hold an idle Soniox session
  (mints that never stream included). Needs Emin's call on cost.
- English under 1 s: switch the hop to a non-reasoning fast model (61 of 78 output tokens are reasoning
  today); `reasoning_effort`, streaming and `:nitro` do not help (measured). Model change = quality
call, so proposed not implemented. Translating stable partials before the final would add LLM calls.

## Browser-safe auth (token mint) — important nuance

- `POST /v1/realtime/client-secrets` (Bearer master key) returns a **single-use `client_secret` + direct
  WebSocket `url`** for an untrusted browser/mobile client, `expires_in_seconds` 30–900. Proof: openapi.yaml
  `/v1/realtime/client-secrets` (line ~8834) and `/v1/realtime` (line ~4352, "Connect with a single-use client_secret").
- **`/v1/stt` is Bearer-master-key only** — its query params have **no `client_secret`** (verified: parameter list
  ends at `provider_options`; no client_secret anywhere in the `/v1/stt` section). A minted client_secret does
  **not** authenticate `/v1/stt`.
- The client_secret works on **`/v1/realtime`**, whose profile is either `speech_to_speech` or a **`pipeline`**
  (`RealtimeProfileRequest`, type `pipeline`) requiring **`stt` + `tts` + `upstream`**. `upstream.url` is our own
  secure WebSocket that receives transcripts and returns response text; AllModels does STT and TTS around it.

**Consequence for issue 2/6/11:** the browser-safe native path is a **Realtime pipeline profile**
(stt=`soniox/stt-rt-v6`, tts=`soniox/tts-rt-v2`, upstream=our translation server) + `client-secrets` mint.
The LLM translation hop lives in our `upstream` server. This needs a small always-on WS upstream, not just a
serverless mint. Alternative: a thin relay holding the master key that proxies `/v1/stt` and does the LLM hop,
with our own short-lived token.

## Decision for issue 2 — thin relay (approved, built)

Emin chose the **thin relay** over the native pipeline + `client-secrets` mint. The pipeline path was
**not** built or verified live; the relay is built in `server/relay.mjs`.

- `POST /mint` → `{token, expires_at}`: HMAC-signed, single-use, 60 s TTL, held in memory.
- `GET /stt?token=…` (WebSocket): rejected with close **4401** if the token is missing/expired/used/forged
  (no token at all → HTTP 401). Accepted → opens `/v1/stt` with `Authorization: Bearer <master key>`,
  pipes client 3200-byte PCM frames up and `stt.*` events down, and on every `stt.transcript.final` calls
  the LLM and emits `{"type":"translation.final","sw":…,"en":…}`.
- `POST /tts {text}` → `audio/mpeg`.
- Live proof (`PORT=8801 node server/verify.mjs`, all PASS): clip final
  `Habari yako? Ninataka kwenda sokoni leo kununua matunda.` → `How are you? I want to go to the market today to buy fruit.`
  Red runs: reused/expired/forged token → 4401, no token → HTTP 401.
- Upstream `stt.transcript.final` carries `text` at the top level (probed live, 2026-01-01).
- The master key never leaves the server; `verify.mjs` greps all of `public/` for it (0 hits).
- `POST /mint` is intentionally unauthenticated: it is the app's own issuance endpoint and the browser has
  no other credential. Issue #3 exposes the relay publicly behind Caddy HTTPS and adds an Origin/Referer
  allowlist (`ALLOWED_ORIGINS`) plus a per-IP fixed-window rate limit (`RATE_LIMIT_MAX`,
  `RATE_LIMIT_WINDOW_MS`) on `/mint` and `/tts`; disallowed origin → 403, over limit → 429. Proven live
  through `https://swahili.178.105.82.203.sslip.io/` (see README).

## Reproduce

Scratch probe lived at `/mnt/HC_Volume_107808644/scratch/swahili-probe` (ws + ffmpeg). Test clip generated via
Soniox TTS, converted `ffmpeg -i sw.mp3 -ar 16000 -ac 1 -c:a pcm_s16le sw16.wav`. No secrets are stored in this repo.
