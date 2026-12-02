import * as THREE from 'three';
import { OrbitControls } from './vendor/three/OrbitControls.js';
import { resizeCityCamera, setupStudio } from './city-studio.js';
import { setupDisplay } from './display.js';
import { setupHandControls } from './hand-control.js';
import { setupMusic } from './music.js';
import { makeDayNight } from './sky.js';
import { createNeighborhoods } from './tour-scenes.js';

const stage = document.querySelector('#scene');
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 360);
const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
renderer.setPixelRatio(0.8);
renderer.shadowMap.enabled = true;
renderer.outputColorSpace = THREE.SRGBColorSpace;
stage.prepend(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.minDistance = 10;
controls.maxDistance = 140;
controls.maxPolarAngle = Math.PI / 2.1;

const hemisphere = new THREE.HemisphereLight(0xf7fff5, 0x728e79, 2);
const sun = new THREE.DirectionalLight(0xfff7dd, 2.2);
sun.position.set(-32, 104, 48);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -52, right: 52, top: 52, bottom: -52, far: 250 });
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.00035;
scene.add(hemisphere, sun);

const neighborhoods = createNeighborhoods();
const procedural = neighborhoods.root;
const realRoot = new THREE.Group();
realRoot.visible = false;
scene.add(procedural, realRoot);
const dayNight = makeDayNight({ scene, hemisphere, sun, procedural, stage });

function resize() {
  const width = stage.clientWidth, height = stage.clientHeight;
  if (!width || !height) return;
  resizeCityCamera(camera, width, height);
  renderer.setSize(width, height, false);
  dayNight.resize();
}
resize();
new ResizeObserver(resize).observe(stage);

// Keep one still frame of the outgoing neighborhood while the new one fades in.
const still = document.createElement('canvas');
still.className = 'transition-canvas';
still.setAttribute('aria-hidden', 'true');
stage.append(still);
const stillContext = still.getContext('2d');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let dissolve;
function beginDissolve() {
  dissolve?.cancel();
  if (reducedMotion.matches || !stillContext) return;
  const view = renderer.domElement;
  still.width = view.width;
  still.height = view.height;
  stillContext.drawImage(view, 0, 0);
  dissolve = still.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 2200, easing: 'ease-in-out' });
}
reducedMotion.addEventListener('change', () => { if (reducedMotion.matches) dissolve?.cancel(); });

const target = {};
const sliders = {};
function setTarget(key, value) {
  target[key] = THREE.MathUtils.clamp(value, 0, 1);
  const percent = String(Math.round(target[key] * 100));
  const { input, output } = sliders[key];
  if (input.value !== percent) input.value = percent;
  if (output.textContent !== percent + '%') output.textContent = percent + '%';
}
for (const key of ['height', 'density', 'forest']) {
  const input = document.getElementById(key);
  sliders[key] = { input, output: document.getElementById(key + '-value') };
  const update = () => setTarget(key, Number(input.value) / 100);
  input.addEventListener('input', update);
  update();
}
const current = { ...target };

let handControls;
const display = setupDisplay({ onMapClose: () => studio.cancelMapLoad() });
const studio = setupStudio({
  scene, renderer, camera, controls, neighborhoods, realRoot, current, dayNight,
  beforeSceneChange: beginDissolve,
  onSceneChange(info) {
    display.setScene(info);
    display.closePanels();
  },
  onTimeChange: setupMusic(),
  onViewChange: () => handControls?.reset()
});
display.setScene(neighborhoods.current);

const offset = new THREE.Vector3();
const spherical = new THREE.Spherical();

function applyGesture(mapped) {
  if (Number.isFinite(mapped.height)) setTarget('height', mapped.height);
  if (Number.isFinite(mapped.forest)) setTarget('forest', mapped.forest);
  if (Number.isFinite(mapped.density)) setTarget('density', mapped.density);
  if (mapped.orbitDelta || mapped.zoomScale) {
    studio.leaveHomeView();
    offset.copy(camera.position).sub(controls.target);
    spherical.setFromVector3(offset);
    if (mapped.orbitDelta) {
      spherical.theta += mapped.orbitDelta.azimuth;
      spherical.phi = THREE.MathUtils.clamp(spherical.phi + mapped.orbitDelta.polar, 0.22, controls.maxPolarAngle);
    }
    if (mapped.zoomScale) {
      spherical.radius = THREE.MathUtils.clamp(spherical.radius * mapped.zoomScale, controls.minDistance, controls.maxDistance);
    }
    spherical.makeSafe();
    offset.setFromSpherical(spherical);
    camera.position.copy(controls.target).add(offset);
    camera.lookAt(controls.target);
  }
}

window.__cityDebug = Object.freeze({
  getCameraState() {
    const camOffset = new THREE.Vector3().copy(camera.position).sub(controls.target);
    const camSpherical = new THREE.Spherical().setFromVector3(camOffset);
    return {
      position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
      target: { x: controls.target.x, y: controls.target.y, z: controls.target.z },
      azimuth: camSpherical.theta,
      polar: camSpherical.phi,
      distance: camSpherical.radius
    };
  },
  getActivePlots() {
    return neighborhoods.getActivePlots();
  }
});

handControls = setupHandControls({
  getScene: () => studio.isReal() ? { height: target.height, forest: target.forest } : target,
  applyGesture
});

let orbiting = false;
controls.addEventListener('start', () => {
  orbiting = true;
  handControls.reset();
});
controls.addEventListener('end', () => { orbiting = false; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) handControls.reset();
});
let previousFrame = null;
let graphicsLost = false;
renderer.domElement.addEventListener('webglcontextlost', event => {
  event.preventDefault();
  graphicsLost = true;
  handControls.reset();
  dissolve?.cancel();
});
renderer.domElement.addEventListener('webglcontextrestored', () => {
  graphicsLost = false;
  previousFrame = null;
});

function animate(now) {
  requestAnimationFrame(animate);
  if (document.hidden || graphicsLost) { previousFrame = null; return; }
  const dt = previousFrame === null ? 0 : Math.min((now - previousFrame) / 1000, 0.1);
  previousFrame = now;
  if (!orbiting) handControls.track(now);
  for (const key of Object.keys(target)) {
    const next = THREE.MathUtils.damp(current[key], target[key], 2.2, dt);
    current[key] = Math.abs(next - target[key]) < .0001 ? target[key] : next;
  }
  if (procedural.visible) neighborhoods.update(current, dt);
  studio.update();
  controls.update();
  renderer.render(scene, camera);
}
requestAnimationFrame(animate);
