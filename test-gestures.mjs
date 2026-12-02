import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createGestureMapper } from './gesture.js';
import { createGestureTransformer } from './gesture-transformer.js';
import { drawHandOverlay } from './hand-cursor.js';
import { formatGestureHint } from './gesture-hint.js';

// Palm-relative landmarks for an open hand and a fist, with y pointing down.
const openHand = [
  [0, .10], [-.04, .07], [-.06, .05], [-.08, .03], [-.10, .01],
  [-.05, 0], [-.052, -.04], [-.053, -.07], [-.055, -.10],
  [0, 0], [0, -.052], [0, -.082], [0, -.116],
  [.038, .004], [.041, -.038], [.044, -.066], [.045, -.090],
  [.071, .013], [.081, -.021], [.085, -.043], [.089, -.066]
];
const fist = openHand.map(([x, y], i) => (i % 4 === 0 && i > 4) ? [x, y + .07] : [x, y]);

const hand = (x, y, shape = openHand) => shape.map(([dx, dy]) => ({ x: x + dx, y: y + dy, z: 0 }));
const frame = (hands, pose = 'None') => ({
  landmarks: hands,
  gestures: hands.map(() => [{ categoryName: pose, score: .9 }]),
  handedness: hands.map(() => [{ categoryName: 'Right', score: .9 }])
});

function simulate(height = .5, forest = .5, density = .5) {
  const mapper = createGestureMapper();
  let time = 0;
  const replies = [];
  return {
    mapper,
    step(result) {
      time += 33;
      const reply = mapper.update(result, time, { height, forest, density });
      if (reply.height !== undefined) height = reply.height;
      if (reply.forest !== undefined) forest = reply.forest;
      if (reply.density !== undefined) density = reply.density;
      replies.push(reply);
      return reply;
    },
    hold(result, ms) { for (let t = 0; t < ms; t += 33) this.step(result); },
    replies,
    get height() { return height; },
    get forest() { return forest; },
    get density() { return density; }
  };
}

// Moves the palm along a path, one frame per 0.01 of image travel.
function move(sim, from, to, axis = 'y', shape = openHand, pose = 'None') {
  const steps = Math.round(Math.abs(to - from) / .01);
  for (let i = 1; i <= steps; i++) {
    const value = from + (to - from) * i / steps;
    sim.step(frame([axis === 'y' ? hand(.5, value, shape) : hand(value, .5, shape)], pose));
  }
}

test('gesture-weights.json loads cleanly and getModelInfo exposes TemporalTransformer metadata', () => {
  const rawWeights = JSON.parse(readFileSync(new URL('./gesture-weights.json', import.meta.url), 'utf8'));
  assert.equal(rawWeights.architecture, 'TemporalTransformer');
  assert.equal(rawWeights.layers, 2);
  assert.equal(rawWeights.heads, 4);
  assert.equal(rawWeights.dModel, 24);
  assert.equal(rawWeights.seqLen, 16);

  const mapper = createGestureMapper();
  const info0 = mapper.getModelInfo();
  assert.equal(info0.architecture, 'TemporalTransformer');
  assert.equal(info0.layers, 2);
  assert.equal(info0.heads, 4);
  assert.equal(info0.dModel, 24);
  assert.equal(info0.seqLen, 16);
  assert.equal(info0.loaded, true);
  assert.deepEqual(info0.classes, ['idle', 'pump_up', 'pump_down', 'sweep_left', 'sweep_right', 'return_stroke']);

  mapper.update(frame([hand(.5, .6)]), 33, { height: .5 });
  mapper.update(frame([hand(.5, .58)]), 66, { height: .5 });
  const info1 = mapper.getModelInfo();
  assert.ok(info1.lastProbs && typeof info1.lastProbs.idle === 'number');
  const probSum = Object.values(info1.lastProbs).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(probSum - 1) < 1e-5, `probs sum ${probSum}`);
  assert.ok(info1.classes.includes(info1.lastClass));
});

test('repeated lifts keep growing the skyline monotonically and return strokes never drop height', () => {
  const sim = simulate(.2);
  sim.step(frame([hand(.5, .6)]));
  let last = sim.height;
  for (let i = 0; i < 4; i++) {
    move(sim, .6, .45);
    assert.ok(sim.height > last, 'lift ' + i + ' grew to ' + sim.height);
    last = sim.height;
    const beforeReturn = sim.height;
    for (let step = 1; step <= 15; step++) {
      const y = .45 + (.6 - .45) * (step / 15);
      sim.step(frame([hand(.5, y)]));
      assert.ok(sim.height >= beforeReturn - 1e-9, `height dropped during return stroke: ${sim.height} < ${beforeReturn}`);
    }
    assert.ok(Math.abs(sim.height - last) < .01, 'return kept ' + sim.height);
    last = sim.height;
  }
  assert.ok(sim.height > .50 && sim.height < .60, 'height after four 15% lifts: ' + sim.height);
});

test('continuous pump-down and return-up strokes monotonically lower height without rebounding', () => {
  const sim = simulate(.85);
  sim.step(frame([hand(.5, .4)]));
  let last = sim.height;
  for (let i = 0; i < 4; i++) {
    move(sim, .4, .58);
    assert.ok(sim.height < last, `pump_down ${i} lowered to ${sim.height}`);
    last = sim.height;
    const beforeReturn = sim.height;
    for (let step = 1; step <= 18; step++) {
      const y = .58 + (.4 - .58) * (step / 18);
      sim.step(frame([hand(.5, y)]));
      assert.ok(sim.height <= beforeReturn + 1e-9, `height rebounded during return-up: ${sim.height} > ${beforeReturn}`);
    }
    assert.ok(Math.abs(sim.height - last) < .01, 'return kept ' + sim.height);
    last = sim.height;
  }
  assert.ok(sim.height > .38 && sim.height < .47, 'height after four 18% presses: ' + sim.height);
});

test('after holding still, pressing down repeatedly lowers the skyline', () => {
  const sim = simulate(.5);
  sim.step(frame([hand(.5, .6)]));
  move(sim, .6, .45);
  const top = sim.height;
  sim.hold(frame([hand(.5, .45)]), 800);
  for (let i = 0; i < 3; i++) { move(sim, .45, .6); move(sim, .6, .45); }
  assert.ok(sim.height < top - .25, 'height ' + sim.height);
});

test('entering the frame does not jump the height', () => {
  const sim = simulate(.5);
  sim.step(frame([hand(.5, .2)]));
  assert.equal(sim.height, .5);
});

test('a fist holds the height while the hand moves', () => {
  const sim = simulate();
  sim.step(frame([hand(.5, .6)]));
  move(sim, .6, .3, 'y', fist, 'Closed_Fist');
  assert.equal(sim.height, .5);
  assert.equal(sim.replies.at(-1).state, 'rest');
});

test('the classifier alone can confirm an open palm', () => {
  const sim = simulate();
  sim.step(frame([hand(.5, .6, fist)], 'Open_Palm'));
  move(sim, .6, .45, 'y', fist, 'Open_Palm');
  assert.ok(sim.height > .55);
});

test('continuous sweep-left + return-right and sweep-right + return-left stay monotonic per phase', () => {
  // The preview is mirrored: the visitor's left is increasing image x.
  const sim = simulate(.5, .2, .8);
  sim.step(frame([hand(.4, .5)]));
  function sweepBack(from, to, direction) {
    const steps = Math.round(Math.abs(to - from) / .01);
    for (let i = 1; i <= steps; i++) {
      const forest = sim.forest, density = sim.density;
      sim.step(frame([hand(from + (to - from) * i / steps, .5)]));
      assert.ok(direction * (sim.forest - forest) >= -1e-9);
      assert.ok(direction * (density - sim.density) >= -1e-9);
    }
  }
  for (let i = 0; i < 3; i++) {
    const beforeSweep = sim.forest;
    move(sim, .4, .56, 'x');
    assert.ok(sim.forest > beforeSweep, 'sweep_left grew forest');
    const afterSweep = sim.forest;
    sweepBack(.56, .4, 1);
    assert.ok(sim.forest >= afterSweep - 1e-9, 'return_right did not undo forest');
  }
  assert.ok(sim.forest > .75 && sim.density < .25, sim.forest + ' / ' + sim.density);
  assert.equal(sim.height, .5);

  sim.hold(frame([hand(.4, .5)]), 560);
  for (let i = 0; i < 3; i++) {
    const beforeCity = sim.density;
    move(sim, .4, .24, 'x');
    assert.ok(sim.density > beforeCity, 'sweep_right grew city density');
    const afterCity = sim.density;
    sweepBack(.24, .4, -1);
    assert.ok(sim.density >= afterCity - 1e-9, 'return_left did not undo city');
  }
  assert.ok(sim.forest < .4 && sim.density > .6, sim.forest + ' / ' + sim.density);
});

test('a real map can grow trees and retain its mapped buildings while height stays independent', () => {
  const mapper = createGestureMapper();
  let time = 0, height = .5, forest = .19;
  function step(x, y) {
    const reply = mapper.update(frame([hand(x, y)]), time += 33, { height, forest });
    assert.equal(reply.density, undefined);
    height = reply.height ?? height;
    forest = reply.forest ?? forest;
  }
  for (let i = 0; i <= 12; i++) step(.4 + i * .01, .6);
  assert.ok(forest > .32);
  assert.equal(height, .5);
  const cover = forest;
  mapper.reset();
  for (let y = .6; y >= .4; y -= .01) {
    step(.5, y);
  }
  assert.ok(height > .6);
  assert.equal(forest, cover);
});

test('a short, slightly diagonal sweep arms on either side and responds without changing height', () => {
  for (const sign of [-1, 1]) {
    const sim = simulate();
    for (let i = 0; i <= 4; i++) sim.step(frame([hand(.5 + sign*i*.007, .5 + i*.0055)]));
    assert.ok((sim.forest - .5) * sign > 0, 'armed within 2.8% of image width');
    for (let i = 5; i <= 13; i++) sim.step(frame([hand(.5 + sign*i*.007, .5 + i*.0055)]));
    assert.ok((sim.forest - .5) * sign > .09, 'brisk sweep gain');
    assert.ok(Math.abs(sim.forest + sim.density - 1) < 1e-8);
    assert.equal(sim.height, .5);
  }
});

test('two-hand translation and constant-spread tilt orbit without zooming', () => {
  // Horizontal movement -> azimuth
  const hSim = simulate();
  for (let x = .35; x <= .65; x += .02) {
    hSim.step(frame([hand(x - .12, .5), hand(x + .12, .5)]));
  }
  assert.ok(hSim.replies.some(r => r.state === 'orbiting' && Math.abs(r.orbitDelta?.azimuth ?? 0) > 0));
  assert.ok(hSim.replies.every(r => r.zoomScale === undefined && r.panDelta === undefined));

  // Inter-hand tilt -> azimuth
  const tiltSim = simulate();
  for (let i = 0; i <= 16; i++) {
    const angle = (i - 8) * .06, dx = .16 * Math.cos(angle), dy = .16 * Math.sin(angle);
    tiltSim.step(frame([hand(.5 - dx, .5 - dy), hand(.5 + dx, .5 + dy)]));
  }
  assert.ok(tiltSim.replies.some(r => r.state === 'orbiting' && Math.abs(r.orbitDelta?.azimuth ?? 0) > 0));
  assert.ok(tiltSim.replies.every(r => r.zoomScale === undefined));

  // Vertical movement -> polar
  const vSim = simulate();
  for (let y = .35; y <= .65; y += .02) {
    vSim.step(frame([hand(.35, y), hand(.65, y)]));
  }
  assert.ok(vSim.replies.some(r => r.state === 'orbiting' && Math.abs(r.orbitDelta?.polar ?? 0) > 0));
  assert.ok(vSim.replies.every(r => r.zoomScale === undefined));

  // Sub-deadband jitter stays in 'two-hands' without emitting orbitDelta
  const idleSim = simulate();
  idleSim.step(frame([hand(.35, .5), hand(.65, .5)]));
  for (let i = 0; i < 6; i++) {
    const jitter = (i % 2 === 0 ? 1 : -1) * 0.0005;
    const reply = idleSim.step(frame([hand(.35 + jitter, .5), hand(.65 - jitter, .5)]));
    assert.equal(reply.state, 'two-hands');
    assert.equal(reply.orbitDelta, undefined);
    assert.equal(reply.zoomScale, undefined);
  }
});

test('palm spread zooms in and out around a fixed midpoint, including slow travel and abrupt jumps', () => {
  const sim = simulate();
  function pair(half) { return frame([hand(.5 - half, .5), hand(.5 + half, .5)]); }
  sim.step(pair(.12));
  for (let i = 1; i <= 50; i++) sim.step(pair(.12 + .001 * i));
  sim.hold(pair(.17), 350);
  const outward = sim.replies.map(r => r.zoomScale ?? 1).reduce((a, b) => a * b, 1);
  assert.ok(outward < .81 && outward > .77);
  assert.ok(sim.replies.every(r => !r.orbitDelta && (!r.zoomScale || r.state === 'zooming-in')));
  const start = sim.replies.length;
  for (let i = 1; i <= 50; i++) sim.step(pair(.17 - .001 * i));
  sim.hold(pair(.12), 350);
  const inward = sim.replies.slice(start).filter(r => r.zoomScale);
  assert.ok(inward.length > 30 && inward.every(r => r.state === 'zooming-out' && !r.orbitDelta));
  const restored = inward.reduce((radius, r) => radius * r.zoomScale, outward);
  assert.ok(Math.abs(restored - 1) < .025, 'almost back to starting radius');
  const jump = sim.step(pair(.4));
  assert.ok(jump.zoomScale >= .91 && jump.zoomScale < 1);
  const reverse = sim.step(pair(.045));
  assert.ok(reverse.zoomScale > 1 && reverse.zoomScale <= 1.09);
  assert.equal(sim.step(pair(.015)).zoomScale, undefined);
  assert.equal(sim.step(pair(.16)).zoomScale, undefined, 'reacquisition anchors a new pair');
  assert.equal(formatGestureHint('zooming-in'), 'Zoom In');
  assert.equal(formatGestureHint('zooming-out'), 'Zoom Out');
});

test('both orbit axes and zoom can act in the same frame when the tracker reorders the hands', () => {
  const sim = simulate();
  sim.step(frame([hand(.35, .50), hand(.65, .50)]));
  const moved = sim.step(frame([hand(.74, .45), hand(.38, .45)]));
  assert.ok(moved.orbitDelta.azimuth > 0 && moved.orbitDelta.polar < 0);
  assert.ok(moved.zoomScale < 1);
});

test('after a long tracking gap two palms reacquire without a jump in radius or angle', () => {
  const mapper = createGestureMapper();
  mapper.update(frame([hand(.35, .5), hand(.65, .5)]), 0);
  const reacquired = mapper.update(frame([hand(.2, .3), hand(.8, .6)]), 800);
  assert.deepEqual(reacquired, { state: 'two-hands' });
});

test('Temporal Transformer achieves >= 90% frame-level accuracy on held-out continuous active vs return trajectories', () => {
  const emaAlpha = 0.45;
  let total = 0;
  let correct = 0;

  const scenarios = [
    { axis: 'y', dir: -1, activeLabel: 'pump_up' },
    { axis: 'y', dir: 1, activeLabel: 'pump_down' },
    { axis: 'x', dir: 1, activeLabel: 'sweep_left' },
    { axis: 'x', dir: -1, activeLabel: 'sweep_right' },
  ];

  for (const sc of scenarios) {
    for (let variant = 0; variant < 3; variant++) {
      const tf = createGestureTransformer();
      let rx = 0.5, ry = 0.5;
      let sx = 0.5, sy = 0.5;
      const stepActive = 0.012 + variant * 0.003;
      const activeLen = 9 + variant;
      const retStep = stepActive * (0.62 + 0.06 * variant);
      const retLen = Math.round((stepActive * activeLen) / retStep);

      const pushAndCheck = (dx, dy, expected, openness, angle) => {
        rx += dx;
        ry += dy;
        sx += emaAlpha * (rx - sx);
        sy += emaAlpha * (ry - sy);
        const pred = tf.pushFrame({ x: sx, y: sy, openness, wristAngle: angle });
        return { pred: pred.label, expected };
      };

      // Lead-in idle (10 frames)
      for (let i = 0; i < 10; i++) {
        pushAndCheck(0, 0, 'idle', 0.96, 0);
      }

      // 3 continuous active + return cycles
      for (let c = 0; c < 3; c++) {
        for (let k = 0; k < activeLen; k++) {
          const dx = sc.axis === 'x' ? sc.dir * stepActive : 0;
          const dy = sc.axis === 'y' ? sc.dir * stepActive : 0;
          const r = pushAndCheck(dx, dy, sc.activeLabel, 0.96, 0);
          if (k >= 1) { // Skip first EMA ramp frame at direction reversal
            total++;
            if (r.pred === r.expected) correct++;
          }
        }
        for (let k = 0; k < retLen; k++) {
          const dx = sc.axis === 'x' ? -sc.dir * retStep : 0;
          const dy = sc.axis === 'y' ? -sc.dir * retStep : 0;
          const r = pushAndCheck(dx, dy, 'return_stroke', 0.84, 0.14);
          if (k >= 2) { // Skip 2-frame EMA turnaround zero-crossing
            total++;
            if (r.pred === r.expected) correct++;
          }
        }
      }
    }
  }

  const acc = correct / total;
  assert.ok(acc >= 0.90, `Held-out trajectory accuracy ${(acc * 100).toFixed(1)}% < 90% (${correct}/${total})`);
});

test('a brief tracking dropout keeps the stroke direction', () => {
  const sim = simulate(.3);
  sim.step(frame([hand(.5, .6)]));
  move(sim, .6, .5);
  const before = sim.height;
  sim.step(frame([]));
  sim.step(frame([hand(.5, .5)]));
  move(sim, .5, .45);
  assert.ok(sim.height > before);
});

test('a short rest preserves horizontal return suppression and a half-second rest permits reversal', () => {
  const sim = simulate();
  sim.step(frame([hand(.4, .5)]));
  move(sim, .4, .6, 'x');
  sim.hold(frame([hand(.6, .5)]), 250);
  const forest = sim.forest;
  move(sim, .6, .4, 'x');
  assert.equal(sim.forest, forest);
  move(sim, .4, .6, 'x');
  assert.ok(sim.forest > forest);
  sim.hold(frame([hand(.6, .5)]), 550);
  const top = sim.forest;
  move(sim, .6, .4, 'x');
  assert.ok(sim.forest < top - .20);
});

// Record drawing coordinates in CSS pixels without opening a browser or camera.
function overlayProbe() {
  const wrists = [], arcs = [], bridges = [];
  let firstMove = false;
  const gradient = { addColorStop() {} };
  return {
    wrists, arcs, bridges,
    clearRect() { wrists.length = arcs.length = bridges.length = 0; },
    save() { firstMove = true; }, restore() {}, beginPath() {}, closePath() {},
    fill() {}, stroke() {}, lineTo() {},
    moveTo(x, y) { if (firstMove) wrists.push(x); firstMove = false; },
    arc(x, y, radius, start, end) {
      assert.ok([x, y, radius, start, end].every(Number.isFinite) && radius > 0);
      arcs.push({ x, y, radius, start, end });
    },
    quadraticCurveTo(...points) { bridges.push(points); },
    createRadialGradient: () => gradient, createLinearGradient: () => gradient
  };
}

test('overlay landmarks interpolate by hand identity, reacquire cleanly and use landmark depth', () => {
  const ctx = overlayProbe();
  const draw = (hands, time) => drawHandOverlay(ctx, 1000, 600, hands, 'ready', null, time);
  draw([hand(.3, .5), hand(.7, .5)], 0);
  draw([hand(.72, .5), hand(.32, .5)], 33);
  assert.ok(ctx.wrists[0] > 280 && ctx.wrists[0] < 300);
  assert.ok(ctx.wrists[1] > 680 && ctx.wrists[1] < 700);
  draw([], 50);
  const palm = hand(.5, .6);
  draw([palm], 66);
  assert.deepEqual(ctx.wrists, [500]);
  assert.ok(ctx.arcs.length > 250, 'palm and finger dust');
  const flatLight = ctx.arcs.reduce((sum, dot) => sum + dot.radius, 0);
  draw([], 66);
  draw([palm.map((p, i) => ({ ...p, z: i ? -.08 : 0 }))], 66);
  assert.ok(ctx.arcs.reduce((sum, dot) => sum + dot.radius, 0) > flatLight);
});

test('overlay draws the pinch bridge, concentric dwell arc and a click ripple at the click location', () => {
  const ctx = overlayProbe(), palm = hand(.5, .5);
  palm[4] = { ...palm[8], x: palm[8].x + .01 };
  const cursor = { x: 120, y: 70, active: true, target: true, dwellProgress: .5, clickFlash: 0 };
  drawHandOverlay(ctx, 1000, 600, [palm], 'pointing', cursor, 10);
  assert.equal(ctx.bridges.length, 1);
  assert.ok(ctx.arcs.some(a => a.x === 120 && a.y === 70 && Math.abs(a.end - a.start - Math.PI) < .001));
  drawHandOverlay(ctx, 1000, 600, [palm], 'clicking',
    { ...cursor, clicking: true, pinching: true, clickX: 111, clickY: 68, clickFlash: .5 }, 43);
  assert.ok(ctx.arcs.some(a => a.x === 111 && a.y === 68 && a.radius > 15));
});
