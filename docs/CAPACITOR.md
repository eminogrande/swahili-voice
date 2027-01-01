# Capacitor wrap (later — NOT done in issue #12)

`public/` **is** the static build: plain JS modules, no bundler, no framework, no desktop-only
APIs. Every relay call is a **relative** same-origin URL (`POST /mint`, `WS /stt`, `POST /tts`,
see `public/socket.js:26-28`, `public/voiceout.js:248`), so the shell works from any relay host
unchanged. No Capacitor package, native project or other dependency is added in #12; this file is
the exact wrap recipe for when Emin approves it.

Proven in #12: `public/` served by a plain static file server (no relay logic) loads the shell
with no console errors; `grep` finds no `require(`, `process.`, `window.require` or `file://`
in `public/`.

## Wrap steps (later, needs Emin's go — adds dev dependencies)

```bash
npm install @capacitor/core
npm install --save-dev @capacitor/cli @capacitor/android @capacitor/ios
npx cap init "Swahili Live" com.emin.swahili --web-dir public
npx cap add android
npx cap add ios
```

`capacitor.config.ts`:

```ts
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.emin.swahili',
  appName: 'Swahili Live',
  webDir: 'public',            // the static build IS public/ — no build step
  server: {
    androidScheme: 'https',    // secure context: mic, service worker, wake lock need it
    allowCleartext: false,     // all live traffic is HTTPS/WSS only
  },
  android: { allowCleartext: false },
};

export default config;
```

```bash
npx cap sync          # copies public/ into the native projects
npx cap open android  # Android Studio: build/run
npx cap open ios      # Xcode: build/run (macOS only)
```

## How the wrapped app reaches the HTTPS relay

The shell uses **relative** URLs, which is correct for the web app (same origin as the relay).
Inside Capacitor the shell origin is the webview (`https://localhost` on Android with the config
above, `capacitor://localhost` on iOS), so a relative `/mint` would hit the webview, not the relay.
At wrap time exactly one small change is needed (**proposed, not built in #12**):

1. Add a relay-origin constant used by `socket.js` (`mintUrl`/`socketUrl` already accept
   overrides) and `voiceout.js` (`/tts`), defaulting to same-origin, set to
   `https://swahili.178.105.82.203.sslip.io` for the native build. `location.host` in
   `socket.js:28` is the only place the WS URL is derived.
2. Relay `ALLOWED_ORIGINS` must then also allow the webview origins
   (`https://localhost`, `capacitor://localhost`), and `/mint` + `/tts` need CORS headers for the
   now cross-origin browser fetch (today they are same-origin, so no CORS exists). The `/stt`
   WebSocket has no Origin check (see `docs/parked.md`); tokens stay single-use 60 s.
3. Do **not** point Capacitor's `server.url` at the relay instead: that loads the remote shell and
   throws away the bundled offline shell the service worker provides.

## Microphone permissions / entitlements

- **Android**: `android/app/src/main/AndroidManifest.xml` needs
  `<uses-permission android:name="android.permission.RECORD_AUDIO" />`.
  `allowCleartext: false` above keeps `usesCleartextTraffic` off, so only the HTTPS relay is
  reachable. The runtime permission prompt comes from the webview's `getUserMedia`
  (`public/audio.js`); respond to it in the native shell if the webview does not delegate it
  automatically (Capacitor's default WebViewClient does on recent versions — verify on a device).
- **iOS**: `ios/App/App/Info.plist` needs `NSMicrophoneUsageDescription`
  (e.g. "Swahili Live listens to Swahili speech and shows live English captions.").
  ATS defaults already require HTTPS; the relay is HTTPS with a Let's Encrypt cert, so no ATS
  exception is needed. `getUserMedia` requires a secure context — the default
  `capacitor://localhost` origin qualifies.

## Keep true after the wrap

- The shell is still plain files: bump `const CACHE` in `public/sw.js` on every shell change and
  re-run `npx cap sync` (installed clients pick the new shell up on next load).
- No new runtime dependency on the web side; the only npm runtime dependency stays `ws` (relay).
- Human phone tests stay required: real mic, speaker echo, autoplay unlock, wake lock, install.
