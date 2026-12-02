// Direct, forgiving gesture mapping backed by a Temporal Transformer for stroke vs. return classification.
// Movement is in fractions of the camera image.
import { createGestureTransformer } from './gesture-transformer.js';

const FINGERS = [[6, 8], [10, 12], [14, 16], [18, 20]];
const PALM_POINTS = [0, 5, 9, 13, 17];

const LOST_GRACE = 350;        // Keep the current hand through short tracking dropouts.
const SMOOTHING = 0.45;        // Weight of the newest sample in the palm filter (matches training).
const JITTER = 0.0015;         // Per-frame palm movement below this is noise.
const VERTICAL_AXIS_RATIO = 1.5;
const HORIZONTAL_AXIS_RATIO = 1.15; // Landscape cameras compress horizontal travel in image coordinates.
const VERTICAL_ARM_TRAVEL = 0.030;
const HORIZONTAL_ARM_TRAVEL = 0.018;
const STILL_RANGE = 0.015;
const STILL_TIME = 500;        // Holding still this long lets the next lift or press pick a new direction.
const SWEEP_STILL_TIME = 480;
const HEIGHT_GAIN = 0.68;
const BLEND_GAIN = 1.55;

// Midpoint and tilt steer the orbit; palm separation controls camera distance.
const PAIR_MIN_SPREAD = 0.06;
const PAIR_SMOOTH = 0.55;
const PAIR_DEADBAND = 0.0022;
const ANGLE_DEADBAND = 0.006;
const AZIMUTH_GAIN = 2.6;
const TILT_GAIN = 0.9;
const POLAR_GAIN = 2.0;
const MAX_ORBIT_STEP = 0.16;
const SPREAD_DEADBAND = 0.004;
const ZOOM_GAIN = 2.5;
const MAX_ZOOM_STEP = 0.085;   // Log radius, symmetric for zooming in and out.

const clamp = value => Math.max(0, Math.min(1, value));
const clampRange = (value, min, max) => Math.max(min, Math.min(max, value));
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

function computeKinematicPose(hand, kind) {
  const extended = extendedFingers(hand);
  const openness = kind === 'open'
    ? Math.max(extended / 4, 0.9)
    : kind === 'fist'
      ? 0
      : extended / 4;
  const wristAngle = Math.atan2(hand[9].x - hand[0].x, -(hand[9].y - hand[0].y));
  return { openness, wristAngle };
}

export function createGestureMapper() {
  const transformer = createGestureTransformer();
  let single = null;
  let pair = null;
  let lastSeen = -Infinity;

  function reset() {
    single = null;
    pair = null;
    lastSeen = -Infinity;
    transformer.reset();
  }

  function rearm(palm, now) {
    single.vertical = 0;
    single.horizontal = 0;
    single.verticalTravel = 0;
    single.horizontalTravel = 0;
    single.still = { x: palm.x, y: palm.y, time: now };
  }

  function activeSingleState() {
    if (!single) return 'ready';
    if (single.vertical > 0) return 'lifting';
    if (single.vertical < 0) return 'lowering';
    if (single.horizontal > 0) return 'greening';
    if (single.horizontal < 0) return 'building';
    return 'ready';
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

    const { openness, wristAngle } = computeKinematicPose(hand, kind);

    if (!single || !single.open || distance(single.palm, raw) > 0.25) {
      // A new or reopened palm picks its direction from its first stroke.
      single = { open: true, palm: raw };
      rearm(raw, now);
      transformer.reset();
      transformer.pushFrame({ x: raw.x, y: raw.y, openness, wristAngle });
      return { state: 'ready' };
    }

    const previous = single.palm;
    const palm = {
      x: previous.x + SMOOTHING * (raw.x - previous.x),
      y: previous.y + SMOOTHING * (raw.y - previous.y)
    };
    single.palm = palm;

    const pred = transformer.pushFrame({ x: palm.x, y: palm.y, openness, wristAngle });
    const isReturn = pred.label === 'return_stroke' && pred.confidence >= 0.48;

    if (Math.abs(palm.x - single.still.x) > STILL_RANGE || Math.abs(palm.y - single.still.y) > STILL_RANGE) {
      single.still = { x: palm.x, y: palm.y, time: now };
    } else {
      const quiet = now - single.still.time;
      const verticalReset = single.vertical && quiet >= STILL_TIME;
      const horizontalReset = single.horizontal && quiet >= SWEEP_STILL_TIME;
      if (verticalReset) { single.vertical = 0; single.verticalTravel = 0; }
      if (horizontalReset) { single.horizontal = 0; single.horizontalTravel = 0; }
      if (verticalReset || horizontalReset) return { state: 'ready' };
    }

    const up = previous.y - palm.y;
    // The preview is mirrored, so the visitor's left is increasing image x.
    const left = palm.x - previous.x;
    const vertical = Math.abs(up) >= JITTER && Math.abs(up) > VERTICAL_AXIS_RATIO * Math.abs(left);
    const horizontal = Math.abs(left) >= JITTER && Math.abs(left) > HORIZONTAL_AXIS_RATIO * Math.abs(up);

    // Allow smooth cross-axis transitions when Transformer confirms the new axis.
    if (horizontal && single.vertical && !isReturn &&
      (pred.label === 'sweep_left' || pred.label === 'sweep_right') && pred.confidence >= 0.55) {
      single.vertical = 0;
      single.verticalTravel = 0;
    }
    if (vertical && single.horizontal && !isReturn &&
      (pred.label === 'pump_up' || pred.label === 'pump_down') && pred.confidence >= 0.55) {
      single.horizontal = 0;
      single.horizontalTravel = 0;
    }

    if (vertical && Number.isFinite(scene.height)) {
      if (!single.vertical) {
        if (single.horizontal || isReturn) return { state: activeSingleState() };
        single.verticalTravel += up;
        const modelConfirmed = ((pred.label === 'pump_up' && up > 0) || (pred.label === 'pump_down' && up < 0)) &&
          pred.confidence >= 0.65 && Math.abs(single.verticalTravel) >= 0.015;
        if (!modelConfirmed && Math.abs(single.verticalTravel) < VERTICAL_ARM_TRAVEL) return { state: 'ready' };
        single.vertical = Math.sign(single.verticalTravel);
      }
      const state = single.vertical > 0 ? 'lifting' : 'lowering';
      // Only active strokes in the chosen direction count; return strokes keep height steady.
      if (Math.sign(up) !== single.vertical) return { state };
      const height = clamp(scene.height + HEIGHT_GAIN * up);
      return height === scene.height ? { state } : { state, height };
    }

    if (horizontal && Number.isFinite(scene.forest)) {
      if (!single.horizontal) {
        if (single.vertical || isReturn) return { state: activeSingleState() };
        single.horizontalTravel += left;
        const modelConfirmed = ((pred.label === 'sweep_left' && left > 0) || (pred.label === 'sweep_right' && left < 0)) &&
          pred.confidence >= 0.65 && Math.abs(single.horizontalTravel) >= 0.015;
        if (!modelConfirmed && Math.abs(single.horizontalTravel) < HORIZONTAL_ARM_TRAVEL) return { state: 'ready' };
        single.horizontal = Math.sign(single.horizontalTravel);
      }
      const state = single.horizontal > 0 ? 'greening' : 'building';
      if (Math.sign(left) !== single.horizontal) return { state };
      const shift = BLEND_GAIN * left;
      const forest = clamp(scene.forest + shift);
      if (!Number.isFinite(scene.density)) return forest === scene.forest ? { state } : { state, forest };
      const density = clamp(scene.density - shift);
      if (forest === scene.forest && density === scene.density) return { state };
      return { state, forest, density };
    }

    return { state: activeSingleState() };
  }

  function updatePair(hands) {
    // Order by x so each hand keeps its slot between frames.
    const palms = hands.map(palmCenter).sort((a, b) => a.x - b.x);
    const spread = distance(palms[0], palms[1]);
    const rawCenter = { x: (palms[0].x + palms[1].x) / 2, y: (palms[0].y + palms[1].y) / 2 };
    const rawAngle = Math.atan2(palms[1].y - palms[0].y, palms[1].x - palms[0].x);
    if (spread < PAIR_MIN_SPREAD) {
      pair = null;
      return { state: 'two-hands' };
    }
    if (!pair) {
      pair = { center: rawCenter, angle: rawAngle, spread, zoomAnchor: spread };
      return { state: 'two-hands' };
    }

    const center = {
      x: pair.center.x + PAIR_SMOOTH * (rawCenter.x - pair.center.x),
      y: pair.center.y + PAIR_SMOOTH * (rawCenter.y - pair.center.y)
    };
    let rawDAngle = rawAngle - pair.angle;
    // An unordered palm pair defines a line: crossing vertical must not cause a half-turn.
    rawDAngle -= Math.PI * Math.round(rawDAngle / Math.PI);
    const angle = pair.angle + PAIR_SMOOTH * rawDAngle;

    const dx = center.x - pair.center.x;
    const dy = center.y - pair.center.y;
    const dAngle = angle - pair.angle;
    pair.center = center;
    pair.angle = angle;
    pair.spread += PAIR_SMOOTH * (spread - pair.spread);

    const fx = Math.abs(dx) >= PAIR_DEADBAND ? dx : 0;
    const fy = Math.abs(dy) >= PAIR_DEADBAND ? dy : 0;
    const fa = Math.abs(dAngle) >= ANGLE_DEADBAND ? dAngle : 0;
    const azimuth = clampRange(fx * AZIMUTH_GAIN + fa * TILT_GAIN, -MAX_ORBIT_STEP, MAX_ORBIT_STEP);
    const polar = clampRange(fy * POLAR_GAIN, -MAX_ORBIT_STEP, MAX_ORBIT_STEP);
    const mapped = { state: 'two-hands' };
    if (azimuth || polar) {
      mapped.state = 'orbiting';
      mapped.orbitDelta = { azimuth, polar };
    }
    // Leave the deadband around the last applied spread. Slow deliberate motion
    // can accumulate across frames without integrating stationary jitter.
    const delta = pair.spread - pair.zoomAnchor;
    const travel = Math.abs(delta) - SPREAD_DEADBAND;
    if (travel > 0.0001) {
      const step = Math.sign(delta) * travel;
      pair.zoomAnchor += step;
      mapped.zoomScale = Math.exp(-clampRange(step * ZOOM_GAIN, -MAX_ZOOM_STEP, MAX_ZOOM_STEP));
      mapped.state = step > 0 ? 'zooming-in' : 'zooming-out';
    }
    return mapped;
  }

  function update(result, now, scene = {}) {
    const all = result?.landmarks ?? [];
    if (!Number.isFinite(now)) return { state: 'idle' };
    const hands = [];
    all.forEach((points, i) => {
      if (hasLandmarks(points)) hands.push({ points, kind: classify(points, result.gestures?.[i]?.[0]) });
    });
    if ((single || pair) && now - lastSeen > LOST_GRACE) reset();

    if (!hands.length) {
      // Brief dropouts keep the anchors so motion resumes smoothly.
      return { state: 'idle' };
    }
    lastSeen = now;
    if (hands.length > 2) return { state: 'ambiguous' };

    if (hands.length === 2) {
      single = null;
      transformer.reset();
      if (hands.some(hand => hand.kind === 'fist')) { pair = null; return { state: 'ambiguous' }; }
      return updatePair(hands.map(hand => hand.points));
    }

    pair = null;
    return updateSingle(hands[0].points, hands[0].kind, now, scene);
  }

  return { reset, update, getModelInfo: transformer.getModelInfo };
}
