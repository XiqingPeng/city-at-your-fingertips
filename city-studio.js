import * as THREE from 'three';
import { DEFAULT_CITY_COLORS, paintCitySwatch } from './assets.js';
import { BASE_WIDTH, MapDataError, OVERVIEW_KEY, PRESETS, SAVED_AREAS, loadLiveArea, loadPreset, makeArea, withDeadline, wrapLongitude } from './map-data.mjs';
import { vectorFeatures } from './map-tiles.mjs';
import { createMapModel, disposeMapModel, highlightLandmark, setMapElevation, setMapForest, setMapHeight, setMapPalette } from './map-scene.js';
import { getElevation } from './terrain.js';

const palettes = {
  harvest: {
    name: 'Golden Hour',
    ground: '#92b174', road: '#e4c29a', water: '#3796aa',
    ...DEFAULT_CITY_COLORS
  },
  garden: {
    name: 'Forest Garden',
    ground: '#83a681', road: '#daccae', water: '#46989a',
    building: ['#e5bf9d', '#cf9577', '#f4dfb4', '#8ec9a8', '#e0b486', '#86bcb9', '#d5be92'],
    roof: ['#b7583c', '#dcab42', '#af625e', '#388a80', '#cd8258', '#ac6a51', '#af9450'],
    green: ['#4e8a5b', '#6ead5e', '#30775a', '#8bad58', '#a7b04c', '#3a906d']
  },
  twilight: {
    name: 'Twilight',
    ground: '#899496', road: '#ddba9b', water: '#526c9e',
    building: ['#f2bc98', '#d9958b', '#ecccaa', '#a9a6bf', '#e6aa9e', '#92a6bd', '#d7b499'],
    roof: ['#b95b59', '#cd8745', '#ad556c', '#56728d', '#d2796d', '#8c546c', '#c18b59'],
    green: ['#547d77', '#7b9c7c', '#416f73', '#8ca490', '#959f82', '#5a8b87']
  }
};
const MAP_HARVEST = {
  ground: '#96a181', road: '#ead1aa', water: '#34879d',
  green: DEFAULT_CITY_COLORS.green,
  building: ['#e6c49d', '#d69377', '#bcc9aa', '#efdbb8', '#d7ac88', '#8fb3b4', '#d4bd98'],
  roof: ['#cd7455', '#db9b4f', '#c36a63', '#84a29e', '#d5885d', '#698f9e', '#dcab65']
};
const mapColors = name => name === 'harvest' ? MAP_HARVEST : palettes[name];
const $ = selector => document.querySelector(selector);

const homeDirection = new THREE.Vector3(.50, .38, .73).normalize();
const homeRight = new THREE.Vector3(homeDirection.z, 0, -homeDirection.x).normalize();
const homeUp = new THREE.Vector3().crossVectors(homeDirection, homeRight);

export function resizeCityCamera(camera, width, height) {
  camera.aspect = width / height;
  // Frame the board by width until a wide, short screen needs more vertical room.
  const halfFov = Math.max(.255, .47 / camera.aspect);
  camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(halfFov));
  camera.updateProjectionMatrix();
}

export function frameCityView(camera, controls, width, topView, roofs = []) {
  camera.up.set(0, 1, 0);
  const halfFov = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const highest = roofs.reduce((h, box) => Math.max(h, box.max.y), 0);
  let zoom = 1;
  if (topView) {
    const distance = width / (1.7 * halfFov * Math.min(1, camera.aspect));
    const radius = Math.min(distance, controls.maxDistance);
    zoom = radius / distance;
    controls.target.set(0, Math.max(0, highest + width * .2 - radius), 0);
    camera.position.set(0, controls.target.y + radius, .001);
  } else {
    const target = controls.target.copy(homeDirection).setY(0).normalize().multiplyScalar(width * .11);
    target.y = Math.max(0, (highest - width * .4) / 2);
    const vertical = halfFov * .95, horizontal = halfFov * camera.aspect * .96;
    let upper = -Infinity, lower = Infinity, nearest = -Infinity, distance = width * 1.81;
    const relative = new THREE.Vector3();
    function include(x, y, z) {
      relative.set(x, y, z).sub(target);
      const depth = relative.dot(homeDirection), up = relative.dot(homeUp);
      nearest = Math.max(nearest, depth);
      distance = Math.max(distance, depth + Math.abs(relative.dot(homeRight)) / horizontal);
      upper = Math.max(upper, up + vertical * depth);
      lower = Math.min(lower, up - vertical * depth);
    }
    const edge = width / 2;
    for (const x of [-edge, edge]) for (const z of [-edge, edge]) include(x, -1, z);
    for (const { min, max } of roofs) {
      include(min.x, max.y, min.z);
      include(min.x, max.y, max.z);
      include(max.x, max.y, min.z);
      include(max.x, max.y, max.z);
    }
    // These are the upper and lower frustum planes. Shift the aim only as
    // far as needed to fit the roofs and the board at the same time.
    distance = Math.max(distance, (upper - lower) / (2 * vertical));
    target.addScaledVector(homeUp, THREE.MathUtils.clamp(0, upper - vertical * distance, lower + vertical * distance));
    if (distance > controls.maxDistance) {
      // A skyscraper in a tiny map crop can exhaust the dolly range.
      const focusShift = Math.max(0, nearest - controls.maxDistance * .8);
      target.addScaledVector(homeDirection, focusShift);
      distance -= focusShift;
      nearest -= focusShift;
      zoom = Math.min(1, (controls.maxDistance - nearest) / (distance - nearest));
      distance = Math.min(distance, controls.maxDistance);
    }
    camera.position.copy(target).addScaledVector(homeDirection, distance);
  }
  if (camera.zoom !== zoom) {
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
  }
  controls.update();
}

function download(blob, name) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function copyVisibleModel(source) {
  const root = new THREE.Group();
  const copiedGeometry = new Set();
  const materials = new Map();
  source.updateWorldMatrix(true, true);
  source.traverseVisible(object => {
    if (!object.isMesh) return;
    const original = Array.isArray(object.material) ? object.material[0] : object.material;
    if (!materials.has(original)) materials.set(original, new THREE.MeshBasicMaterial({ color: original.color }));
    const geometry = object.userData.terrainMutable ? object.geometry.clone() : object.geometry;
    if (geometry !== object.geometry) copiedGeometry.add(geometry);
    const count = object.isInstancedMesh ? object.count : 1;
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(geometry, materials.get(original));
      mesh.matrixAutoUpdate = false;
      if (object.isInstancedMesh) {
        object.getMatrixAt(i, mesh.matrix);
        mesh.matrix.premultiply(object.matrixWorld);
      } else {
        mesh.matrix.copy(object.matrixWorld);
      }
      root.add(mesh);
    }
  });
  return {
    root,
    dispose() {
      copiedGeometry.forEach(geometry => geometry.dispose());
      materials.forEach(item => item.dispose());
      root.clear();
    }
  };
}

function creditImage(source, credit) {
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(source, 0, 0);
  const font = Math.max(10, Math.round(canvas.width / 100));
  const padding = Math.round(font * .65);
  const line = credit + ' · openstreetmap.org/copyright';
  ctx.font = font + 'px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  const maxWidth = Math.max(1, canvas.width - 2 * padding);
  const width = Math.min(maxWidth, ctx.measureText(line).width) + 2 * padding;
  ctx.fillStyle = 'rgba(22, 20, 24, .8)';
  ctx.fillRect(canvas.width - width, canvas.height - font - 2 * padding, width, font + 2 * padding);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(line, canvas.width - width + padding, canvas.height - padding - font / 2, maxWidth);
  return canvas;
}

export function setupStudio({ scene, renderer, camera, controls, neighborhoods, realRoot, current, dayNight, beforeSceneChange, onSceneChange, onTimeChange, onViewChange }) {
  const { root: procedural, ground, roadMat } = neighborhoods;
  const paletteButton = $('#palette-toggle');
  const timeButton = $('#time-toggle');
  const status = $('#map-status');
  const statusFooter = status.closest('.panel-status');
  const progressBar = $('#map-progress');
  const presets = Object.entries(PRESETS);
  const areaEditor = $('#area-editor');
  const latitudeField = $('#latitude');
  const longitudeField = $('#longitude');
  const areaField = $('#area');
  const selectionPreview = $('#selection-preview');
  const selectionMap = $('#selection-map');
  const terrainField = $('#terrain');
  const landmarkField = $('#landmark');
  const swatches = new Set();
  const presetCache = new Map(), liveCache = new Map();
  let palette = 'harvest', topView = false, statusVersion = 0;
  let selected = null, map = null, marker = null, rectangle = null;
  let model = null, mapJob = null, terrainJob = null;
  let terrainPreference = 'flat';
  let homeView = true, framedHeight, framedAspect, framedElevation;
  function leaveHomeView() { homeView = false; }
  controls.addEventListener('start', leaveHomeView);

  procedural.traverse(({ material }) => {
    if (material?.userData.citySwatch) swatches.add(material);
  });

  function setStatus(message) {
    status.textContent = message;
    statusFooter.hidden = !message && progressBar.hidden;
    return ++statusVersion;
  }

  function setBusy(busy) {
    progressBar.hidden = !busy;
    statusFooter.hidden = !busy && !status.textContent;
    $('#cancel-load').hidden = !busy;
  }

  function applyPalette(name) {
    palette = name;
    const colors = palettes[name];
    ground.material.color.set(colors.ground);
    roadMat.color.set(colors.road);
    procedural.traverse(({ material }) => {
      if (material?.userData.citySwatch) swatches.add(material);
    });
    for (const material of swatches) paintCitySwatch(material, colors);
    if (model) setMapPalette(model, mapColors(name));
    paletteButton.dataset.palette = name;
    $('#palette-name').textContent = colors.name;
  }

  function setMode(isReal) {
    procedural.visible = !isReal;
    realRoot.visible = isReal;
    terrainField.disabled = !isReal;
    const density = $('#density');
    density.disabled = isReal;
    density.parentElement.style.opacity = isReal ? '.45' : '1';
    $('#mode-hint').textContent = isReal
      ? 'Adjust building height and tree cover in open spaces.'
      : 'Adjust the height, building density and tree cover.';
    $('#scene-kind').textContent = isReal ? 'OPENSTREETMAP' : 'GENERATED';
    $('#imaginary').textContent = isReal ? 'Pixel City' : 'Next neighborhood';
    const sceneAttribution = $('#scene-attribution');
    if (sceneAttribution) sceneAttribution.hidden = !isReal;
    const tileAttribution = $('#tile-attribution');
    if (tileAttribution) tileAttribution.hidden = !isReal || model?.layout.source.kind !== 'vector';
  }

  function frameHome() {
    const roofs = model ? model.skyline : neighborhoods.getSkyline();
    frameCityView(camera, controls, model ? BASE_WIDTH : ground.geometry.parameters.width, topView, roofs);
    framedHeight = current.height;
    framedAspect = camera.aspect;
    framedElevation = model?.elevation;
  }

  function resetView() {
    homeView = true;
    topView = false;
    $('#toggle-view span').textContent = 'Top view';
    frameHome();
    onViewChange();
  }

  function cancelMapLoad() {
    if (!mapJob) return;
    const previous = mapJob;
    mapJob = null;
    previous.controller.abort();
    setBusy(false);
    setStatus('Map loading cancelled.');
  }

  function beginMapJob() {
    cancelMapLoad();
    const next = { controller: new AbortController() };
    mapJob = next;
    setBusy(true);
    return next;
  }

  function finishMapJob(job) {
    if (mapJob !== job) return;
    mapJob = null;
    setBusy(false);
  }

  function cancelTerrain() {
    terrainJob?.abort();
    terrainJob = null;
  }

  async function applyTerrain() {
    const currentModel = model;
    if (!currentModel) return;
    cancelTerrain();
    if (terrainField.value === 'flat') {
      setMapElevation(currentModel, null, mapColors(palette).ground);
      if (!mapJob) setStatus('Flat base selected.');
      return;
    }
    const job = new AbortController();
    terrainJob = job;
    const version = mapJob ? -1 : setStatus('Loading relative elevation…');
    const writeStatus = message => {
      if (version === statusVersion && !mapJob) setStatus(message);
    };
    try {
      const data = currentModel.elevationData ||
        await withDeadline(job.signal, 8500, signal => getElevation(currentModel.area, signal));
      if (model !== currentModel || terrainJob !== job) return;
      setMapElevation(currentModel, data, mapColors(palette).ground);
      currentModel.elevationData = data;
      writeStatus('Elevation range: ' + Math.round(data.max - data.min) + ' m. Data from AWS Terrain Tiles / Mapzen.');
    } catch (error) {
      if (model !== currentModel || terrainJob !== job) return;
      terrainField.value = terrainPreference = 'flat';
      setMapElevation(currentModel, null, mapColors(palette).ground);
      writeStatus('Elevation is unavailable for this area. Showing the flat base.');
    } finally {
      if (terrainJob === job) terrainJob = null;
    }
  }

  function refreshMap() {
    const Leaflet = window.L;
    if (!areaEditor.open || !Leaflet) return;
    selectionPreview.hidden = false;
    if (!selectionMap.clientWidth) return;
    const [south, west, north, east] = makeArea(selected, Number(areaField.value)).bounds;
    const center = [selected.latitude, selected.longitude];
    if (!map) {
      map = Leaflet.map(selectionMap, { scrollWheelZoom: false });
      Leaflet.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
      }).addTo(map);
      marker = Leaflet.marker(center, {
        draggable: true, icon: Leaflet.divIcon({ className: 'pixel-pin', iconSize: [18, 18], iconAnchor: [9, 9] })
      }).addTo(map);
      function movePin(point) {
        const latitude = Math.max(-85, Math.min(85, point.lat));
        const longitude = wrapLongitude(point.lng);
        cancelMapLoad();
        setSelection(coordinatePlace(latitude, longitude));
        setStatus('Load the square around the new pin.');
      }
      marker.on('dragend', () => movePin(marker.getLatLng()));
      map.on('click', event => movePin(event.latlng));
      rectangle = Leaflet.rectangle([[south, west], [north, east]], {
        color: '#dd7324', weight: 3, fillOpacity: .08, interactive: false
      }).addTo(map);
    } else {
      marker.setLatLng(center);
      rectangle.setBounds([[south, west], [north, east]]);
    }
    map.invalidateSize({ pan: false });
    map.fitBounds(rectangle.getBounds(), { padding: [12, 12], maxZoom: 16, animate: false });
  }

  function setSelection(place) {
    selected = makeArea(place, Number(areaField.value)).place;
    latitudeField.value = String(selected.latitude);
    longitudeField.value = String(selected.longitude);
    refreshMap();
  }

  function coordinatePlace(latitude, longitude) {
    if (selected?.latitude === latitude && selected.longitude === longitude) return selected;
    return { latitude, longitude, name: latitude.toFixed(4) + ', ' + longitude.toFixed(4) };
  }

  function inputArea() {
    const lat = latitudeField.value.trim(), lon = longitudeField.value.trim();
    const latitude = lat ? Number(lat) : NaN, longitude = lon ? Number(lon) : NaN;
    const area = makeArea({ latitude, longitude }, Number(areaField.value));
    return { ...area, place: coordinatePlace(area.place.latitude, area.place.longitude) };
  }

  function clearModel() {
    cancelTerrain();
    if (model) {
      realRoot.remove(model.root);
      disposeMapModel(model.root);
      model = null;
    }
  }

  function setLandmarkOptions() {
    landmarkField.replaceChildren(new Option('None', ''));
    for (const item of model?.landmarks || []) landmarkField.add(new Option(item.name, item.id));
    $('#landmark-row').hidden = !model?.landmarks.length;
  }

  function showGenerated() {
    cancelMapLoad();
    beforeSceneChange();
    if (!model) neighborhoods.next();
    clearModel();
    setLandmarkOptions();
    terrainField.value = 'flat';
    setMode(false);
    setStatus('');
    resetView();
    onSceneChange(neighborhoods.current);
  }

  function updateMap() {
    if (!model) return;
    setMapHeight(model, .25 + Math.pow(current.height, 1.15) * 3.8);
    setMapForest(model, current.forest);
  }

  async function showMap({ area, city }) {
    const job = beginMapJob();
    const signal = job.controller.signal;
    const progress = message => {
      if (mapJob === job) setStatus(message);
    };
    let staged, change;
    try {
      let layout;
      if (city) {
        progress('Loading the saved map…');
        const snapshot = presetCache.get(city) || await loadPreset(city, signal);
        signal.throwIfAborted();
        presetCache.set(city, snapshot);
        ({ area, layout } = snapshot);
      } else {
        const cached = liveCache.get(area.key);
        if (cached && Date.now() - cached.time < 300000) {
          layout = cached.layout;
        } else {
          layout = await loadLiveArea(area, signal, { onProgress: progress, vectorLoader: vectorFeatures });
          signal.throwIfAborted();
          liveCache.delete(area.key);
          liveCache.set(area.key, { layout, time: Date.now() });
          if (liveCache.size > 2) liveCache.delete(liveCache.keys().next().value);
        }
      }
      progress('Building the 3D neighborhood…');
      staged = await createMapModel(layout, area, mapColors(palette), signal);
      if (mapJob !== job) return false;
      beforeSceneChange();
      clearModel();
      model = staged;
      staged = null;
      realRoot.add(model.root);
      updateMap();
      setLandmarkOptions();
      setMode(true);
      applyPalette(palette);
      terrainField.value = terrainPreference;
      resetView();
      const place = area.place;
      const name = place.neighborhood ? place.name + ' · ' + place.neighborhood : place.name;
      setStatus('');
      finishMapJob(job);
      if (terrainField.value === 'terrain') applyTerrain();
      change = { name, description: `Buildings and streets from your ${area.km} × ${area.km} km OpenStreetMap selection.` };
    } catch (error) {
      if (mapJob === job && !signal.aborted) {
        progress(error instanceof MapDataError ? error.message : 'The map could not be loaded. Try again or adjust the square.');
        console.warn('Map load did not complete:', error);
      }
      return false;
    } finally {
      if (staged) disposeMapModel(staged.root);
      finishMapJob(job);
    }
    if (change) onSceneChange(change);
    return Boolean(change);
  }

  const paletteNames = Object.keys(palettes);
  paletteButton.addEventListener('click', () => {
    applyPalette(paletteNames[(paletteNames.indexOf(palette) + 1) % paletteNames.length]);
  });
  timeButton.addEventListener('click', () => {
    const time = document.body.dataset.time === 'night' ? 'day' : 'night';
    dayNight.set(time);
    document.body.dataset.time = time;
    timeButton.setAttribute('aria-pressed', String(time === 'night'));
    onTimeChange(time);
  });
  terrainField.addEventListener('change', () => {
    terrainPreference = terrainField.value;
    applyTerrain();
  });
  landmarkField.addEventListener('change', () => {
    if (model) highlightLandmark(model, landmarkField.value);
  });
  $('#reset-view').addEventListener('click', resetView);
  $('#toggle-view').addEventListener('click', () => {
    topView = !topView;
    if (!topView) { resetView(); return; }
    homeView = true;
    frameHome();
    onViewChange();
    $('#toggle-view span').textContent = '3D view';
  });
  $('#imaginary').addEventListener('click', showGenerated);
  $('#cancel-load').addEventListener('click', cancelMapLoad);
  function chooseSavedArea(city) {
    const preset = SAVED_AREAS[city];
    areaEditor.open = false;
    areaField.value = String(preset.km);
    setSelection(preset);
    showMap({ city });
  }

  $('#city-overview').addEventListener('click', () => chooseSavedArea(OVERVIEW_KEY));
  const cityOptions = $('#city-options');
  for (const [index, [city, preset]] of presets.entries()) {
    const name = document.createElement('strong');
    name.id = 'city-name-' + index;
    name.textContent = preset.name;
    const neighborhood = document.createElement('span');
    neighborhood.id = 'city-neighborhood-' + index;
    neighborhood.textContent = preset.neighborhood;
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-labelledby', name.id);
    button.setAttribute('aria-describedby', neighborhood.id);
    button.append(name, neighborhood);
    button.addEventListener('click', () => chooseSavedArea(city));
    cityOptions.append(button);
  }
  areaField.addEventListener('change', () => {
    cancelMapLoad();
    refreshMap();
    if (selected) setStatus('Load the selected square to apply its new size.');
  });
  for (const field of [latitudeField, longitudeField]) {
    field.addEventListener('input', () => {
      if (mapJob) {
        cancelMapLoad();
        setStatus('Load the square after adjusting its coordinates.');
      }
    });
    field.addEventListener('change', () => {
      if (!latitudeField.value || !longitudeField.value) return;
      try {
        setSelection(inputArea().place);
        setStatus('Load the square around the selected coordinates.');
      } catch (error) {
        setStatus(error.message);
      }
    });
  }
  $('#load-area').addEventListener('click', () => {
    try {
      const area = inputArea();
      const { latitude, longitude } = area.place;
      const saved = Object.entries(SAVED_AREAS).find(([, preset]) =>
        preset.latitude === latitude && preset.longitude === longitude && preset.km === area.km);
      setSelection(area.place);
      showMap({ area, city: saved?.[0] });
    } catch (error) {
      cancelMapLoad();
      setStatus(error.message);
    }
  });

  new ResizeObserver(() => {
    if (areaEditor.open && map && selectionMap.clientWidth) map.invalidateSize({ pan: false });
  }).observe(selectionMap);
  areaEditor.addEventListener('toggle', refreshMap);
  window.addEventListener('leaflet-ready', refreshMap);

  const attribution = () => model ? model.layout.source.attribution + ' · openstreetmap.org/copyright' : '';
  $('#snapshot').addEventListener('click', () => {
    renderer.render(scene, camera);
    const image = model ? creditImage(renderer.domElement, model.layout.source.attribution) : renderer.domElement;
    image.toBlob(blob => {
      if (blob) download(blob, 'pixel-city.png');
      else setStatus('Could not save the image. Try again.');
    }, 'image/png');
  });
  $('#export').addEventListener('click', async () => {
    const credit = model && (model.layout.source.kind === 'vector'
      ? 'OSM contributors; openstreetmap.org/copyright; OpenMapTiles; OpenFreeMap'
      : '(c) OpenStreetMap contributors; openstreetmap.org/copyright');
    const copy = copyVisibleModel(model?.root || procedural);
    const version = setStatus('Preparing STL…');
    try {
      const { STLExporter } = await import('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/exporters/STLExporter.js');
      copy.root.rotation.x = Math.PI / 2;
      copy.root.updateMatrixWorld(true);
      const data = new STLExporter().parse(copy.root, { binary: true });
      if (credit) new Uint8Array(data.buffer, data.byteOffset, 80).set(new TextEncoder().encode(credit));
      download(new Blob([data], { type: 'model/stl' }), 'pixel-city.stl');
      if (version === statusVersion) setStatus('STL exported. Inspect geometry in your slicer before printing.');
    } catch (error) {
      if (version === statusVersion) setStatus('STL export failed. Try again.');
    } finally {
      copy.dispose();
    }
  });
  $('#export-3mf').addEventListener('click', async () => {
    const credit = attribution();
    const baseWidth = (model?.base ?? ground).geometry.parameters.width;
    const copy = copyVisibleModel(model?.root || procedural);
    const button = $('#export-3mf');
    button.disabled = true;
    const version = setStatus('Preparing color 3MF…');
    try {
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const { make3MF } = await import('./export-3mf.js');
      const result = await make3MF(copy.root, { attribution: credit, baseWidth });
      download(result.blob, 'pixel-city-color.3mf');
      if (version === statusVersion) setStatus('3MF exported at 160 mm with ' + result.colors + ' material colors.');
    } catch (error) {
      if (version === statusVersion) setStatus('3MF export failed. ' + error.message);
    } finally {
      copy.dispose();
      button.disabled = false;
    }
  });

  const [, firstPreset] = presets[0];
  areaField.value = String(firstPreset.km);
  setSelection(firstPreset);
  resetView();
  applyPalette('harvest');
  setMode(false);
  return {
    update() {
      updateMap();
      if (homeView && (Math.abs(framedHeight - current.height) > .001 ||
          framedAspect !== camera.aspect || framedElevation !== model?.elevation)) frameHome();
    },
    leaveHomeView,
    isReal: () => Boolean(model),
    cancelMapLoad
  };
}
