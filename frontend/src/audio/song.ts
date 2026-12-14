/**
 * The song format (docs/PLAN.md, "Ambient sound"): plain typed data that the maintainer composes in. The
 * engine renders the instruments once, the sequencer plays the arrangement, and bindings let the river's
 * state steer it. Times are in steps of the song's grid unless a field says seconds.
 */

export type Waveform = "sine" | "triangle" | "saw" | "square" | "noise";

/** One oscillator of an instrument; several are mixed into one sample. */
export interface OscillatorLayer {
  wave: Waveform;
  /** Mix level, 0..1 (default 1). */
  level?: number;
  /** Detune, cents (default 0). */
  detune?: number;
  /** Octave offset from the base note (default 0). */
  octave?: number;
  /** `square` only: pulse width, 0.05..0.95 (default 0.5). */
  pulseWidth?: number;
  /** `noise` only: pink-ish through a one-pole low-pass instead of white (default false). */
  pink?: boolean;
}

/** Times in seconds, sustain as a level 0..1. */
export interface Envelope {
  attack: number;
  decay: number;
  sustain: number;
  /**
   * One-shots: the fade to 0 at the end of the sample, clamped to 2 ms..half the sample length so it always
   * ends in silence and never swallows the attack. Looped samples: the engine's fade after the note.
   */
  release: number;
}

export interface FilterSpec {
  type: "lowpass" | "bandpass" | "highpass";
  /** Cutoff, Hz. */
  cutoff: number;
  /** Resonance as Q, 0.5..20 (default 0.707). */
  resonance?: number;
  /** How far `envelope` moves the cutoff, octaves (default 0: no envelope). */
  envelopeOctaves?: number;
  envelope?: Envelope;
}

/** Starts `semitones` away from the note and decays to it with time constant `time`, seconds. */
export interface PitchEnvelope {
  semitones: number;
  time: number;
}

/** A sample recipe, rendered once when sound starts. */
export interface Instrument {
  layers: OscillatorLayer[];
  amp: Envelope;
  filter?: FilterSpec;
  pitch?: PitchEnvelope;
  /** Rendered length, seconds. A one-shot releases at `length - amp.release`. */
  length: number;
  /**
   * Loop region, seconds within `length`. A looped sample sustains for its note's length, then the engine
   * fades it over `amp.release`; its rendered amplitude stays at the sustain level after attack and decay.
   */
  loop?: { start: number; end: number };
  /** Note the sample is rendered at (default "C4"). */
  base?: string;
  /** A second base note, rendered too; notes nearer to it play from that sample. */
  highBase?: string;
  /** Output level, 0..1 (default 1). */
  gain?: number;
}

export type ScaleName = "major" | "minor" | "dorian" | "phrygian" | "lydian" | "mixolydian" | "pentatonic" | "minorPentatonic";

/** A note name such as "D4", "F#3" or "Bb2", or a 1-based scale degree with an octave (degree 8 is the next octave's 1). */
export type Pitch = string | { degree: number; octave: number; /** Semitones added after the scale, for chromatic notes. */ shift?: number };

export type SourceName =
  | "flow"
  | "density"
  | "turbulence"
  | "heat"
  | "pulse"
  | "life"
  | "offline"
  | "lane0"
  | "lane1"
  | "lane2"
  | "lane3"
  | "lane4"
  | "lane5";

/** True when the source is above `above` (if given) and below `below` (if given). */
export interface Condition {
  source: SourceName;
  above?: number;
  below?: number;
}

export interface SongNote {
  /** Start, steps from the phrase's start. */
  at: number;
  /** Length, steps. */
  length: number;
  pitch: Pitch;
  /** Instrument name (default: the part's). */
  instrument?: string;
  /** 0..1 (default 0.8). */
  velocity?: number;
  /** Delay send, 0..1 (default: the part's). */
  send?: number;
  /** -1..1 (default: the part's pan). */
  pan?: number;
  /** Glide from the part's previous note's pitch over this many steps. */
  glide?: number;
  /** Probability of playing, 0..1 (default 1), multiplied by the part's bound chance. */
  chance?: number;
  when?: Condition;
}

/** A layer of the song: one bus with its own level, filter and delay send. */
export interface Part {
  instrument: string;
  /** 0..1 (default 1). */
  gain?: number;
  /** Bus low-pass cutoff, Hz (default 20000). */
  cutoff?: number;
  /** Delay send, 0..1 (default 0). */
  send?: number;
  /** Fixed pan -1..1, or "stream": the band centre of the stream a note is dealt to (default 0). */
  pan?: number | "stream";
  /**
   * "pulseHit": the part plays only on that event, one note of its phrase per hit in order (ignoring `at`),
   * at the first unscheduled step, panned to the stream that pulsed.
   */
  trigger?: "pulseHit";
}

export interface Phrase {
  /** Length, steps; a phrase shorter than its section repeats. */
  steps: number;
  notes: SongNote[];
}

export interface Section {
  bars: number;
  /** Part name → phrase name; parts left out are silent. */
  parts: Record<string, string>;
}

export interface ArrangementChoice {
  section: string;
  /** Relative weight among the choices whose condition holds (default 1). */
  weight?: number;
  when?: Condition;
}

/** One section, or a choice between sections made when the entry starts. */
export type ArrangementEntry = ArrangementChoice | { choose: ArrangementChoice[] };

export type PartParam = "gain" | "cutoff" | "send" | "chance";

export type BindingTarget = "tempo" | "transpose" | "masterCutoff" | "delayFeedback" | { part: string; param: PartParam };

/** Maps a source (0..1) through `curve` onto `range`. */
export interface Binding {
  source: SourceName;
  target: BindingTarget;
  range: [number, number];
  /** "linear" (default), "exp" (geometric between the ends, for frequencies and tempo), "smooth" (smoothstep). */
  curve?: "linear" | "exp" | "smooth";
}

export interface Song {
  /** BPM. */
  tempo: number;
  stepsPerBeat: number;
  beatsPerBar: number;
  /** Key root as a note name without octave, such as "D" or "F#". */
  root: string;
  scale: ScaleName | readonly number[];
  instruments: Record<string, Instrument>;
  parts: Record<string, Part>;
  phrases: Record<string, Phrase>;
  sections: Record<string, Section>;
  arrangement: ArrangementEntry[];
  /** Arrangement index the song loops back to after its last entry (default 0). */
  loopFrom?: number;
  bindings?: Binding[];
  /** Feedback delay: time in steps, feedback (clamped to `MAX_DELAY_FEEDBACK`), and the cutoff in its loop, Hz. */
  delay?: { steps: number; feedback: number; cutoff?: number };
  /** Master low-pass cutoff, Hz (default 20000). */
  masterCutoff?: number;
}

/** Highest delay feedback, whatever a song or binding asks for, so echoes always die away. */
export const MAX_DELAY_FEEDBACK = 0.85;

const SCALES: Record<ScaleName, readonly number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  pentatonic: [0, 2, 4, 7, 9],
  minorPentatonic: [0, 3, 5, 7, 10],
};

const PITCH_CLASSES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const NOTE_NAME = /^([A-G])([#b]?)(-?\d+)?$/;

/** Pitch class (0..11) of a note name, with the octave optional; throws on a bad name. */
function parseNote(name: string, octaveRequired: boolean): { pitchClass: number; octave: number } {
  const match = NOTE_NAME.exec(name);
  if (!match || (octaveRequired && match[3] === undefined) || (!octaveRequired && match[3] !== undefined)) {
    throw new Error(`bad note name "${name}"`);
  }
  const accidental = match[2] === "#" ? 1 : match[2] === "b" ? -1 : 0;
  return { pitchClass: PITCH_CLASSES[match[1]!]! + accidental, octave: match[3] === undefined ? 0 : Number(match[3]) };
}

/** MIDI note number of a name such as "C4" (60), "A4" (69), "F#3" or "Bb2"; throws on a bad name. */
export function noteNumber(name: string): number {
  const { pitchClass, octave } = parseNote(name, true);
  return (octave + 1) * 12 + pitchClass;
}

/** Semitone offsets from the root, ascending, starting at 0. */
export function scaleSteps(scale: Song["scale"]): readonly number[] {
  return typeof scale === "string" ? SCALES[scale] : scale;
}

/**
 * MIDI note of a pitch. Degrees count from 1 in the song's scale, wrap into the next octave after the
 * scale's last note, and are moved by `transpose` degrees; name pitches are absolute.
 */
export function pitchNumber(song: Song, pitch: Pitch, transpose: number): number {
  if (typeof pitch === "string") return noteNumber(pitch);
  const steps = scaleSteps(song.scale);
  const degree = pitch.degree - 1 + transpose;
  const octaves = Math.floor(degree / steps.length);
  const index = degree - octaves * steps.length;
  const root = (pitch.octave + 1) * 12 + parseNote(song.root, false).pitchClass;
  return root + octaves * 12 + steps[index]! + (pitch.shift ?? 0);
}

const SOURCES: Record<SourceName, true> = {
  flow: true, density: true, turbulence: true, heat: true, pulse: true, life: true, offline: true,
  lane0: true, lane1: true, lane2: true, lane3: true, lane4: true, lane5: true,
};
const WAVES: Record<Waveform, true> = { sine: true, triangle: true, saw: true, square: true, noise: true };
const FILTERS = ["lowpass", "bandpass", "highpass"];
const CURVES = ["linear", "exp", "smooth"];
const PART_PARAMS = ["gain", "cutoff", "send", "chance"];

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isPositive = (value: unknown): boolean => isFiniteNumber(value) && value > 0;
const inRange = (value: unknown, min: number, max: number): boolean => isFiniteNumber(value) && value >= min && value <= max;
const isOwn = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

function noteNameProblem(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  try {
    noteNumber(name);
    return undefined;
  } catch {
    return `bad note name "${name}"`;
  }
}

function checkEnvelope(where: string, envelope: Envelope, errors: string[]): void {
  for (const key of ["attack", "decay", "release"] as const) {
    if (!isFiniteNumber(envelope[key]) || envelope[key] < 0) errors.push(`${where}: ${key} must be a number of seconds >= 0`);
  }
  if (!inRange(envelope.sustain, 0, 1)) errors.push(`${where}: sustain must be 0..1`);
}

function checkInstrument(name: string, instrument: Instrument, errors: string[]): void {
  const where = `instrument "${name}"`;
  if (!Array.isArray(instrument.layers) || instrument.layers.length === 0) errors.push(`${where}: needs at least one layer`);
  else {
    instrument.layers.forEach((layer, i) => {
      const at = `${where} layer ${i}`;
      if (!isOwn(WAVES, layer.wave)) errors.push(`${at}: unknown wave "${String(layer.wave)}"`);
      if (layer.level !== undefined && !inRange(layer.level, 0, 1)) errors.push(`${at}: level must be 0..1`);
      if (layer.detune !== undefined && !isFiniteNumber(layer.detune)) errors.push(`${at}: detune must be finite`);
      if (layer.octave !== undefined && !Number.isInteger(layer.octave)) errors.push(`${at}: octave must be an integer`);
      if (layer.pulseWidth !== undefined && !inRange(layer.pulseWidth, 0.05, 0.95)) errors.push(`${at}: pulseWidth must be 0.05..0.95`);
    });
  }
  checkEnvelope(`${where} amp`, instrument.amp, errors);
  if (!isPositive(instrument.length)) errors.push(`${where}: length must be > 0`);
  if (instrument.loop) {
    const { start, end } = instrument.loop;
    if (!isFiniteNumber(start) || !isFiniteNumber(end) || start < 0 || start >= end || end > instrument.length) {
      errors.push(`${where}: loop must satisfy 0 <= start < end <= length`);
    }
  }
  for (const key of ["base", "highBase"] as const) {
    const problem = noteNameProblem(instrument[key]);
    if (problem) errors.push(`${where}: ${key}: ${problem}`);
  }
  if (instrument.gain !== undefined && !inRange(instrument.gain, 0, 1)) errors.push(`${where}: gain must be 0..1`);
  if (instrument.pitch && (!isFiniteNumber(instrument.pitch.semitones) || !isPositive(instrument.pitch.time))) {
    errors.push(`${where}: pitch needs finite semitones and time > 0`);
  }
  const filter = instrument.filter;
  if (filter) {
    if (!FILTERS.includes(filter.type)) errors.push(`${where}: unknown filter type "${String(filter.type)}"`);
    if (!isPositive(filter.cutoff)) errors.push(`${where}: filter cutoff must be > 0`);
    if (filter.resonance !== undefined && !inRange(filter.resonance, 0.5, 20)) errors.push(`${where}: filter resonance must be 0.5..20`);
    if (filter.envelopeOctaves !== undefined && !isFiniteNumber(filter.envelopeOctaves)) errors.push(`${where}: envelopeOctaves must be finite`);
    if (filter.envelope) checkEnvelope(`${where} filter envelope`, filter.envelope, errors);
  }
}

function checkCondition(where: string, condition: Condition | undefined, errors: string[]): void {
  if (!condition) return;
  if (!isOwn(SOURCES, condition.source)) errors.push(`${where}: unknown source "${String(condition.source)}" in condition`);
  for (const key of ["above", "below"] as const) {
    if (condition[key] !== undefined && !isFiniteNumber(condition[key])) errors.push(`${where}: condition ${key} must be finite`);
  }
}

function checkPitch(where: string, pitch: Pitch, errors: string[]): void {
  if (typeof pitch === "string") {
    const problem = noteNameProblem(pitch);
    if (problem) errors.push(`${where}: ${problem}`);
    return;
  }
  if (!Number.isInteger(pitch.degree) || pitch.degree < 1) errors.push(`${where}: degree must be an integer >= 1`);
  if (!Number.isInteger(pitch.octave)) errors.push(`${where}: octave must be an integer`);
  if (pitch.shift !== undefined && !isFiniteNumber(pitch.shift)) errors.push(`${where}: shift must be finite`);
}

function checkNote(song: Song, phraseName: string, index: number, note: SongNote, steps: number, errors: string[]): void {
  const where = `phrase "${phraseName}" note ${index}`;
  if (!isFiniteNumber(note.at) || note.at < 0 || note.at >= steps) errors.push(`${where}: at ${String(note.at)} is outside 0..${steps - 1}`);
  if (!isPositive(note.length)) errors.push(`${where}: length must be > 0`);
  checkPitch(where, note.pitch, errors);
  if (note.instrument !== undefined && !isOwn(song.instruments, note.instrument)) errors.push(`${where}: unknown instrument "${note.instrument}"`);
  for (const key of ["velocity", "send", "chance"] as const) {
    if (note[key] !== undefined && !inRange(note[key], 0, 1)) errors.push(`${where}: ${key} must be 0..1`);
  }
  if (note.pan !== undefined && !inRange(note.pan, -1, 1)) errors.push(`${where}: pan must be -1..1`);
  if (note.glide !== undefined && !(isFiniteNumber(note.glide) && note.glide >= 0)) errors.push(`${where}: glide must be >= 0`);
  checkCondition(where, note.when, errors);
}

function checkPart(song: Song, name: string, part: Part, errors: string[]): void {
  const where = `part "${name}"`;
  if (!isOwn(song.instruments, part.instrument)) errors.push(`${where}: unknown instrument "${part.instrument}"`);
  for (const key of ["gain", "send"] as const) {
    if (part[key] !== undefined && !inRange(part[key], 0, 1)) errors.push(`${where}: ${key} must be 0..1`);
  }
  if (part.cutoff !== undefined && !isPositive(part.cutoff)) errors.push(`${where}: cutoff must be > 0`);
  if (part.pan !== undefined && part.pan !== "stream" && !inRange(part.pan, -1, 1)) errors.push(`${where}: pan must be -1..1 or "stream"`);
  if (part.trigger !== undefined && part.trigger !== "pulseHit") errors.push(`${where}: unknown trigger "${String(part.trigger)}"`);
}

function checkArrangement(song: Song, errors: string[]): void {
  if (!Array.isArray(song.arrangement) || song.arrangement.length === 0) {
    errors.push("arrangement: must not be empty");
    return;
  }
  song.arrangement.forEach((entry, i) => {
    const choices = "choose" in entry ? entry.choose : [entry];
    if (choices.length === 0) errors.push(`arrangement entry ${i}: choose must not be empty`);
    choices.forEach((choice, j) => {
      const where = "choose" in entry ? `arrangement entry ${i} choice ${j}` : `arrangement entry ${i}`;
      if (!isOwn(song.sections, choice.section)) errors.push(`${where}: unknown section "${choice.section}"`);
      if (choice.weight !== undefined && !(isFiniteNumber(choice.weight) && choice.weight >= 0)) errors.push(`${where}: weight must be >= 0`);
      checkCondition(where, choice.when, errors);
    });
  });
  if (song.loopFrom !== undefined && !(Number.isInteger(song.loopFrom) && song.loopFrom >= 0 && song.loopFrom < song.arrangement.length)) {
    errors.push(`loopFrom: ${String(song.loopFrom)} is outside the arrangement (0..${song.arrangement.length - 1})`);
  }
}

function checkBindings(song: Song, errors: string[]): void {
  (song.bindings ?? []).forEach((binding, i) => {
    const where = `binding ${i}`;
    if (!isOwn(SOURCES, binding.source)) errors.push(`${where}: unknown source "${String(binding.source)}"`);
    const target = binding.target;
    if (typeof target === "object") {
      if (!isOwn(song.parts, target.part)) errors.push(`${where}: unknown part "${target.part}"`);
      if (!PART_PARAMS.includes(target.param)) errors.push(`${where}: unknown part parameter "${String(target.param)}"`);
    } else if (!["tempo", "transpose", "masterCutoff", "delayFeedback"].includes(target)) {
      errors.push(`${where}: unknown target "${String(target)}"`);
    }
    const [low, high] = binding.range ?? [];
    if (!isFiniteNumber(low) || !isFiniteNumber(high)) errors.push(`${where}: range must be two finite numbers`);
    else if (binding.curve === "exp" && (low <= 0 || high <= 0)) errors.push(`${where}: an exp range must be > 0 at both ends`);
    if (binding.curve !== undefined && !CURVES.includes(binding.curve)) errors.push(`${where}: unknown curve "${String(binding.curve)}"`);
  });
}

/** Checks a song and returns what is wrong, each message naming where; an empty list means it is valid. Note and entry indexes count from 0. */
export function validateSong(song: Song): string[] {
  const errors: string[] = [];
  for (const [name, instrument] of Object.entries(song.instruments)) {
    if (instrument.loop && isFiniteNumber(instrument.loop.start) && instrument.loop.start >= 0 && instrument.loop.start < 0.01) {
      errors.push(`instrument "${name}": loop start must be >= 0.01 s (the loop crossfade needs audio before it)`);
    }
  }
  for (const key of ["tempo", "stepsPerBeat", "beatsPerBar"] as const) {
    if (!isPositive(song[key])) errors.push(`${key} must be a positive number`);
  }
  try {
    parseNote(song.root, false);
  } catch {
    errors.push(`root: bad note name "${song.root}" (a name without octave, such as "D" or "F#")`);
  }
  const scale = song.scale;
  if (typeof scale === "string") {
    if (!isOwn(SCALES, scale)) errors.push(`scale: unknown scale "${scale}"`);
  } else if (!(scale.length > 0 && scale[0] === 0 && scale.every((s, i) => Number.isInteger(s) && s >= 0 && s <= 11 && (i === 0 || s > scale[i - 1]!)))) {
    errors.push("scale: numbers must be integers in 0..11, ascending, starting with 0");
  }
  for (const [name, instrument] of Object.entries(song.instruments)) checkInstrument(name, instrument, errors);
  for (const [name, part] of Object.entries(song.parts)) checkPart(song, name, part, errors);
  for (const [name, phrase] of Object.entries(song.phrases)) {
    if (!Number.isInteger(phrase.steps) || phrase.steps <= 0) errors.push(`phrase "${name}": steps must be a positive integer`);
    phrase.notes.forEach((note, i) => {
      checkNote(song, name, i, note, phrase.steps, errors);
      // A fractional start never matches a whole step, so the note would silently never play.
      if (isFiniteNumber(note.at) && !Number.isInteger(note.at)) errors.push(`phrase "${name}" note ${i}: at ${note.at} must be a whole step`);
    });
  }
  for (const [name, section] of Object.entries(song.sections)) {
    if (!Number.isInteger(section.bars) || section.bars <= 0) errors.push(`section "${name}": bars must be a positive integer`);
    for (const [part, phrase] of Object.entries(section.parts)) {
      if (!isOwn(song.parts, part)) errors.push(`section "${name}": unknown part "${part}"`);
      if (!isOwn(song.phrases, phrase)) errors.push(`section "${name}" part "${part}": unknown phrase "${phrase}"`);
    }
  }
  checkArrangement(song, errors);
  checkBindings(song, errors);
  if (song.delay && !(isPositive(song.delay.steps) && inRange(song.delay.feedback, 0, 1) && (song.delay.cutoff === undefined || isPositive(song.delay.cutoff)))) {
    errors.push("delay: steps and cutoff must be > 0, feedback 0..1");
  }
  if (song.masterCutoff !== undefined && !isPositive(song.masterCutoff)) errors.push("masterCutoff must be > 0");
  return errors;
}
