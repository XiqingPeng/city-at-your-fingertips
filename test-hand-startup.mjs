import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setupHandControls } from './hand-control.js';

// Exercise the real click, cancel and pagehide handlers without a camera or network.
const sdk = `export const FilesetResolver = { forVisionTasks: async base => ({
  wasmLoaderPath: base + '/loader.js', wasmBinaryPath: base + '/binary.wasm'
}) };
export const GestureRecognizer = { createFromOptions: (files, options) => window.createTracker(options) };`;
const dataUrl = code => 'data:text/javascript,' + encodeURIComponent(code);
register(dataUrl(`export function resolve(name, ctx, next) {
  return name.startsWith('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@')
    ? { url: ${JSON.stringify(dataUrl(sdk))}, shortCircuit: true } : next(name, ctx);
}`), import.meta.url);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function until(predicate) {
  const start = performance.now();
  while (!predicate()) {
    assert.ok(performance.now() - start < 4000, 'Timed out waiting for ' + predicate);
    await delay(5);
  }
}

function stream() {
  const track = Object.assign(new EventTarget(), {
    readyState: 'live',
    stop() { this.readyState = 'ended'; }
  });
  return { track, getTracks: () => [track], getVideoTracks: () => [track] };
}

const size = 8_373_440;
const modelResponse = () => new Response(new Uint8Array(size).fill(1));

function browser(t, { cached, noStorage = false } = {}) {
  const button = Object.assign(new EventTarget(), { textContent: 'Start camera' });
  const status = {}, video = { srcObject: null, play: async () => {} };
  const elements = { '#camera': button, '#status': status, '#video': video, '#hand-hint': { hidden: true, dataset: {} } };
  const media = [], downloads = [], delegates = [], links = [], saved = [];
  const win = new EventTarget();
  let closed = 0;
  const ready = { close() { closed++; } };
  const compile = deferred();
  win.createTracker = options => {
    assert.equal(options.numHands, 2);
    delegates.push(options.baseOptions.delegate);
    return compile.promise;
  };

  const replacements = {
    window: win,
    document: {
      querySelector: key => elements[key],
      createElement: () => ({}),
      head: { append: link => links.push(link) }
    },
    navigator: { mediaDevices: { getUserMedia() { const d = deferred(); media.push(d); return d.promise; } } },
    caches: { async open() {
      if (noStorage) throw new Error('Storage unavailable');
      return {
        match: async () => cached?.clone(),
        put: async (key, value) => saved.push({ key, value })
      };
    } },
    fetch(url, { signal }) {
      const d = deferred();
      downloads.push({ ...d, url, signal });
      signal.addEventListener('abort', () => d.reject(signal.reason), { once: true });
      return d.promise;
    }
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  t.after(() => {
    win.dispatchEvent(new Event('pagehide'));
    for (const key of Object.keys(replacements)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  });
  // Stand in for the pinned bytes in positive cases. A second, equally long
  // fixture returns a different digest so corrupt storage/mirrors exercise validation.
  t.mock.method(crypto.subtle, 'digest', async (algorithm, bytes) => {
    assert.equal(algorithm, 'SHA-256');
    return bytes[0] === 1
      ? Buffer.from('97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482', 'hex')
      : new Uint8Array(32);
  });
  setupHandControls({ getScene: () => ({}), applyGesture: () => {} });
  return { click: () => button.dispatchEvent(new Event('click')), button, status, video, media, downloads,
    delegates, links, saved, compile, ready, win, get closed() { return closed; } };
}

test('idle asset warm-up and click share one mirror race and report the active startup stage', async t => {
  const b = browser(t);
  await until(() => b.downloads.length === 2 && b.links.length === 2);
  assert.deepEqual(b.links.map(link => link.as), ['script', 'fetch']);
  assert.equal(b.media.length, 0);
  assert.equal(b.delegates.length, 0);
  b.click();
  assert.equal(b.status.textContent, 'Opening camera…');
  const camera = stream();
  b.media[0].resolve(camera);
  await until(() => b.status.textContent === 'Loading model…');
  b.downloads[1].resolve(modelResponse());
  await until(() => b.delegates.length === 1);
  assert.equal(b.status.textContent, 'Starting tracker…');
  assert.ok(b.downloads[0].signal.aborted);
  assert.equal(b.saved.length, 1);
  assert.equal(b.downloads.length, 2);
  b.compile.resolve(b.ready);
  await until(() => b.button.textContent === 'Stop camera');
  b.click();
  assert.equal(camera.track.readyState, 'ended');
  b.click();
  b.media[1].resolve(stream());
  await until(() => b.button.textContent === 'Stop camera');
  assert.deepEqual(b.delegates, ['GPU']);
});

test('with a cached model a rapid restart joins native compilation and stops the obsolete camera', async t => {
  const b = browser(t, { cached: modelResponse() });
  b.click();
  await until(() => b.delegates.length === 1); // Permission is still pending.
  b.click();
  b.click();
  const old = stream(), current = stream();
  b.media[1].resolve(current);
  b.media[0].resolve(old);
  b.compile.resolve(b.ready);
  await until(() => b.button.textContent === 'Stop camera');
  assert.equal(old.track.readyState, 'ended');
  assert.equal(current.track.readyState, 'live');
  assert.equal(b.video.srcObject, current);
  assert.equal(b.downloads.length, 0);
  assert.deepEqual(b.delegates, ['GPU']);
  b.win.dispatchEvent(new Event('pagehide'));
  assert.equal(current.track.readyState, 'ended');
  assert.equal(b.closed, 1);
});

test('cancel during native compilation closes the late delegate and stops the acquired camera', async t => {
  const b = browser(t, { cached: modelResponse() });
  b.click();
  const camera = stream();
  b.media[0].resolve(camera);
  await until(() => b.delegates.length);
  b.click();
  b.compile.resolve(b.ready);
  await until(() => b.closed === 1);
  assert.equal(b.status.textContent, 'Camera start canceled.');
  assert.equal(camera.track.readyState, 'ended');
  assert.equal(b.video.srcObject, null);
});

test('corrupt cached and network bytes cannot win or be cached; a new start can recover', async t => {
  const b = browser(t, { cached: new Response(new Uint8Array(size)) });
  b.click();
  const camera = stream();
  b.media[0].resolve(camera);
  await until(() => b.downloads.length === 2);
  b.downloads[0].resolve(new Response(new Uint8Array(size)));
  b.downloads[1].resolve(new Response('truncated'));
  await until(() => b.button.textContent === 'Start camera');
  assert.match(b.status.textContent, /hand tracking/);
  assert.equal(camera.track.readyState, 'ended');
  assert.equal(b.saved.length, 0);
  assert.equal(b.delegates.length, 0);
  b.click();
  b.media[1].resolve(stream());
  await until(() => b.downloads.length === 4);
  b.downloads[2].resolve(modelResponse());
  b.compile.resolve(b.ready);
  await until(() => b.button.textContent === 'Stop camera');
  assert.equal(b.saved.length, 1);
});

test('without Cache Storage a valid mirror and CPU fallback still start the tracker', async t => {
  const b = browser(t, { noStorage: true });
  b.win.createTracker = async options => {
    b.delegates.push(options.baseOptions.delegate);
    if (options.baseOptions.delegate === 'GPU') throw new Error('GPU unavailable');
    return b.ready;
  };
  b.click();
  b.media[0].resolve(stream());
  await until(() => b.downloads.length === 2);
  b.downloads[0].reject(new Error('Unreachable'));
  b.downloads[1].resolve(modelResponse());
  await until(() => b.button.textContent === 'Stop camera');
  assert.deepEqual(b.delegates, ['GPU', 'CPU']);
  assert.equal(b.saved.length, 0);
});

test('permission denial aborts both pending model transfers and preserves camera-specific feedback', async t => {
  const b = browser(t);
  b.click();
  await until(() => b.downloads.length === 2);
  b.media[0].reject(new DOMException('Declined', 'NotAllowedError'));
  await until(() => b.button.textContent === 'Start camera');
  assert.match(b.status.textContent, /permission was declined/);
  assert.ok(b.downloads.every(request => request.signal.aborted));
  assert.equal(b.video.srcObject, null);
});
