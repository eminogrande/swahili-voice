// Swahili Live — Screen Wake Lock (issue #9). Keeps the phone screen lit while a
// listening session runs (mic or Test clip), so a long conversation does not die
// because the screen slept.
//
// Plain browser module, no dependency. Feature-detected: where `navigator.wakeLock`
// is missing (older engines, insecure contexts) acquire() returns false and nothing
// throws — a silent no-op, with no artificial keep-awake fallback (no video hacks).
//
//   import * as wakeLock from './wakelock.js';
//   wakeLock.isSupported         // boolean
//   await wakeLock.acquire()     // true: a 'screen' lock is held now; false: unsupported,
//                                //      refused, hidden, or one was held already
//   wakeLock.release()           // releases it (idempotent) and ends the session
//
// While a session is active the browser itself drops the lock whenever the page is
// hidden; on the next `visibilitychange` back to visible (and only then) it is
// re-acquired — exactly once per return. Hidden, nothing is requested or held.
// Every request/release is logged with console.debug for the proof harness.
const supported =
  typeof navigator !== 'undefined' && !!navigator.wakeLock && typeof navigator.wakeLock.request === 'function';

let sentinel = null; // the active WakeLockSentinel; non-null only while a lock is held
let want = false; // a listening session is active: hold the lock whenever visible
let pending = null; // in-flight request (guards duplicate requests)

export const isSupported = supported;

// Read-only counters for the headless proof harness (server/verify-wakelock.mjs) and for
// a phone with no console. The module never reads them back for its decisions.
if (typeof window !== 'undefined') {
  window.__wakeLock = { supported, requested: 0, acquired: 0, released: 0, reacquired: 0, held: false };
}

function log(...args) {
  console.debug('[wakelock]', ...args);
}

function count(name) {
  if (typeof window === 'undefined') return;
  const c = window.__wakeLock;
  c[name]++;
  c.held = !!sentinel;
}

/** Lets go of `s` without waiting; never throws. */
function drop(s, why) {
  s.release().catch(() => {});
  log('release', why);
}

/** Records the sentinel once the browser hands it over. */
function hold(s, reason) {
  s.addEventListener('release', () => {
    // Fires once per sentinel: our own release() call or the browser's (page hidden,
    // battery saver, another app in front). Forget it so the next return re-requests.
    if (sentinel === s) sentinel = null;
    count('released');
    log('released by browser or app', `visibility=${document.visibilityState}`);
  });
  sentinel = s;
  count('acquired');
  if (reason === 'visible') count('reacquired');
  log('acquired', `type=${s.type}`, reason);
}

async function requestLock(reason) {
  count('requested');
  log('request', reason);
  try {
    const s = await navigator.wakeLock.request('screen');
    // The session may have ended (or the page gone hidden) while the request was in
    // flight: never keep a lock nobody asked for any more.
    if (!want || document.visibilityState !== 'visible') {
      s.addEventListener('release', () => count('released'));
      drop(s, 'stale request (session ended or page hidden meanwhile)');
      return false;
    }
    hold(s, reason);
    return true;
  } catch (err) {
    log('request refused', reason, err?.name || err, err?.message || '');
    return false;
  } finally {
    pending = null;
  }
}

function onVisibility() {
  if (document.visibilityState === 'visible') {
    // Re-acquire only while a session is active, and only once per return.
    if (want && !sentinel && !pending) pending = requestLock('visible');
  } else if (sentinel) {
    // Hidden: the browser releases the lock itself; release explicitly too so nothing is
    // held needlessly and the next return starts from a clean state.
    const s = sentinel;
    sentinel = null;
    drop(s, 'page hidden');
    if (typeof window !== 'undefined') window.__wakeLock.held = false;
  }
}

if (supported) document.addEventListener('visibilitychange', onVisibility);

/** Asks for the screen lock for the session that is starting now (from the user gesture). */
export async function acquire() {
  if (!supported) return false; // silent no-op on engines without the API
  want = true;
  if (sentinel || pending) return !!sentinel; // already held / being asked: one lock per session
  if (document.visibilityState !== 'visible') {
    log('not visible: will request on return');
    return false;
  }
  pending = requestLock('session');
  return pending;
}

/** Ends the session: releases the lock if held; nothing is re-acquired on the next return. */
export function release() {
  want = false;
  const s = sentinel;
  sentinel = null;
  if (s) drop(s, 'session ended');
  else log('release: nothing held');
  if (typeof window !== 'undefined') window.__wakeLock.held = false;
}
