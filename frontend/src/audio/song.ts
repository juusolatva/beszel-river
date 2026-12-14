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

// Limits that keep a song from freezing the page or failing to start. A typo in a song (an extra zero) then
// fails validation and the tests instead of a visitor's browser.
/** Fastest tempo, BPM, for the song and any tempo binding; with `MAX_STEPS_PER_BEAT` at most 80 steps per second. */
export const MAX_TEMPO = 300;
export const MAX_STEPS_PER_BEAT = 16;
/** Shortest and longest instrument sample, seconds; the shortest is still a few hundred samples at any rate. */
export const MIN_SAMPLE_SECONDS = 0.01;
export const MAX_SAMPLE_SECONDS = 20;
/** All of a song's rendered samples together, seconds (a `highBase` instrument counts twice). */
export const MAX_TOTAL_SAMPLE_SECONDS = 120;
/** Earliest loop start, seconds: the loop crossfade needs audio before it. */
export const MIN_LOOP_START = 0.01;
/** Notes are clamped to MIDI 0..127; transposition by bindings to this many scale degrees either way. */
export const MAX_TRANSPOSE = 24;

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

const ACCIDENTALS: Record<string, number> = { "": 0, "#": 1, b: -1 };

const NOTE_NAME = /^([A-G])([#b]?)(-?\d+)?$/;

/** Pitch class (0..11) of a note name, with the octave optional; throws on a bad name. */
function parseNote(name: string, octaveRequired: boolean): { pitchClass: number; octave: number } {
  const match = NOTE_NAME.exec(name);
  if (!match || (match[3] !== undefined) !== octaveRequired) throw new Error(`bad note name "${name}"`);
  const octave = match[3] === undefined ? 0 : Number(match[3]);
  return { pitchClass: PITCH_CLASSES[match[1]!]! + ACCIDENTALS[match[2]!]!, octave };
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
const FILTERS = new Set<unknown>(["lowpass", "bandpass", "highpass"]);
const CURVES = new Set<unknown>(["linear", "exp", "smooth"]);
const PART_PARAMS = new Set<unknown>(["gain", "cutoff", "send", "chance"]);
const BINDING_TARGETS = new Set<unknown>(["tempo", "transpose", "masterCutoff", "delayFeedback"]);

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isPositive = (value: unknown): boolean => isFiniteNumber(value) && value > 0;
const isNonNegative = (value: unknown): boolean => isFiniteNumber(value) && value >= 0;
const inRange = (value: unknown, min: number, max: number): boolean => isFiniteNumber(value) && value >= min && value <= max;
const isOwn = (record: object, key: string): boolean => Object.hasOwn(record, key);
/** `value < limit`, except that a limit that is not a number never fails it: a bad limit has its own error. */
const isBelow = (value: number, limit: unknown): boolean => {
  const bound = Number(limit);
  return Number.isNaN(bound) || value < bound;
};
/** `value <= limit`, with the same exception. */
const isAtMost = (value: number, limit: unknown): boolean => {
  const bound = Number(limit);
  return Number.isNaN(bound) || value <= bound;
};
const isPositiveInteger = (value: unknown): boolean => Number.isInteger(value) && (value as number) > 0;

// Optional fields: absent is fine, present must pass the test.
const optionalInRange = (value: unknown, min: number, max: number): boolean => value === undefined || inRange(value, min, max);
const optionalPositive = (value: unknown): boolean => value === undefined || isPositive(value);
const optionalFinite = (value: unknown): boolean => value === undefined || isFiniteNumber(value);
const optionalNonNegative = (value: unknown): boolean => value === undefined || isNonNegative(value);

/** Records `message` under the checker's location unless `ok`. */
type Check = (ok: boolean, message: string) => void;

/** A checker whose messages read `where: message`; every validator below reports through one. */
function checkerFor(errors: string[], where: string): Check {
  return (ok, message) => {
    if (!ok) errors.push(`${where}: ${message}`);
  };
}

function noteNameProblem(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  try {
    const note = noteNumber(name);
    return note >= 0 && note <= 127 ? undefined : `note "${name}" is outside MIDI 0..127`;
  } catch {
    return `bad note name "${name}"`;
  }
}

function checkEnvelope(check: Check, envelope: Envelope): void {
  for (const key of ["attack", "decay", "release"] as const) {
    check(isNonNegative(envelope[key]), `${key} must be a number of seconds >= 0`);
  }
  check(inRange(envelope.sustain, 0, 1), "sustain must be 0..1");
}

function checkLayer(check: Check, layer: OscillatorLayer): void {
  check(isOwn(WAVES, layer.wave), `unknown wave "${String(layer.wave)}"`);
  check(optionalInRange(layer.level, 0, 1), "level must be 0..1");
  check(optionalFinite(layer.detune), "detune must be finite");
  check(layer.octave === undefined || Number.isInteger(layer.octave), "octave must be an integer");
  check(optionalInRange(layer.pulseWidth, 0.05, 0.95), "pulseWidth must be 0.05..0.95");
}

/** 0 <= start < end <= length, all finite. */
function isValidLoop(loop: { start: number; end: number }, length: number): boolean {
  const { start, end } = loop;
  return isFiniteNumber(start) && isFiniteNumber(end) && start >= 0 && start < end && isAtMost(end, length);
}

function checkFilter(where: string, filter: FilterSpec, errors: string[]): void {
  const check = checkerFor(errors, where);
  check(FILTERS.has(filter.type), `unknown filter type "${String(filter.type)}"`);
  check(isPositive(filter.cutoff), "filter cutoff must be > 0");
  check(optionalInRange(filter.resonance, 0.5, 20), "filter resonance must be 0.5..20");
  check(optionalFinite(filter.envelopeOctaves), "envelopeOctaves must be finite");
  if (filter.envelope) checkEnvelope(checkerFor(errors, `${where} filter envelope`), filter.envelope);
}

function checkInstrument(name: string, instrument: Instrument, errors: string[]): void {
  const where = `instrument "${name}"`;
  const check = checkerFor(errors, where);
  if (!Array.isArray(instrument.layers) || instrument.layers.length === 0) check(false, "needs at least one layer");
  else instrument.layers.forEach((layer, i) => checkLayer(checkerFor(errors, `${where} layer ${i}`), layer));
  checkEnvelope(checkerFor(errors, `${where} amp`), instrument.amp);
  check(inRange(instrument.length, MIN_SAMPLE_SECONDS, MAX_SAMPLE_SECONDS), `length must be ${MIN_SAMPLE_SECONDS}..${MAX_SAMPLE_SECONDS} s`);
  if (instrument.loop) check(isValidLoop(instrument.loop, instrument.length), "loop must satisfy 0 <= start < end <= length");
  for (const key of ["base", "highBase"] as const) {
    const problem = noteNameProblem(instrument[key]);
    check(!problem, `${key}: ${problem}`);
  }
  check(optionalInRange(instrument.gain, 0, 1), "gain must be 0..1");
  if (instrument.pitch) check(isFiniteNumber(instrument.pitch.semitones) && isPositive(instrument.pitch.time), "pitch needs finite semitones and time > 0");
  if (instrument.filter) checkFilter(where, instrument.filter, errors);
}

const isLoopStartTooEarly = (start: unknown): boolean => isFiniteNumber(start) && start >= 0 && start < MIN_LOOP_START;

/** When an instrument's envelopes have settled: a loop that starts earlier would repeat an attack or sweep. */
export function settleTime(instrument: Instrument): number {
  const { amp, filter, pitch } = instrument;
  // Optional chaining throughout: this also runs on songs that fail validation elsewhere.
  const ampSettles = (amp?.attack ?? 0) + (amp?.decay ?? 0);
  const filterSettles = filter?.envelope && filter.envelopeOctaves ? filter.envelope.attack + filter.envelope.decay : 0;
  // Five time constants leave under 1 % of the pitch sweep.
  return Math.max(ampSettles, filterSettles, (pitch?.time ?? 0) * 5);
}

/** The crossfade of a looped sample needs audio before the loop start, and the loop must hold the sustain. */
function checkLoopStart(name: string, instrument: Instrument, errors: string[]): void {
  const start = instrument.loop?.start;
  if (isLoopStartTooEarly(start)) {
    errors.push(`instrument "${name}": loop start must be >= ${MIN_LOOP_START} s (the loop crossfade needs audio before it)`);
  }
  const settled = settleTime(instrument);
  if (isFiniteNumber(start) && start < settled) {
    errors.push(`instrument "${name}": loop start must be >= ${settled} s, after its envelopes reach sustain`);
  }
}

/** Rendered seconds of every sample, so a song cannot ask for more memory than a phone should give it. */
function checkSampleBudget(song: Song, errors: string[]): void {
  let total = 0;
  for (const instrument of Object.values(song.instruments)) {
    if (isFiniteNumber(instrument.length)) total += instrument.length * (instrument.highBase ? 2 : 1);
  }
  if (total > MAX_TOTAL_SAMPLE_SECONDS) errors.push(`instruments: ${total} s of samples in all, more than ${MAX_TOTAL_SAMPLE_SECONDS} s`);
}

function checkCondition(check: Check, condition: Condition | undefined): void {
  if (!condition) return;
  check(isOwn(SOURCES, condition.source), `unknown source "${String(condition.source)}" in condition`);
  for (const key of ["above", "below"] as const) {
    check(optionalFinite(condition[key]), `condition ${key} must be finite`);
  }
}

function checkPitch(check: Check, pitch: Pitch): void {
  if (typeof pitch === "string") {
    const problem = noteNameProblem(pitch);
    check(!problem, String(problem));
    return;
  }
  check(Number.isInteger(pitch.degree) && pitch.degree >= 1, "degree must be an integer >= 1");
  check(Number.isInteger(pitch.octave) && pitch.octave >= -1 && pitch.octave <= 9, "octave must be an integer -1..9");
  check(pitch.shift === undefined || inRange(pitch.shift, -12, 12), "shift must be -12..12");
}

function checkNote(song: Song, note: SongNote, steps: number, check: Check): void {
  check(isFiniteNumber(note.at) && note.at >= 0 && isBelow(note.at, steps), `at ${String(note.at)} is outside 0..${steps - 1}`);
  check(isPositive(note.length), "length must be > 0");
  checkPitch(check, note.pitch);
  check(note.instrument === undefined || isOwn(song.instruments, note.instrument), `unknown instrument "${note.instrument}"`);
  for (const key of ["velocity", "send", "chance"] as const) {
    check(optionalInRange(note[key], 0, 1), `${key} must be 0..1`);
  }
  check(optionalInRange(note.pan, -1, 1), "pan must be -1..1");
  check(optionalNonNegative(note.glide), "glide must be >= 0");
  checkCondition(check, note.when);
  // A fractional start never matches a whole step, so the note would silently never play.
  check(!isFiniteNumber(note.at) || Number.isInteger(note.at), `at ${String(note.at)} must be a whole step`);
}

function checkPart(song: Song, name: string, part: Part, errors: string[]): void {
  const check = checkerFor(errors, `part "${name}"`);
  check(isOwn(song.instruments, part.instrument), `unknown instrument "${part.instrument}"`);
  for (const key of ["gain", "send"] as const) {
    check(optionalInRange(part[key], 0, 1), `${key} must be 0..1`);
  }
  check(optionalPositive(part.cutoff), "cutoff must be > 0");
  check(part.pan === undefined || part.pan === "stream" || inRange(part.pan, -1, 1), 'pan must be -1..1 or "stream"');
  check(part.trigger === undefined || part.trigger === "pulseHit", `unknown trigger "${String(part.trigger)}"`);
}

const isIndexUpTo = (value: unknown, last: number): boolean => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= last;

function checkChoice(song: Song, check: Check, choice: ArrangementChoice): void {
  check(isOwn(song.sections, choice.section), `unknown section "${choice.section}"`);
  check(optionalNonNegative(choice.weight), "weight must be >= 0");
  checkCondition(check, choice.when);
}

function checkEntry(song: Song, where: string, entry: ArrangementEntry, errors: string[]): void {
  if (!("choose" in entry)) return checkChoice(song, checkerFor(errors, where), entry);
  const choices = entry.choose;
  checkerFor(errors, where)(choices.length > 0, "choose must not be empty");
  choices.forEach((choice, j) => checkChoice(song, checkerFor(errors, `${where} choice ${j}`), choice));
}

function checkArrangement(song: Song, errors: string[]): void {
  if (!Array.isArray(song.arrangement) || song.arrangement.length === 0) {
    errors.push("arrangement: must not be empty");
    return;
  }
  song.arrangement.forEach((entry, i) => checkEntry(song, `arrangement entry ${i}`, entry, errors));
  const last = song.arrangement.length - 1;
  if (!(song.loopFrom === undefined || isIndexUpTo(song.loopFrom, last))) {
    errors.push(`loopFrom: ${String(song.loopFrom)} is outside the arrangement (0..${last})`);
  }
}

function checkBindingTarget(song: Song, check: Check, target: BindingTarget): void {
  if (typeof target === "object") {
    check(isOwn(song.parts, target.part), `unknown part "${target.part}"`);
    check(PART_PARAMS.has(target.param), `unknown part parameter "${String(target.param)}"`);
  } else {
    check(BINDING_TARGETS.has(target), `unknown target "${String(target)}"`);
  }
}

function checkBinding(song: Song, check: Check, binding: Binding): void {
  check(isOwn(SOURCES, binding.source), `unknown source "${String(binding.source)}"`);
  checkBindingTarget(song, check, binding.target);
  const [low, high] = binding.range ?? [];
  const finiteRange = isFiniteNumber(low) && isFiniteNumber(high);
  check(finiteRange, "range must be two finite numbers");
  check(!finiteRange || binding.curve !== "exp" || (low! > 0 && high! > 0), "an exp range must be > 0 at both ends");
  check(binding.curve === undefined || CURVES.has(binding.curve), `unknown curve "${String(binding.curve)}"`);
}

function checkPhrase(song: Song, name: string, phrase: Phrase, errors: string[]): void {
  checkerFor(errors, `phrase "${name}"`)(isPositiveInteger(phrase.steps), "steps must be a positive integer");
  phrase.notes.forEach((note, i) => checkNote(song, note, phrase.steps, checkerFor(errors, `phrase "${name}" note ${i}`)));
}

function checkSection(song: Song, name: string, section: Section, errors: string[]): void {
  const check = checkerFor(errors, `section "${name}"`);
  check(isPositiveInteger(section.bars), "bars must be a positive integer");
  for (const [part, phrase] of Object.entries(section.parts)) {
    check(isOwn(song.parts, part), `unknown part "${part}"`);
    checkerFor(errors, `section "${name}" part "${part}"`)(isOwn(song.phrases, phrase), `unknown phrase "${phrase}"`);
  }
}

/** Integers 0..11, ascending, starting with 0. */
function isValidScale(scale: readonly number[]): boolean {
  return scale.length > 0 && scale[0] === 0 && scale.every((s, i) => Number.isInteger(s) && s >= 0 && s <= 11 && (i === 0 || s > scale[i - 1]!));
}

function checkTiming(song: Song, errors: string[]): void {
  for (const key of ["tempo", "stepsPerBeat", "beatsPerBar"] as const) {
    if (!isPositive(song[key])) errors.push(`${key} must be a positive number`);
  }
  if (isFiniteNumber(song.tempo) && song.tempo > MAX_TEMPO) errors.push(`tempo must be at most ${MAX_TEMPO}`);
  if (isFiniteNumber(song.stepsPerBeat) && song.stepsPerBeat > MAX_STEPS_PER_BEAT) errors.push(`stepsPerBeat must be at most ${MAX_STEPS_PER_BEAT}`);
}

function checkKey(song: Song, errors: string[]): void {
  try {
    parseNote(song.root, false);
  } catch {
    errors.push(`root: bad note name "${song.root}" (a name without octave, such as "D" or "F#")`);
  }
  const scale = song.scale;
  if (typeof scale === "string") {
    if (!isOwn(SCALES, scale)) errors.push(`scale: unknown scale "${scale}"`);
  } else if (!isValidScale(scale)) {
    errors.push("scale: numbers must be integers in 0..11, ascending, starting with 0");
  }
}

function checkDelay(delay: Song["delay"], errors: string[]): void {
  if (!delay) return;
  const valid = isPositive(delay.steps) && inRange(delay.feedback, 0, 1) && optionalPositive(delay.cutoff);
  if (!valid) errors.push("delay: steps and cutoff must be > 0, feedback 0..1");
}

/** Checks a song and returns what is wrong, each message naming where; an empty list means it is valid. Note and entry indexes count from 0. */
export function validateSong(song: Song): string[] {
  const errors: string[] = [];
  for (const [name, instrument] of Object.entries(song.instruments)) checkLoopStart(name, instrument, errors);
  checkSampleBudget(song, errors);
  checkTiming(song, errors);
  checkKey(song, errors);
  for (const [name, instrument] of Object.entries(song.instruments)) checkInstrument(name, instrument, errors);
  for (const [name, part] of Object.entries(song.parts)) checkPart(song, name, part, errors);
  for (const [name, phrase] of Object.entries(song.phrases)) checkPhrase(song, name, phrase, errors);
  for (const [name, section] of Object.entries(song.sections)) checkSection(song, name, section, errors);
  checkArrangement(song, errors);
  (song.bindings ?? []).forEach((binding, i) => checkBinding(song, checkerFor(errors, `binding ${i}`), binding));
  checkDelay(song.delay, errors);
  if (!optionalPositive(song.masterCutoff)) errors.push("masterCutoff must be > 0");
  return errors;
}
