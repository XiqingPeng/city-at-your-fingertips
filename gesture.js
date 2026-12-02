// Direct, forgiving gesture mapping. Movement is in fractions of the camera image.
const FINGERS = [[6, 8], [10, 12], [14, 16], [18, 20]];
const PALM_POINTS = [0, 5, 9, 13, 17];

const LOST_GRACE = 350;        // Keep the current hand through short tracking dropouts.
const SMOOTHING = 0.35;        // Weight of the newest sample in the palm filter.
const JITTER = 0.0015;         // Per-frame palm movement below this is noise.
const AXIS_RATIO = 1.5;        // A frame counts for one axis when it clearly dominates.
const ARM_TRAVEL = 0.035;      // Travel that picks a direction after a pause.
const STILL_RANGE = 0.015;
const STILL_TIME = 600;        // Holding still this long lets the next lift or press pick a new direction.
// Sweeps often rest at the far end before coming back, so switching between
// trees and city needs a longer pause than switching height direction.
const SWEEP_STILL_TIME = 900;
const HEIGHT_GAIN = 1.1;       // Each lift of 10% of the image adds about 11% height.
const BLEND_GAIN = 0.9;        // Each sweep of 10% of the image shifts about 9% between trees and city.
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

  function reset() {
    single = null;
    pair = null;
    lastSeen = -Infinity;
  }

  function rearm(palm, now) {
    single.vertical = 0;
    single.horizontal = 0;
    single.verticalTravel = 0;
    single.horizontalTravel = 0;
    single.still = { x: palm.x, y: palm.y, time: now };
  }

  function updateSingle(hand, kind, now, scene) {
    const raw = palmCenter(hand);
    const wasOpen = single?.open;
    // Hysteresis: an uncertain pose keeps whatever the hand was doing.
    const open = kind === 'open' || (kind === 'unsure' && wasOpen);
    if (!open) {
      if (single) single.open = false;
      return { state: 'rest' };
    }
    if (!single || !single.open || distance(single.palm, raw) > 0.25) {
      // A new or reopened palm picks its direction from its first stroke.
      single = { open: true, palm: raw };
      rearm(raw, now);
      return { state: 'ready' };
    }

    const previous = single.palm;
    const palm = {
      x: previous.x + SMOOTHING * (raw.x - previous.x),
      y: previous.y + SMOOTHING * (raw.y - previous.y)
    };
    single.palm = palm;

    if (Math.abs(palm.x - single.still.x) > STILL_RANGE || Math.abs(palm.y - single.still.y) > STILL_RANGE) {
      single.still = { x: palm.x, y: palm.y, time: now };
    } else {
      const quiet = now - single.still.time;
      const vertical = single.vertical && quiet >= STILL_TIME;
      const horizontal = single.horizontal && quiet >= SWEEP_STILL_TIME;
      if (vertical) { single.vertical = 0; single.verticalTravel = 0; }
      if (horizontal) { single.horizontal = 0; single.horizontalTravel = 0; }
      if (vertical || horizontal) return { state: 'ready' };
    }

    const up = previous.y - palm.y;
    // The preview is mirrored, so the visitor's left is increasing image x.
    const left = palm.x - previous.x;
    const vertical = Math.abs(up) >= JITTER && Math.abs(up) > AXIS_RATIO * Math.abs(left);
    const horizontal = Math.abs(left) >= JITTER && Math.abs(left) > AXIS_RATIO * Math.abs(up);

    if (vertical && Number.isFinite(scene.height)) {
      if (!single.vertical) {
        single.verticalTravel += up;
        if (Math.abs(single.verticalTravel) < ARM_TRAVEL) return { state: 'ready' };
        single.vertical = Math.sign(single.verticalTravel);
      }
      const state = single.vertical > 0 ? 'lifting' : 'lowering';
      // Only strokes in the chosen direction count. The return stroke keeps the height.
      if (Math.sign(up) !== single.vertical) return { state };
      const height = clamp(scene.height + HEIGHT_GAIN * up);
      return height === scene.height ? { state } : { state, height };
    }

    if (horizontal) {
      if (!single.horizontal) {
        single.horizontalTravel += left;
        if (Math.abs(single.horizontalTravel) < ARM_TRAVEL) return { state: 'ready' };
        single.horizontal = Math.sign(single.horizontalTravel);
      }
      const state = single.horizontal > 0 ? 'greening' : 'building';
      if (Math.sign(left) !== single.horizontal) return { state };
      if (!Number.isFinite(scene.forest) || !Number.isFinite(scene.density)) return { state };
      const shift = BLEND_GAIN * Math.abs(left) * single.horizontal;
      const forest = clamp(scene.forest + shift);
      const density = clamp(scene.density - shift);
      if (forest === scene.forest && density === scene.density) return { state };
      return { state, forest, density };
    }

    return { state: single.vertical > 0 ? 'lifting' : single.vertical < 0 ? 'lowering' :
      single.horizontal > 0 ? 'greening' : single.horizontal < 0 ? 'building' : 'ready' };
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

  function update(result, now, scene = {}) {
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
    return updateSingle(hands[0].points, hands[0].kind, now, scene);
  }

  return { reset, update };
}
