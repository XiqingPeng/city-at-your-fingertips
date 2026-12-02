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

function simulate(height = .5, forest = .2) {
  const mapper = createGestureMapper();
  let time = 0;
  const replies = [];
  return {
    step(result) {
      time += 33;
      const reply = mapper.update(result, time, height, forest);
      if (reply.height !== undefined) height = reply.height;
      if (reply.forest !== undefined) forest = reply.forest;
      replies.push(reply);
      return reply;
    },
    replies,
    get height() { return height; },
    get forest() { return forest; }
  };
}

test('raising an open hand grows the skyline and lowering it shrinks it', () => {
  const sim = simulate();
  for (let y = .6; y >= .4; y -= .01) sim.step(frame([hand(.5, y)]));
  assert.ok(sim.height > .85, 'height ' + sim.height);
  for (let y = .4; y <= .7; y += .01) sim.step(frame([hand(.5, y)]));
  assert.ok(sim.height < .35, 'height ' + sim.height);
});

test('entering the frame does not jump the height', () => {
  const sim = simulate(.5);
  sim.step(frame([hand(.5, .2)]));
  assert.equal(sim.height, .5);
});

test('a fist holds the height while the hand moves', () => {
  const sim = simulate();
  sim.step(frame([hand(.5, .6)]));
  for (let y = .6; y >= .3; y -= .02) sim.step(frame([hand(.5, y, fist)], 'Closed_Fist'));
  assert.equal(sim.height, .5);
  assert.equal(sim.replies.at(-1).state, 'rest');
});

test('the classifier alone can confirm an open palm', () => {
  const sim = simulate();
  for (let y = .6; y >= .5; y -= .01) sim.step(frame([hand(.5, y, fist)], 'Open_Palm'));
  assert.ok(sim.height > .6);
});

test('waving side to side grows the forest without changing height', () => {
  const sim = simulate();
  const xs = [.5, .5, .55, .6, .65, .7, .65, .6, .55, .5, .45, .4, .45, .5, .55, .6, .65];
  for (const x of xs) sim.step(frame([hand(x, .5)]));
  assert.ok(sim.forest > .2, 'forest ' + sim.forest);
  assert.ok(Math.abs(sim.height - .5) < .02, 'height ' + sim.height);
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

test('a brief tracking dropout keeps the anchor', () => {
  const sim = simulate();
  for (let y = .6; y >= .5; y -= .01) sim.step(frame([hand(.5, y)]));
  const before = sim.height;
  sim.step(frame([]));
  sim.step(frame([hand(.5, .5)]));
  assert.ok(Math.abs(sim.height - before) < .05);
});
