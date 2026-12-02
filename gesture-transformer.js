// Pure-JS Temporal Transformer inference for single-hand gesture & return-stroke classification.
// Loads trained weights from ./gesture-weights.json in both Node ESM and Browser ESM.

async function loadWeights() {
  const url = new URL('./gesture-weights.json', import.meta.url);
  if (url.protocol === 'file:' && typeof process !== 'undefined' && process.versions?.node) {
    const { readFileSync } = await import('node:fs');
    return JSON.parse(readFileSync(url, 'utf8'));
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load gesture weights (${response.status})`);
  }
  return response.json();
}

const MODEL_DATA = await loadWeights();

const SEQ_LEN = MODEL_DATA.seqLen;
const INPUT_DIM = MODEL_DATA.inputDim;
const D_MODEL = MODEL_DATA.dModel;
const NUM_HEADS = MODEL_DATA.heads;
const D_K = D_MODEL / NUM_HEADS;
const FFN_DIM = MODEL_DATA.ffnDim;
const NUM_LAYERS = MODEL_DATA.layers;
const CLASSES = MODEL_DATA.classes;
const EMA_ALPHA = MODEL_DATA.emaAlpha ?? 0.45;
const LN_EPS = 1e-5;
const GELU_SQRT_2_OVER_PI = Math.sqrt(2 / Math.PI);
const GELU_COEFF = 0.044715;
const ATTN_SCALE = 1 / Math.sqrt(D_K);

function flatten2D(mat) {
  const rows = mat.length;
  const cols = mat[0].length;
  const out = new Float64Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    const row = mat[r];
    const base = r * cols;
    for (let c = 0; c < cols; c++) out[base + c] = row[c];
  }
  return out;
}

function toVec(arr) {
  return Float64Array.from(arr);
}

function buildPositionalEncoding(seqLen, dModel) {
  const pe = new Float64Array(seqLen * dModel);
  for (let pos = 0; pos < seqLen; pos++) {
    const row = pos * dModel;
    for (let k = 0; k < dModel; k += 2) {
      const angle = pos / Math.pow(10000, k / dModel);
      pe[row + k] = Math.sin(angle);
      pe[row + k + 1] = Math.cos(angle);
    }
  }
  return pe;
}

const PE = buildPositionalEncoding(SEQ_LEN, D_MODEL);
const NORM_MEAN = toVec(MODEL_DATA.norm.mean);
const NORM_STD = toVec(MODEL_DATA.norm.std);

const W = MODEL_DATA.weights;
const WEIGHTS = {
  W_in: flatten2D(W.W_in),
  b_in: toVec(W.b_in),
  lnf_g: toVec(W.lnf_g),
  lnf_b: toVec(W.lnf_b),
  W_cls: flatten2D(W.W_cls),
  b_cls: toVec(W.b_cls),
  layers: Array.from({ length: NUM_LAYERS }, (_, l) => {
    const p = `l${l}_`;
    return {
      ln1_g: toVec(W[`${p}ln1_g`]),
      ln1_b: toVec(W[`${p}ln1_b`]),
      W_q: flatten2D(W[`${p}W_q`]),
      b_q: toVec(W[`${p}b_q`]),
      W_k: flatten2D(W[`${p}W_k`]),
      b_k: toVec(W[`${p}b_k`]),
      W_v: flatten2D(W[`${p}W_v`]),
      b_v: toVec(W[`${p}b_v`]),
      W_o: flatten2D(W[`${p}W_o`]),
      b_o: toVec(W[`${p}b_o`]),
      ln2_g: toVec(W[`${p}ln2_g`]),
      ln2_b: toVec(W[`${p}ln2_b`]),
      W1: flatten2D(W[`${p}W1`]),
      b1: toVec(W[`${p}b1`]),
      W2: flatten2D(W[`${p}W2`]),
      b2: toVec(W[`${p}b2`]),
    };
  }),
};

function layerNormTokens(x, gamma, beta, out) {
  for (let t = 0; t < SEQ_LEN; t++) {
    const base = t * D_MODEL;
    let sum = 0;
    for (let d = 0; d < D_MODEL; d++) sum += x[base + d];
    const mean = sum / D_MODEL;
    let varSum = 0;
    for (let d = 0; d < D_MODEL; d++) {
      const diff = x[base + d] - mean;
      varSum += diff * diff;
    }
    const invStd = 1 / Math.sqrt(varSum / D_MODEL + LN_EPS);
    for (let d = 0; d < D_MODEL; d++) {
      out[base + d] = gamma[d] * ((x[base + d] - mean) * invStd) + beta[d];
    }
  }
}

function linearTokens(x, inDim, weight, bias, outDim, out) {
  for (let t = 0; t < SEQ_LEN; t++) {
    const xBase = t * inDim;
    const oBase = t * outDim;
    for (let o = 0; o < outDim; o++) {
      let acc = bias[o];
      for (let i = 0; i < inDim; i++) {
        acc += x[xBase + i] * weight[i * outDim + o];
      }
      out[oBase + o] = acc;
    }
  }
}

function geluInPlace(arr, len) {
  for (let i = 0; i < len; i++) {
    const z = arr[i];
    const u = GELU_SQRT_2_OVER_PI * (z + GELU_COEFF * z * z * z);
    arr[i] = 0.5 * z * (1 + Math.tanh(u));
  }
}

function softmaxSlice(arr, offset, len) {
  let maxVal = -Infinity;
  for (let i = 0; i < len; i++) {
    if (arr[offset + i] > maxVal) maxVal = arr[offset + i];
  }
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const e = Math.exp(arr[offset + i] - maxVal);
    arr[offset + i] = e;
    sum += e;
  }
  const inv = 1 / sum;
  for (let i = 0; i < len; i++) arr[offset + i] *= inv;
}

// Reusable scratch buffers for zero-GC real-time inference
const bufNormIn = new Float64Array(SEQ_LEN * INPUT_DIM);
const bufH = new Float64Array(SEQ_LEN * D_MODEL);
const bufU = new Float64Array(SEQ_LEN * D_MODEL);
const bufQ = new Float64Array(SEQ_LEN * D_MODEL);
const bufK = new Float64Array(SEQ_LEN * D_MODEL);
const bufV = new Float64Array(SEQ_LEN * D_MODEL);
const bufCtx = new Float64Array(SEQ_LEN * D_MODEL);
const bufAttnOut = new Float64Array(SEQ_LEN * D_MODEL);
const bufScores = new Float64Array(SEQ_LEN);
const bufFFN1 = new Float64Array(SEQ_LEN * FFN_DIM);
const bufFFN2 = new Float64Array(SEQ_LEN * D_MODEL);
const bufFinal = new Float64Array(SEQ_LEN * D_MODEL);
const bufLogits = new Float64Array(CLASSES.length);

export function forwardWindow(window16x8) {
  if (!Array.isArray(window16x8) || window16x8.length !== SEQ_LEN) {
    throw new Error(`Expected ${SEQ_LEN}x${INPUT_DIM} window`);
  }
  for (let t = 0; t < SEQ_LEN; t++) {
    const frame = window16x8[t];
    const base = t * INPUT_DIM;
    for (let f = 0; f < INPUT_DIM; f++) {
      bufNormIn[base + f] = (frame[f] - NORM_MEAN[f]) / NORM_STD[f];
    }
  }

  linearTokens(bufNormIn, INPUT_DIM, WEIGHTS.W_in, WEIGHTS.b_in, D_MODEL, bufH);
  for (let i = 0; i < SEQ_LEN * D_MODEL; i++) bufH[i] += PE[i];

  for (let l = 0; l < NUM_LAYERS; l++) {
    const layer = WEIGHTS.layers[l];
    layerNormTokens(bufH, layer.ln1_g, layer.ln1_b, bufU);
    linearTokens(bufU, D_MODEL, layer.W_q, layer.b_q, D_MODEL, bufQ);
    linearTokens(bufU, D_MODEL, layer.W_k, layer.b_k, D_MODEL, bufK);
    linearTokens(bufU, D_MODEL, layer.W_v, layer.b_v, D_MODEL, bufV);

    // Multi-head self-attention
    bufCtx.fill(0);
    for (let head = 0; head < NUM_HEADS; head++) {
      const hOff = head * D_K;
      for (let tq = 0; tq < SEQ_LEN; tq++) {
        const qBase = tq * D_MODEL + hOff;
        for (let tk = 0; tk < SEQ_LEN; tk++) {
          const kBase = tk * D_MODEL + hOff;
          let dot = 0;
          for (let d = 0; d < D_K; d++) dot += bufQ[qBase + d] * bufK[kBase + d];
          bufScores[tk] = dot * ATTN_SCALE;
        }
        softmaxSlice(bufScores, 0, SEQ_LEN);
        const outBase = tq * D_MODEL + hOff;
        for (let tk = 0; tk < SEQ_LEN; tk++) {
          const w = bufScores[tk];
          const vBase = tk * D_MODEL + hOff;
          for (let d = 0; d < D_K; d++) bufCtx[outBase + d] += w * bufV[vBase + d];
        }
      }
    }

    linearTokens(bufCtx, D_MODEL, layer.W_o, layer.b_o, D_MODEL, bufAttnOut);
    for (let i = 0; i < SEQ_LEN * D_MODEL; i++) bufH[i] += bufAttnOut[i];

    // Feed-forward block
    layerNormTokens(bufH, layer.ln2_g, layer.ln2_b, bufU);
    linearTokens(bufU, D_MODEL, layer.W1, layer.b1, FFN_DIM, bufFFN1);
    geluInPlace(bufFFN1, SEQ_LEN * FFN_DIM);
    linearTokens(bufFFN1, FFN_DIM, layer.W2, layer.b2, D_MODEL, bufFFN2);
    for (let i = 0; i < SEQ_LEN * D_MODEL; i++) bufH[i] += bufFFN2[i];
  }

  layerNormTokens(bufH, WEIGHTS.lnf_g, WEIGHTS.lnf_b, bufFinal);

  // Last-token pooling (t = SEQ_LEN - 1)
  const lastBase = (SEQ_LEN - 1) * D_MODEL;
  for (let c = 0; c < CLASSES.length; c++) {
    let acc = WEIGHTS.b_cls[c];
    for (let d = 0; d < D_MODEL; d++) {
      acc += bufFinal[lastBase + d] * WEIGHTS.W_cls[d * CLASSES.length + c];
    }
    bufLogits[c] = acc;
  }
  softmaxSlice(bufLogits, 0, CLASSES.length);

  let bestIdx = 0;
  let bestProb = bufLogits[0];
  const probsByClass = {};
  for (let c = 0; c < CLASSES.length; c++) {
    const p = bufLogits[c];
    probsByClass[CLASSES[c]] = p;
    if (p > bestProb) {
      bestProb = p;
      bestIdx = c;
    }
  }
  return {
    label: CLASSES[bestIdx],
    confidence: bestProb,
    probs: probsByClass,
  };
}

export function createGestureTransformer() {
  let history = [];
  let prevPalm = null;
  let prevSpeed = 0;
  let lastProbs = null;
  let lastClass = 'idle';

  function reset() {
    history = [];
    prevPalm = null;
    prevSpeed = 0;
    lastProbs = null;
    lastClass = 'idle';
  }

  function pushFrame({ x, y, openness, wristAngle }) {
    let dx = 0;
    let dy = 0;
    if (prevPalm) {
      dx = x - prevPalm.x;
      dy = y - prevPalm.y;
    }
    prevPalm = { x, y };
    const speed = Math.hypot(dx, dy);
    const dirCos = speed > 1e-6 ? dx / speed : 0;
    const dirSin = speed > 1e-6 ? dy / speed : 0;
    const accel = speed - prevSpeed;
    prevSpeed = speed;

    history.push([dx, dy, speed, dirCos, dirSin, accel, openness, wristAngle]);
    if (history.length > SEQ_LEN) history.shift();

    const padded = history.length === SEQ_LEN
      ? history
      : [
          ...Array.from({ length: SEQ_LEN - history.length }, () => [0, 0, 0, 0, 0, 0, openness, wristAngle]),
          ...history,
        ];

    const result = forwardWindow(padded);
    lastProbs = result.probs;
    lastClass = result.label;
    return result;
  }

  function getModelInfo() {
    return {
      architecture: MODEL_DATA.architecture,
      layers: NUM_LAYERS,
      heads: NUM_HEADS,
      dModel: D_MODEL,
      seqLen: SEQ_LEN,
      classes: [...CLASSES],
      emaAlpha: EMA_ALPHA,
      loaded: Boolean(MODEL_DATA?.weights),
      lastProbs: lastProbs ? { ...lastProbs } : null,
      lastClass,
    };
  }

  return {
    reset,
    pushFrame,
    predictWindow: forwardWindow,
    getModelInfo,
  };
}
