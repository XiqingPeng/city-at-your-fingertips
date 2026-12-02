import * as THREE from 'three';
import { compactParts, DEFAULT_CITY_COLORS, paintCitySwatch, tree } from './assets.js';
import { landmarkKind, makeLandmark } from './landmarks.js';
import { BASE_WIDTH, MAP_WIDTH, MapDataError, TOWER_NAMES, signedArea } from './map-data.mjs';
import { terrainMesh } from './terrain.js';


function solid(rings, height) {
  function draw(path, ring) {
    path.moveTo(...ring[0]);
    for (const point of ring.slice(1)) path.lineTo(...point);
    path.closePath();
    return path;
  }
  const shape = draw(new THREE.Shape(), rings[0]);
  shape.holes = rings.slice(1).map(ring => draw(new THREE.Path(), ring));
  return new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false, steps: 1 }).rotateX(-Math.PI / 2);
}

function material(color, emissive) {
  return new THREE.MeshStandardMaterial({ color, roughness: 1, flatShading: true, emissive });
}

// Most detail belongs on the footprints that can be resolved at board scale.
const ROOF_VERTEX_BUDGET = 100_000;

function scalesWithHeight(role) {
  return role === 'building' || role === 'roof';
}

function setRole(mesh, role, colorIndex) {
  mesh.userData.colorRole = role;
  if (colorIndex !== undefined) mesh.userData.colorIndex = colorIndex;
}

function hashId(id) {
  let value = 0;
  for (const char of id) value = Math.imul(value, 31) + char.charCodeAt(0) | 0;
  return value >>> 0;
}

const GRID_SIZE = 128;
const CELL = MAP_WIDTH / GRID_SIZE;
const HALF = MAP_WIDTH / 2;
// Crown radii in board units, including rotation. Tight courtyards fit smaller trees.
const SMALL_CROWN = .225, LARGE_CROWN = .39;
const SMALL_ONLY = 1, BLOCKED = 2;
const cellCenter = i => (i + .5) * CELL - HALF;
const firstCell = x => Math.max(0, Math.min(GRID_SIZE, Math.ceil((x + HALF) / CELL - .5)));

function forestOccupancy(layout, landmarks) {
  // Grid centers use the same (east, north) coordinates as the map features.
  const occupied = new Uint8Array(GRID_SIZE * GRID_SIZE);
  function bufferSegment([x0, y0], [x1, y1], halfWidth = 0) {
    const dx = x1 - x0, dy = y1 - y0;
    const lengthSq = dx * dx + dy * dy;
    const radius = halfWidth + LARGE_CROWN, innerSq = (halfWidth + SMALL_CROWN) ** 2;
    const left = firstCell(Math.min(x0, x1) - radius), right = firstCell(Math.max(x0, x1) + radius);
    const bottom = firstCell(Math.min(y0, y1) - radius), top = firstCell(Math.max(y0, y1) + radius);
    for (let row = bottom; row < top; row++) {
      const y = cellCenter(row) - y0;
      for (let col = left; col < right; col++) {
        const x = cellCenter(col) - x0;
        const t = lengthSq ? THREE.MathUtils.clamp((x * dx + y * dy) / lengthSq, 0, 1) : 0;
        const d2 = (x - t * dx) ** 2 + (y - t * dy) ** 2, index = row * GRID_SIZE + col;
        if (d2 <= innerSq) occupied[index] = BLOCKED;
        else if (d2 <= radius ** 2 && !occupied[index]) occupied[index] = SMALL_ONLY;
      }
    }
  }
  function blockPolygon(rings) {
    const crossings = [];
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[j], b = ring[i];
        bufferSegment(a, b); // Includes narrow walls and sub-cell footprints.
        const start = firstCell(Math.min(a[1], b[1])), end = firstCell(Math.max(a[1], b[1]));
        for (let row = start; row < end; row++) {
          const t = (cellCenter(row) - a[1]) / (b[1] - a[1]);
          (crossings[row] ??= []).push(a[0] + t * (b[0] - a[0]));
        }
      }
    }
    // Even–odd scanline fill leaves courtyards and islands in water polygons open.
    crossings.forEach((xs, row) => {
      xs.sort((a, b) => a - b);
      for (let i = 1; i < xs.length; i += 2) {
        occupied.fill(BLOCKED, row * GRID_SIZE + firstCell(xs[i - 1]), row * GRID_SIZE + firstCell(xs[i]));
      }
    });
  }
  for (const entry of layout.buildings) blockPolygon(entry.rings);
  for (const entry of layout.water) blockPolygon(entry.rings);
  for (const { line, width } of layout.roads) bufferSegment(line[0], line[1], width / 2);
  for (const { mesh } of landmarks) {
    if (!mesh.userData.highlightMaterial) continue;
    const { min, max } = new THREE.Box3().setFromObject(mesh);
    blockPolygon([[[min.x, -min.z], [max.x, -min.z], [max.x, -max.z], [min.x, -max.z]]]);
  }
  return occupied;
}

const FOREST_VARIANTS = [[0, 0], [2, 2], [3, 3]];
function createMapTrees(root, layout, area, palette, landmarks) {
  const occupied = forestOccupancy(layout, landmarks);
  let seed = hashId(area.key);
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const batches = FOREST_VARIANTS.map(() => ({ trees: [], meshes: [] }));
  // Random sequential spacing visits every open pocket, including ones smaller
  // than a street block. Roomy cells fill first to form groves at low coverage.
  const sites = [];
  for (let row = 2; row < GRID_SIZE - 2; row++) {
    for (let col = 2; col < GRID_SIZE - 2; col++) {
      const index = row * GRID_SIZE + col;
      if (occupied[index] !== BLOCKED) sites.push(index);
    }
  }
  const planted = new Uint8Array(occupied.length);
  for (let i = sites.length - 1; i >= 0; i--) {
    const j = Math.floor(random() * (i + 1)), index = sites[j];
    sites[j] = sites[i];
    if (planted[index]) continue;
    const lawn = !occupied[index] && !occupied[index - 2] && !occupied[index + 2] &&
      !occupied[index - 2 * GRID_SIZE] && !occupied[index + 2 * GRID_SIZE];
    const size = occupied[index] === SMALL_ONLY ? .23 + .06 * random() : .34 + .15 * random();
    const batch = batches[Math.floor(random() * batches.length)];
    batch.trees.push({
      x: cellCenter(index % GRID_SIZE), z: -cellCenter(Math.floor(index / GRID_SIZE)), y: 0,
      size, angle: Math.floor(random() * 4) * Math.PI / 2,
      forestRank: Math.pow(random(), lawn ? 2.5 : 1.45), growth: -1
    });
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (dx * dx + dy * dy <= 4) planted[index + dy * GRID_SIZE + dx] = 1;
    }
  }
  for (const [i, { trees, meshes }] of batches.entries()) {
    if (!trees.length) continue;
    trees.sort((a, b) => a.forestRank - b.forestRank);
    // Each model owns its GPU resources. The procedural tree cache stays reusable.
    for (const part of tree(...FOREST_VARIANTS[i]).children) {
      const mat = part.material.clone();
      if (mat.userData.citySwatch) paintCitySwatch(mat, palette.green ? palette : DEFAULT_CITY_COLORS);
      const mesh = new THREE.InstancedMesh(part.geometry.clone(), mat, trees.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false; // Instance bounds change with growth and terrain.
      root.add(mesh);
      meshes.push(mesh);
    }
  }
  return batches;
}

const treePose = new THREE.Object3D();
function updateTreeInstances(model) {
  for (const { trees, meshes } of model.treeBatches) {
    let count = 0, changed = false;
    for (const stem of trees) {
      const start = stem.forestRank * .86;
      const growth = THREE.MathUtils.smoothstep(model.forest, start, start + .14);
      if (!growth) break;
      if (stem.growth !== growth) {
        stem.growth = growth;
        treePose.position.set(stem.x, stem.y, stem.z);
        treePose.rotation.y = stem.angle;
        treePose.scale.setScalar(stem.size * growth);
        treePose.updateMatrix();
        for (const mesh of meshes) mesh.setMatrixAt(count, treePose.matrix);
        changed = true;
      }
      count++;
    }
    for (const mesh of meshes) {
      mesh.count = count;
      mesh.visible = count > 0;
      if (changed) mesh.instanceMatrix.needsUpdate = true;
    }
  }
}

export function setMapForest(model, forest) {
  const value = THREE.MathUtils.clamp(forest, 0, 1);
  if (model.forest === value) return;
  model.forest = value;
  updateTreeInstances(model);
}

export function setMapPalette(model, palette) {
  model.root.traverse(mesh => {
    if (mesh.material?.userData.citySwatch) {
      paintCitySwatch(mesh.material, palette);
      return;
    }
    const { colorRole, colorIndex } = mesh.userData;
    if (colorRole) {
      const colors = palette[colorRole];
      mesh.material.color.set(colorIndex === undefined ? colors : colors[colorIndex]);
    }
  });
}

export function disposeMapModel(root) {
  const geometries = new Set(), materials = new Set();
  root.traverse(object => {
    if (!object.isMesh) return;
    if (object.isInstancedMesh) object.dispose();
    geometries.add(object.geometry);
    for (const item of Array.isArray(object.material) ? object.material : [object.material]) materials.add(item);
  });
  geometries.forEach(item => item.dispose());
  materials.forEach(item => item.dispose());
  root.clear();
}

export async function createMapModel(layout, area, palette, signal) {
  const root = new THREE.Group();
  const parts = new THREE.Group();
  const meters = MAP_WIDTH / (area.km * 1000);
  const ownedGeometries = new Set();
  const buildingMaterials = palette.building.map(color => material(color, '#000000'));
  const roofMaterials = (palette.roof ?? palette.building).map(color => material(color, '#000000'));
  const roadMaterial = material(palette.road, '#000000');
  const waterMaterial = material(palette.water, '#000000');
  const roles = new Map([
    ...buildingMaterials.map((item, index) => [item, ['building', index]]),
    ...roofMaterials.map((item, index) => [item, ['roof', index]])
  ]);
  roles.set(roadMaterial, ['road']);
  roles.set(waterMaterial, ['water']);

  const unusedMaterials = new Set(roles.keys());
  const batches = [];
  const roofs = [];
  const landmarks = [];
  const namedBuildings = new Set(layout.buildings.filter(entry => entry.name)
    .sort((a, b) => (b.height || 0) - (a.height || 0)).slice(0, 30));
  const anchorsByMaterial = new Map();
  let sliceStarted = performance.now();
  async function yieldIfNeeded() {
    if (performance.now() - sliceStarted >= 12) {
      await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      sliceStarted = performance.now();
    }
  }
  function put(mesh, anchor, role, colorIndex) {
    if (!anchorsByMaterial.has(mesh.material)) anchorsByMaterial.set(mesh.material, []);
    anchorsByMaterial.get(mesh.material).push(anchor);
    setRole(mesh, role, colorIndex);
    parts.add(mesh);
  }

  try {
    signal.throwIfAborted();
    const base = new THREE.Mesh(
      new THREE.BoxGeometry(BASE_WIDTH, .6, BASE_WIDTH), material(palette.ground, '#000000')
    );
    base.position.y = -.3;
    base.receiveShadow = true;
    setRole(base, 'ground');
    root.add(base);
    let buildingCount = 0;
    let roofVertices = 0;
    // Saved extracts lack the live loader's outer area. Measure each roof
    // once per build and prioritize the largest surfaces, excluding courtyards.
    const roofsFirst = layout.buildings.map(entry => {
      const [outer, ...holes] = entry.rings;
      const outerArea = entry.area ?? Math.abs(signedArea(outer));
      const holeArea = holes.reduce((sum, hole) => sum + Math.abs(signedArea(hole)), 0);
      return { entry, footprintArea: outerArea - holeArea };
    }).sort((a, b) => b.footprintArea - a.footprintArea);
    for (const { entry, footprintArea } of roofsFirst) {
      await yieldIfNeeded();
      const colorIndex = hashId(entry.id) % buildingMaterials.length;
      const height = Math.max(3, entry.height || 6.4);
      const min = Math.min(height - 1, entry.minHeight || 0);
      const span = (height - min) * meters;
      const geometry = solid(entry.rings, span);
      if (geometry.attributes.position.count < 12) {
        geometry.dispose();
        continue;
      }
      const anchor = [entry.anchor[0], -entry.anchor[1]];
      geometry.computeBoundingBox();
      const bounds = geometry.boundingBox.clone();
      bounds.max.y = height * meters;
      roofs.push({ bounds, anchor, top: bounds.max.y, ground: 0, fixed: false });
      const interactive = namedBuildings.has(entry);
      const mesh = new THREE.Mesh(geometry, interactive ? buildingMaterials[colorIndex].clone() : buildingMaterials[colorIndex]);
      mesh.position.y = min * meters;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      if (interactive) {
        setRole(mesh, 'building', colorIndex);
        root.add(mesh);
        landmarks.push({ id: 'building/' + buildingCount, name: entry.name, mesh });
        batches.push({ mesh, baseY: mesh.position.y, anchors: [anchor], role: 'building', individual: true });
      } else {
        ownedGeometries.add(geometry);
        const vertices = geometry.attributes.position.count;
        if (footprintArea >= .13 && span >= .073 && roofVertices + vertices <= ROOF_VERTEX_BUDGET) {
          // Divide the existing extrusion at its top. Both pieces retain the
          // mapped outline, holes, height and ground anchor.
          const cap = Math.min(.12, span * .29);
          mesh.scale.y = 1 - cap / span;
          const roofIndex = colorIndex % roofMaterials.length;
          const roof = new THREE.Mesh(geometry, roofMaterials[roofIndex]);
          roof.position.y = mesh.position.y + span - cap;
          roof.scale.y = cap / span;
          roof.castShadow = true;
          roof.receiveShadow = true;
          put(roof, anchor, 'roof', roofIndex);
          roofVertices += vertices;
        }
        put(mesh, anchor, 'building', colorIndex);
      }
      buildingCount++;
    }
    if (!buildingCount) throw new MapDataError('empty', 'No usable building footprints were found in this square.');

    const roadShape = new THREE.BoxGeometry(1, 1, 1);
    ownedGeometries.add(roadShape);
    for (const road of layout.roads) {
      await yieldIfNeeded();
      const [[x1, y1], [x2, y2]] = road.line;
      const dx = x2 - x1, dz = y1 - y2;
      const center = [(x1 + x2) / 2, -(y1 + y2) / 2];
      const mesh = new THREE.Mesh(roadShape, roadMaterial);
      mesh.position.set(center[0], .05, center[1]);
      mesh.rotation.y = -Math.atan2(dz, dx);
      mesh.scale.set(Math.hypot(dx, dz), .034, road.width);
      put(mesh, center, 'road');
    }
    for (const entry of layout.water) {
      const geometry = solid(entry.rings, .056);
      ownedGeometries.add(geometry);
      const mesh = new THREE.Mesh(geometry, waterMaterial);
      mesh.position.y = -.028;
      geometry.computeBoundingBox();
      const center = geometry.boundingBox.getCenter(new THREE.Vector3());
      put(mesh, [center.x, center.z], 'water');
    }

    await yieldIfNeeded();
    signal.throwIfAborted();
    const compact = compactParts(parts);
    root.add(compact);
    for (const mesh of compact.children) {
      const [role, index] = roles.get(mesh.material);
      setRole(mesh, role, index);
      unusedMaterials.delete(mesh.material);
      mesh.userData.terrainMutable = true;
      mesh.frustumCulled = false;
      batches.push({ mesh, anchors: anchorsByMaterial.get(mesh.material), role, baseY: 0 });
    }

    const renderedTowers = new Set();
    for (const entry of layout.landmarks) {
      const [x, north] = entry.point;
      const z = -north;
      const tags = { name: entry.name, man_made: entry.tower && TOWER_NAMES.test(entry.name) ? 'tower' : '' };
      const kind = landmarkKind(tags);
      const model = kind && !renderedTowers.has(kind) ? makeLandmark(tags, area.km) : null;
      if (model) renderedTowers.add(kind);
      const mesh = model || new THREE.Mesh(new THREE.BoxGeometry(.27, .65, .27), material('#f6ac42', '#000000'));
      const baseY = model ? 0 : .325;
      mesh.position.set(x, baseY, z);
      mesh.visible = Boolean(model);
      root.add(mesh);
      if (model) {
        const bounds = new THREE.Box3().setFromObject(mesh);
        roofs.push({ bounds, anchor: [x, z], top: bounds.max.y, ground: 0, fixed: true });
      }
      batches.push({ mesh, role: 'landmark', anchors: [[x, z]], baseY, individual: true });
      landmarks.push({
        id: 'poi/' + landmarks.length, name: entry.name + (model ? ' (stylized model)' : ''),
        mesh, marker: !model
      });
    }
    await yieldIfNeeded();
    signal.throwIfAborted();
    const treeBatches = createMapTrees(root, layout, area, palette, landmarks);
    const model = {
      root, base, batches, buildingCount, layout, area, elevation: null, terrain: null, height: 1,
      treeBatches, forest: 0, roofs, skyline: roofs.map(roof => roof.bounds),
      landmarks: landmarks.sort((a, b) => Number(Boolean(b.mesh.userData.highlightMaterial)) - Number(Boolean(a.mesh.userData.highlightMaterial)))
    };
    return model;
  } catch (error) {
    disposeMapModel(root);
    throw error;
  } finally {
    // The root owns used batch materials. Dispose those with no geometry.
    unusedMaterials.forEach(item => item.dispose());
    ownedGeometries.forEach(geometry => geometry.dispose());
    parts.clear();
  }
}

function updateBatch(batch, elevation, height) {
  const { mesh, anchors, baseY, role } = batch;
  const multiplier = scalesWithHeight(role) ? height : 1;
  if (batch.individual) {
    const [x, z] = anchors[0];
    mesh.position.y = baseY * multiplier + (elevation?.sample(x, z) ?? 0);
    mesh.scale.y = multiplier;
    return;
  }
  const positions = mesh.geometry.attributes.position;
  if (elevation) {
    if (!batch.flatY) batch.flatY = Float32Array.from({ length: positions.count }, (_, i) => positions.getY(i));
    let start = 0;
    for (const [index, end] of mesh.geometry.userData.solidVertexEnds.entries()) {
      const offset = elevation.sample(...anchors[index]);
      for (let i = start; i < end; i++) positions.setY(i, batch.flatY[i] * multiplier + offset);
      start = end;
    }
    mesh.scale.y = 1;
    positions.needsUpdate = true;
  } else {
    if (batch.flatY) {
      for (let i = 0; i < positions.count; i++) positions.setY(i, batch.flatY[i]);
      batch.flatY = null;
      positions.needsUpdate = true;
    }
    mesh.scale.y = multiplier;
  }
  mesh.updateMatrix();
}

export function setMapHeight(model, height) {
  if (Math.abs(model.height - height) < .0001) return;
  model.height = height;
  for (const batch of model.batches) {
    if (scalesWithHeight(batch.role)) updateBatch(batch, model.elevation, height);
  }
  for (const roof of model.roofs) {
    if (!roof.fixed) roof.bounds.max.y = roof.top * height + roof.ground;
  }
}

export function setMapElevation(model, data, groundColor) {
  if (model.elevation === data) return;
  const previous = model.terrain;
  if (previous) {
    model.root.remove(previous);
    previous.geometry.dispose();
    previous.material.dispose();
  }
  model.elevation = data;
  model.terrain = data && terrainMesh(data, groundColor);
  model.base.visible = !data;
  if (model.terrain) model.root.add(model.terrain);
  for (const batch of model.batches) updateBatch(batch, data, model.height);
  for (const roof of model.roofs) {
    roof.ground = data?.sample(...roof.anchor) ?? 0;
    roof.bounds.max.y = roof.ground + roof.top * (roof.fixed ? 1 : model.height);
  }
  for (const { trees } of model.treeBatches) {
    for (const stem of trees) {
      stem.y = data?.sample(stem.x, stem.z) ?? 0;
      stem.growth = -1;
    }
  }
  updateTreeInstances(model);
}

export function highlightLandmark(model, id) {
  for (const item of model.landmarks) {
    const active = item.id === id;
    if (item.marker) item.mesh.visible = active;
    const mat = item.mesh.userData.highlightMaterial || item.mesh.material;
    if (mat?.emissive) {
      mat.emissive.set(active ? '#ff8a00' : '#000000');
      mat.emissiveIntensity = active ? .85 : 0;
    }
  }
}
