import { createGestureMapper } from './gesture.js';
import { formatGestureHint } from './gesture-hint.js';
import { createHandCursor, drawHandOverlay } from './hand-cursor.js';

// Two official GCS addresses serve the same versioned model. Some venue
// networks can reach the bucket hostname while failing DNS for the shared host.
const modelPath = 'gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task';
const modelUrls = [
  'https://mediapipe-models.storage.googleapis.com/' + modelPath,
  'https://storage.googleapis.com/mediapipe-models/' + modelPath
];

const visionUrl = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304';
const modelCacheName = 'pixel-city-gesture-model-v1';
const modelDigest = '97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482';

const cameraErrors = {
  NotAllowedError: 'Camera permission was declined. You can keep watching or use the sliders.',
  NotFoundError: 'No camera found. Connect one and try again, or use the sliders.',
  NotReadableError: 'Could not read the camera. Check the device or close other apps using it, then try again.'
};

async function readModel(response) {
  if (!response.ok) throw new Error('Hand model HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== 8_373_440) throw new Error('Incomplete hand model.');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  if (hex !== modelDigest) throw new Error('Invalid hand model.');
  return bytes;
}

async function loadModel(signal) {
  // Both mirrors contain the same pinned file. Use one cache key on reads and writes.
  const key = modelUrls[0];
  let cache;
  try {
    cache = await globalThis.caches?.open(modelCacheName);
    const saved = await cache?.match(key);
    if (saved) return await readModel(saved);
  } catch {
    // Private browsing, storage eviction or an invalid copy can fall back to the network.
  }
  signal.throwIfAborted();
  const race = new AbortController();
  const fetchSignal = AbortSignal.any([signal, race.signal, AbortSignal.timeout(30_000)]);
  let bytes;
  try {
    bytes = await Promise.any(modelUrls.map(async url =>
      readModel(await fetch(url, { signal: fetchSignal }))));
  } finally {
    race.abort();
  }
  signal.throwIfAborted();
  // Writing to disk should not delay the first frame.
  if (cache) cache.put(key, new Response(bytes)).catch(() => {});
  return bytes;
}

async function loadRuntime() {
  const { GestureRecognizer, FilesetResolver } = await import(visionUrl + '/+esm');
  const files = await FilesetResolver.forVisionTasks(visionUrl + '/wasm');
  // The resolver selects SIMD or non-SIMD paths; the native preloads fetch their contents.
  for (const [href, as] of [[files.wasmLoaderPath, 'script'], [files.wasmBinaryPath, 'fetch']]) {
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = as;
    if (as === 'fetch') link.crossOrigin = 'anonymous';
    link.href = href;
    document.head.append(link);
  }
  return { GestureRecognizer, files };
}

const hints = {
  idle: 'Show a hand',
  ready: '↑↓ Height · ←→ Nature/City',
  lifting: '↑ Height',
  lowering: '↓ Height',
  greening: '← Nature',
  building: '→ City',
  rest: 'Open hand to resume',
  ambiguous: 'Open hands clearly',
  'two-hands': '2 Hands · Orbit & Zoom',
  orbiting: 'Move both palms to orbit',
  'zooming-in': 'Hands apart · Zoom In',
  'zooming-out': 'Hands together · Zoom Out',
  pointing: 'Point · Pinch or hold',
  clicking: 'Tap UI'
};

export function setupHandControls({ getScene, applyGesture }) {
  const button = document.querySelector('#camera');
  const status = document.querySelector('#status');
  const video = document.querySelector('#video');
  const hint = document.querySelector('#hand-hint');
  const hintText = document.querySelector('#hand-hint-text');

  const mapper = createGestureMapper();
  const cursor = createHandCursor();

  let tracker = null;
  let creatingTracker = null;
  let runtime = null;
  let assets = null;
  let stream = null;
  let lastVideo = -1;
  let session = null;
  let running = false;
  let feedbackIdle = null;
  let feedbackUntil = 0;

  function getOverlay() {
    const canvas = document.querySelector('#hand-overlay');
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    return { canvas, ctx };
  }

  function resizeOverlay(canvas, ctx) {
    const width = window.innerWidth || canvas.clientWidth || 1;
    const height = window.innerHeight || canvas.clientHeight || 1;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width, height };
  }

  function clearOverlay() {
    const overlay = getOverlay();
    if (!overlay) return;
    const { width, height } = resizeOverlay(overlay.canvas, overlay.ctx);
    drawHandOverlay(overlay.ctx, width, height, [], 'idle', null);
  }

  function renderOverlay(hands, state, cursorState, now) {
    const overlay = getOverlay();
    if (!overlay) return;
    const { width, height } = resizeOverlay(overlay.canvas, overlay.ctx);
    drawHandOverlay(overlay.ctx, width, height, hands, state, cursorState, now);
  }

  function showHint(state) {
    const scene = getScene?.();
    const message = formatGestureHint(state, scene) ?? hints[state] ?? state ?? '';
    if (hint && (hint.hidden || hint.dataset.state !== state)) {
      hint.dataset.state = state;
      hint.hidden = false;
      if (status) status.textContent = hints[state] ?? message;
    }
    if (hintText && hintText.textContent !== message) hintText.textContent = message;
  }

  function reset() {
    mapper.reset();
    cursor.reset();
    clearOverlay();
    feedbackIdle = null;
    if (running) showHint('idle');
  }

  function stop(message = 'Camera is off.') {
    clearTimeout(warmTimer);
    session?.abort();
    session = null;
    if (assets && !assets.ready) {
      assets.controller.abort();
      assets = null;
    }
    if (!running && tracker) {
      tracker.close();
      tracker = null;
    }
    running = false;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (video) video.srcObject = null;
    reset();
    if (hint) hint.hidden = true;
    lastVideo = -1;
    if (button) button.textContent = 'Start camera';
    if (status) status.textContent = message;
  }

  function prepareAssets() {
    if (assets) return assets.promise;
    const job = { controller: new AbortController(), ready: false };
    assets = job;
    runtime ??= loadRuntime().catch(error => {
      runtime = null;
      throw error;
    });
    job.promise = Promise.all([runtime, loadModel(job.controller.signal)]).then(result => {
      job.ready = true;
      return result;
    }).catch(error => {
      job.controller.abort();
      if (assets === job) assets = null;
      throw error;
    });
    return job.promise;
  }

  const warmTimer = setTimeout(() => {
    if (navigator.mediaDevices?.getUserMedia) prepareAssets().catch(() => {});
  }, 800);

  async function createTracker({ GestureRecognizer, files }, bytes) {
    const options = {
      baseOptions: { modelAssetBuffer: bytes, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5
    };
    try {
      return await GestureRecognizer.createFromOptions(files, options);
    } catch (error) {
      if (!session) throw error;
      options.baseOptions.delegate = 'CPU';
      return GestureRecognizer.createFromOptions(files, options);
    }
  }

  async function handTracker(signal, onStarting) {
    if (tracker) return;
    const [vision, bytes] = await prepareAssets();
    signal.throwIfAborted();
    if (tracker) return; // An earlier native compilation finished while assets were loading.
    onStarting();
    // Native delegate creation cannot be interrupted. A rapid restart can join it.
    creatingTracker ??= createTracker(vision, bytes).then(ready => {
      if (session) tracker = ready;
      else ready.close();
    }).finally(() => { creatingTracker = null; });
    await creatingTracker;
  }

  async function openCamera(mediaDevices, signal, onOpened) {
    const acquired = await mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false
    });
    if (signal.aborted) {
      acquired.getTracks().forEach(track => track.stop());
      signal.throwIfAborted();
    }
    stream = acquired;
    const videoTrack = acquired.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState === 'ended') throw new DOMException('Camera disconnected', 'NotReadableError');
    videoTrack.addEventListener('ended', () => stop('Camera disconnected. Start it again or use the sliders.'), { once: true, signal });
    onOpened();
    video.srcObject = acquired;
    await video.play();
  }

  button?.addEventListener('click', async () => {
    if (session) {
      stop(running ? 'Camera is off.' : 'Camera start canceled.');
      return;
    }
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.getUserMedia || !video) {
      stop('Camera access is unavailable in this browser. You can use the sliders.');
      return;
    }
    clearTimeout(warmTimer);
    session = new AbortController();
    const { signal } = session;
    let opened = false;
    let stage = tracker ? 'Starting tracker…' : 'Loading model…';
    function showProgress() {
      if (!signal.aborted && status) status.textContent = opened ? stage : 'Opening camera…';
    }
    button.textContent = 'Cancel start';
    showProgress();
    try {
      await Promise.all([
        openCamera(mediaDevices, signal, () => { opened = true; showProgress(); }).catch(error => {
          throw new Error(cameraErrors[error.name] ?? 'Could not open the camera. Check the device and try again.', { cause: error });
        }),
        handTracker(signal, () => { stage = 'Starting tracker…'; showProgress(); }).catch(error => {
          throw new Error('Could not start hand tracking. Check your connection and try again.', { cause: error });
        })
      ]);
      if (signal.aborted) return;
      running = true;
      button.textContent = 'Stop camera';
      showHint('idle');
    } catch (error) {
      if (!signal.aborted) stop(error.message);
    }
  });

  function processResult(result, now = performance.now()) {
    const safeResult = result ?? { landmarks: [], gestures: [] };
    const hands = Array.isArray(safeResult.landmarks) ? safeResult.landmarks : [];

    const wasRunning = running;
    const cursorState = cursor.update(hands, now);
    if (wasRunning && !running) return; // The cursor just activated Stop camera.
    let state;

    if (cursorState.interacting) {
      mapper.reset();
      feedbackIdle = null;
      state = cursorState.clicking ? 'clicking' : 'pointing';
    } else {
      const mapped = mapper.update(safeResult, now, getScene());
      state = applyGesture(mapped, now) ?? mapped.state;
    }

    renderOverlay(hands, state, cursorState, now);

    // Keep camera feedback legible between short movements.
    if (state === 'orbiting' || state === 'zooming-in' || state === 'zooming-out') {
      feedbackIdle = 'two-hands';
      feedbackUntil = now + 250;
    } else if (state === feedbackIdle && now < feedbackUntil) {
      return { state, cursor: cursorState };
    } else {
      feedbackIdle = null;
    }
    showHint(state);
    return { state, cursor: cursorState };
  }

  function track(now) {
    if (!running || !video || !tracker || video.readyState < 2 || video.currentTime === lastVideo) return;
    lastVideo = video.currentTime;
    try {
      const result = tracker.recognizeForVideo(video, now);
      processResult(result, now);
    } catch (error) {
      console.error(error);
      stop('Tracking stopped. Start the camera again to retry.');
      const failed = tracker;
      tracker = null;
      failed?.close();
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
      stop();
      tracker?.close();
      tracker = null;
      assets = null;
    });
    window.addEventListener('resize', () => {
      if (!running) clearOverlay();
    });
    window.__handControlsDebug = {
      processSyntheticResult(result, now = performance.now()) {
        return processResult(result, now);
      },
      reset,
      getModelInfo() {
        return mapper.getModelInfo?.() ?? null;
      },
      getCursorState(now = performance.now()) {
        return cursor.getState(now);
      }
    };
  }

  return { reset, track };
}
