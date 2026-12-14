import type { Song } from "../song";

/**
 * PLACEHOLDER song: a short, calm piece in D dorian that exists to exercise every feature of the song
 * format (docs/PLAN.md, "Ambient sound"). The maintainer replaces the composition; keep the structure
 * (it is what the tests and the offline audio check rely on) only as far as it is useful.
 */
export const placeholder: Song = {
  tempo: 72,
  stepsPerBeat: 4,
  beatsPerBar: 4,
  root: "D",
  scale: "dorian",
  masterCutoff: 12000,
  delay: { steps: 3, feedback: 0.45, cutoff: 3000 },
  instruments: {
    // Detuned saws under a sine, looped, filter opening on each note.
    pad: {
      layers: [
        { wave: "saw", detune: -7 },
        { wave: "saw", detune: 7, level: 0.6 },
        { wave: "sine", octave: -1, level: 0.5 },
      ],
      amp: { attack: 0.8, decay: 0.5, sustain: 0.8, release: 1.2 },
      filter: {
        type: "lowpass",
        cutoff: 900,
        resonance: 0.9,
        envelopeOctaves: 1.5,
        envelope: { attack: 1, decay: 1.5, sustain: 0.3, release: 1 },
      },
      // The loop starts once the filter envelope has settled (attack + decay, 2.5 s), so it holds the sustain.
      length: 4.6,
      loop: { start: 2.6, end: 4.6 },
      base: "D3",
      gain: 0.5,
    },
    // Two samples (highBase), a pulse layer and a small pitch drop for the pluck.
    pluck: {
      layers: [{ wave: "triangle" }, { wave: "square", pulseWidth: 0.3, level: 0.3, octave: 1 }],
      amp: { attack: 0.005, decay: 0.6, sustain: 0, release: 0.3 },
      pitch: { semitones: 1, time: 0.03 },
      length: 1.5,
      base: "C4",
      highBase: "C5",
      gain: 0.7,
    },
    bass: {
      layers: [{ wave: "sine" }, { wave: "triangle", level: 0.3 }],
      amp: { attack: 0.01, decay: 0.3, sustain: 0.6, release: 0.3 },
      filter: { type: "lowpass", cutoff: 400 },
      length: 1.2,
      base: "D2",
    },
    // A falling sine blip for the pulse-triggered part.
    drop: {
      layers: [{ wave: "sine" }],
      amp: { attack: 0.002, decay: 0.4, sustain: 0, release: 0.2 },
      pitch: { semitones: 12, time: 0.08 },
      length: 0.8,
      base: "C5",
      gain: 0.6,
    },
    // Looped pink noise through a band-pass: a breath under the pad.
    air: {
      layers: [{ wave: "noise", pink: true }],
      amp: { attack: 0.5, decay: 0.3, sustain: 0.5, release: 1 },
      filter: { type: "bandpass", cutoff: 1200, resonance: 1.2 },
      length: 3,
      loop: { start: 1, end: 2.5 },
      gain: 0.4,
    },
    // A short burst of white noise through a high-pass.
    tick: {
      layers: [{ wave: "noise" }],
      amp: { attack: 0.001, decay: 0.05, sustain: 0, release: 0.03 },
      filter: { type: "highpass", cutoff: 4000 },
      length: 0.2,
      gain: 0.5,
    },
  },
  parts: {
    pad: { instrument: "pad", gain: 0.7, cutoff: 6000, send: 0.3 },
    bass: { instrument: "bass", gain: 0.8, cutoff: 800, pan: -0.2 },
    arp: { instrument: "pluck", gain: 0.6, cutoff: 8000, send: 0.5, pan: "stream" },
    drops: { instrument: "drop", gain: 0.5, send: 0.6, trigger: "pulseHit" },
    air: { instrument: "air", gain: 0.3, send: 0.4, pan: 0.4 },
  },
  phrases: {
    chords: {
      steps: 32,
      notes: [
        { at: 0, length: 15, pitch: { degree: 1, octave: 3 }, velocity: 0.6 },
        { at: 0, length: 15, pitch: { degree: 5, octave: 3 }, velocity: 0.5 },
        { at: 0, length: 15, pitch: { degree: 3, octave: 4 }, velocity: 0.5, chance: 0.9 },
        { at: 16, length: 15, pitch: { degree: 4, octave: 3 }, velocity: 0.6 },
        { at: 16, length: 15, pitch: { degree: 1, octave: 4 }, velocity: 0.5 },
        { at: 16, length: 15, pitch: { degree: 6, octave: 3 }, velocity: 0.5 },
      ],
    },
    bassline: {
      steps: 16,
      notes: [
        { at: 0, length: 8, pitch: { degree: 1, octave: 2 } },
        { at: 8, length: 4, pitch: { degree: 5, octave: 2 }, glide: 2 },
        { at: 12, length: 4, pitch: "A1", velocity: 0.7 },
      ],
    },
    arpA: {
      steps: 16,
      notes: [
        { at: 0, length: 2, pitch: { degree: 1, octave: 4 } },
        { at: 3, length: 2, pitch: { degree: 3, octave: 4 }, velocity: 0.6 },
        { at: 6, length: 2, pitch: { degree: 5, octave: 4 }, chance: 0.7 },
        { at: 8, length: 2, pitch: { degree: 7, octave: 4, shift: 1 } },
        { at: 11, length: 2, pitch: { degree: 8, octave: 4 }, when: { source: "flow", above: 0.5 } },
        { at: 14, length: 1, pitch: { degree: 1, octave: 5 }, instrument: "tick", velocity: 0.3 },
      ],
    },
    arpB: {
      steps: 16,
      notes: [
        { at: 0, length: 3, pitch: { degree: 5, octave: 4 }, velocity: 0.5 },
        { at: 4, length: 3, pitch: { degree: 3, octave: 5 }, velocity: 0.5, glide: 2 },
        { at: 10, length: 3, pitch: { degree: 6, octave: 4, shift: -1 }, velocity: 0.5, send: 0.8, pan: 0.3 },
      ],
    },
    // Trigger notes ignore `at`; each pulse plays the next one in turn.
    dropNotes: {
      steps: 4,
      notes: [
        { at: 0, length: 2, pitch: { degree: 5, octave: 5 } },
        { at: 1, length: 2, pitch: { degree: 3, octave: 5 } },
        { at: 2, length: 2, pitch: { degree: 1, octave: 6 } },
      ],
    },
    breath: {
      steps: 32,
      notes: [{ at: 0, length: 30, pitch: { degree: 1, octave: 4 }, velocity: 0.4 }],
    },
  },
  sections: {
    intro: { bars: 2, parts: { pad: "chords", air: "breath" } },
    groove: { bars: 4, parts: { pad: "chords", bass: "bassline", arp: "arpA", drops: "dropNotes" } },
    calm: { bars: 2, parts: { pad: "chords", arp: "arpB", drops: "dropNotes", air: "breath" } },
    busy: { bars: 4, parts: { pad: "chords", bass: "bassline", arp: "arpA", air: "breath" } },
  },
  arrangement: [
    { section: "intro" },
    {
      choose: [
        { section: "calm", when: { source: "flow", below: 0.4 }, weight: 1 },
        { section: "groove", weight: 3 },
      ],
    },
    { section: "busy", when: { source: "life", above: 0.05 } },
    {
      choose: [
        { section: "busy", when: { source: "flow", above: 0.6 }, weight: 2 },
        { section: "calm" },
      ],
    },
  ],
  loopFrom: 1,
  bindings: [
    { source: "flow", target: "tempo", range: [66, 78] },
    { source: "turbulence", target: "transpose", range: [0, 2], curve: "smooth" },
    { source: "heat", target: "masterCutoff", range: [1500, 12000], curve: "exp" },
    { source: "density", target: "delayFeedback", range: [0.3, 0.7] },
    { source: "life", target: { part: "pad", param: "gain" }, range: [0, 0.7], curve: "smooth" },
    { source: "heat", target: { part: "pad", param: "cutoff" }, range: [1200, 6000], curve: "exp" },
    { source: "pulse", target: { part: "arp", param: "send" }, range: [0.3, 0.8] },
    { source: "turbulence", target: { part: "arp", param: "chance" }, range: [0.5, 1] },
    { source: "offline", target: { part: "bass", param: "gain" }, range: [0.8, 0] },
  ],
};
