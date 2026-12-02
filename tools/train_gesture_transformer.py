#!/usr/bin/env python3
"""
Train a compact Temporal Transformer for 1-hand gesture & return-stroke classification.

Architecture:
  - Input window: T=16 frames, F=8 kinematic features per frame:
      [dx, dy, speed, dirCos, dirSin, accel, openness, wristAngle]
  - Feature standardization: (x - mean) / std
  - Linear projection: 8 -> d_model=24
  - Sinusoidal positional encoding (16 x 24)
  - 2 Pre-LN Transformer Encoder layers:
      * 4-head self-attention (d_k = 6) + residual
      * GELU FFN (24 -> 48 -> 24) + residual
  - Final LayerNorm + last-token pooling (t = 15)
  - Linear classifier: 24 -> 6 classes:
      ['idle', 'pump_up', 'pump_down', 'sweep_left', 'sweep_right', 'return_stroke']

Trained purely with NumPy (forward + analytical backward + AdamW) and exported
to gesture-weights.json (< 80 KB).
"""

from __future__ import annotations

import json
import math
import os
import time
from pathlib import Path
import numpy as np

CLASSES = ["idle", "pump_up", "pump_down", "sweep_left", "sweep_right", "return_stroke"]
CLASS_TO_IDX = {c: i for i, c in enumerate(CLASSES)}

SEQ_LEN = 16
INPUT_DIM = 8
D_MODEL = 24
NUM_HEADS = 4
D_K = D_MODEL // NUM_HEADS  # 6
FFN_DIM = 48
NUM_LAYERS = 2
NUM_CLASSES = len(CLASSES)

EMA_ALPHA = 0.45
STILL_SPEED_THRESH = 0.0018
LN_EPS = 1e-5
GELU_SQRT_2_OVER_PI = math.sqrt(2.0 / math.pi)
GELU_COEFF = 0.044715


def build_positional_encoding(seq_len: int = SEQ_LEN, d_model: int = D_MODEL) -> np.ndarray:
    pe = np.zeros((seq_len, d_model), dtype=np.float64)
    pos = np.arange(seq_len, dtype=np.float64)[:, None]
    div = np.exp(np.arange(0, d_model, 2, dtype=np.float64) * (-math.log(10000.0) / d_model))
    pe[:, 0::2] = np.sin(pos * div)
    pe[:, 1::2] = np.cos(pos * div)
    return pe


def _profile_weights(n: int, mode: str, rng: np.random.Generator) -> np.ndarray:
    if n <= 1:
        return np.ones(n, dtype=np.float64)
    t = np.linspace(0.0, 1.0, n, dtype=np.float64)
    if mode == "const":
        w = np.ones(n, dtype=np.float64)
    elif mode == "sine":
        # Smooth bell-shaped human stroke velocity, never strictly zero at endpoints
        w = 0.25 + np.sin(np.pi * t) ** 0.85
    elif mode == "trap":
        ramp = max(2, n // 4)
        w = np.ones(n, dtype=np.float64)
        w[:ramp] = np.linspace(0.35, 1.0, ramp)
        w[-ramp:] = np.linspace(1.0, 0.35, ramp)
    else:  # skewed fast-start or soft-end
        w = 0.3 + (1.0 - t * 0.5) * np.sin(np.pi * t) ** 0.7
    w = w * (1.0 + rng.normal(0.0, 0.04, size=n))
    w = np.clip(w, 0.15, None)
    return w / np.mean(w)


def _stroke_deltas(
    rng: np.random.Generator,
    axis: str,
    direction: int,
    n_frames: int,
    step_mag: float,
    mode: str,
    cross_drift: float,
    jitter_std: float,
) -> tuple[np.ndarray, np.ndarray]:
    prof = _profile_weights(n_frames, mode, rng)
    primary = direction * step_mag * prof
    ortho = cross_drift * step_mag * prof + rng.normal(0.0, jitter_std, size=n_frames)
    primary = primary + rng.normal(0.0, jitter_std, size=n_frames)
    if axis == "y":
        return ortho, primary
    return primary, ortho


def _direction_label(axis: str, direction: int) -> str:
    # Image coordinates: y down (+1 is down, -1 is up), mirrored x (+1 is visitor's left)
    if axis == "y":
        return "pump_up" if direction < 0 else "pump_down"
    return "sweep_left" if direction > 0 else "sweep_right"


def generate_episode(rng: np.random.Generator, style: str) -> tuple[np.ndarray, np.ndarray]:
    """
    Generate a full multi-frame hand trajectory (raw positions, openness, wristAngle)
    and per-frame ground-truth labels, then apply EMA smoothing matching gesture.js.
    """
    frames_x = [0.5 + rng.uniform(-0.15, 0.15)]
    frames_y = [0.5 + rng.uniform(-0.15, 0.15)]
    frames_open = [rng.uniform(0.85, 1.0)]
    base_angle = rng.uniform(-0.22, 0.22)
    frames_angle = [base_angle]
    labels = ["idle"]

    def append_segment(dx_arr: np.ndarray, dy_arr: np.ndarray, lbl: str, open_val: float, angle_bias: float):
        for dx, dy in zip(dx_arr, dy_arr):
            frames_x.append(frames_x[-1] + float(dx))
            frames_y.append(frames_y[-1] + float(dy))
            frames_open.append(float(np.clip(open_val + rng.normal(0.0, 0.03), 0.0, 1.0)))
            frames_angle.append(float(base_angle + angle_bias + rng.normal(0.0, 0.03)))
            labels.append(lbl)

    def append_idle(n_frames: int, open_val: float = 0.95, jitter: float = 0.0005):
        if n_frames <= 0:
            return
        dx_arr = rng.normal(0.0, jitter, size=n_frames)
        dy_arr = rng.normal(0.0, jitter, size=n_frames)
        append_segment(dx_arr, dy_arr, "idle", open_val, 0.0)

    axes = [("y", -1), ("y", 1), ("x", 1), ("x", -1)]

    if style == "idle_only":
        n = int(rng.integers(24, 48))
        open_val = rng.choice([0.0, 0.15, 0.9, 1.0], p=[0.2, 0.1, 0.35, 0.35])
        append_idle(n, open_val=float(open_val), jitter=float(rng.uniform(0.0002, 0.0009)))

    elif style == "continuous_pump":
        axis, direction = axes[int(rng.integers(0, 4))]
        lead_idle = int(rng.integers(5, 16))
        append_idle(lead_idle, open_val=rng.uniform(0.90, 1.0))
        cycles = int(rng.integers(2, 4))
        base_step = rng.uniform(0.008, 0.024)
        base_len = int(rng.integers(6, 13))
        mode = str(rng.choice(["const", "sine", "trap", "skew"], p=[0.25, 0.35, 0.25, 0.15]))
        jitter = rng.uniform(0.0002, 0.0009)
        ret_angle_sign = float(rng.choice([-1.0, 1.0]))
        for c in range(cycles):
            step_a = base_step * rng.uniform(0.90, 1.15)
            len_a = int(np.clip(base_len + rng.integers(-1, 2), 6, 13))
            drift_a = rng.uniform(-0.15, 0.15)
            dx_a, dy_a = _stroke_deltas(rng, axis, direction, len_a, step_a, mode, drift_a, jitter)
            append_segment(dx_a, dy_a, _direction_label(axis, direction), rng.uniform(0.92, 1.0), rng.uniform(-0.04, 0.04))

            # Optional 0-2 frame apex turnaround
            apex = int(rng.choice([0, 1, 2], p=[0.6, 0.25, 0.15]))
            append_idle(apex, open_val=rng.uniform(0.88, 0.98), jitter=0.0004)

            # Return stroke: softer/repositioning return (or Cycle-1 constant-speed return)
            keep_pose = rng.random() < 0.45
            if c == 0 and mode == "const" and rng.random() < 0.5:
                step_r = step_a
                len_r = len_a
            else:
                ret_ratio = rng.uniform(0.50, 0.80)
                step_r = step_a * ret_ratio
                len_r = int(np.clip(round((step_a * len_a) / max(step_r, 0.003)), 7, 14))
            ret_open = rng.uniform(0.92, 1.0) if keep_pose else rng.uniform(0.76, 0.92)
            ret_angle = rng.uniform(-0.04, 0.04) if keep_pose else ret_angle_sign * rng.uniform(0.08, 0.22)
            ret_mode = "const" if mode == "const" and c == 0 else str(rng.choice(["sine", "trap", "const"]))
            dx_r, dy_r = _stroke_deltas(rng, axis, -direction, len_r, step_r, ret_mode, -drift_a * 0.6, jitter)
            append_segment(dx_r, dy_r, "return_stroke", ret_open, ret_angle)

            # Optional 0-2 frame bottom turnaround before next active stroke
            bottom = int(rng.choice([0, 1, 2], p=[0.6, 0.25, 0.15]))
            append_idle(bottom, open_val=rng.uniform(0.90, 0.98), jitter=0.0004)

    elif style == "direction_switch_after_pause":
        axis1, dir1 = axes[int(rng.integers(0, 4))]
        # Either flip same axis or switch axis
        if rng.random() < 0.65:
            axis2, dir2 = axis1, -dir1
        else:
            other_axes = [a for a in axes if a[0] != axis1]
            axis2, dir2 = other_axes[int(rng.integers(0, len(other_axes)))]

        append_idle(int(rng.integers(8, 16)))
        mode = str(rng.choice(["const", "sine", "trap"]))
        len1 = int(rng.integers(7, 13))
        step1 = rng.uniform(0.008, 0.022)
        dx1, dy1 = _stroke_deltas(rng, axis1, dir1, len1, step1, mode, rng.uniform(-0.12, 0.12), 0.0005)
        append_segment(dx1, dy1, _direction_label(axis1, dir1), rng.uniform(0.92, 1.0), 0.0)

        if rng.random() < 0.45:
            # Return before pausing (softer repositioning)
            keep_pose = rng.random() < 0.45
            step_r = step1 * rng.uniform(0.55, 0.80)
            len_r = int(np.clip(round((step1 * len1) / step_r), 7, 13))
            dx_r, dy_r = _stroke_deltas(rng, axis1, -dir1, len_r, step_r, mode, 0.0, 0.0005)
            append_segment(dx_r, dy_r, "return_stroke", rng.uniform(0.92, 1.0) if keep_pose else rng.uniform(0.76, 0.90), 0.0 if keep_pose else rng.uniform(0.08, 0.20))

        # Deliberate rest pause (>= 12 frames so 16-frame window sees clean reset)
        pause = int(rng.integers(12, 22))
        append_idle(pause, open_val=rng.uniform(0.90, 1.0), jitter=0.0004)

        # Second active stroke (with optional return)
        len2 = int(rng.integers(7, 13))
        step2 = rng.uniform(0.008, 0.022)
        dx2, dy2 = _stroke_deltas(rng, axis2, dir2, len2, step2, mode, rng.uniform(-0.12, 0.12), 0.0005)
        append_segment(dx2, dy2, _direction_label(axis2, dir2), rng.uniform(0.92, 1.0), 0.0)

        keep_pose2 = rng.random() < 0.45
        step_r2 = step2 * rng.uniform(0.55, 0.80)
        len_r2 = int(np.clip(round((step2 * len2) / step_r2), 7, 13))
        dx_r2, dy_r2 = _stroke_deltas(rng, axis2, -dir2, len_r2, step_r2, mode, 0.0, 0.0005)
        append_segment(dx_r2, dy_r2, "return_stroke", rng.uniform(0.92, 1.0) if keep_pose2 else rng.uniform(0.76, 0.90), 0.0 if keep_pose2 else rng.uniform(0.08, 0.20))

    elif style == "cross_axis_immediate":
        axis1, dir1 = axes[int(rng.integers(0, 4))]
        other = [a for a in axes if a[0] != axis1]
        axis2, dir2 = other[int(rng.integers(0, len(other)))]
        append_idle(int(rng.integers(5, 12)))
        mode = str(rng.choice(["const", "sine", "trap"]))
        len1 = int(rng.integers(7, 14))
        step1 = rng.uniform(0.008, 0.018)
        dx1, dy1 = _stroke_deltas(rng, axis1, dir1, len1, step1, mode, 0.0, 0.0005)
        append_segment(dx1, dy1, _direction_label(axis1, dir1), 0.95, 0.0)
        append_idle(int(rng.integers(0, 4)))
        len2 = int(rng.integers(7, 14))
        step2 = rng.uniform(0.008, 0.018)
        dx2, dy2 = _stroke_deltas(rng, axis2, dir2, len2, step2, mode, 0.0, 0.0005)
        append_segment(dx2, dy2, _direction_label(axis2, dir2), 0.95, 0.0)

    else:  # single_stroke_from_rest
        axis, direction = axes[int(rng.integers(0, 4))]
        append_idle(int(rng.integers(8, 18)))
        mode = str(rng.choice(["const", "sine", "trap", "skew"]))
        length = int(rng.integers(6, 18))
        step = rng.uniform(0.005, 0.024)
        dx, dy = _stroke_deltas(rng, axis, direction, length, step, mode, rng.uniform(-0.15, 0.15), 0.0005)
        append_segment(dx, dy, _direction_label(axis, direction), rng.uniform(0.86, 1.0), rng.uniform(-0.1, 0.1))
        append_idle(int(rng.integers(4, 12)))

    # Apply the exact same EMA smoothing as gesture.js, then extract 8 kinematic features per frame
    n = len(frames_x)
    sx = np.empty(n, dtype=np.float64)
    sy = np.empty(n, dtype=np.float64)
    sx[0] = frames_x[0]
    sy[0] = frames_y[0]
    for i in range(1, n):
        sx[i] = sx[i - 1] + EMA_ALPHA * (frames_x[i] - sx[i - 1])
        sy[i] = sy[i - 1] + EMA_ALPHA * (frames_y[i] - sy[i - 1])

    feats = np.zeros((n, INPUT_DIM), dtype=np.float64)
    y_idx = np.zeros(n, dtype=np.int64)
    prev_speed = 0.0
    for i in range(n):
        if i == 0:
            dx = 0.0
            dy = 0.0
        else:
            dx = sx[i] - sx[i - 1]
            dy = sy[i] - sy[i - 1]
        speed = math.hypot(dx, dy)
        dir_cos = dx / speed if speed > 1e-6 else 0.0
        dir_sin = dy / speed if speed > 1e-6 else 0.0
        accel = speed - prev_speed
        prev_speed = speed
        feats[i] = [dx, dy, speed, dir_cos, dir_sin, accel, frames_open[i], frames_angle[i]]
        # If EMA-smoothed speed is tiny at a turnaround, treat as idle only if original label was idle
        # or speed < 0.0012 (avoid corrupting active start frame 1 if slightly below threshold)
        lbl = labels[i]
        if i > 0 and speed < 0.0012 and lbl != "idle":
            lbl = "idle"
        y_idx[i] = CLASS_TO_IDX[lbl]

    return feats, y_idx


def extract_windows(feats: np.ndarray, labels: np.ndarray, rng: np.random.Generator, max_per_ep: int = 40) -> tuple[np.ndarray, np.ndarray]:
    n = len(feats)
    windows = []
    targets = []
    # Pad start with initial idle-like frame (0 velocity, initial openness/angle)
    pad = np.zeros((SEQ_LEN - 1, INPUT_DIM), dtype=np.float64)
    pad[:, 6] = feats[0, 6]
    pad[:, 7] = feats[0, 7]
    padded = np.vstack([pad, feats])

    indices = np.arange(1, n)
    if len(indices) > max_per_ep:
        indices = rng.choice(indices, size=max_per_ep, replace=False)
    for t in indices:
        win = padded[t : t + SEQ_LEN]  # ends at index t in original feats (shifted by SEQ_LEN - 1)
        windows.append(win)
        targets.append(labels[t])
    return np.array(windows, dtype=np.float64), np.array(targets, dtype=np.int64)


def build_dataset(seed: int, n_episodes: int) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    styles = [
        "continuous_pump",
        "direction_switch_after_pause",
        "cross_axis_immediate",
        "single_stroke_from_rest",
        "idle_only",
    ]
    probs = [0.46, 0.24, 0.12, 0.12, 0.06]
    all_x, all_y = [], []
    for _ in range(n_episodes):
        style = str(rng.choice(styles, p=probs))
        feats, labels = generate_episode(rng, style)
        wx, wy = extract_windows(feats, labels, rng, max_per_ep=32)
        if len(wx) > 0:
            all_x.append(wx)
            all_y.append(wy)
    X = np.concatenate(all_x, axis=0)
    Y = np.concatenate(all_y, axis=0)
    perm = rng.permutation(len(X))
    return X[perm], Y[perm]


def gelu(z: np.ndarray) -> tuple[np.ndarray, dict]:
    z3 = z * z * z
    u = GELU_SQRT_2_OVER_PI * (z + GELU_COEFF * z3)
    th = np.tanh(u)
    out = 0.5 * z * (1.0 + th)
    return out, {"z": z, "th": th}


def gelu_backward(dout: np.ndarray, cache: dict) -> np.ndarray:
    z = cache["z"]
    th = cache["th"]
    du_dz = GELU_SQRT_2_OVER_PI * (1.0 + 3.0 * GELU_COEFF * z * z)
    dgelu = 0.5 * (1.0 + th) + 0.5 * z * (1.0 - th * th) * du_dz
    return dout * dgelu


def layernorm_forward(x: np.ndarray, gamma: np.ndarray, beta: np.ndarray) -> tuple[np.ndarray, dict]:
    mu = np.mean(x, axis=-1, keepdims=True)
    xc = x - mu
    var = np.mean(xc * xc, axis=-1, keepdims=True)
    inv_std = 1.0 / np.sqrt(var + LN_EPS)
    x_hat = xc * inv_std
    out = gamma * x_hat + beta
    return out, {"x_hat": x_hat, "inv_std": inv_std, "gamma": gamma}


def layernorm_backward(dout: np.ndarray, cache: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    x_hat = cache["x_hat"]
    inv_std = cache["inv_std"]
    gamma = cache["gamma"]
    axes = tuple(range(dout.ndim - 1))
    dgamma = np.sum(dout * x_hat, axis=axes)
    dbeta = np.sum(dout, axis=axes)
    dx_hat = dout * gamma
    d_dim = dout.shape[-1]
    mean_dxh = np.mean(dx_hat, axis=-1, keepdims=True)
    mean_dxh_xh = np.mean(dx_hat * x_hat, axis=-1, keepdims=True)
    dx = inv_std * (dx_hat - mean_dxh - x_hat * mean_dxh_xh)
    return dx, dgamma, dbeta


def softmax(logits: np.ndarray, axis: int = -1) -> np.ndarray:
    m = np.max(logits, axis=axis, keepdims=True)
    e = np.exp(logits - m)
    return e / np.sum(e, axis=axis, keepdims=True)


def init_params(seed: int = 42) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(seed)
    p: dict[str, np.ndarray] = {}
    p["W_in"] = rng.normal(0.0, math.sqrt(2.0 / (INPUT_DIM + D_MODEL)), size=(INPUT_DIM, D_MODEL))
    p["b_in"] = np.zeros(D_MODEL, dtype=np.float64)

    for l in range(NUM_LAYERS):
        pref = f"l{l}_"
        p[pref + "ln1_g"] = np.ones(D_MODEL, dtype=np.float64)
        p[pref + "ln1_b"] = np.zeros(D_MODEL, dtype=np.float64)
        s_attn = math.sqrt(1.0 / D_MODEL)
        for name in ("W_q", "W_k", "W_v", "W_o"):
            p[pref + name] = rng.normal(0.0, s_attn, size=(D_MODEL, D_MODEL))
            p[pref + "b_" + name[2:]] = np.zeros(D_MODEL, dtype=np.float64)
        p[pref + "ln2_g"] = np.ones(D_MODEL, dtype=np.float64)
        p[pref + "ln2_b"] = np.zeros(D_MODEL, dtype=np.float64)
        p[pref + "W1"] = rng.normal(0.0, math.sqrt(2.0 / (D_MODEL + FFN_DIM)), size=(D_MODEL, FFN_DIM))
        p[pref + "b1"] = np.zeros(FFN_DIM, dtype=np.float64)
        p[pref + "W2"] = rng.normal(0.0, math.sqrt(2.0 / (FFN_DIM + D_MODEL)), size=(FFN_DIM, D_MODEL))
        p[pref + "b2"] = np.zeros(D_MODEL, dtype=np.float64)

    p["lnf_g"] = np.ones(D_MODEL, dtype=np.float64)
    p["lnf_b"] = np.zeros(D_MODEL, dtype=np.float64)
    p["W_cls"] = rng.normal(0.0, math.sqrt(1.0 / D_MODEL), size=(D_MODEL, NUM_CLASSES))
    p["b_cls"] = np.zeros(NUM_CLASSES, dtype=np.float64)
    return p


def forward(x_norm: np.ndarray, params: dict[str, np.ndarray], pe: np.ndarray) -> tuple[np.ndarray, dict]:
    B, T, _ = x_norm.shape
    h0 = x_norm @ params["W_in"] + params["b_in"]
    h = h0 + pe[None, :, :]
    cache = {"x_norm": x_norm, "layers": []}
    scale = 1.0 / math.sqrt(D_K)

    for l in range(NUM_LAYERS):
        pref = f"l{l}_"
        u, ln1_cache = layernorm_forward(h, params[pref + "ln1_g"], params[pref + "ln1_b"])

        Q = (u @ params[pref + "W_q"] + params[pref + "b_q"]).reshape(B, T, NUM_HEADS, D_K).transpose(0, 2, 1, 3)
        K = (u @ params[pref + "W_k"] + params[pref + "b_k"]).reshape(B, T, NUM_HEADS, D_K).transpose(0, 2, 1, 3)
        V = (u @ params[pref + "W_v"] + params[pref + "b_v"]).reshape(B, T, NUM_HEADS, D_K).transpose(0, 2, 1, 3)

        scores = (Q @ K.transpose(0, 1, 3, 2)) * scale
        attn = softmax(scores, axis=-1)
        ctx = (attn @ V).transpose(0, 2, 1, 3).reshape(B, T, D_MODEL)
        attn_out = ctx @ params[pref + "W_o"] + params[pref + "b_o"]
        h1 = h + attn_out

        v, ln2_cache = layernorm_forward(h1, params[pref + "ln2_g"], params[pref + "ln2_b"])
        z1 = v @ params[pref + "W1"] + params[pref + "b1"]
        a1, gelu_cache = gelu(z1)
        ffn_out = a1 @ params[pref + "W2"] + params[pref + "b2"]
        h = h1 + ffn_out

        cache["layers"].append({
            "u": u, "ln1": ln1_cache,
            "Q": Q, "K": K, "V": V, "attn": attn, "ctx": ctx,
            "v": v, "ln2": ln2_cache, "a1": a1, "gelu": gelu_cache,
        })

    h_final, lnf_cache = layernorm_forward(h, params["lnf_g"], params["lnf_b"])
    pooled = h_final[:, -1, :]
    logits = pooled @ params["W_cls"] + params["b_cls"]
    cache["lnf"] = lnf_cache
    cache["pooled"] = pooled
    cache["shape"] = (B, T)
    return logits, cache


def backward(dlogits: np.ndarray, params: dict[str, np.ndarray], cache: dict) -> dict[str, np.ndarray]:
    B, T = cache["shape"]
    grads: dict[str, np.ndarray] = {}

    pooled = cache["pooled"]
    grads["W_cls"] = pooled.T @ dlogits
    grads["b_cls"] = np.sum(dlogits, axis=0)
    dpooled = dlogits @ params["W_cls"].T

    dh_final = np.zeros((B, T, D_MODEL), dtype=np.float64)
    dh_final[:, -1, :] = dpooled
    dh, grads["lnf_g"], grads["lnf_b"] = layernorm_backward(dh_final, cache["lnf"])

    scale = 1.0 / math.sqrt(D_K)
    for l in range(NUM_LAYERS - 1, -1, -1):
        pref = f"l{l}_"
        lc = cache["layers"][l]

        # Residual 2: h = h1 + ffn_out
        dffn_out = dh
        a1 = lc["a1"]
        grads[pref + "W2"] = a1.reshape(-1, FFN_DIM).T @ dffn_out.reshape(-1, D_MODEL)
        grads[pref + "b2"] = np.sum(dffn_out, axis=(0, 1))
        da1 = dffn_out @ params[pref + "W2"].T
        dz1 = gelu_backward(da1, lc["gelu"])
        v = lc["v"]
        grads[pref + "W1"] = v.reshape(-1, D_MODEL).T @ dz1.reshape(-1, FFN_DIM)
        grads[pref + "b1"] = np.sum(dz1, axis=(0, 1))
        dv = dz1 @ params[pref + "W1"].T
        dh1_from_ln2, grads[pref + "ln2_g"], grads[pref + "ln2_b"] = layernorm_backward(dv, lc["ln2"])
        dh1 = dh + dh1_from_ln2

        # Residual 1: h1 = h + attn_out
        dattn_out = dh1
        ctx = lc["ctx"]
        grads[pref + "W_o"] = ctx.reshape(-1, D_MODEL).T @ dattn_out.reshape(-1, D_MODEL)
        grads[pref + "b_o"] = np.sum(dattn_out, axis=(0, 1))
        dctx = (dattn_out @ params[pref + "W_o"].T).reshape(B, T, NUM_HEADS, D_K).transpose(0, 2, 1, 3)

        attn = lc["attn"]
        Q, K, V = lc["Q"], lc["K"], lc["V"]
        dattn = dctx @ V.transpose(0, 1, 3, 2)
        dV = attn.transpose(0, 1, 3, 2) @ dctx
        # Softmax backward: attn * (dattn - sum(attn * dattn))
        dot = np.sum(attn * dattn, axis=-1, keepdims=True)
        dscores = attn * (dattn - dot) * scale
        dQ = dscores @ K
        dK = dscores.transpose(0, 1, 3, 2) @ Q

        dQ_flat = dQ.transpose(0, 2, 1, 3).reshape(-1, D_MODEL)
        dK_flat = dK.transpose(0, 2, 1, 3).reshape(-1, D_MODEL)
        dV_flat = dV.transpose(0, 2, 1, 3).reshape(-1, D_MODEL)
        u_flat = lc["u"].reshape(-1, D_MODEL)

        grads[pref + "W_q"] = u_flat.T @ dQ_flat
        grads[pref + "b_q"] = np.sum(dQ_flat, axis=0)
        grads[pref + "W_k"] = u_flat.T @ dK_flat
        grads[pref + "b_k"] = np.sum(dK_flat, axis=0)
        grads[pref + "W_v"] = u_flat.T @ dV_flat
        grads[pref + "b_v"] = np.sum(dV_flat, axis=0)

        du = (dQ_flat @ params[pref + "W_q"].T + dK_flat @ params[pref + "W_k"].T + dV_flat @ params[pref + "W_v"].T).reshape(B, T, D_MODEL)
        dh_from_ln1, grads[pref + "ln1_g"], grads[pref + "ln1_b"] = layernorm_backward(du, lc["ln1"])
        dh = dh1 + dh_from_ln1

    x_norm = cache["x_norm"]
    grads["W_in"] = x_norm.reshape(-1, INPUT_DIM).T @ dh.reshape(-1, D_MODEL)
    grads["b_in"] = np.sum(dh, axis=(0, 1))
    return grads


def cross_entropy_loss_and_grad(logits: np.ndarray, targets: np.ndarray, class_weights: np.ndarray | None = None) -> tuple[float, np.ndarray]:
    probs = softmax(logits, axis=-1)
    B = len(targets)
    w = class_weights[targets] if class_weights is not None else np.ones(B, dtype=np.float64)
    w_sum = np.sum(w)
    p_true = np.clip(probs[np.arange(B), targets], 1e-12, 1.0)
    loss = float(-np.sum(w * np.log(p_true)) / w_sum)
    dlogits = probs.copy()
    dlogits[np.arange(B), targets] -= 1.0
    dlogits *= (w[:, None] / w_sum)
    return loss, dlogits


def check_gradients():
    rng = np.random.default_rng(123)
    params = init_params(123)
    pe = build_positional_encoding()
    x = rng.normal(0.0, 1.0, size=(3, SEQ_LEN, INPUT_DIM))
    y = np.array([1, 5, 0], dtype=np.int64)
    logits, cache = forward(x, params, pe)
    _, dlogits = cross_entropy_loss_and_grad(logits, y)
    grads = backward(dlogits, params, cache)
    eps = 1e-5
    max_err = 0.0
    for key in ["W_cls", "lnf_g", "l1_W2", "l1_W_q", "l0_W_k", "l0_ln1_g", "W_in"]:
        arr = params[key]
        g_ana = grads[key]
        idx = tuple(0 for _ in arr.shape)
        orig = arr[idx]
        arr[idx] = orig + eps
        lp, _ = cross_entropy_loss_and_grad(forward(x, params, pe)[0], y)
        arr[idx] = orig - eps
        lm, _ = cross_entropy_loss_and_grad(forward(x, params, pe)[0], y)
        arr[idx] = orig
        g_num = (lp - lm) / (2.0 * eps)
        err = abs(g_ana[idx] - g_num) / max(1e-8, abs(g_ana[idx]) + abs(g_num))
        max_err = max(max_err, err)
    print(f"[grad-check] max relative error: {max_err:.2e}")
    assert max_err < 1e-6, f"Gradient check failed: {max_err}"


def evaluate(X_norm: np.ndarray, Y: np.ndarray, params: dict[str, np.ndarray], pe: np.ndarray, batch_size: int = 256) -> tuple[float, float, dict[str, float]]:
    logits_all = []
    for i in range(0, len(X_norm), batch_size):
        logits, _ = forward(X_norm[i : i + batch_size], params, pe)
        logits_all.append(logits)
    logits = np.concatenate(logits_all, axis=0)
    loss, _ = cross_entropy_loss_and_grad(logits, Y)
    preds = np.argmax(logits, axis=-1)
    acc = float(np.mean(preds == Y))
    per_class = {}
    for idx, name in enumerate(CLASSES):
        mask = Y == idx
        per_class[name] = float(np.mean(preds[mask] == Y[mask])) if np.any(mask) else 1.0
    return loss, acc, per_class


def round_array(arr: np.ndarray, decimals: int = 4):
    return np.round(arr, decimals).tolist()


def export_weights(
    params: dict[str, np.ndarray],
    mean: np.ndarray,
    std: np.ndarray,
    out_path: Path,
    train_acc: float,
    val_acc: float,
    val_per_class: dict[str, float],
):
    payload = {
        "architecture": "TemporalTransformer",
        "seqLen": SEQ_LEN,
        "inputDim": INPUT_DIM,
        "dModel": D_MODEL,
        "heads": NUM_HEADS,
        "ffnDim": FFN_DIM,
        "layers": NUM_LAYERS,
        "emaAlpha": EMA_ALPHA,
        "classes": CLASSES,
        "norm": {
            "mean": round_array(mean, 6),
            "std": round_array(std, 6),
        },
        "weights": {k: round_array(v, 4) for k, v in params.items()},
        "metrics": {
            "trainAcc": round(train_acc, 4),
            "valAcc": round(val_acc, 4),
            "valPerClass": {k: round(v, 4) for k, v in val_per_class.items()},
        },
    }
    text = json.dumps(payload, separators=(",", ":"))
    out_path.write_text(text, encoding="utf-8")
    return len(text.encode("utf-8"))


def main():
    t0 = time.time()
    check_gradients()

    print("Generating synthetic kinematic sequences...")
    X_train, Y_train = build_dataset(seed=202601, n_episodes=340)
    X_val, Y_val = build_dataset(seed=202699, n_episodes=90)
    print(f"Dataset shapes -> train: {X_train.shape}, val: {X_val.shape}")

    counts = np.bincount(Y_train, minlength=NUM_CLASSES)
    print("Train class counts:", {CLASSES[i]: int(counts[i]) for i in range(NUM_CLASSES)})

    mean = np.mean(X_train, axis=(0, 1))
    std = np.maximum(np.std(X_train, axis=(0, 1)), 1e-4)
    X_train_n = (X_train - mean) / std
    X_val_n = (X_val - mean) / std

    # Mild inverse-sqrt class balancing so return_stroke and active classes get equal priority
    freq = np.maximum(counts, 1) / np.sum(counts)
    class_weights = 1.0 / np.sqrt(freq)
    class_weights = class_weights / np.mean(class_weights)

    pe = build_positional_encoding()
    params = init_params(seed=42)
    m = {k: np.zeros_like(v) for k, v in params.items()}
    v = {k: np.zeros_like(v) for k, v in params.items()}

    epochs = 35
    batch_size = 128
    base_lr = 5e-3
    weight_decay = 1e-4
    beta1, beta2, eps = 0.9, 0.999, 1e-8
    rng = np.random.default_rng(7)
    step = 0
    best_val_acc = -1.0
    best_params = None

    for epoch in range(1, epochs + 1):
        # Cosine LR decay
        lr = base_lr * 0.5 * (1.0 + math.cos(math.pi * (epoch - 1) / epochs))
        perm = rng.permutation(len(X_train_n))
        for start in range(0, len(X_train_n), batch_size):
            idx = perm[start : start + batch_size]
            xb, yb = X_train_n[idx], Y_train[idx]
            logits, cache = forward(xb, params, pe)
            _, dlogits = cross_entropy_loss_and_grad(logits, yb, class_weights)
            grads = backward(dlogits, params, cache)

            # Global gradient norm clip
            gnorm = math.sqrt(sum(float(np.sum(g * g)) for g in grads.values()))
            clip = 2.0 / max(2.0, gnorm)

            step += 1
            b1_corr = 1.0 - beta1 ** step
            b2_corr = 1.0 - beta2 ** step
            for k in params:
                g = grads[k] * clip
                m[k] = beta1 * m[k] + (1.0 - beta1) * g
                v[k] = beta2 * v[k] + (1.0 - beta2) * (g * g)
                m_hat = m[k] / b1_corr
                v_hat = v[k] / b2_corr
                wd = weight_decay if k.startswith(("W", "l0_W", "l1_W")) else 0.0
                params[k] -= lr * (m_hat / (np.sqrt(v_hat) + eps) + wd * params[k])

        if epoch % 5 == 0 or epoch == epochs:
            tr_loss, tr_acc, _ = evaluate(X_train_n[:2000], Y_train[:2000], params, pe)
            va_loss, va_acc, va_pc = evaluate(X_val_n, Y_val, params, pe)
            print(
                f"Epoch {epoch:2d}/{epochs} | lr={lr:.4f} | "
                f"train loss={tr_loss:.4f} acc={tr_acc:.4f} | "
                f"val loss={va_loss:.4f} acc={va_acc:.4f} | return_stroke={va_pc['return_stroke']:.4f}"
            )
            if va_acc > best_val_acc:
                best_val_acc = va_acc
                best_params = {k: val.copy() for k, val in params.items()}

    assert best_params is not None
    # Verify accuracy AFTER 4-decimal rounding
    quant_params = {k: np.round(val, 4) for k, val in best_params.items()}
    _, final_tr_acc, _ = evaluate(X_train_n, Y_train, quant_params, pe)
    _, final_va_acc, final_pc = evaluate(X_val_n, Y_val, quant_params, pe)
    print(f"\nFinal quantized model -> train acc: {final_tr_acc:.4f}, val acc: {final_va_acc:.4f}")
    print("Per-class val accuracy:", {k: round(val, 4) for k, val in final_pc.items()})

    out_path = Path(__file__).resolve().parent.parent / "gesture-weights.json"
    size_bytes = export_weights(quant_params, mean, std, out_path, final_tr_acc, final_va_acc, final_pc)
    print(f"Saved {out_path} ({size_bytes / 1024:.2f} KB) in {time.time() - t0:.1f}s")
    if final_va_acc < 0.95:
        raise SystemExit(f"Validation accuracy {final_va_acc:.4f} below 0.95 target!")
    if size_bytes >= 80 * 1024:
        raise SystemExit(f"Weights file {size_bytes} bytes exceeds 80 KB limit!")


if __name__ == "__main__":
    main()
