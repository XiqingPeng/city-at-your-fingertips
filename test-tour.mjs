import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Use the same pinned Three.js module as the browser import map.
const three = new URL('./vendor/three/three.module.min.js', import.meta.url).href;
const loader = `export function resolve(name, context, next) {
  return name === 'three' ? { url: ${JSON.stringify(three)}, shortCircuit: true } : next(name, context);
}`;
register('data:text/javascript,' + encodeURIComponent(loader), import.meta.url);
const { createNeighborhoods } = await import('./tour-scenes.js');
const THREE = await import('three');
const { OrbitControls } = await import('./vendor/three/OrbitControls.js');
const { resizeCityCamera, frameCityView, copyVisibleModel } = await import('./city-studio.js');
const { createMapModel, disposeMapModel, setMapElevation, setMapForest, setMapHeight, setMapPalette } = await import('./map-scene.js');
const { BASE_WIDTH, SAVED_AREAS, makeArea, loadPreset } = await import('./map-data.mjs');
const { DEFAULT_CITY_COLORS } = await import('./assets.js');
const state = { height: .45, density: .82, forest: .19 };

function assertSkylineFits(width, roofs) {
  const camera = new THREE.PerspectiveCamera(38, 1, .1, 360);
  const controls = new OrbitControls(camera);
  controls.minDistance = 10;
  controls.maxDistance = 140;
  resizeCityCamera(camera, 1600, 900);
  frameCityView(camera, controls, width, false, roofs);
  camera.updateMatrixWorld();
  const point = new THREE.Vector3();
  for (const { min, max } of roofs) {
    for (const x of [min.x, max.x]) for (const z of [min.z, max.z]) {
      point.set(x, max.y, z).project(camera);
      assert.ok(Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z)) < 1, 'roof fits the camera frustum');
    }
  }
  const xs = [];
  for (const x of [-width/2, width/2]) for (const z of [-width/2, width/2]) {
    point.set(x, -1, z).project(camera);
    assert.ok(Math.abs(point.y) < 1, 'whole board fits along with the tallest roof');
    xs.push(point.x);
  }
  return (Math.max(...xs) - Math.min(...xs)) / 2;
}

test('each generated neighborhood stays selected across viewing intervals and advances on demand', () => {
  const neighborhoods = createNeighborhoods();
  for (const name of ['Canal Quarter', 'Lantern Heights', 'Orchard Commons', 'Canal Quarter']) {
    for (let second = 0; second < 95; second++) neighborhoods.update(state, 1);
    assert.equal(neighborhoods.current.name, name);
    assert.ok(neighborhoods.getActivePlots().every(plot => plot.districtId === neighborhoods.current.id));
    assert.equal(neighborhoods.root.getObjectByName(neighborhoods.current.id).visible, true);
    neighborhoods.next();
  }
});

test('cleared lots regrow with new buildings in every selectable neighborhood', () => {
  const neighborhoods = createNeighborhoods();
  for (let i = 0; i < 3; i++) {
    const initial = neighborhoods.getActivePlots();
    neighborhoods.update({ ...state, density: 0, forest: 1 }, 5);
    const cleared = neighborhoods.getActivePlots().filter(lot => !lot.anchor && lot.wasCleared);
    assert.ok(cleared.length > 0);
    assert.ok(cleared.every(lot => lot.treeAmount === 1), 'the Nature sweep fills cleared lots with trees');
    neighborhoods.update({ ...state, density: 1, forest: 0 }, 5);
    const regrown = neighborhoods.getActivePlots();
    for (const { index } of cleared) {
      assert.ok(regrown[index].visible);
      assert.ok(regrown[index].regenCount > initial[index].regenCount);
      assert.notEqual(regrown[index].currentType, initial[index].currentType);
      assert.notEqual(regrown[index].currentColor, initial[index].currentColor);
    }
    neighborhoods.next();
  }
});

test('all three expanded boards have outer blocks on four sides and a taller upper height range', () => {
  const neighborhoods = createNeighborhoods();
  assert.equal(neighborhoods.ground.geometry.parameters.width, 72);
  for (let i = 0; i < 3; i++) {
    const plots = neighborhoods.getActivePlots();
    for (const axis of ['x', 'z']) for (const sign of [-1, 1]) {
      assert.ok(plots.filter(lot => sign * lot[axis] > 30).length >= 6);
    }
    const district = neighborhoods.root.getObjectByName(neighborhoods.current.id);
    const house = district.children.find(child => child.userData.buildingVariant);
    function measure(height) {
      neighborhoods.update({ height, density: 1, forest: 0 }, 10);
      return house.scale.y;
    }
    const low = measure(0), middle = measure(.45);
    const coverage = assertSkylineFits(72, neighborhoods.getSkyline());
    assert.ok(coverage >= .75 && coverage <= .85);
    const high = measure(1);
    assertSkylineFits(72, neighborhoods.getSkyline());
    assert.ok(high - middle > middle - low);
    assert.ok(high > 2 * low);
    assert.ok(Math.abs((middle - low) / (high - low) - .45 ** 1.15) < .001);
    neighborhoods.next();
  }
});

test('home view frames both board sizes across landscape and portrait viewports', () => {
  const camera = new THREE.PerspectiveCamera(38, 1, .1, 360);
  const controls = new OrbitControls(camera);
  controls.minDistance = 10;
  controls.maxDistance = 140;
  for (const width of [BASE_WIDTH, 72]) {
    for (const [w, h] of [[1024, 606], [1600, 900], [1280, 960], [390, 844]]) {
      resizeCityCamera(camera, w, h);
      frameCityView(camera, controls, width, false);
      camera.updateMatrixWorld();
      const corners = [-.5, .5].flatMap(x => [-.5, .5].map(z => new THREE.Vector3(x * width, -1, z * width).project(camera)));
      assert.ok(corners.every(p => Math.abs(p.y) < 1 && Math.abs(p.x) < 1 && Math.abs(p.z) < 1));
      const xs = corners.map(p => p.x);
      const coverage = (Math.max(...xs) - Math.min(...xs)) / 2;
      assert.ok(coverage >= .75 && coverage <= .85, 'board width fraction ' + coverage);
    }
  }
});

test('an export snapshot preserves each visible tree instance at its world position', () => {
  const group = new THREE.Group();
  const trees = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: '#537f74' }), 3);
  group.position.set(2, 1, 0);
  group.add(trees);
  trees.setMatrixAt(0, new THREE.Matrix4().makeTranslation(4, .5, -6));
  trees.setMatrixAt(1, new THREE.Matrix4().makeScale(.6, .6, .6).setPosition(-4, 1, 7));
  trees.count = 2;
  const copy = copyVisibleModel(group);
  try {
    assert.equal(copy.root.children.length, 2);
    const [first, second] = copy.root.children;
    assert.deepEqual(first.matrix.elements.slice(12, 15), [6, 1.5, -6]);
    assert.deepEqual(second.matrix.elements.slice(12, 15), [-2, 2, 7]);
    assert.ok(Math.abs(second.matrix.elements[0] - .6) < 1e-6);
    assert.equal(second.material.color.getHex(), 0x537f74);
  } finally {
    copy.dispose();
    disposeMapModel(group);
  }
});

const mapPalette = { ...DEFAULT_CITY_COLORS, ground: '#96a181', water: '#34879d', road: '#ead1aa' };
const treeCount = model => model.treeBatches.reduce((sum, batch) => sum + (batch.meshes[0]?.count ?? 0), 0);

test('mapped groves respect walls, courtyard holes, water, islands and road width', async t => {
  const rectangle = (x1, y1, x2, y2) => [[x1,y1], [x2,y1], [x2,y2], [x1,y2]];
  const layout = {
    buildings: [{ id: 'court', height: 10, anchor: [-11, 8],
      rings: [rectangle(-18, 2, -5, 15), rectangle(-15, 5, -8, 12)] }],
    water: [{ rings: [rectangle(2, -18, 18, -4), rectangle(8, -14, 14, -8)] }],
    roads: [{ line: [[-20,-20],[20,20]], width: 1.2 }], landmarks: []
  };
  const area = makeArea({ latitude: 35, longitude: 139 }, 2);
  const build = () => createMapModel(layout, area, mapPalette, new AbortController().signal);
  const model = await build(), replay = await build();
  t.after(() => { disposeMapModel(model.root); disposeMapModel(replay.root); });
  const trees = model.treeBatches.flatMap(batch => batch.trees);
  assert.deepEqual(trees, replay.treeBatches.flatMap(batch => batch.trees));
  assert.ok(trees.length > 100 && trees.every(stem => stem.forestRank >= 0 && stem.forestRank <= 1));
  let courtyard = 0, island = 0;
  for (const stem of trees) {
    const x = stem.x, y = -stem.z;
    const crown = .76 * stem.size;
    const within = (x1, y1, x2, y2) => x >= x1 && x <= x2 && y >= y1 && y <= y2;
    if (within(-18, 2, -5, 15)) {
      assert.ok(within(-15 + crown, 5 + crown, -8 - crown, 12 - crown));
      courtyard++;
    }
    if (within(2, -18, 18, -4)) {
      assert.ok(within(8 + crown, -14 + crown, 14 - crown, -8 - crown));
      island++;
    }
    assert.ok(Math.abs(y - x) / Math.SQRT2 >= .6 + crown, 'crown clears road edge');
  }
  assert.ok(courtyard > 0 && island > 0);

  setMapForest(model, .19);
  const partial = treeCount(model);
  assert.ok(partial > 0 && partial < trees.length);
  assert.ok(trees.some(stem => stem.growth > 0 && stem.growth < 1));
  setMapForest(model, 1);
  assert.equal(treeCount(model), trees.length);
  assert.ok(trees.every(stem => stem.growth === 1));
  setMapForest(model, 0);
  assert.equal(treeCount(model), 0);
  const elevation = { sample: (x, z) => 2 + .02*x - .015*z, heights: new Array(625).fill(2) };
  setMapElevation(model, elevation, mapPalette.ground);
  setMapForest(model, 1);
  const { meshes, trees: firs } = model.treeBatches[1];
  const matrix = new THREE.Matrix4();
  const assertRoots = sample => firs.forEach((stem, i) => {
    meshes[0].getMatrixAt(i, matrix);
    assert.ok(Math.abs(matrix.elements[13] - sample(stem.x, stem.z)) < 1e-5);
  });
  assertRoots(elevation.sample);
  setMapElevation(model, null, mapPalette.ground);
  assertRoots(() => 0);
  const leaf = meshes.find(mesh => mesh.material.userData.citySwatch?.tone === 0);
  const previousColor = leaf.material.color.getHex();
  setMapPalette(model, { ...mapPalette, green: Array(6).fill('#537f74') });
  assert.equal(leaf.material.color.getHex(), 0x537f74);
  assert.notEqual(previousColor, leaf.material.color.getHex());
});

test('every shipped OSM extract shows trees at the default Forest setting in at most twelve instanced draws', async t => {
  for (const city of Object.keys(SAVED_AREAS)) {
    const { area, layout } = await loadPreset(city, undefined, async url => new Response(await readFile(url)));
    const model = await createMapModel(layout, area, mapPalette, new AbortController().signal);
    try {
      setMapForest(model, .19);
      const initial = treeCount(model);
      setMapForest(model, 1);
      const full = treeCount(model);
      const meshes = model.treeBatches.flatMap(batch => batch.meshes);
      assert.ok(initial >= 50 && full > initial, city + ' default/full: ' + initial + '/' + full);
      assert.ok(meshes.length <= 12 && meshes.every(mesh => mesh.isInstancedMesh));
      setMapHeight(model, .25 + 3.8 * .45 ** 1.15);
      const coverage = assertSkylineFits(BASE_WIDTH, model.skyline);
      assert.ok(coverage >= .75 && coverage <= .85, city + ' default board width ' + coverage);
      setMapHeight(model, 4.05);
      assertSkylineFits(BASE_WIDTH, model.skyline);
      t.diagnostic(city + ': ' + initial + '/' + full + ' trees at 19%/100%, default board width ' + Math.round(coverage * 100) + '%');
    } finally {
      disposeMapModel(model.root);
    }
  }
});
