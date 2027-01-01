// Swahili Live — minimal shell service worker (issue #4).
// Caches the static shell only. Never intercepts /mint, /stt or /tts.
// v3 (issue #6): adds /socket.js and ships the refactored app.js + audio.js.
// v4 (issue #7): ships the latency-instrumented app.js + socket.js (backpressure).
// v5 (issue #8): ships the caption UI app.js + style.css (status phases, bounded DOM).
// v6 (issue #9): adds /wakelock.js and ships the app.js that acquires it per session.
// v7 (issue #10): ships the error phase + badge + Reconnect (app.js, index.html, style.css).
// v8 (issue #11): adds /voiceout.js and ships the Mute/Speak toggle + echo-gated app.js.
// v9 (issue #12): ships style.css with AA-contrast filled buttons (deeper accent/danger).
const CACHE = 'swahili-live-shell-v9';
const SHELL = [
  '/',
  '/index.html',
  '/app.js',
  '/socket.js',
  '/audio.js',
  '/wakelock.js',
  '/voiceout.js',
  '/style.css',
  '/pcm-worklet.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon.svg',
];
const SHELL_PATHS = new Set(SHELL);
const RELAY_PATHS = new Set(['/mint', '/stt', '/tts']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (RELAY_PATHS.has(url.pathname)) return;
  if (!SHELL_PATHS.has(url.pathname)) return;
  event.respondWith(caches.match(req).then((cached) => cached || fetch(req)));
});
