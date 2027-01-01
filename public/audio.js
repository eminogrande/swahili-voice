// Issue #5 — microphone capture. Plain JS module, provider-agnostic: no socket, no DOM.
//
//   mic (whatever rate the AudioContext runs at) -> mono downmix -> resample to 16 kHz
//   -> signed 16-bit LE -> frames of EXACTLY 3200 bytes (100 ms), handed to onFrame.
//
// The worklet does the sample-rate conversion on the audio thread; this module owns the
// lifecycle: getUserMedia -> AudioWorklet -> stop() releases everything synchronously so
// no frame can be delivered after Stop.
export const TARGET_RATE = 16000;
export const FRAME_SAMPLES = 1600; // 100 ms at 16 kHz
export const FRAME_BYTES = FRAME_SAMPLES * 2; // 3200

/** Turns a getUserMedia/AudioContext failure into something a person can act on. */
export function micErrorMessage(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone blocked — allow mic access for this site in your browser settings, then press Start mic again.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No microphone found on this device.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Microphone is busy or unavailable — close other apps using it, then try again.';
    case 'OverconstrainedError':
      return 'This microphone cannot provide the requested audio format.';
    case 'AbortError':
      return 'Microphone capture was interrupted by the device.';
    default:
      return String(err?.message || err);
  }
}

/**
 * Starts capture. Resolves with { stop, tracks, sampleRate } once frames are flowing.
 * onFrame(ArrayBuffer) is called with exactly FRAME_BYTES bytes, ~10x per second.
 * On any failure everything already acquired is released before the error is rethrown.
 */
export async function startMic({ onFrame, workletUrl = '/pcm-worklet.js' } = {}) {
  if (typeof onFrame !== 'function') throw new TypeError('startMic needs an onFrame callback');
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone needs a secure context — open the app over https:// (or localhost).');
  }

  let stream = null;
  let ctx = null;
  let source = null;
  let node = null;
  let sink = null; // zero-gain node: pulls the worklet graph without audible output
  let stopped = false;

  // Synchronous and idempotent: the stopped flag is set first, so a frame already in
  // flight from the worklet port is dropped instead of reaching onFrame.
  const release = () => {
    stopped = true;
    if (node) {
      node.port.onmessage = null;
      try {
        node.disconnect();
      } catch {}
    }
    if (sink) {
      try {
        sink.disconnect();
      } catch {}
    }
    if (source) {
      try {
        source.disconnect();
      } catch {}
    }
    if (stream) for (const track of stream.getTracks()) track.stop();
    if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
    node = null;
    sink = null;
    source = null;
    ctx = null;
  };

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    ctx = new AudioContext();
    await ctx.audioWorklet.addModule(workletUrl);
    node = new AudioWorkletNode(ctx, 'pcm16k');
    node.port.onmessage = (ev) => {
      if (stopped) return; // no trailing frames after Stop
      onFrame(ev.data);
    };
    source = ctx.createMediaStreamSource(stream);
    source.connect(node);
    // Issue #6 (iOS/Safari, #16 review F1): Safari only runs a worklet whose output is
    // pulled by the destination. Route source -> worklet -> gain(0) -> destination so
    // the graph is pulled on every engine; gain 0 keeps it inaudible.
    sink = ctx.createGain();
    sink.gain.value = 0;
    node.connect(sink);
    sink.connect(ctx.destination);
    // iOS/Safari can hand back a suspended context; the click that got us here is the gesture.
    if (ctx.state === 'suspended') await ctx.resume();
    const tracks = stream.getAudioTracks();
    return {
      tracks,
      sampleRate: ctx.sampleRate,
      stop() {
        if (stopped) return;
        release();
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}