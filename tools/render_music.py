#!/usr/bin/env python3
"""Render Pixel City's original scores with NumPy and ffmpeg.

Run python3 tools/render_music.py to regenerate both MP3 files. The arrangement,
instrument oscillators, and stereo room are synthesized here without audio samples.
Melody entries are pitch:beats, with R for a rest. Each line is one measure.
"""

import argparse
import json
import re
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np


RATE = 44100
TAU = 2 * np.pi
PITCH = dict(zip("CDEFGAB", (0, 2, 4, 5, 7, 9, 11)))
TARGET_LUFS = -19.0
PEAK_CEILING = -2.2


# G major, 4/4. Canal Morning
DAY_LEAD = """
R:.5 B4:.5 D5:1 E5:.5 D5:.5 B4:.75 R:.25
A4:1 F#4:.5 A4:.5 D5:1.25 R:.75
R:.5 B4:.5 G4:.75 A4:.25 B4:.75 E5:1.25
D5:1 E5:.5 G5:.75 E5:.25 D5:1 R:.5
R:.5 B4:.5 D5:1 E5:.5 D5:.5 G5:.75 R:.25
E5:1 C5:.5 A4:.5 B4:.75 C5:.75 R:.5
G4:.5 A4:.5 C5:1 B4:.5 A4:.75 F#4:.75
G4:2.25 R:1.75

R:.5 G4:.5 B4:.5 E5:.75 F#5:.5 E5:.75 R:.5
C#5:1 B4:.5 A4:.5 G4:1 A4:.5 C#5:.5
E5:1.5 D5:.5 C#5:.5 A4:1 R:.5
F#4:.75 A4:.25 B4:.75 D5:.75 F#5:1.25 R:.25
E5:1 G5:.5 E5:.75 D5:.25 C5:1 R:.5
B4:1 D5:.5 G5:1 F#5:.5 E5:.75 R:.25
E5:.75 D5:.25 C5:1 B4:.5 A4:.75 C5:.75
A4:1 F#4:.5 A4:.5 D5:1.5 R:.5

E4:.5 G4:.5 B4:1 A4:.5 G4:1 R:.5
D4:.5 G4:.5 A4:.75 B4:.25 D5:1.25 R:.75
R:.5 G4:.5 E4:1 G4:.5 B4:.5 D5:1
C#5:.75 B4:.25 A4:1 E5:1.25 R:.75
E5:.5 C5:.5 A4:1 C5:.5 D5:.5 E5:1
F#5:1 D5:.5 C5:.5 A4:1 C5:.5 A4:.5
B4:.5 E5:1 G5:.5 F#5:.5 E5:1 R:.5
D5:1.5 B4:.5 F#4:1 R:.5 A4:.5

B4:.5 D5:.5 E5:1 D5:.5 B4:.75 A4:.75
A4:.75 F#4:.25 A4:1 D5:.75 E5:.25 F#5:1
G5:1 E5:.5 D5:.5 B4:1 R:.5 D5:.5
E5:1.25 G5:.25 E5:.5 D5:.75 C5:.25 B4:.75 R:.25
A4:.5 B4:.5 D5:1 G5:.75 E5:.25 D5:.75 R:.25
C5:1 E5:.5 D5:.5 C5:.75 B4:.25 A4:1
A4:.75 C5:.25 B4:.5 A4:.5 F#4:1 R:1
G4:1.75 R:1.25 A4:.5 R:.5
"""

# Each voicing gives the main bass, alternate bass, and four upper notes.
DAY_VOICINGS = {
    "Gadd9": "G2 D3 G3 B3 D4 A4",
    "D/F#": "F#2 A2 A3 D4 F#4 A4",
    "Em7": "E2 B2 G3 B3 D4 E4",
    "Cadd9": "C3 G2 G3 C4 D4 E4",
    "G/B": "B2 D3 G3 B3 D4 G4",
    "Am7": "A2 E3 G3 C4 E4 G4",
    "D7sus": "D3 A2 G3 A3 C4 D4",
    "D7": "D3 A2 A3 C4 D4 F#4",
    "G6": "G2 D3 G3 B3 D4 E4",
    "Em9": "E2 B2 G3 B3 D4 F#4",
    "A7": "A2 E3 G3 C#4 E4 A4",
    "Dmaj9": "D3 A2 F#3 A3 C#4 E4",
    "Bm7": "B2 F#2 A3 B3 D4 F#4",
    "Cmaj7": "C3 G2 G3 B3 C4 E4",
    "A7/C#": "C#3 E3 G3 A3 C#4 E4",
    "D7/F#": "F#2 A2 A3 C4 D4 F#4",
}
DAY_CHORDS = """
Gadd9 D/F# Em7 Cadd9 G/B Am7 D7sus G6
Em9 A7 Dmaj9 Bm7 Cmaj7 G/B Am7 D7
Cmaj7 G/B Em7 A7/C# Am7 D7 Em7 D7/F#
Gadd9 D/F# Em7 Cadd9 G/B Am7 D7 G6
"""
# Onset, voicing index, held length, and touch. Fretting stays within one shape.
FINGERPICKING = (
    ((.03, 0, 1.45, .49), (.47, 2, .90, .39), (.99, 1, 1.08, .41),
     (1.55, 3, .96, .44), (2.04, 0, 1.36, .41), (2.51, 2, 1.03, .32),
     (3.02, 1, .74, .39), (3.53, 3, .57, .32)),
    ((.05, 1, 1.50, .46), (.52, 3, 1.02, .37), (1.04, 2, .98, .42),
     (1.79, 1, 1.07, .32), (2.05, 0, 1.29, .43), (2.55, 1, .81, .34),
     (3.07, 3, .85, .37), (3.54, 2, .49, .32)),
    ((.04, 0, 1.80, .45), (.55, 1, 1.20, .36), (1.03, 2, 1.65, .38),
     (1.56, 3, 1.39, .40), (2.53, 2, .82, .30), (3.20, 1, .81, .34)),
    ((.04, 0, 1.48, .49), (.54, 2, .96, .41), (1.03, 3, 1.30, .44),
     (1.54, 1, .81, .34), (2.06, 0, 1.35, .45), (2.56, 2, 1.03, .40),
     (3.08, 3, .77, .37), (3.54, 1, .53, .34)),
)
DAY_FILLS = (
    (2, 3.45, "F#4", .42, .38), (4, 3.50, "C5", .48, .37),
    (6, 2.24, "E4", .64, .31), (8, 2.28, "B4", .63, .41),
    (8, 3.01, "D5", .62, .33), (13, 3.53, "G4", .43, .42),
    (14, 2.86, "B4", .66, .31), (16, 3.48, "C5", .49, .39),
    (19, 0.07, "D5", .52, .34), (20, 2.24, "G4", .73, .39),
    (23, 2.56, "B4", .78, .34), (24, 2.02, "C5", .69, .34),
    (27, 2.97, "D4", .57, .34), (30, 1.03, "A4", .80, .34),
    (31, 3.01, "D5", .70, .36), (32, 2.11, "B4", .77, .37),
)
DAY_ANSWERS = (
    (9, 2.30, "B4", 1.42, .39), (10, 1.03, "E4", 1.77, .35),
    (11, 1.54, "F#4", 1.63, .39), (12, .48, "B4", 1.26, .38),
    (12, 2.55, "D5", 1.25, .37),
)


# D major with a B minor middle section, 3/4. Lantern Waltz
NIGHT_LEAD = """
R:.5 F#4:.5 A4:.75 B4:.25 A4:.75 R:.25
E4:1 A4:.5 E5:.75 C#5:.75
B4:.75 F#4:.25 A4:.5 B4:1.25 R:.25
G4:.5 A4:.5 B4:.75 F#4:.25 G4:.75 R:.25
R:.5 F#4:.5 A4:1 D5:.75 C#5:.25
B4:.5 G4:.5 E4:.75 F#4:.25 G4:1
A4:.75 B4:.25 G4:.5 E4:.5 C#4:.75 R:.25
D4:1.75 R:1.25

R:.5 B4:.5 C#5:.75 D5:.25 F#5:1
E5:.75 C#5:.25 A4:.5 F#4:1.25 R:.25
G4:.5 B4:.5 D5:1 E5:.5 F#5:.5
A5:.75 F#5:.25 E5:.5 D5:1.25 R:.25
B4:.5 E5:.75 F#5:.25 G5:.5 E5:.75 R:.25
D5:1 C#5:.5 B4:1 R:.5
A4:.5 G4:.5 B4:.75 D5:.25 E5:1
C#5:.75 B4:.25 A4:1 G4:.5 E4:.5

D5:1.5 B4:.75 A4:.25 G4:.5
F#4:.75 E4:.25 D4:.5 A4:1.25 R:.25
B4:.5 E5:1 D5:.5 B4:1
A4:.75 F#4:.25 D#4:.5 F#4:.5 B4:1
E4:1 G4:.5 E5:1 R:.5
D5:.75 B4:.25 A4:.5 G4:.5 B4:1
F#4:.5 A4:.5 D5:1.25 E5:.75
C#5:1.5 A4:.5 G4:.5 E4:.5

F#4:.5 A4:.5 B4:.75 A4:.25 D5:1
C#5:.75 B4:.25 A4:.5 E4:1.25 R:.25
F#4:.5 B4:.5 A4:.75 F#4:.25 D4:1
G4:.75 A4:.25 B4:1 D5:.75 R:.25
A4:.5 F#4:.5 A4:.75 D5:.25 F#5:.75 R:.25
E5:.75 B4:.25 G4:.5 A4:.5 B4:.75 R:.25
A4:.75 G4:.25 E4:.5 C#4:1 R:.5
D4:1.5 R:.75 E4:.25 R:.5
"""
NIGHT_VOICINGS = {
    "Dadd9": "D2 A2 F#3 A3 D4 E4",
    "A/C#": "C#3 A2 E3 A3 C#4 E4",
    "Bm7": "B2 F#2 F#3 A3 B3 D4",
    "Gmaj7": "G2 D3 F#3 G3 B3 D4",
    "D/F#": "F#2 A2 F#3 A3 D4 E4",
    "Em7": "E2 B2 G3 B3 D4 E4",
    "Asus": "A2 E3 E3 G3 A3 D4",
    "D6": "D2 A2 F#3 A3 B3 D4",
    "Bmadd9": "B2 F#2 F#3 B3 C#4 D4",
    "F#m/A": "A2 C#3 F#3 A3 C#4 E4",
    "Em9": "E2 B2 G3 B3 D4 F#4",
    "Bm/D": "D3 B2 F#3 A3 B3 D4",
    "G6": "G2 D3 G3 B3 D4 E4",
    "Gmaj9": "G2 D3 F#3 A3 B3 D4",
    "B7/D#": "D#3 B2 F#3 A3 B3 D#4",
    "D/A": "A2 D3 F#3 A3 D4 E4",
    "A7": "A2 E3 E3 G3 A3 C#4",
}
NIGHT_CHORDS = """
Dadd9 A/C# Bm7 Gmaj7 D/F# Em7 Asus D6
Bmadd9 F#m/A Gmaj7 D/F# Em9 Bm/D G6 A7
Gmaj9 D/F# Em7 B7/D# Em9 Gmaj7 D/A A7
Dadd9 A/C# Bm7 Gmaj7 D/F# Em7 A7 D6
"""
NIGHT_BOWS = (
    (3, .20, "D4", 2.42, .22), (4, .26, "B3", 2.37, .20),
    (7, .18, "E4", 2.41, .22), (8, .13, "F#4", 1.47, .21),
    (11, .27, "B3", 2.32, .25), (12, .11, "A3", 2.54, .23),
    (13, .12, "G3", 2.42, .24), (14, .13, "F#3", 2.52, .24),
    (17, .26, "B3", 2.37, .22), (18, .14, "A3", 2.55, .21),
    (19, .12, "G3", 2.62, .24), (20, .10, "F#3", 2.61, .20),
    (21, .12, "E3", 2.50, .20), (22, .22, "B3", 2.50, .22),
    (23, .24, "D4", 2.35, .20), (24, .11, "C#4", 2.37, .22),
    (27, .18, "D4", 2.39, .21), (28, .17, "B3", 2.39, .24),
    (31, .24, "E4", 2.34, .21), (32, .19, "F#4", 1.85, .22),
)
NIGHT_CHIMES = (
    (4, 2.59, "D5", .38, .27), (8, 1.90, "A4", .72, .36),
    (8, 2.55, "D5", .56, .30), (9, 1.76, "F#5", .87, .26),
    (12, 2.63, "E5", .33, .24), (14, 2.59, "F#4", .42, .31),
    (16, 2.39, "E5", .47, .28), (20, 2.64, "A4", .40, .26),
    (22, 1.04, "D5", .78, .26), (24, 1.52, "E5", .80, .26),
    (28, 2.60, "F#5", .41, .25), (32, 1.76, "A4", .72, .33),
    (32, 2.16, "D5", .43, .28),
)


def frequency(note):
    name, accidental, octave = re.fullmatch(r"([A-G])([#b]?)(\d)", note).groups()
    midi = (int(octave) + 1) * 12 + PITCH[name] + {"": 0, "#": 1, "b": -1}[accidental]
    return 440 * 2 ** ((midi - 69) / 12)


def timeline(hold, tail):
    return np.arange(int(round((hold + tail) * RATE)), dtype=np.float32) / RATE


def envelope(t, hold, attack, release):
    rise = -np.expm1(-t / attack)
    fall = np.exp(-np.maximum(t - hold, 0) / release)
    taper = np.minimum((t[-1] - t) / .018, 1)
    return rise * fall * taper


def pitch_phase(t, hz, cents):
    return np.cumsum(TAU * hz / RATE * np.exp2(cents / 1200), dtype=np.float64)


def noise_color(rng, length, width):
    noise = rng.standard_normal(length)
    window = np.hanning(width)
    return np.convolve(noise, window / np.sqrt(np.sum(window ** 2)), "same")


def pluck(hz, hold, touch, rng, bass=False):
    t = timeline(hold, .42 if bass else .32)
    phase = pitch_phase(t, hz, rng.uniform(-2.8, 2.8) + (3 + 9 * touch) * np.exp(-t / .037))
    tone = np.zeros_like(t)
    position = rng.uniform(.20, .27) if bass else rng.uniform(.15, .22)
    for partial in range(1, 11 if bass else 15):
        strength = np.sin(np.pi * position * partial) / partial ** (1.55 if bass else 1.30)
        damping = 1.30 + partial ** 1.28 * (1.03 - .42 * touch)
        tone += strength * np.exp(-t * damping) * np.sin(partial * phase + .04 * partial)
    body = 0
    for mode, weight, decay in ((109, .025, 15), (223, .017, 24), (389, .014, 41)):
        body += weight * np.exp(-decay * t) * np.sin(TAU * mode * t)
    contact = noise_color(rng, len(t), 15) * (.009 + touch * .020) * np.exp(-t * 145)
    scale = .59 if bass else .53
    return scale * (tone + body + contact) * envelope(t, hold, .004, .079)


def flute(hz, hold, touch, rng):
    t = timeline(hold, .28)
    vibrato = 2 + 8 * (1 - np.exp(-np.maximum(t - .11, 0) / .23))
    cents = rng.uniform(-5, 5) + vibrato * np.sin(TAU * rng.uniform(4.7, 5.5) * t)
    cents += rng.uniform(-24, -9) * np.exp(-t / .044)
    phase = pitch_phase(t, hz, cents)
    air = noise_color(rng, len(t), 13) - .55 * noise_color(rng, len(t), 33)
    breath = .030 + .049 * np.exp(-t / .064)
    swells = .93 + .07 * np.sin(TAU * 1.1 * t + .25)
    tone = (.85 * np.sin(phase) + (.15 + .12 * touch) * np.sin(2 * phase + .29)
            + (.047 + .071 * touch) * np.sin(3 * phase + .3)
            + .027 * np.sin(4 * phase + .9) + .013 * np.sin(5 * phase + 1.2))
    return .41 * (swells * tone + breath * air) * envelope(t, hold, .036, .053)


def resonant_bar(hz, hold, touch, rng, bell=False):
    t = timeline(hold, .78 if bell else .39)
    detune = rng.uniform(.9994, 1.0006)
    if bell:
        modes = ((1, .84, 2.35), (2.006, .111, 5.4), (3.017, .056, 9.7), (4.083, .022, 17))
    else:
        modes = ((1, .89, 2.8), (2.996, .153, 16), (5.438, .05, 31))
    tone = np.zeros_like(t)
    for ratio, strength, decay in modes:
        overtone = 1 + .32 * (touch - .45) * (ratio > 1)
        tone += strength * overtone * np.exp(-decay * t) * np.sin(TAU * hz * ratio * detune * t)
    knock = noise_color(rng, len(t), 19) * (.019 + .020 * touch) * np.exp(-t * 117)
    return .39 * (tone + knock) * envelope(t, hold, .007, .23 if bell else .11)


def felt_piano(hz, hold, touch, rng):
    t = timeline(hold, .45)
    detune = rng.uniform(.9992, 1.0008)
    tone = np.zeros_like(t)
    for partial, strength in enumerate((.74, .31, .15, .087, .048, .030, .016, .009), 1):
        f = hz * partial * np.sqrt(1 + .00015 * partial ** 2)
        phase = TAU * f * detune * t
        strings = .64 * np.sin(phase) + .23 * np.sin(phase * 1.0015 + .23)
        strings += .13 * np.sin(phase * .9986 - .19)
        decay = .87 + .69 * partial ** 1.19 + hz / 1050
        tone += strength * (1 + .25 * touch * (partial - 1)) * np.exp(-decay * t) * strings
    hammer = noise_color(rng, len(t), 23) * .034 * np.exp(-t * 113)
    return .46 * (tone + hammer) * envelope(t, hold, .007, .115)


def bowed(hz, hold, touch, rng):
    t = timeline(hold, .58)
    vibrato = np.sin(TAU * rng.uniform(4.1, 4.9) * t + rng.uniform(-1, 1))
    phase = pitch_phase(t, hz, 8 * vibrato + 3 * np.sin(TAU * .58 * t))
    tone = np.zeros_like(t)
    for partial, strength in enumerate((.74, .34, .18, .077, .04, .021, .013), 1):
        tone += strength * (.67 * np.sin(partial * phase)
                            + .33 * np.sin(partial * phase * 1.0021 + .55))
    grain = (.013 + .022 * touch) * noise_color(rng, len(t), 19)
    return .28 * (tone + grain) * envelope(t, hold, .185, .136)


# Voice, horizontal position and room send. The piano's position follows pitch slightly.
VOICES = {
    "nylon": (pluck, -.41, .27),
    "bass": (lambda hz, hold, touch, rng: pluck(hz, hold, touch, rng, bass=True), .04, .12),
    "flute": (flute, .25, .34),
    "wood": (resonant_bar, -.12, .39),
    "keys": (felt_piano, -.17, .31),
    "chime": (lambda hz, hold, touch, rng: resonant_bar(hz, hold, touch, rng, bell=True), .39, .43),
    "bow": (bowed, .28, .30),
}


class Arrangement:
    def __init__(self, bpm, beats_per_bar, rubato, seed, room_length):
        self.beats = beats_per_bar
        self.beat_seconds = 60 / bpm * np.array(rubato)
        boundaries = np.r_[0, np.cumsum(self.beat_seconds * self.beats)]
        self.starts = boundaries[:-1]
        self.frames = int(round(boundaries[-1] * RATE))
        self.dry = np.zeros((self.frames, 2), dtype=np.float32)
        self.send = np.zeros(self.frames, dtype=np.float32)
        self.rng = np.random.default_rng(seed)
        self.room_length = room_length

    def note(self, bar, beat, pitch, length, touch, voice):
        synth, pan, send = VOICES[voice]
        seconds = self.beat_seconds[bar - 1]
        start = self.starts[bar - 1] + beat * seconds
        start += self.rng.uniform(-.011, .011)
        touch *= self.rng.uniform(.95, 1.05)
        hz = frequency(pitch)
        source = synth(hz, length * seconds, touch, self.rng) * touch
        if voice == "keys":
            pan += np.clip(np.log2(hz / 293.66) * .18, -.23, .25)
        pan += self.rng.uniform(-.023, .023)
        stereo = np.array([np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)])

        # Put any note extending past the end of the loop back under its first bar.
        first = int(round(start * RATE)) % self.frames
        count = min(len(source), self.frames - first)
        self.dry[first:first + count] += source[:count, None] * stereo
        self.send[first:first + count] += source[:count] * send
        self.dry[:len(source) - count] += source[count:, None] * stereo
        self.send[:len(source) - count] += source[count:] * send

    def melody(self, bar, line, voice, touch, connected):
        beat = 0
        for entry in line.split():
            pitch, length = entry.split(":")
            length = float(length)
            if pitch != "R":
                attack = 1 if beat % 1 == 0 else .88
                attack *= min(1, .88 + .14 * length)
                self.note(bar, beat, pitch, length * connected, touch * attack, voice)
            beat += length
        if beat != self.beats:
            raise ValueError(f"Bar {bar} has {beat} beats instead of {self.beats}")

    def finish(self):
        decay_time = self.room_length
        length = round(decay_time * RATE)
        transform_size = 1 << (self.frames + length - 1).bit_length()
        transformed = np.fft.rfft(self.send, n=transform_size)
        t = np.arange(length) / RATE
        early_reflections = (
            ((.014, .37), (.029, .21), (.043, -.15), (.062, .11), (.086, .09)),
            ((.019, .34), (.033, -.20), (.049, .18), (.071, .12), (.097, -.085)),
        )
        for channel, taps in enumerate(early_reflections):
            field = noise_color(self.rng, length, 19) * np.exp(-5.7 * t / decay_time)
            field *= np.clip((t - .029) / .070, 0, 1)
            field *= .46 / np.sqrt(np.dot(field, field))
            for delay, level in taps:
                field[round(delay * RATE)] += level
            wet = np.fft.irfft(transformed * np.fft.rfft(field, n=transform_size), n=transform_size)
            self.dry[:, channel] += wet[:self.frames]
            self.dry[:length - 1, channel] += wet[self.frames:self.frames + length - 1]
        # The repeat lands in the breath before the downbeat. The short rounded
        # edges give lossy playback a smooth join while the room is still audible.
        loop = np.roll(self.dry, round(.036 * RATE), axis=0)
        fade_length = round(.017 * RATE)
        fade = np.sin(np.linspace(0, np.pi / 2, fade_length)) ** 2
        loop[:fade_length] *= fade[:, None]
        loop[-fade_length:] *= fade[::-1, None]
        return np.tanh(1.20 * loop) / 1.20


def progression(chords, score, bars):
    chords = chords.split()
    lines = [line.strip() for line in score.splitlines() if line.strip()]
    if len(chords) != bars or len(lines) != bars:
        raise ValueError("The chord, melody and tempo scores must have one entry per measure")
    return enumerate(zip(chords, lines), 1)


def canal_morning():
    rubato = (
        1, .989, .997, 1.008, .988, .997, 1.012, 1.026,
        .995, .994, 1.003, 1.012, .990, .995, 1.005, 1.023,
        1.019, 1.001, .992, 1.005, .979, .991, 1.000, 1.023,
        .996, .995, .992, 1.002, .985, .994, 1.015, 1.029,
    )
    mix = Arrangement(86, 4, rubato, seed=38710, room_length=1.22)
    guitar_touch = (1, .965, .91, 1.025)
    for bar, (chord, line) in progression(DAY_CHORDS, DAY_LEAD, len(rubato)):
        root, alternate, *upper = DAY_VOICINGS[chord].split()
        section = (bar - 1) // 8
        variation = section
        if bar % 4 == 0:
            variation = 2
        elif bar % 4 == 3 and section != 2:
            variation = 1
        mix.note(bar, 0, root, 1.70 if bar % 4 != 0 else 2.02, .55, "bass")
        mix.note(bar, 2.03, alternate, 1.09, .40, "bass")
        if bar in (10, 16, 20, 24, 31, 32):
            pickup = "D3" if bar == 32 else alternate
            beat, length = (3.10, .40) if bar == 32 else (3.51, .50)
            mix.note(bar, beat, pickup, length, .36, "bass")
        for beat, index, hold, touch in FINGERPICKING[variation]:
            # The last measure settles on G first, then leads back in with D7.
            if bar == 32 and beat >= 2:
                upper = ["A3", "C4", "D4", "F#4"]
                hold = min(hold, .46)
            mix.note(bar, beat, upper[index], hold, touch * guitar_touch[section], "nylon")
        if bar in (7, 16, 24, 31, 32):
            mix.note(bar, 2.62, "F#4", .69, .29, "nylon")

        lead_voice = "wood" if 9 <= bar <= 12 else "flute"
        lead_touch = .81 if lead_voice == "wood" else (.69, .64, .62, .71)[section]
        mix.melody(bar, line, lead_voice, lead_touch, .94 if lead_voice == "flute" else .99)
    for fill in DAY_FILLS:
        mix.note(*fill, "wood")
    for answer in DAY_ANSWERS:
        mix.note(*answer, "flute")
    return mix.finish()


def lantern_waltz():
    rubato = (
        1.008, .987, .995, 1.023, .991, .985, 1.016, 1.035,
        1.003, .992, .986, 1.023, .987, 1.01, .996, 1.029,
        1.021, .998, .978, 1.018, .993, .983, 1.000, 1.038,
        .991, .988, .997, 1.013, .982, .997, 1.018, 1.042,
    )
    mix = Arrangement(72, 3, rubato, seed=47619, room_length=1.63)
    for bar, (chord, line) in progression(NIGHT_CHORDS, NIGHT_LEAD, len(rubato)):
        root, alternate, *upper = NIGHT_VOICINGS[chord].split()
        mix.note(bar, 0, root, 1.24, .43, "bass")
        mix.note(bar, .05, upper[0], 1.23, .25, "keys")
        mix.note(bar, 1.035, upper[1], .82, .31, "keys")
        mix.note(bar, 1.067, upper[2], .86, .29, "keys")
        if bar % 4 == 0:
            mix.note(bar, 2.09, upper[0], .71, .23, "keys")
        else:
            mix.note(bar, 2.04, upper[3], .72, .26, "keys")
            if bar in (3, 7, 10, 15, 18, 21, 23, 27, 30):
                mix.note(bar, 2.074, upper[1], .58, .22, "keys")
        if bar in (5, 12, 16, 20, 24, 29):
            mix.note(bar, 2.54, alternate, .54, .27, "bass")
        if bar in (7, 16):
            mix.note(bar, 2.12, "C#4", .75, .31, "keys")
        if bar == 32:
            mix.note(bar, 2.03, "A2", .36, .25, "bass")
            mix.note(bar, 2.14, "C#4", .43, .25, "keys")

        section = (bar - 1) // 8
        mix.melody(bar, line, "keys", (.71, .78, .70, .73)[section], .96)
    for bow in NIGHT_BOWS:
        mix.note(*bow, "bow")
    for chime in NIGHT_CHIMES:
        mix.note(*chime, "chime")
    return mix.finish()


def encode(samples, filename, title):
    with tempfile.TemporaryDirectory(prefix="pixel-city-music-") as scratch:
        wave_path = Path(scratch) / "mix.wav"
        pcm = np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2")
        with wave.open(str(wave_path), "wb") as audio:
            audio.setnchannels(2)
            audio.setsampwidth(2)
            audio.setframerate(RATE)
            audio.writeframes(pcm.tobytes())

        probe = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", str(wave_path),
             "-af", "loudnorm=print_format=json", "-f", "null", "-"],
            check=True, stderr=subprocess.PIPE, text=True,
        )
        level = json.loads(probe.stderr[probe.stderr.rindex("{"):])
        gain = min(TARGET_LUFS - float(level["input_i"]), PEAK_CEILING - float(level["input_tp"]))
        subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(wave_path),
             "-af", f"volume={gain:.5f}dB", "-c:a", "libmp3lame", "-q:a", "4",
             "-metadata", f"title={title}", "-metadata", "artist=Pixel City", str(filename)],
            check=True,
        )
        print(f"{filename.name}  {len(samples) / RATE:.3f}s  gain {gain:+.1f} dB", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--track", choices=("day", "night"))
    parser.add_argument("--output-dir", type=Path, default=Path(__file__).resolve().parents[1] / "audio")
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)

    if args.track in (None, "day"):
        encode(canal_morning(), args.output_dir / "canal-morning.mp3", "Canal Morning")
    if args.track in (None, "night"):
        encode(lantern_waltz(), args.output_dir / "lantern-waltz.mp3", "Lantern Waltz")


if __name__ == "__main__":
    main()
