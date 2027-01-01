// Issue #6 — relay socket. Plain JS module, provider-agnostic: no DOM, no audio.
//
// Owns the credential lifecycle so the UI never touches a token:
//   connect() -> POST /mint -> open wss://…/stt?token=… -> events/status callbacks.
// The token is minted immediately before every open. On an auth close (4401) the
// module re-mints and reconnects EXACTLY ONCE, transparently; a second 4401 is a
// terminal 'error' status (no loop, no retry storm). `attempts` counts socket opens.
//
//   const handle = connect({ onEvent, onStatus });
//   await handle.opened;            // resolves once the socket is open (or rejects)
//   handle.send(frame);             // true if it went on the wire; false if dropped/not open
//   handle.droppedFrames;           // audio frames dropped by backpressure (issue #7)
//   handle.close(1000, 'done');     // user stop: never triggers the re-mint
//
// onStatus(state, info): state is 'connecting' | 'open' | 'closed' | 'error'.
// info always carries `attempts`; 'closed' carries {code, reason}; 'error' carries
// {message, terminal} plus {code, reason} for an auth failure. A non-terminal 'error'
// (socket error event) is always followed by 'closed'; a terminal one is not.
export const AUTH_CLOSE_CODE = 4401;
const MAX_ATTEMPTS = 2; // first open + exactly one re-mint
// Issue #7 backpressure: a slow network must never grow an unbounded send queue.
// 256 KiB ~= 80 frames = 8 s of audio. Audio frames are dropped past this; control
// frames (JSON strings) are always sent, so a Stop can never be swallowed.
export const MAX_BUFFERED_BYTES = 256 * 1024;

export function connect({ onEvent, onStatus, mintUrl = '/mint', socketUrl, openTimeoutMs = 10_000 } = {}) {
  const base =
    socketUrl || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/stt`;
  let ws = null;
  let attempts = 0;
  let userClosed = false;
  let terminal = false;
  let openTimer = null;
  let droppedFrames = 0;
  let resolveOpened;
  let rejectOpened;
  const opened = new Promise((resolve, reject) => {
    resolveOpened = resolve;
    rejectOpened = reject;
  });
  // Failures are also reported through onStatus, so an un-awaited `opened` must not
  // surface as an unhandled rejection. Awaiting callers still see the rejection.
  opened.catch(() => {});

  const emit = (state, info = {}) => onStatus?.(state, { attempts, ...info });
  const fail = (err, info = {}) => {
    if (terminal) return;
    terminal = true;
    clearTimeout(openTimer);
    rejectOpened(err);
    emit('error', { message: String(err.message || err), terminal: true, ...info });
  };

  async function openAttempt() {
    attempts++;
    emit('connecting', { attempt: attempts, remint: attempts > 1 });
    let minted;
    try {
      // Mint immediately before opening: the credential is single-use and short-lived.
      const res = await fetch(mintUrl, { method: 'POST' });
      if (!res.ok) throw new Error(`mint HTTP ${res.status}`);
      minted = await res.json();
    } catch (err) {
      fail(err);
      return;
    }
    if (userClosed || terminal) return; // stopped while the mint was in flight
    const sock = new WebSocket(`${base}?token=${encodeURIComponent(minted.token)}`);
    ws = sock;
    let handleOpened = false; // whether THIS attempt ever reached 'open'

    sock.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return; // binary/non-JSON upstream frames are not part of the event protocol
      }
      onEvent?.(msg);
    };
    sock.onerror = () => {
      if (!terminal && !userClosed) emit('error', { message: 'socket error', terminal: false });
    };
    sock.onopen = () => {
      handleOpened = true;
      clearTimeout(openTimer);
      if (userClosed) {
        sock.close(1000, 'client stop');
        return;
      }
      resolveOpened(handle);
      emit('open', { attempt: attempts });
    };
    sock.onclose = (ev) => {
      clearTimeout(openTimer);
      if (terminal) return; // the terminal error was already reported
      // The relay completes the handshake even for a bad token, so 4401 can arrive
      // right after 'open'. Re-mint once, transparently, unless the user stopped.
      if (!userClosed && ev.code === AUTH_CLOSE_CODE) {
        if (attempts < MAX_ATTEMPTS) {
          openAttempt();
          return;
        }
        fail(new Error(`authentication failed twice (${ev.code}${ev.reason ? ' ' + ev.reason : ''})`), {
          code: ev.code,
          reason: ev.reason,
        });
        return;
      }
      if (!userClosed && !handleOpened) {
        // Closed before ever opening (and not an auth retry): unblock await opened.
        rejectOpened(new Error(`socket closed (${ev.code}${ev.reason ? ' ' + ev.reason : ''})`));
      }
      emit('closed', { code: ev.code, reason: ev.reason });
    };
    openTimer = setTimeout(() => {
      try {
        sock.close(); // do not leave a socket that may still open later
      } catch {}
      fail(new Error('socket open timeout'));
    }, openTimeoutMs);
  }

  const handle = {
    opened,
    get attempts() {
      return attempts;
    },
    get readyState() {
      if (ws) return ws.readyState;
      return terminal || userClosed ? WebSocket.CLOSED : WebSocket.CONNECTING;
    },
    /** Audio frames dropped because the socket was backed up (issue #7). */
    get droppedFrames() {
      return droppedFrames;
    },
    /** Bytes queued in the browser but not yet on the wire. */
    get bufferedAmount() {
      return ws?.bufferedAmount ?? 0;
    },
    /**
     * Returns true when the frame went to the socket. Binary audio is dropped when
     * bufferedAmount is over MAX_BUFFERED_BYTES; JSON control frames always go.
     */
    send(frame) {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      if (typeof frame !== 'string' && ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        droppedFrames++;
        return false;
      }
      ws.send(frame);
      return true;
    },
    close(code = 1000, reason = 'client stop') {
      if (terminal || userClosed) return;
      userClosed = true;
      clearTimeout(openTimer);
      rejectOpened(new Error('closed by client'));
      if (ws && ws.readyState <= WebSocket.OPEN) {
        ws.close(code, reason); // 'closed' is emitted from the real close event
      } else {
        emit('closed', { code, reason }); // still minting: no socket to close
      }
    },
  };

  openAttempt();
  return handle;
}
