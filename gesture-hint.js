export const GESTURE_HINTS = Object.freeze({
  idle: 'Show Hand',
  ready: 'Hand Ready',
  lifting: '↑ Height',
  lowering: '↓ Height',
  greening: '← Nature',
  building: '→ City',
  waving: '← Nature',
  'forest-full': 'Forest 100%',
  rest: 'Hold',
  ambiguous: 'Open Hand',
  'two-hands': '2 Hands · Orbit & Zoom',
  orbiting: '3D Orbit',
  'zooming-in': 'Zoom In',
  'zooming-out': 'Zoom Out',
  pointing: 'Hover UI',
  clicking: 'Tap'
});

export function formatGestureHint(state, scene) {
  if (state === 'lifting') {
    return scene?.height != null ? `↑ Height ${Math.round(scene.height * 100)}%` : '↑ Height';
  }
  if (state === 'lowering') {
    return scene?.height != null ? `↓ Height ${Math.round(scene.height * 100)}%` : '↓ Height';
  }
  if ((state === 'greening' || state === 'building') && Number.isFinite(scene?.forest)) {
    return `${GESTURE_HINTS[state]} · Trees ${Math.round(scene.forest * 100)}%`;
  }
  return GESTURE_HINTS[state] ?? 'Hand Ready';
}

export function setupGestureDemo() {
  const tiles = [...document.querySelectorAll('.gesture-tile-svg')];
  const replay = document.querySelector('#gesture-replay');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  function stop() {
    for (const tile of tiles) tile.classList.remove('playing');
  }

  function play() {
    if (reducedMotion.matches) return;
    for (const tile of tiles) {
      tile.classList.add('playing');
      for (const animation of tile.getAnimations({ subtree: true })) {
        animation.currentTime = 0;
        animation.play();
      }
    }
  }

  replay?.addEventListener('click', play);
  reducedMotion.addEventListener('change', event => {
    if (event.matches) stop();
  });
  return { play, stop };
}
