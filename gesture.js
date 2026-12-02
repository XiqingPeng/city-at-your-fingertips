// Direct, forgiving gesture mapping. Movement is in fractions of the camera image.
const FINGERS = [[6, 8], [10, 12], [14, 16], [18, 20]];
const PALM_POINTS = [0, 5, 9, 13, 17];

const LOST_GRACE = 350;        // Keep the current hand through short tracking dropouts.
const SMOOTHING = 0.45;        // Weight of the newest sample in the palm filter.
const HEIGHT_GAIN = 2.4;       // Moving 40% of the image covers the full height range.
const HEIGHT_EPSILON = 0.004;
const HORIZONTAL_RATIO = 1.8;  // Mostly sideways motion does not change height.
const WAVE_AMPLITUDE = 0.05;
const WAVE_WINDOW = 1200;
const WAVE_REVERSALS = 2;
const WAVE_COOLDOWN = 700;
const FOREST_STEP = 0.075;
const PAIR_MIN_SPREAD = 0.06;
const ZOOM_STEP = 0.008;
const ZOOM_GAIN = 1.7;
const PAN_STEP = 0.006;

const clamp = value => Math.max(0, Math.min(1, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const hasLandmarks = points => Array.isArray(points) && points.length === 21 &&
  points.every(point => Number.isFinite(point?.x) && Number.isFinite(point?.y));

function extendedFingers(hand) {
  const wrist = hand[0];
  // A finger is extended when its tip is clearly farther from the wrist than its middle joint.
  return FINGERS.filter(([joint, tip]) => distance(wrist, hand[tip]) > 1.1 * distance(wrist, hand[joint])).length;
}

function classify(hand, pose) {
  const name = pose?.categoryName;
  const score = pose?.score ?? 0;
  if (name === 'Closed_Fist' && score >= 0.6) return 'fist';
  if (name === 'Open_Palm' && score >= 0.5) return 'open';
  const extended = extendedFingers(hand);
  if (extended >= 3) return 'open';
  if (extended <= 1) return 'fist';
  return 'unsure';
}

function palmCenter(hand) {
  let x = 0, y = 0;
  for (const index of PALM_POINTS) { x += hand[index].x; y += hand[index].y; }
  return { x: x / PALM_POINTS.length, y: y / PALM_POINTS.length };
}

export function createGestureMapper() {
  let single = null;
  let pair = null;
  let lastSeen = -Infinity;
  let lastWave = -Infinity;

  function reset() {
    single = null;
    pair = null;
    lastSeen = -Infinity;
    lastWave = -Infinity;
  }

  function updateWave(palm, now) {
    const wave = single.wave;
    const dx = palm.x - wave.extreme;
    if (!wave.direction) {
      if (Math.abs(dx) >= WAVE_AMPLITUDE) {
        wave.direction = Math.sign(dx);
        wave.extreme = palm.x;
        wave.turns = [];
      }
      return false;
    }
    if (Math.sign(dx) === wave.direction) {
      wave.extreme = palm.x;
    } else if (Math.abs(dx) >= WAVE_AMPLITUDE) {
      wave.direction = -wave.direction;
      wave.extreme = palm.x;
      wave.turns.push(now);
    }
    wave.turns = wave.turns.filter(time => now - time <= WAVE_WINDOW);
    if (wave.turns.length >= WAVE_REVERSALS && now - lastWave >= WAVE_COOLDOWN) {
      lastWave = now;
      wave.turns = [];
      return true;
    }
    return false;
  }

  function updateSingle(hand, kind, now, currentHeight, currentForest) {
    const raw = palmCenter(hand);
    const wasOpen = single?.open;
    // Hysteresis: an uncertain pose keeps whatever the hand was doing.
    const open = kind === 'open' || (kind === 'unsure' && wasOpen);
    if (!open) {
      if (single) single.open = false;
      return { state: 'rest' };
    }
    if (!single || !single.open || distance(single.palm, raw) > 0.25) {
      // Anchor on entry or when the palm reopens, so the skyline never jumps.
      single = {
        open: true,
        palm: raw,
        anchorY: raw.y,
        anchorHeight: currentHeight,
        wave: { direction: 0, extreme: raw.x, turns: [] }
      };
      return { state: 'ready' };
    }

    const previous = single.palm;
    const palm = {
      x: previous.x + SMOOTHING * (raw.x - previous.x),
      y: previous.y + SMOOTHING * (raw.y - previous.y)
    };
    single.palm = palm;
    const dx = palm.x - previous.x;
    const dy = palm.y - previous.y;
    // Sideways motion (a wave) slides the anchor so height stays put.
    if (Math.abs(dx) > HORIZONTAL_RATIO * Math.abs(dy)) single.anchorY += dy;

    if (updateWave(palm, now)) {
      single.anchorY = palm.y;
      single.anchorHeight = currentHeight;
      if (!Number.isFinite(currentForest)) return { state: 'waving' };
      const forest = clamp(currentForest + FOREST_STEP);
      return forest === currentForest ? { state: 'waving' } : { state: 'waving', forest };
    }

    let height = clamp(single.anchorHeight + (single.anchorY - palm.y) * HEIGHT_GAIN);
    // Re-anchor at the limits so reversing direction responds immediately.
    if (height === 0 || height === 1) {
      single.anchorHeight = height;
      single.anchorY = palm.y;
    }
    const change = height - currentHeight;
    if (Math.abs(change) < HEIGHT_EPSILON) return { state: 'ready' };
    return { state: change > 0 ? 'lifting' : 'lowering', height };
  }

  function updatePair(hands) {
    // Order by x so each hand keeps its slot between frames.
    const palms = hands.map(palmCenter).sort((a, b) => a.x - b.x);
    const spread = distance(palms[0], palms[1]);
    const center = { x: (palms[0].x + palms[1].x) / 2, y: (palms[0].y + palms[1].y) / 2 };
    if (!pair || spread < PAIR_MIN_SPREAD) {
      pair = { spread, center };
      return { state: 'two-hands' };
    }
    const spreadChange = spread - pair.spread;
    const centerTravel = distance(center, pair.center);
    if (Math.abs(spreadChange) >= ZOOM_STEP && Math.abs(spreadChange) >= 0.8 * centerTravel) {
      const zoomDelta = Math.max(-0.08, Math.min(0.08, ZOOM_GAIN * spreadChange));
      pair = { spread, center };
      return { state: 'zooming', zoomDelta };
    }
    if (centerTravel >= PAN_STEP && Math.abs(spreadChange) < centerTravel) {
      const panDelta = { x: center.x - pair.center.x, y: center.y - pair.center.y };
      pair = { spread, center };
      return { state: 'panning', panDelta };
    }
    return { state: 'two-hands' };
  }

  function update(result, now, currentHeight, currentForest) {
    const all = result?.landmarks ?? [];
    if (!Number.isFinite(now)) return { state: 'idle' };
    const hands = [];
    all.forEach((points, i) => {
      if (hasLandmarks(points)) hands.push({ points, kind: classify(points, result.gestures?.[i]?.[0]) });
    });

    if (!hands.length) {
      // Brief dropouts keep the anchors so motion resumes smoothly.
      if (now - lastSeen > LOST_GRACE) { single = null; pair = null; }
      return { state: 'idle' };
    }
    lastSeen = now;
    if (hands.length > 2) return { state: 'ambiguous' };

    if (hands.length === 2) {
      single = null;
      if (hands.some(hand => hand.kind === 'fist')) { pair = null; return { state: 'ambiguous' }; }
      return updatePair(hands.map(hand => hand.points));
    }

    pair = null;
    if (!Number.isFinite(currentHeight)) return { state: 'idle' };
    return updateSingle(hands[0].points, hands[0].kind, now, currentHeight, currentForest);
  }

  return { reset, update };
}
