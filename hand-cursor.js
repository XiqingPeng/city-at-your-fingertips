// Virtual hand cursor, UI hit-testing, pinch/dwell clicking, and stylized
// point-cloud + wireframe hand overlay rendering.

const INTERACTIVE_SELECTOR = 'button, a[href], input, select, summary, [role="button"]';

const PINCH_ENGAGE = 0.38;
const PINCH_RELEASE = 0.50;
const CLICK_COOLDOWN_MS = 350;
const CLICK_FLASH_MS = 220;
const DWELL_MS = 750;
const DEADBAND_PX = 2.0;

const PALM_MESH = [0, 1, 5, 9, 13, 17];
const PALM_TRIANGLES = [[0, 1, 5], [0, 5, 9], [0, 9, 13], [0, 13, 17]];
const TAU = 2 * Math.PI;
const ink = 'rgba(20, 38, 55, .45)';
const overlayHistory = new WeakMap();

export const HAND_BONES = [
  // Thumb
  [0, 1], [1, 2], [2, 3], [3, 4],
  // Index
  [0, 5], [5, 6], [6, 7], [7, 8],
  // Middle
  [0, 9], [9, 10], [10, 11], [11, 12],
  // Ring
  [0, 13], [13, 14], [14, 15], [15, 16],
  // Pinky
  [0, 17], [17, 18], [18, 19], [19, 20],
  // Palm arch
  [1, 5], [5, 9], [9, 13], [13, 17]
];

const PALETTES = {
  idle: {
    line: '#d6f7dc',
    node: '#fff6df',
    particle: '#b4ecc0',
    glow: 'rgba(201, 247, 207, 0.32)',
    fill: 'rgba(201, 247, 207, 0.08)'
  },
  active: {
    line: '#6be4ff',
    node: '#e8fbff',
    particle: '#97edff',
    glow: 'rgba(107, 228, 255, 0.38)',
    fill: 'rgba(107, 228, 255, 0.09)'
  },
  pointing: {
    line: '#74e6ff',
    node: '#fff6df',
    particle: '#a4efff',
    glow: 'rgba(116, 230, 255, 0.42)',
    fill: 'rgba(116, 230, 255, 0.10)'
  },
  pinch: {
    line: '#ff8e6e',
    node: '#ffd166',
    particle: '#ffb28c',
    glow: 'rgba(255, 142, 110, 0.48)',
    fill: 'rgba(255, 142, 110, 0.12)'
  }
};

const ACTIVE_STATES = new Set([
  'lifting', 'lowering', 'greening', 'building', 'two-hands', 'orbiting', 'zooming-in', 'zooming-out'
]);

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function isValidHand(hand) {
  return Array.isArray(hand) && hand.length >= 21 &&
    hand.slice(0, 21).every(p => Number.isFinite(p?.x) && Number.isFinite(p?.y));
}

function hash01(seed) {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function isElementInteractive(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  if (typeof Element !== 'undefined' && !(el instanceof Element)) return false;
  if ('disabled' in el && el.disabled) return false;
  if (el.getAttribute?.('aria-disabled') === 'true') return false;
  if (el.closest?.('[hidden]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isRangeInput(el) {
  return Boolean(el && el.tagName === 'INPUT' && el.type === 'range');
}

// On short screens a fingertip can reveal the rest of a drawer at its scroll edge.
// A fully visible control keeps its pinch/dwell target, even at the edge.
function scrollPanelEdge(hit, target, y, elapsed) {
  const panel = hit?.closest('.panel-body');
  if (!panel || panel.scrollHeight <= panel.clientHeight) return false;
  const { top, bottom } = panel.getBoundingClientRect();
  const edge = Math.min(28, panel.clientHeight / 4);
  const toTop = y - top, toBottom = bottom - y;
  const rect = target?.getBoundingClientRect();
  let speed;
  if (toTop < edge && panel.scrollTop > 0 && (!rect || rect.top < top)) {
    speed = -(1 - toTop / edge);
  } else if (toBottom < edge && panel.scrollTop + panel.clientHeight < panel.scrollHeight - 1 && (!rect || rect.bottom > bottom)) {
    speed = 1 - toBottom / edge;
  } else {
    return false;
  }
  panel.scrollTop += Math.sign(speed) * Math.max(1, Math.abs(speed) * elapsed * .32);
  return true;
}

function pinchRatio(hand) {
  const span = Math.max(distance(hand[0], hand[9]), distance(hand[5], hand[17]), 1e-5);
  return distance(hand[4], hand[8]) / span;
}

function dispatchPointerClick(el, cx, cy) {
  const eventInit = {
    bubbles: true,
    cancelable: true,
    clientX: cx,
    clientY: cy,
    view: window
  };
  try {
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...eventInit, pointerId: 1, pointerType: 'touch', isPrimary: true }));
    }
    el.dispatchEvent(new MouseEvent('mousedown', eventInit));
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerup', { ...eventInit, pointerId: 1, pointerType: 'touch', isPrimary: true }));
    }
    el.dispatchEvent(new MouseEvent('mouseup', eventInit));
  } catch {
    // Ignore synthetic pointer event errors in restricted environments.
  }

  if (typeof el.focus === 'function') {
    try { el.focus({ preventScroll: true }); } catch {}
  }
  if (el.tagName === 'SELECT' && typeof el.showPicker === 'function') {
    try { el.showPicker(); } catch {}
  }
  el.click();
}

function updateRangeSlider(input, cx) {
  const rect = input.getBoundingClientRect();
  if (rect.width <= 0) return;
  const min = input.min === '' ? 0 : Number(input.min);
  const max = input.max === '' ? 100 : Number(input.max);
  const step = input.step && input.step !== 'any' ? Number(input.step) : 1;
  const ratio = Math.max(0, Math.min(1, (cx - rect.left) / rect.width));
  let value = min + ratio * (max - min);
  if (Number.isFinite(step) && step > 0) {
    value = Math.round((value - min) / step) * step + min;
  }
  value = Math.max(min, Math.min(max, value));
  const text = String(value);
  if (input.value !== text) {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

function resolvePalette(state, cursorState) {
  if (cursorState?.pinching || cursorState?.clicking) return PALETTES.pinch;
  if (state === 'pointing' || cursorState?.target) return PALETTES.pointing;
  if (ACTIVE_STATES.has(state)) return PALETTES.active;
  return PALETTES.idle;
}

// Keep the dust attached to the skin. Only its light changes from frame to frame.
const palmDust = PALM_TRIANGLES.flatMap(([a, b, c], triangle) =>
  Array.from({ length: 38 }, (_, i) => {
    const seed = triangle * 131 + i * 5;
    const radius = Math.sqrt(hash01(seed));
    const u = 1 - radius, v = radius * hash01(seed + 1), w = 1 - u - v;
    return { a, b, c, u, v, w, dome: Math.sqrt(27 * u * v * Math.max(0, w)), phase: TAU * hash01(seed + 2) };
  })
);
const boneDust = HAND_BONES.slice(0, 20).map((_, bone) =>
  Array.from({ length: 9 }, (_, i) => {
    const seed = 877 + bone * 83 + i * 7;
    const angle = TAU * hash01(seed), radius = Math.sqrt(hash01(seed + 1));
    return { t: (i + hash01(seed + 2)) / 9, side: radius * Math.cos(angle),
      front: radius * Math.sin(angle), phase: TAU * hash01(seed + 3) };
  })
);
const unitRange = n => Math.max(0, Math.min(1, n));

function smoothLandmarks(ctx, hands, now) {
  const previous = overlayHistory.get(ctx);
  const elapsed = now - (previous?.time ?? now);
  const tracks = elapsed >= 0 && elapsed <= 165 ? previous?.hands ?? [] : [];
  // MediaPipe can reorder the pair. Match the closest wrists before filtering.
  const matches = hands.flatMap((hand, i) => tracks.map((track, j) => ({
    i, j, gap: distance(hand[0], track[0])
  }))).sort((a, b) => a.gap - b.gap);
  const used = new Set(), history = [];
  for (const { i, j, gap } of matches) {
    if (gap < .18 && !history[i] && !used.has(j)) {
      history[i] = tracks[j];
      used.add(j);
    }
  }
  const smoothed = hands.map((hand, h) => hand.slice(0, 21).map((point, i) => {
    const old = history[h]?.[i], z = Number.isFinite(point.z) ? point.z : 0;
    if (!old) return { x: point.x, y: point.y, z };
    const tau = 55 - 32 * unitRange(distance(point, old) / .075);
    const alpha = -Math.expm1(-elapsed / tau);
    return { x: old.x + alpha * (point.x - old.x), y: old.y + alpha * (point.y - old.y), z: old.z + alpha * (z - old.z) };
  }));
  overlayHistory.set(ctx, { time: now, hands: smoothed });
  return smoothed;
}

function handPath(ctx, pts) {
  ctx.beginPath();
  for (const [a, b] of HAND_BONES) {
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
}

function circle(ctx, x, y, radius) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, TAU);
}

function drawStardust(ctx, pts, palette, span, unit, time) {
  function speck(x, y, depth, phase) {
    const light = unitRange(depth);
    const shimmer = .82 + .18 * Math.sin(time + phase);
    const radius = (.46 + .88 * light) * shimmer * unit;
    ctx.globalAlpha = (.26 + .65 * light) * shimmer;
    ctx.fillStyle = light > .72 ? palette.node : palette.particle;
    circle(ctx, x, y, radius);
    ctx.fill();
  }
  for (const { a, b, c, u, v, w, dome, phase } of palmDust) {
    const p = pts[a], q = pts[b], r = pts[c];
    speck(u*p.x + v*q.x + w*r.x, u*p.y + v*q.y + w*r.y,
      u*p.depth + v*q.depth + w*r.depth + .24*dome, phase);
  }
  for (const [i, samples] of boneDust.entries()) {
    const [a, b] = HAND_BONES[i], p = pts[a], q = pts[b];
    const dx = q.x - p.x, dy = q.y - p.y, length = Math.hypot(dx, dy) || 1;
    for (const { t, side, front, phase } of samples) {
      const taper = 1 - ((i % 4) + t) * .165;
      const radius = span * .082 * taper;
      speck(p.x + t*dx - dy/length * side*radius, p.y + t*dy + dx/length * side*radius,
        p.depth + t*(q.depth-p.depth) + .26*front, phase);
    }
  }
  ctx.globalAlpha = 1;
}

function drawPinchBridge(ctx, thumb, index, strength, palette, unit, time) {
  const dx = index.x - thumb.x, dy = index.y - thumb.y;
  const midX = (thumb.x + index.x) / 2 - dy * .10, midY = (thumb.y + index.y) / 2 + dx * .10;
  ctx.globalAlpha = .35 + .65 * strength;
  ctx.beginPath();
  ctx.moveTo(thumb.x, thumb.y);
  ctx.quadraticCurveTo(midX, midY, index.x, index.y);
  ctx.strokeStyle = PALETTES.pinch.glow;
  ctx.lineWidth = 6 * unit;
  ctx.stroke();
  const light = ctx.createLinearGradient(thumb.x, thumb.y, index.x, index.y);
  light.addColorStop(0, palette.line);
  light.addColorStop(.5, '#fff5c6');
  light.addColorStop(1, PALETTES.pinch.line);
  ctx.strokeStyle = light;
  ctx.lineWidth = 1.65 * unit;
  ctx.stroke();
  const t = .5 + .42 * Math.sin(time * 1.7), s = 1 - t;
  circle(ctx, s*s*thumb.x + 2*s*t*midX + t*t*index.x, s*s*thumb.y + 2*s*t*midY + t*t*index.y, 2.1 * unit);
  ctx.fillStyle = PALETTES.pinch.node;
  ctx.fill();
}

function drawConstellation(ctx, hand, width, height, palette, time, singleHand) {
  const palmWidth = Math.max(.035, distance(hand[5], hand[17]));
  const pts = hand.map(p => ({
    x: (1 - p.x) * width, y: p.y * height,
    depth: unitRange(.44 + .72 * (hand[0].z - p.z) / palmWidth)
  }));
  const span = Math.max(8, distance(pts[5], pts[17]), distance(pts[0], pts[9]));
  const unit = Math.max(.68, Math.min(1.65, span / 102));
  const cx = (pts[0].x + 2 * pts[9].x + pts[17].x) / 4, cy = (pts[0].y + 2 * pts[9].y + pts[17].y) / 4;
  const aura = ctx.createRadialGradient(cx, cy, 0, cx, cy, span * .9);
  aura.addColorStop(0, palette.glow);
  aura.addColorStop(.67, palette.fill);
  aura.addColorStop(1, '#18293900');

  ctx.save();
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (const i of PALM_MESH.slice(1)) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  ctx.fillStyle = aura;
  ctx.fill();

  handPath(ctx, pts);
  ctx.strokeStyle = 'rgba(20, 38, 55, .21)';
  ctx.lineWidth = 5.2 * unit;
  ctx.stroke();
  ctx.strokeStyle = palette.glow;
  ctx.lineWidth = 3.3 * unit;
  ctx.stroke();
  drawStardust(ctx, pts, palette, span, unit, time);

  // A continuous wrist-to-tip gradient runs through each chain of four phalanges.
  for (let tip = 4; tip <= 20; tip += 4) {
    const end = pts[tip];
    const filament = ctx.createLinearGradient(pts[0].x, pts[0].y, end.x, end.y);
    filament.addColorStop(0, palette.line + '38');
    filament.addColorStop(.60, palette.line + 'ae');
    filament.addColorStop(1, palette.node);
    ctx.strokeStyle = filament;
    for (let j = 0; j < 4; j++) {
      const a = pts[j ? tip - 4 + j : 0], b = pts[tip - 3 + j];
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineWidth = (1.77 - j * .25 + .3 * b.depth) * unit;
      ctx.stroke();
    }
  }
  for (const [i, p] of pts.entries()) {
    const tip = i > 0 && i % 4 === 0;
    if (tip) {
      const r = (4.1 + 1.5 * p.depth) * unit;
      circle(ctx, p.x, p.y, r * 1.42);
      ctx.fillStyle = palette.glow;
      ctx.fill();
      ctx.strokeStyle = ink;
      ctx.lineWidth = unit;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - r);
      ctx.lineTo(p.x + r * .78, p.y);
      ctx.lineTo(p.x, p.y + r);
      ctx.lineTo(p.x - r * .78, p.y);
      ctx.closePath();
      ctx.strokeStyle = palette.node;
      ctx.stroke();
    }
    circle(ctx, p.x, p.y, (tip ? 1.9 : 1.05 + .47 * p.depth) * unit);
    ctx.fillStyle = tip ? palette.node : palette.particle;
    ctx.fill();
  }
  if (singleHand) {
    const strength = unitRange((.72 - pinchRatio(hand)) / (.72 - PINCH_ENGAGE));
    if (strength) drawPinchBridge(ctx, pts[4], pts[8], strength, palette, unit, time);
  }
  ctx.restore();
}

export function drawHandOverlay(ctx, width, height, hands, state, cursorState, now = performance.now()) {
  ctx.clearRect(0, 0, width, height);
  const valid = Array.isArray(hands) ? hands.filter(isValidHand) : [];
  if (!valid.length) {
    overlayHistory.delete(ctx);
    return;
  }
  const palette = resolvePalette(state, cursorState);
  for (const hand of smoothLandmarks(ctx, valid, now)) {
    drawConstellation(ctx, hand, width, height, palette, now * .002, valid.length === 1);
  }
  if (cursorState?.active) drawCursorReticle(ctx, cursorState, palette);
}

function drawCursorReticle(ctx, cursor, palette) {
  const { x, y, target, pinching, clicking, dwellProgress, clickFlash } = cursor;
  const radius = pinching ? 9 : target ? 15 : 11;
  ctx.save();
  ctx.lineCap = 'round';
  if (clickFlash > 0) {
    circle(ctx, cursor.clickX ?? x, cursor.clickY ?? y, 12 + (1 - clickFlash) * 24);
    ctx.globalAlpha = clickFlash;
    ctx.strokeStyle = ink;
    ctx.lineWidth = 3.6;
    ctx.stroke();
    ctx.strokeStyle = PALETTES.pinch.node;
    ctx.lineWidth = 1.8;
    ctx.stroke();
  }
  ctx.globalAlpha = target || pinching ? 1 : .7;
  circle(ctx, x, y, radius);
  ctx.strokeStyle = ink;
  ctx.lineWidth = 3.4;
  ctx.stroke();
  ctx.lineWidth = 1.35;
  ctx.strokeStyle = palette.line;
  ctx.stroke();
  // Four short facets leave the dwell track clear even on bright map surfaces.
  ctx.strokeStyle = palette.node;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.arc(x, y, radius, i * Math.PI / 2 - .17, i * Math.PI / 2 + .17);
    ctx.stroke();
  }
  if (target && dwellProgress > 0 && !pinching) {
    const start = -Math.PI / 2, end = start + TAU * dwellProgress, track = radius + 4;
    circle(ctx, x, y, track);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, track, start, end);
    ctx.strokeStyle = '#ffe09e';
    ctx.lineWidth = 2.6;
    ctx.stroke();
    circle(ctx, x + track * Math.cos(end), y + track * Math.sin(end), 1.9);
    ctx.fillStyle = '#fff9de';
    ctx.fill();
  }
  circle(ctx, x, y, clicking ? 2.8 : 1.65);
  ctx.fillStyle = clicking ? PALETTES.pinch.node : palette.node;
  ctx.fill();
  ctx.restore();
}

export function createHandCursor({
  dwellMs = DWELL_MS,
  clickCooldownMs = CLICK_COOLDOWN_MS
} = {}) {
  let hasPosition = false;
  let cx = 0;
  let cy = 0;
  let pinching = false;
  let hoveredEl = null;
  let pinchedEl = null;
  let draggingSlider = null;
  let dwellTarget = null;
  let dwellStart = 0;
  let dwellTriggered = false;
  let lastClickAt = -Infinity;
  let clickX = 0, clickY = 0;
  let clickFlashUntil = -Infinity;
  let lastUpdate = 0;
  let scrolling = false;

  function clickTarget(target, now) {
    lastClickAt = now;
    clickFlashUntil = now + CLICK_FLASH_MS;
    clickX = cx;
    clickY = cy;
    dwellTriggered = true;
    dispatchPointerClick(target, cx, cy);
  }

  function clearElementClasses() {
    if (hoveredEl) {
      hoveredEl.classList.remove('hand-hover');
      hoveredEl = null;
    }
    if (pinchedEl) {
      pinchedEl.classList.remove('hand-pinch');
      pinchedEl = null;
    }
  }

  function syncClasses(target, isPinching) {
    if (hoveredEl !== target) {
      hoveredEl?.classList.remove('hand-hover');
      hoveredEl = target;
      hoveredEl?.classList.add('hand-hover');
    }
    const nextPinched = isPinching && target ? target : null;
    if (pinchedEl !== nextPinched) {
      pinchedEl?.classList.remove('hand-pinch');
      pinchedEl = nextPinched;
      pinchedEl?.classList.add('hand-pinch');
    }
  }

  function reset() {
    hasPosition = false;
    pinching = false;
    draggingSlider = null;
    dwellTarget = null;
    dwellStart = 0;
    dwellTriggered = false;
    clickFlashUntil = -Infinity;
    scrolling = false;
    lastUpdate = 0;
    clearElementClasses();
  }

  function getState(now = performance.now()) {
    const clickFlash = now < clickFlashUntil
      ? Math.max(0, Math.min(1, (clickFlashUntil - now) / CLICK_FLASH_MS))
      : 0;
    return {
      active: hasPosition,
      x: cx,
      y: cy,
      pinching,
      clicking: Boolean(draggingSlider || (pinching && hoveredEl) || clickFlash > 0),
      interacting: Boolean(hoveredEl || draggingSlider || scrolling || clickFlash > 0),
      target: hoveredEl,
      dwellProgress: dwellTarget && !dwellTriggered && !pinching && !isRangeInput(dwellTarget)
        ? Math.max(0, Math.min(1, (now - dwellStart) / dwellMs))
        : 0,
      clickFlash, clickX, clickY
    };
  }

  function update(hands, now = performance.now()) {
    if (!Array.isArray(hands) || hands.length !== 1 || !isValidHand(hands[0])) {
      reset();
      return getState(now);
    }

    const hand = hands[0];
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const rawX = Math.max(0, Math.min(vw - 1, (1 - hand[8].x) * vw));
    const rawY = Math.max(0, Math.min(vh - 1, hand[8].y * vh));

    if (!hasPosition) {
      cx = rawX;
      cy = rawY;
      hasPosition = true;
    } else {
      const dist = Math.hypot(rawX - cx, rawY - cy);
      if (dist >= DEADBAND_PX) {
        const alpha = dist >= 140 ? 1 : Math.min(0.85, Math.max(0.24, dist / 120));
        cx += alpha * (rawX - cx);
        cy += alpha * (rawY - cy);
      }
    }

    const ratio = pinchRatio(hand);
    const wasPinching = pinching;
    if (!pinching && ratio < PINCH_ENGAGE) {
      pinching = true;
    } else if (pinching && ratio > PINCH_RELEASE) {
      pinching = false;
      draggingSlider = null;
    }

    let target = null;
    scrolling = false;
    if (draggingSlider && pinching && isElementInteractive(draggingSlider)) {
      target = draggingSlider;
    } else {
      draggingSlider = null;
      const hit = typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(cx, cy)
        : null;
      const candidate = hit?.closest?.(INTERACTIVE_SELECTOR) ?? null;
      if (isElementInteractive(candidate)) {
        target = candidate;
      }
      if (!pinching && scrollPanelEdge(hit, target, cy, Math.min(50, now - lastUpdate))) {
        scrolling = true;
        target = null;
      }
    }
    lastUpdate = now;
    if (dwellTarget !== target) {
      dwellTarget = target;
      dwellStart = now;
      dwellTriggered = false;
    }
    syncClasses(target, pinching);

    // Handle pinch engage / slider drag
    if (pinching && target) {
      dwellStart = now;
      if (isRangeInput(target)) {
        draggingSlider = target;
        updateRangeSlider(target, cx);
      } else if (!wasPinching && now - lastClickAt >= clickCooldownMs) {
        clickTarget(target, now);
      }
    }

    // Re-evaluate target in case click closed/hid the element
    if (hoveredEl && !isElementInteractive(hoveredEl)) {
      syncClasses(null, pinching);
      target = null;
    }

    // Handle dwell-to-click for clickable buttons/links (not range sliders)
    let dwellProgress = 0;
    if (target && !isRangeInput(target) && !pinching && !dwellTriggered) {
      const elapsed = now - dwellStart;
      dwellProgress = Math.max(0, Math.min(1, elapsed / dwellMs));
      if (elapsed >= dwellMs && now - lastClickAt >= clickCooldownMs) {
        clickTarget(target, now);
        dwellProgress = 0;
        if (hoveredEl && !isElementInteractive(hoveredEl)) {
          syncClasses(null, pinching);
          target = null;
        }
      }
    }

    const clickFlash = now < clickFlashUntil
      ? Math.max(0, Math.min(1, (clickFlashUntil - now) / CLICK_FLASH_MS))
      : 0;
    const clicking = Boolean(draggingSlider || (pinching && target) || clickFlash > 0);
    const interacting = Boolean(target || draggingSlider || scrolling || clickFlash > 0);

    return {
      active: true,
      x: cx,
      y: cy,
      pinching,
      clicking,
      interacting,
      target,
      dwellProgress,
      clickFlash, clickX, clickY
    };
  }

  return { update, reset, getState };
}
