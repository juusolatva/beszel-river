import type { Random } from "../util/math";
import type { Modulation, Targets } from "./modulation";
import { pitchNumber } from "./song";
import type { ArrangementChoice, Condition, Part, Phrase, Song, SongNote } from "./song";

/** One note to play, in context-clock seconds and MIDI note numbers. */
export interface NoteEvent {
  time: number;
  part: string;
  instrument: string;
  note: number;
  velocity: number;
  /** The note's length, seconds; looped samples release after it. */
  duration: number;
  send: number;
  pan: number;
  glideFrom?: number;
  glideTime?: number;
}

/** What one step needs to turn notes into events. */
interface StepContext {
  time: number;
  stepDuration: number;
  mod: Modulation;
  targets: Targets;
  emit: (event: NoteEvent) => void;
}

/** A part of the playing section with its phrase. */
type ActiveVoice = [name: string, part: Part, phrase: Phrase];

/** The phrase's notes that start on `step` (the phrase loops). */
function notesAt(phrase: Phrase, step: number): SongNote[] {
  const at = step % phrase.steps;
  return phrase.notes.filter((note) => note.at === at && note.at < phrase.steps);
}

/** Most hits kept for the next step; older ones are dropped. */
const MAX_QUEUED_HITS = 8;

/** Same semantics as the modulation module's `conditionHolds`, kept here so the sequencer has no runtime dependency on it. */
function holds(condition: Condition | undefined, values: Modulation["values"]): boolean {
  if (!condition) return true;
  const value = values[condition.source];
  if (condition.above !== undefined && !(value > condition.above)) return false;
  if (condition.below !== undefined && !(value < condition.below)) return false;
  return true;
}

/**
 * Turns a song, modulation and time into note events. It has no timer: the caller says how far to schedule,
 * and each step is emitted exactly once, with the tempo, transposition and chances of that moment.
 */
export class Sequencer {
  private nextStepTime = 0;
  private started = false;
  /** Next arrangement entry to try. */
  private cursor = 0;
  private entryIndex = 0;
  private sectionName = "";
  /** Phrase per part of the playing section; empty while silent. */
  private active: ActiveVoice[] = [];
  private stepInSection = 0;
  private sectionSteps = 0;
  private hits: number[] = [];
  private readonly lastNote = new Map<string, number>();
  private readonly triggerCursor = new Map<string, number>();
  private readonly credits = new Map<string, number[]>();
  private readonly barSteps: number;

  constructor(private readonly song: Song, private readonly random: Random) {
    this.barSteps = Math.max(1, Math.round(song.beatsPerBar * song.stepsPerBeat));
  }

  /** Time of the next unscheduled step. */
  get nextTime(): number {
    return this.nextStepTime;
  }

  /** Index of the arrangement entry now playing. */
  get entry(): number {
    return this.entryIndex;
  }

  /** Name of the section now playing ("" before the first step and in a silent bar). */
  get section(): string {
    return this.sectionName;
  }

  /**
   * The next step plays at `time`. Calling it again (a resync after a gap) moves only the clock: the arrangement
   * position, the step inside the section and queued hits stay, so the song carries on where it was.
   */
  start(time: number): void {
    this.nextStepTime = time;
    this.started = true;
  }

  /** Emits every step from the scheduled-through position up to, not including, `until`, once each. */
  scheduleUntil(until: number, mod: Modulation, targets: Targets, emit: (event: NoteEvent) => void): void {
    if (!this.started) throw new Error("Sequencer.start() must be called before scheduleUntil()");
    this.queueHits(mod.hits);
    const stepDuration = this.stepDurationFor(targets);
    while (this.nextStepTime < until) {
      if (this.stepInSection >= this.sectionSteps) this.beginSection(mod);
      this.playStep({ time: this.nextStepTime, stepDuration, mod, targets, emit });
      this.stepInSection++;
      this.nextStepTime += stepDuration;
    }
  }

  private queueHits(pans: number[]): void {
    for (const pan of pans) {
      this.hits.push(pan);
      if (this.hits.length > MAX_QUEUED_HITS) this.hits.shift();
    }
  }

  /** Read on every call, so a tempo change applies from the next unscheduled step. */
  private stepDurationFor(targets: Targets): number {
    const stepDuration = 60 / (targets.tempo * this.song.stepsPerBeat);
    if (!(stepDuration > 0 && Number.isFinite(stepDuration))) throw new Error(`bad tempo ${targets.tempo}`);
    return stepDuration;
  }

  private beginSection(mod: Modulation): void {
    const entries = this.song.arrangement;
    const loopFrom = this.song.loopFrom ?? 0;
    let index = this.cursor;
    this.stepInSection = 0;
    for (let tries = 0; tries < entries.length; tries++) {
      const entry = entries[index]!;
      const choices = "choose" in entry ? entry.choose : [entry];
      const picked = this.pick(choices, mod);
      const next = index + 1 >= entries.length ? loopFrom : index + 1;
      if (picked) {
        const section = this.song.sections[picked.section]!;
        this.entryIndex = index;
        this.sectionName = picked.section;
        this.sectionSteps = Math.max(1, Math.round(section.bars * this.barSteps));
        this.active = [];
        for (const [part, phrase] of Object.entries(section.parts)) {
          this.active.push([part, this.song.parts[part]!, this.song.phrases[phrase]!]);
        }
        this.cursor = next;
        return;
      }
      index = next;
    }
    // Nothing in the arrangement can play now: a bar of silence, then try again.
    this.cursor = index;
    this.sectionName = "";
    this.sectionSteps = this.barSteps;
    this.active = [];
  }

  /** Weighted random pick among the choices whose condition holds; no random is used for a single candidate. */
  private pick(choices: ArrangementChoice[], mod: Modulation): ArrangementChoice | undefined {
    const candidates = choices.filter((c) => holds(c.when, mod.values) && (c.weight ?? 1) > 0);
    if (candidates.length <= 1) return candidates[0];
    let total = 0;
    for (const c of candidates) total += c.weight ?? 1;
    let roll = this.random() * total;
    for (const c of candidates) {
      roll -= c.weight ?? 1;
      if (roll < 0) return c;
    }
    return candidates[candidates.length - 1];
  }

  private playStep(ctx: StepContext): void {
    this.playScheduled(ctx);
    if (this.hits.length === 0) return;
    const hits = this.hits;
    this.hits = [];
    for (const pan of hits) this.playHit(ctx, pan);
  }

  /** The notes of every free-running part that fall on this step. */
  private playScheduled(ctx: StepContext): void {
    const step = this.stepInSection;
    for (const voice of this.active) {
      const [, part, phrase] = voice;
      if (part.trigger) continue;
      for (const note of notesAt(phrase, step)) this.playNote(ctx, voice, note, undefined);
    }
  }

  /** One hit advances the note cycle of every `pulseHit` part. */
  private playHit(ctx: StepContext, pan: number): void {
    for (const voice of this.active) {
      const [name, part, phrase] = voice;
      if (part.trigger !== "pulseHit" || phrase.notes.length === 0) continue;
      const cursor = this.triggerCursor.get(name) ?? 0;
      this.triggerCursor.set(name, (cursor + 1) % phrase.notes.length);
      this.playNote(ctx, voice, phrase.notes[cursor % phrase.notes.length]!, pan);
    }
  }

  private playNote(ctx: StepContext, voice: ActiveVoice, note: SongNote, hitPan: number | undefined): void {
    const [name, part] = voice;
    const { time, stepDuration, mod, targets, emit } = ctx;
    if (!holds(note.when, mod.values)) return;
    const bound = targets.parts[name];
    const probability = (note.chance ?? 1) * (bound?.chance ?? 1);
    if (probability < 1 && !(this.random() < probability)) return;
    const midi = pitchNumber(this.song, note.pitch, targets.transpose);
    const event: NoteEvent = {
      time,
      part: name,
      instrument: note.instrument ?? part.instrument,
      note: midi,
      velocity: note.velocity ?? 0.8,
      duration: note.length * stepDuration,
      send: note.send ?? bound?.send ?? part.send ?? 0,
      pan: hitPan ?? note.pan ?? this.partPan(name, part, mod),
    };
    const previous = this.lastNote.get(name);
    if (note.glide && previous !== undefined) {
      event.glideFrom = previous;
      event.glideTime = note.glide * stepDuration;
    }
    this.lastNote.set(name, midi);
    emit(event);
  }

  private partPan(name: string, part: Part, mod: Modulation): number {
    if (part.pan !== "stream") return part.pan ?? 0;
    return this.deal(name, mod.streams);
  }

  /** Smooth weighted round-robin: the stream furthest behind its share gets the note. */
  private deal(name: string, streams: Modulation["streams"]): number {
    let total = 0;
    for (const s of streams) total += Math.max(0, s.weight);
    if (streams.length === 0 || !(total > 0)) return 0;
    let credit = this.credits.get(name);
    if (!credit || credit.length !== streams.length) {
      credit = new Array<number>(streams.length).fill(0);
      this.credits.set(name, credit);
    }
    let best = 0;
    for (let i = 0; i < streams.length; i++) {
      credit[i]! += Math.max(0, streams[i]!.weight);
      if (credit[i]! > credit[best]!) best = i;
    }
    credit[best]! -= total;
    return streams[best]!.pan;
  }
}
