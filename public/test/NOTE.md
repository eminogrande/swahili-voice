# Test clip

`sw16.pcm` — raw **mono signed-16-bit-LE, 16 kHz** PCM, no header. 142 942 bytes = 4.47 s =
44 full 3200-byte (100 ms) frames + 1 short tail frame.

Spoken Swahili: *"Habari yako? Ninataka kwenda sokoni leo kununua matunda."*
("How are you? I want to go to the market today to buy fruit.")

## How it was made

Generated with the AllModels TTS endpoint (Soniox speaks Swahili), then resampled with ffmpeg:

```bash
KEY=$(tr -d ' \t\r\n' < /root/.local/share/allmodels-io/api_key)   # never printed, never committed
curl -sS -o sw.mp3 https://api.allmodels.io/oai/audio/speech \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"soniox/tts-rt-v2","voice":"Adrian","input":"Habari yako? Ninataka kwenda sokoni leo kununua matunda."}'
ffmpeg -i sw.mp3 -ar 16000 -ac 1 -f s16le sw16.pcm
```

`-f s16le` writes **headerless** PCM directly. Do not use the "strip 44 bytes from the WAV" shortcut:
ffmpeg's WAV carries a `LIST/INFO` chunk, so its `data` payload starts at byte **78**, not 44
(verified: `sw16.wav[78:] == sw16.pcm`, `sw16.wav[44:] != sw16.pcm`). Stripping 44 would leave 34
bytes of header in the audio.

The mp3 and wav intermediates are not committed — only the raw PCM the harness streams.