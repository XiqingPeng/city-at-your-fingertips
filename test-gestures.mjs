import assert from 'node:assert/strict';
import test from 'node:test';
import { createGestureMapper } from './gesture.js';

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

test('repeated lifts keep growing the skyline and returns keep the height', () => {
  const sim = simulate(.2);
  sim.step(frame([hand(.5, .6)]));
  let last = sim.height;
  for (let i = 0; i < 4; i++) {
    move(sim, .6, .45);
    assert.ok(sim.height > last, 'lift ' + i + ' grew to ' + sim.height);
    last = sim.height;
    move(sim, .45, .6);
    assert.ok(Math.abs(sim.height - last) < .01, 'return kept ' + sim.height);
    last = sim.height;
  }
  assert.ok(sim.height > .6, 'height ' + sim.height);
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

test('sweeping left adds trees and sweeping right adds city without changing height', () => {
  // The preview is mirrored: the visitor's left is increasing image x.
  const sim = simulate();
  sim.step(frame([hand(.4, .5)]));
  for (let i = 0; i < 3; i++) { move(sim, .4, .6, 'x'); move(sim, .6, .4, 'x'); }
  assert.ok(sim.forest > .75 && sim.density < .25, sim.forest + ' / ' + sim.density);
  assert.equal(sim.height, .5);
  sim.hold(frame([hand(.4, .5)]), 1000);
  for (let i = 0; i < 5; i++) { move(sim, .4, .2, 'x'); move(sim, .2, .4, 'x'); }
  assert.ok(sim.forest < .4 && sim.density > .6, sim.forest + ' / ' + sim.density);
});

test('real maps without trees still allow height changes', () => {
  const mapper = createGestureMapper();
  let time = 0, height = .5;
  for (let y = .6; y >= .4; y -= .01) {
    const reply = mapper.update(frame([hand(.5, y)]), time += 33, { height });
    if (reply.height !== undefined) height = reply.height;
  }
  assert.ok(height > .6);
});

test('two hands spreading apart zoom in and moving together pan', () => {
  const sim = simulate();
  for (let gap = .1; gap <= .3; gap += .02) sim.step(frame([hand(.5 - gap, .5), hand(.5 + gap, .5)]));
  assert.ok(sim.replies.some(reply => reply.zoomDelta > 0));
  const zoomOut = simulate();
  for (let gap = .3; gap >= .1; gap -= .02) zoomOut.step(frame([hand(.5 - gap, .5), hand(.5 + gap, .5)]));
  assert.ok(zoomOut.replies.some(reply => reply.zoomDelta < 0));
  const pan = simulate();
  for (let x = .3; x <= .6; x += .02) pan.step(frame([hand(x - .15, .5), hand(x + .15, .5)]));
  assert.ok(pan.replies.some(reply => reply.panDelta?.x > 0));
  assert.ok(!pan.replies.some(reply => reply.zoomDelta !== undefined));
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

test('resting at the end of a sweep does not undo it on the way back', () => {
  const sim = simulate();
  sim.step(frame([hand(.4, .5)]));
  move(sim, .4, .6, 'x');
  sim.hold(frame([hand(.6, .5)]), 700);
  const forest = sim.forest;
  move(sim, .6, .4, 'x');
  assert.equal(sim.forest, forest);
  move(sim, .4, .6, 'x');
  assert.ok(sim.forest > forest);
});
