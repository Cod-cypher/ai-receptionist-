import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CallEventType } from '@towai/shared';

import { linearToMulaw } from '../../audio/g711';
import { MIN_VOICED_RMS, QUIET_VOICED_RMS, SpeechGauge, VoiceLevel, frameRms, gaugeFloor } from '../../audio/speech-gauge';
import {
  BARGE_IN_VOICED_MS,
  DEFERRED_TIMER,
  ENDPOINT_MAX_MS,
  HOLD_MAX_MS,
  HOLD_RESUME_SILENCE_MS,
  HOLD_TIMER,
  OVERLAP_TRANSCRIPT_WAIT_MS,
  PLAY_THROUGH_VOICED_MS,
  TALKED_OVER_MS,
  endpointMs,
  endpoints,
  holdPhase,
  holdsPlayback,
  initialFloor,
  isCallerSpeaking,
  isCallerTalking,
  isSounding,
  SOUNDING_VOICED_MS,
  isHeld,
  isHolding,
  isOverlap,
  lastSoundAt,
  overlapKeys,
  overlapsWaiting,
  pauses,
  speechBeganAt,
  spokeOverSilence,
  step,
  voiceBar,
  type FloorEffect,
  type FloorEvent,
  type FloorState,
  type FloorStep,
  type StoppedReply,
} from './floor';
import {
  heardPortion,
  initialPlayback,
  isPaused,
  isPlaying,
  itemOf,
  step as playbackStep,
  type PlaybackEffect,
  type PlaybackEvent,
  type PlaybackState,
  type StopReason,
} from './playback';

/**
 * The floor machine: events in, effects out. Most of these mirror a test of
 * the gateway (realtime-voice.gateway.test.ts), which is the record of what
 * the gateway's barge-in code did before the machine took its place, and of
 * what the gateway does with the machine now; each says which. The last block
 * runs long made-up calls through the machine and through the gateway's own
 * methods as they were, copied out below, and holds the two together.
 *
 * The floor asks things of playback and is told things back, so it is driven
 * here the way the gateway drives it: by a shell that carries its effects to
 * the playback machine itself, the real one, and comes back with the
 * answers.
 */

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Array.isArray(value) ? value : Object.values(value)) {
      if (inner && typeof inner === 'object') deepFreeze(inner);
    }
  }
  return value;
}

/**
 * One step, held to being pure: the state and the event are frozen all the
 * way down, so a write to either throws, and the step is taken twice to see
 * that the same state and event give the same result.
 */
function once(state: FloorState, event: FloorEvent): FloorStep {
  deepFreeze(state);
  deepFreeze(event);
  const first = step(state, event);
  same(step(state, event), first);
  return first;
}

/**
 * `expect(actual).toEqual(expected)`, for a comparison made at every step of
 * a long call: the quick look first, and the matcher, with its account of the
 * difference, only when there is one.
 */
function same(actual: unknown, expected: unknown): void {
  if (!isDeepStrictEqual(actual, expected)) expect(actual).toEqual(expected);
}

type Effect<T extends FloorEffect['type']> = Extract<FloorEffect, { type: T }>;
const of = <T extends FloorEffect['type']>(effects: FloorEffect[], type: T): Effect<T>[] =>
  effects.filter((effect): effect is Effect<T> => effect.type === type);
const types = (effects: FloorEffect[]) => effects.map((effect) => effect.type);

/** An event without its time: the shell below stamps it. */
type Timeless<E> = E extends unknown ? Omit<E, 'at'> : never;
type Input = Timeless<FloorEvent>;

/** The caller's audio as the gateway's tests have it: full-scale μ-law (speech) and digital silence, by the level of a frame. */
const LOUD = frameRms(Buffer.alloc(160, 0x00));
const QUIET = frameRms(Buffer.alloc(160, 0xff));
/** A caller whose voice sits under the usual bar: level about 200. */
const SOFT = (() => {
  const frame = Buffer.alloc(160);
  for (let i = 0; i < frame.length; i += 1) frame[i] = linearToMulaw(280 * Math.sin((2 * Math.PI * 440 * i) / 8000));
  return frameRms(frame);
})();

const GREETING = 'Thanks for calling Liberty Towing. How can I help?';

/**
 * What the gateway will be to the machine, with Twilio and the model as the
 * gateway's tests have them. It stores each new state before carrying out any
 * effect, carries the effects out in order, sends the floor's `playback.*`
 * effects to the playback machine and comes back with what that answers,
 * keeps the timers, and stands in for the rest of the call: whether a reply
 * is being generated, the idle check, the caller's words.
 *
 * Everything that would reach the outside is written to `out` as a line of
 * text, in the order it would happen.
 */
class Call {
  floor: FloorState = initialFloor();
  playback: PlaybackState = initialPlayback();
  now = 1_000_000;
  /** Every effect of the floor carried out, in order. */
  readonly log: FloorEffect[] = [];
  out: string[] = [];

  /** The rest of the call, as the gateway holds it. */
  responding = false;
  toolsRunning = false;
  replyOwed = false;
  ending = false;
  goodbyeSaid = false;
  closed = false;
  /** The response under way. */
  response: string | null = null;
  turnEndedAt: number | null = null;
  /** The responses begun since the caller's latest turn ended (the gateway's `turnReplies`): only one of these can be its reply. */
  turnReplies: string[] = [];
  callerTurns = 0;
  /** The quiet on the line is being timed (the gateway's `noInputTimer`). */
  quietTimed = false;
  /** The latest turn's timing, as `turn.measured` gave it. */
  timing: { lastSoundAt: number | null; endpointMs: number | null } | null = null;
  readonly callerText = new Map<string, string | null>();
  readonly readBacks = new Set<string>();
  readonly asks = new Map<string, { action: string; turn: number }>();
  /** The timers running, by name, and when each is due. */
  readonly timers = new Map<string, number>();
  /** The reply machine's part, when a test needs it to do something: an overlap has been handed on. */
  onOverlap: ((said: string, known: boolean) => void) | null = null;

  private readonly marksSent: string[] = [];
  private echoed = 0;
  private responses = 0;
  private readonly trailed: Array<{ event: string; payload: Record<string, unknown> }> = [];

  /** Sends the floor an event, stamped with the time, and returns every effect carried out because of it, nested steps included. */
  send(event: Input): FloorEffect[] {
    const from = this.log.length;
    const result = once(this.floor, { ...event, at: this.now } as FloorEvent);
    this.floor = result.state;
    for (const [index, effect] of result.effects.entries()) {
      if (effect.type === 'overlap.due') expect(index).toBe(result.effects.length - 1);
      if (effect.type === 'turn.measured') expect(index).toBe(0);
      this.carryOut(effect);
    }
    return this.log.slice(from);
  }

  private carryOut(effect: FloorEffect): void {
    this.log.push(effect);
    switch (effect.type) {
      case 'timer.arm':
        // One timer of a name at a time.
        expect(this.timers.has(effect.name)).toBe(false);
        this.timers.set(effect.name, this.now + effect.ms);
        this.out.push(`timer+ ${effect.name} ${effect.ms}`);
        break;
      case 'timer.clear':
        // Only a running timer is ever cleared: never one that fired, never one twice.
        expect(this.timers.delete(effect.name)).toBe(true);
        this.out.push(`timer- ${effect.name}`);
        break;
      case 'quiet.clear':
        this.quietTimed = false;
        this.out.push('quiet-');
        break;
      case 'playback.pause':
        this.play({ type: 'pause' });
        break;
      case 'playback.resume': {
        const done = this.play({ type: 'resume', turnEndedAt: this.turnEndedAt, lastSoundAt: effect.lastSoundAt, replies: this.turnReplies }).at(-1);
        expect(done?.type).toBe('resume.done');
        if (done?.type === 'resume.done') this.send({ type: 'resume.done', resumedMs: done.resumedMs });
        break;
      }
      case 'playback.stop': {
        // stopSpeaking: the reply under way is cancelled first.
        if (this.responding) this.out.push('cancel');
        const stopped: StoppedReply[] = [];
        for (const settled of this.play({ type: 'stop', reason: effect.reason })) {
          if (settled.type !== 'reply.settled') continue;
          const ask = settled.responseId ? this.asks.get(settled.responseId) : undefined;
          stopped.push({
            text: settled.text,
            bytesPlayed: settled.bytesPlayed,
            bytesReceived: settled.bytesReceived,
            readBack: Boolean(settled.responseId && this.readBacks.has(settled.responseId)),
            ...(ask ? { ask } : {}),
          });
        }
        this.send({ type: 'stop.done', stopped });
        break;
      }
      case 'trail':
        // logEvent stamps the caller turn.
        this.trailed.push({ event: effect.event, payload: { ...effect.payload, turn: this.callerTurns } });
        this.out.push(`trail ${effect.event} ${JSON.stringify(effect.payload)} turn=${this.callerTurns}`);
        break;
      case 'operation':
        this.out.push(`op ${JSON.stringify(effect.op)}`);
        break;
      case 'ask.unheard':
        this.out.push(`takeBack ${effect.action} ${effect.turn}`);
        break;
      case 'idle.check':
        this.checkIdle();
        break;
      case 'turn.measured':
        this.timing = { lastSoundAt: effect.lastSoundAt, endpointMs: effect.endpointMs };
        this.out.push(`measured ${JSON.stringify([effect.lastSoundAt, effect.endpointMs])}`);
        break;
      case 'turn.start':
        this.out.push(`startTurn ${effect.key}${effect.unheard ? ' unheard' : ''}`);
        break;
      case 'settle.due':
        this.send({ type: 'settle' });
        break;
      case 'overlap.due':
        this.overlapCheck(effect.waited);
        break;
      case 'overlap.heard': {
        const said = effect.keys
          .map((key) => this.callerText.get(key))
          .filter((text): text is string => Boolean(text))
          .join(' ')
          .trim();
        this.out.push(`overlap ${JSON.stringify({ keys: effect.keys, said, known: effect.known })}`);
        this.onOverlap?.(said, effect.known);
        break;
      }
    }
  }

  /** Sends the playback machine an event and carries out what it asks, as the gateway will. */
  play(event: Timeless<PlaybackEvent>): PlaybackEffect[] {
    const result = playbackStep(this.playback, { ...event, at: this.now } as PlaybackEvent);
    this.playback = result.state;
    for (const effect of result.effects) {
      switch (effect.type) {
        case 'timing.replyReached':
          // The top of sendAudio: the wait is over, and the last sound is spent.
          this.turnEndedAt = null;
          this.send({ type: 'wait.over' });
          this.out.push(
            `reached ${effect.key} ${JSON.stringify({ afterTurnMs: effect.afterTurnMs, ...(effect.afterLastSoundMs !== undefined ? { afterLastSoundMs: effect.afterLastSoundMs } : {}) })}`,
          );
          break;
        case 'audio.send':
          // afterPlayback: the reply they spoke over the silence of is reaching them after all.
          if (spokeOverSilence(this.floor) && itemOf(this.playback, effect.key)?.synthetic === false) this.send({ type: 'reply.sent' });
          this.out.push(`send ${effect.key} ${effect.from} ${effect.to}`);
          break;
        case 'mark.send':
          this.marksSent.push(effect.name);
          this.out.push(`mark ${effect.name}`);
          break;
        case 'audio.clear':
          this.out.push('clear');
          break;
        case 'rewind.due':
          // The clear is done: the playback machine winds its ledger back.
          this.play({ type: 'rewind' });
          break;
        case 'model.truncate':
          this.out.push(`truncate ${effect.key} ${effect.audioEndMs}`);
          break;
        case 'reply.settled':
          this.out.push(`settled ${JSON.stringify([effect.key, effect.text, effect.stopped, effect.bytesPlayed, effect.bytesReceived])}`);
          break;
        case 'idle.check':
          this.checkIdle();
          break;
        default:
          break;
      }
    }
    return result.effects;
  }

  /** The gateway's checkIdle, reading the floor through its selectors. */
  checkIdle(): void {
    if (this.closed || this.responding || this.toolsRunning || isPlaying(this.playback)) return;
    if (this.replyOwed) return;
    if (isHeld(this.floor)) return;
    if (this.ending) {
      if (this.goodbyeSaid) this.out.push('hangup');
      return;
    }
    if (overlapsWaiting(this.floor)) {
      this.out.push('idle: overlaps');
      this.overlapCheck(false);
      return;
    }
    this.quietTimed = true;
    this.out.push('quiet+');
  }

  /** In the place of answerDeferred: the floor is told what it needs to know of the rest of the call. */
  overlapCheck(waited: boolean): FloorEffect[] {
    return this.send({
      type: 'overlap.check',
      waited,
      playing: isPlaying(this.playback),
      responding: this.responding,
      toolsRunning: this.toolsRunning,
      wordsKnown: overlapKeys(this.floor).every((key) => this.callerText.has(key)),
    });
  }

  /** A timer goes off. It must be running, and is forgotten as it fires. */
  fire(name: string): FloorEffect[] {
    expect(this.timers.delete(name)).toBe(true);
    return this.send({ type: 'timer.fired', name });
  }

  /** Time passes, and the timers that come due go off, earliest first. */
  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.timers].sort((a, b) => a[1] - b[1])[0];
      if (!due || due[1] > until) break;
      this.now = due[1];
      this.fire(due[0]);
    }
    this.now = until;
  }

  /* The caller, as OpenAI and Twilio report them. */

  speechStarted(): FloorEffect[] {
    return this.send({ type: 'speech.started', playing: isPlaying(this.playback), responding: this.responding });
  }

  speechStopped(durationMs: number, saving = false): FloorEffect[] {
    return this.send({ type: 'speech.stopped', durationMs, ...(saving ? { saving } : {}) });
  }

  /** One frame of the caller's audio, at this level. */
  frame(rms: number, ms = 20): FloorEffect[] {
    return this.send({ type: 'frame', rms, ms, playing: isPlaying(this.playback) });
  }

  /** `ms` of the caller's audio at one level, a frame every `tick` ms of the clock (0: the clock stands still, as in the gateway's tests). */
  callerAudio(rms: number, ms: number, tick = 20): FloorEffect[] {
    const from = this.log.length;
    for (let i = 0; i < ms / 20; i += 1) {
      if (tick > 0) this.advance(tick);
      this.frame(rms);
    }
    return this.log.slice(from);
  }

  /** The gateway's callerTurn: its own part, then the floor's. */
  callerTurn(key: string): FloorEffect[] {
    this.callerTurns += 1;
    this.turnEndedAt = this.now;
    this.turnReplies = [];
    return this.send({ type: 'caller.turn', key });
  }

  /** The transcriber answers for a caller turn (resolveLine, as far as the floor comes into it). */
  transcribed(key: string, text: string | null): FloorEffect[] {
    this.callerText.set(key, text);
    return isOverlap(this.floor, key) ? this.overlapCheck(false) : [];
  }

  /* The model, as the gateway's tests have it. */

  /** The model starts a response (onResponseStarted). */
  begin(): string {
    const id = `resp-${++this.responses}`;
    this.responding = true;
    this.response = id;
    this.turnReplies.push(id);
    this.replyOwed = false;
    this.quietTimed = false;
    return id;
  }

  words(key: string, text: string): void {
    this.play({ type: 'words.received', key, responseId: this.response, text });
  }

  audio(key: string, bytes = 1600): void {
    // forwardAudio: a message that begins while the caller is talking, with no hold judging them.
    if ((isCallerTalking(this.floor) || isSounding(this.floor)) && !isHeld(this.floor)) {
      if (!this.closed && (itemOf(this.playback, key)?.bytesReceived ?? 0) === 0) this.send({ type: 'reply.begins' });
    }
    this.play({
      type: 'audio.received',
      key,
      responseId: this.response,
      bytes,
      open: !this.closed,
      turnEndedAt: this.turnEndedAt,
      lastSoundAt: lastSoundAt(this.floor),
      replies: this.turnReplies,
    });
  }

  /** The response is done (responseDone, as far as playback and the idle check go). */
  done(id: string): void {
    this.responding = false;
    if (this.response === id) this.response = null;
    if (this.ending) this.goodbyeSaid = true;
    this.play({ type: 'response.done', responseId: id });
    this.checkIdle();
  }

  /** The model starts a response, says `text` as `chunks` × 0.2 s of audio, and optionally finishes. */
  say(key: string, text: string, options: { chunks?: number; finish?: boolean } = {}): string {
    const id = this.begin();
    this.words(key, text);
    for (let i = 0; i < (options.chunks ?? 1); i += 1) this.audio(key);
    if (options.finish !== false) this.done(id);
    return id;
  }

  /** A filler line the gateway plays from a recording. Never on top of the caller (playFiller). */
  filler(text: string, bytes: number): boolean {
    if (isPlaying(this.playback) || isHolding(this.floor) || isCallerTalking(this.floor)) return false;
    this.play({ type: 'recording.played', kind: 'filler', text, bytes });
    return true;
  }

  /** Twilio reporting that playback reached the next `n` marks (all by default). */
  echo(n = Infinity): void {
    const marks = this.marksSent.slice(this.echoed);
    for (const name of marks.slice(0, n)) {
      this.echoed += 1;
      this.play({ type: 'mark.echoed', name });
    }
  }

  /** The stream closes (finish). */
  teardown(): FloorEffect[] {
    this.closed = true;
    this.quietTimed = false;
    const effects = this.send({ type: 'teardown' });
    this.play({ type: 'teardown' });
    return effects;
  }

  /* What a test looks at. */

  /** How many of one thing reached the outside: `clear`, `media`, `cancel`, `truncate`. */
  count(what: 'clear' | 'media' | 'cancel' | 'truncate'): number {
    if (what === 'media') return this.out.filter((line) => line.startsWith('send ')).length;
    if (what === 'truncate') return this.out.filter((line) => line.startsWith('truncate ')).length;
    return this.out.filter((line) => line === what).length;
  }

  /** The events of one kind on the trail, as logEvent would write them. */
  trail(event: string): Array<Record<string, unknown>> {
    return this.trailed.filter((entry) => entry.event === event).map((entry) => entry.payload);
  }

  /** The turns handed to the reply machine as ordinary turns. */
  get started(): string[] {
    return of(this.log, 'turn.start').map((effect) => effect.key);
  }
}

/** A call whose greeting has been spoken and fully heard. */
function greeted(): Call {
  const call = new Call();
  call.say('greet', GREETING);
  call.echo();
  return call;
}

/** The caller says a short word over the receptionist, then goes quiet: too short to pause for, the reply plays through it. */
function briefOverlap(call: Call): void {
  call.speechStarted();
  call.callerAudio(LOUD, 200);
  call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
}

/** The caller says a word or two over the receptionist, then goes quiet: long enough to pause for, and the reply resumes. */
function pausedOverlap(call: Call): void {
  call.speechStarted();
  call.callerAudio(LOUD, 400);
  call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
}

describe('the thresholds', () => {
  it("are the gateway's", () => {
    expect([BARGE_IN_VOICED_MS, PLAY_THROUGH_VOICED_MS, HOLD_RESUME_SILENCE_MS, HOLD_MAX_MS, TALKED_OVER_MS, ENDPOINT_MAX_MS, OVERLAP_TRANSCRIPT_WAIT_MS]).toEqual([
      450, 300, 300, 1_200, 1_500, 10_000, 1_500,
    ]);
    // The names the gateway's own timers are journalled under.
    expect([HOLD_TIMER, DEFERRED_TIMER]).toEqual(['hold', 'deferred']);
  });
});

describe('barge-in', () => {
  // gateway: "barge-in > stops the reply, clears Twilio, and truncates the model's memory to what was heard"
  it("stops the reply, clears Twilio, and truncates the model's memory to what was heard", () => {
    const call = greeted();
    call.say('a1', 'Can you tell me the nearest exit', { chunks: 2, finish: false });
    call.echo(2); // the caller heard the first 0.2 s of 0.4 s

    // Nothing stops at the onset, or for a short sound: the hold only watches.
    expect(call.speechStarted()).toEqual([{ type: 'quiet.clear' }, { type: 'timer.arm', name: 'hold', ms: 1_200 }]);
    expect(holdPhase(call.floor)).toBe('watching');
    expect(call.callerAudio(LOUD, PLAY_THROUGH_VOICED_MS - 20)).toEqual([]);
    expect(call.count('clear')).toBe(0);
    // Playback stops once the sound has gone on, but the reply is only given
    // up once the caller has clearly taken the floor.
    expect(call.callerAudio(LOUD, 20)).toEqual([{ type: 'playback.pause' }]);
    expect(holdPhase(call.floor)).toBe('paused');
    expect(call.count('clear')).toBe(1);
    expect(call.count('cancel')).toBe(0);

    const effects = call.callerAudio(LOUD, BARGE_IN_VOICED_MS - PLAY_THROUGH_VOICED_MS);
    expect(types(effects)).toEqual(['timer.clear', 'playback.stop', 'trail']);
    expect(holdPhase(call.floor)).toBeNull();
    expect(call.count('cancel')).toBe(1);
    expect(call.out).toContain('truncate a1 200');
    // The whole line, settled as interrupted: how much was heard is in the event.
    expect(call.out).toContain(`settled ${JSON.stringify(['a1', 'Can you tell me the nearest exit', 'interrupted', 1600, 3200])}`);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([
      { heardMs: 200, text: 'Can you tell me the nearest exit', heard: 'Can you tell', holdMs: 460, voicedMs: 460, via: 'gauge', loudestRms: Math.round(LOUD), minVoicedRms: 250, turn: 0 },
    ]);
    // The keys in the order the gateway writes them.
    expect(Object.keys(of(effects, 'trail')[0]!.payload)).toEqual(['heardMs', 'text', 'heard', 'holdMs', 'voicedMs', 'via', 'loudestRms', 'minVoicedRms']);

    // Audio still arriving for the stopped reply does not reach the caller.
    const media = call.count('media');
    call.audio('a1');
    expect(call.count('media')).toBe(media);

    // The interruption is a normal caller turn: it is the reply machine's to answer.
    expect(types(call.callerTurn('c1'))).toEqual(['turn.measured', 'turn.start']);
    expect(call.started).toEqual(['c1']);
  });

  // gateway: "barge-in > tells the backend how much of the read-back the caller heard when they speak over it"
  it('tells the backend how much of the read-back the caller heard when they speak over it', () => {
    const call = greeted();
    const readBack = 'So that is a semi truck, broken down on I-95 at exit 42, and it does not roll. The number is 8 1 7, 4 0 9, 8 4 0 8. Is that all correct?';
    const id = call.begin();
    call.readBacks.add(id);
    call.words('rb', readBack);
    for (let i = 0; i < 4; i += 1) call.audio('rb');
    call.echo(2); // a quarter of it heard

    call.speechStarted();
    const effects = call.callerAudio(LOUD, BARGE_IN_VOICED_MS);

    const heard = heardPortion(readBack, 1600, 6400);
    expect(heard).not.toBe('');
    expect(of(effects, 'operation')).toEqual([{ type: 'operation', op: { kind: 'read_back_cut', heard } }]);
    // After the record of the interruption, as the gateway sends it.
    expect(types(effects).slice(-2)).toEqual(['trail', 'operation']);
    expect(of(effects, 'ask.unheard')).toEqual([]);
  });

  describe('a caller who speaks softly', () => {
    // A real call: the caller's voice sat under the usual bar. Each time they
    // spoke over a reply the gauge heard 0 ms of voice, and the reply talked
    // over them while OpenAI heard them speak for two seconds.
    function speaksOverReply(call: Call): void {
      call.say('a1', 'Where exactly on I-95 are you, the nearest exit or a mile marker?', { chunks: 6, finish: false });
      call.echo(2);
      call.speechStarted();
      call.callerAudio(SOFT, BARGE_IN_VOICED_MS + 200);
    }

    // gateway: "a caller who speaks softly > is talked over before their level is known, and the trail says so"
    it('is talked over before their level is known, and the trail says so', () => {
      expect(SOFT).toBeGreaterThan(QUIET_VOICED_RMS);
      expect(SOFT).toBeLessThan(MIN_VOICED_RMS);
      const call = greeted();
      speaksOverReply(call);
      expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ voicedMs: 0, minVoicedRms: 250, playedThrough: true })]);
      expect(call.count('cancel')).toBe(0);

      const effects = call.speechStopped(1_500);
      expect(effects).toEqual([
        { type: 'trail', event: CallEventType.TALKED_OVER, payload: { spokenMs: 1_500, voicedMs: 0, loudestRms: Math.round(SOFT), minVoicedRms: 250 } },
      ]);
      expect(Object.keys(of(effects, 'trail')[0]!.payload)).toEqual(['spokenMs', 'voicedMs', 'loudestRms', 'minVoicedRms']);
      expect(isHolding(call.floor)).toBe(false);
    });

    // gateway: "a caller who speaks softly > is heard over a reply once they have spoken alone"
    it('is heard over a reply once they have spoken alone', () => {
      const call = greeted();
      // The caller's first turn, with the receptionist silent: their level is learned.
      call.speechStarted();
      call.callerAudio(SOFT, 1_000);
      call.speechStopped(1_000);
      call.callerTurn('c1');
      expect(voiceBar(call.floor)).toBe(QUIET_VOICED_RMS);

      speaksOverReply(call);
      expect(call.count('cancel')).toBe(1);
      expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ via: 'gauge', minVoicedRms: 120, voicedMs: 460 })]);
    });

    it('is not learned from while the receptionist is speaking, or while a hold is on', () => {
      const call = greeted();
      call.say('a1', 'Where exactly on I-95 are you?', { chunks: 6, finish: false });
      call.echo(2);
      // No onset from OpenAI: the receptionist's own voice may be all there is in the line.
      call.callerAudio(SOFT, 1_000);
      call.speechStarted();
      call.callerAudio(SOFT, 1_000);
      expect(voiceBar(call.floor)).toBe(MIN_VOICED_RMS);
      expect(call.floor.voice.levels).toEqual([]);
    });
  });

  // gateway: "barge-in > tells the backend a question was not asked when the caller spoke before hearing it"
  it('tells the backend a question was not asked when the caller spoke before hearing it', () => {
    const call = greeted();
    call.callerTurn('c1');
    const id = call.begin();
    call.asks.set(id, { action: 'ASK_LOCATION_DETAIL', turn: 1 });
    call.words('a1', 'Where exactly on I-95 are you, the nearest exit or a mile marker?');
    for (let i = 0; i < 4; i += 1) call.audio('a1');
    call.echo(2);

    call.speechStarted();
    const effects = call.callerAudio(LOUD, BARGE_IN_VOICED_MS);

    expect(of(effects, 'ask.unheard')).toEqual([{ type: 'ask.unheard', action: 'ASK_LOCATION_DETAIL', turn: 1 }]);
    expect(of(effects, 'operation')).toEqual([]);
  });

  // gateway: "barge-in > says nothing to the backend about a question the caller heard before speaking"
  it('says nothing to the backend about a question the caller heard before speaking', () => {
    const call = greeted();
    call.callerTurn('c1');
    const id = call.begin();
    call.asks.set(id, { action: 'ASK_LOCATION_DETAIL', turn: 1 });
    call.words('a1', 'Where on I-95? Take your time.');
    for (let i = 0; i < 4; i += 1) call.audio('a1');
    call.echo(4); // the question heard, the rest not

    call.speechStarted();
    const effects = call.callerAudio(LOUD, BARGE_IN_VOICED_MS);

    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ heard: 'Where on I-95?' })]);
    expect(of(effects, 'ask.unheard')).toEqual([]);
  });

  it('takes back no ask for a stopped line that asked nothing', () => {
    const call = greeted();
    const id = call.begin();
    call.asks.set(id, { action: 'ASK_LOCATION_DETAIL', turn: 0 });
    call.words('a1', 'Okay, one moment while I note that down for the driver.');
    for (let i = 0; i < 4; i += 1) call.audio('a1');
    call.speechStarted();
    expect(of(call.callerAudio(LOUD, BARGE_IN_VOICED_MS), 'ask.unheard')).toEqual([]);
  });

  // gateway: "barge-in > talks straight through a short sound, and cuts no hole in its own sentence"
  it('talks straight through a short sound, and cuts no hole in its own sentence', () => {
    // The real call (5176f4be): a 200 ms sound stopped playback at its onset,
    // and the safety line carried on 605 ms later with a hole in the middle.
    const call = greeted();
    const id = call.say('a1', 'Please stay well away from the traffic, behind the barrier if there is one.', { chunks: 4, finish: false });
    call.echo(2);
    const sentBefore = call.count('media');

    call.speechStarted();
    call.callerAudio(LOUD, 200);
    // The rest of the reply still reaches the caller while the sound is watched.
    expect(holdsPlayback(call.floor)).toBe(false);
    call.audio('a1');
    expect(call.count('media')).toBe(sentBefore + 10);
    const effects = call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    call.done(id);

    // Nothing was stopped, so nothing is sent a second time.
    expect(types(effects)).toEqual(['timer.clear', 'playback.resume', 'trail', 'idle.check']);
    expect(call.count('clear')).toBe(0);
    expect(call.count('media')).toBe(sentBefore + 10);
    expect(call.count('cancel')).toBe(0);
    expect(call.count('truncate')).toBe(0);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([
      { holdMs: 500, voicedMs: 200, via: 'gauge', loudestRms: Math.round(LOUD), minVoicedRms: 250, resumedMs: 0, nothingHeard: false, playedThrough: true, turn: 0 },
    ]);
    expect(Object.keys(of(effects, 'trail')[0]!.payload)).toEqual(['holdMs', 'voicedMs', 'via', 'loudestRms', 'minVoicedRms', 'resumedMs', 'nothingHeard', 'playedThrough']);
    expect(holdPhase(call.floor)).toBe('resumed');
    expect(pauses(call.floor)).toBe(0);

    // The sound is still a turn of the caller's, and not one to start a reply for:
    // it waits until they have heard the rest and its words are known.
    expect(types(call.callerTurn('c1'))).toEqual(['turn.measured', 'overlap.due']);
    expect(isOverlap(call.floor, 'c1')).toBe(true);
    call.echo();
    const heard = call.transcribed('c1', 'Okay.');
    expect(of(heard, 'overlap.heard')).toEqual([{ type: 'overlap.heard', keys: ['c1'], known: true }]);
    expect(call.started).toEqual([]);
    expect(overlapsWaiting(call.floor)).toBe(false);
  });

  // gateway: "barge-in > plays through a sound that OpenAI ends before it has gone on long enough to pause for"
  it('plays through a sound that OpenAI ends before it has gone on long enough to pause for', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 3 });
    const sentBefore = call.count('media');

    call.speechStarted();
    call.callerAudio(LOUD, 100);
    const effects = call.speechStopped(400);

    // Resumed, recorded, the line looked at, and only then is the hold dropped.
    expect(types(effects)).toEqual(['timer.clear', 'playback.resume', 'trail', 'idle.check', 'settle.due']);
    expect(call.count('clear')).toBe(0);
    expect(call.count('media')).toBe(sentBefore);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([
      { holdMs: 100, voicedMs: 100, spokenMs: 400, via: 'speech_stopped', loudestRms: Math.round(LOUD), minVoicedRms: 250, resumedMs: 0, nothingHeard: false, playedThrough: true, turn: 0 },
    ]);
    expect(Object.keys(of(effects, 'trail')[0]!.payload).slice(0, 4)).toEqual(['holdMs', 'voicedMs', 'spokenMs', 'via']);
    expect(isHolding(call.floor)).toBe(false);
    expect(call.floor.closing).toBeNull();
  });

  // gateway: "barge-in > gives the floor to a caller who is still talking when the pause runs out, however little of it counted as voice"
  it('gives the floor to a caller who is still talking when the pause runs out, however little of it counted as voice', () => {
    // The real call 8b6ae0a9: a sentence measured 540 ms voiced in 1.2 s; the
    // reply carried on and talked over the three seconds that followed.
    // (540 ms is an interruption by its voice alone since the bar came down to 450; this is a sentence under it.)
    const call = greeted();
    call.say('a1', "Sure, what's going on with the car?", { chunks: 6, finish: false });
    call.echo(2);

    call.speechStarted();
    // A sentence with gaps in it: paused for at 300 ms, 400 ms voiced in all, never 300 ms of quiet.
    call.callerAudio(LOUD, 300);
    call.callerAudio(QUIET, 200);
    call.callerAudio(LOUD, 100);
    call.callerAudio(QUIET, 100);
    expect(call.count('clear')).toBe(1);
    const before = call.log.length;
    call.advance(HOLD_MAX_MS);

    // The timer had gone off: it is not cleared.
    expect(types(call.log.slice(before))).toEqual(['playback.stop', 'trail']);
    expect(call.count('cancel')).toBe(1);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ via: 'timer', voicedMs: 400, holdMs: 1_200 })]);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([]);
  });

  // gateway: "barge-in > plays through scattered sounds that never add up to a pause, for as long as they are judged"
  it('plays through scattered sounds that never add up to a pause, for as long as they are judged', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 3 });
    const sentBefore = call.count('media');

    call.speechStarted();
    // Clicks on the line: never 300 ms of sound, and never 300 ms of quiet.
    for (let i = 0; i < 2; i += 1) {
      call.callerAudio(LOUD, 100);
      call.callerAudio(QUIET, 200);
    }
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([]);
    call.advance(HOLD_MAX_MS);

    expect(call.count('clear')).toBe(0);
    expect(call.count('media')).toBe(sentBefore);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ playedThrough: true, via: 'timer', voicedMs: 200, resumedMs: 0, holdMs: 1_200 })]);
  });

  // gateway: "barge-in > pauses for a word or two of acknowledgement and carries on from where the caller stopped hearing"
  it('pauses for a word or two of acknowledgement and carries on from where the caller stopped hearing', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95, and the best number is the one you are calling from.', { chunks: 4 }); // 0.8 s of audio, 40 frames
    call.echo(2); // 0.2 s heard
    const sentBefore = call.count('media');

    call.speechStarted();
    call.callerAudio(LOUD, PLAY_THROUGH_VOICED_MS - 20);
    expect(call.count('clear')).toBe(0); // still a short sound: nothing stopped yet
    call.callerAudio(LOUD, 120); // "okay, yeah": 400 ms in all, and playback stops for it
    expect(call.count('clear')).toBe(1);
    expect(call.count('media')).toBe(sentBefore);
    expect(holdsPlayback(call.floor)).toBe(true);
    expect(isPaused(call.playback)).toBe(true);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);

    expect(call.count('clear')).toBe(1);
    expect(call.count('cancel')).toBe(0);
    expect(call.count('truncate')).toBe(0);
    // The unheard 0.6 s (30 frames) is sent again.
    expect(call.count('media')).toBe(sentBefore + 30);
    expect(holdsPlayback(call.floor)).toBe(false);
    expect(isPaused(call.playback)).toBe(false);
    expect(pauses(call.floor)).toBe(1);

    // The caller's "okay" is a turn, but not one a reply is started for.
    call.onOverlap = () => {
      // The reply machine finds it needs no reply (noReplyNeeded).
      call.turnEndedAt = null;
      call.checkIdle();
    };
    call.callerTurn('c1');
    call.echo();
    call.transcribed('c1', 'Okay.');
    expect(call.started).toEqual([]);
    expect(of(call.log, 'overlap.heard')).toEqual([{ type: 'overlap.heard', keys: ['c1'], known: true }]);
    // Instead the receptionist waits for the caller, as after any finished reply.
    expect(call.quietTimed).toBe(true);
  });

  // gateway: "barge-in > answers a brief overlap that responds to its question, once the caller has heard the rest"
  it('hands a brief overlap on once the caller has heard the rest and its words are known, and not before', () => {
    const call = greeted();
    call.say('a1', 'Is that all correct?', { chunks: 2 });
    call.echo(1);

    briefOverlap(call);
    // The reply is still playing: nothing is handed on, and no reply is started.
    expect(types(call.callerTurn('c1'))).toEqual(['turn.measured', 'overlap.due']);
    expect(of(call.log, 'overlap.heard')).toEqual([]);
    expect(call.started).toEqual([]);

    // Heard to the end, and the words still on their way: they are waited for.
    call.echo();
    expect(call.timers.has('deferred')).toBe(true);
    expect(of(call.log, 'overlap.heard')).toEqual([]);

    expect(call.transcribed('c1', 'Yes.')).toEqual([
      { type: 'timer.clear', name: 'deferred' },
      { type: 'overlap.heard', keys: ['c1'], known: true },
    ]);
    expect(call.out.at(-1)).toBe(`overlap ${JSON.stringify({ keys: ['c1'], said: 'Yes.', known: true })}`);
  });

  // gateway: "barge-in > answers an overlap the judge reads as an answer, whatever the word lists say",
  // "leaves an overlap the judge reads as an acknowledgement, in words the lists do not know" and
  // "falls back to the word lists when the judge is unsure": which of the three it is belongs to the
  // reply machine. The floor's part is the same in each: the overlap handed on once, with its words known.
  it('hands an overlap on the same way whatever its words turn out to be', () => {
    for (const said of ['Right, exit 14.', 'Got it, cheers.', 'Yes.']) {
      const call = greeted();
      call.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 2 });
      call.echo(1);
      briefOverlap(call);
      call.callerTurn('c1');
      call.echo();
      call.transcribed('c1', said);
      expect(of(call.log, 'overlap.heard')).toEqual([{ type: 'overlap.heard', keys: ['c1'], known: true }]);
      expect(call.started).toEqual([]);
    }
  });

  it('hands on words that came before the caller had heard the rest as soon as they have', () => {
    const call = greeted();
    call.say('a1', 'Is that all correct?', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.callerTurn('c1');
    expect(call.transcribed('c1', 'Yes.')).toEqual([]);

    // The last mark: the line goes idle, and the idle check finds the overlap.
    call.echo();
    expect(of(call.log, 'overlap.heard')).toEqual([{ type: 'overlap.heard', keys: ['c1'], known: true }]);
    expect(call.timers.has('deferred')).toBe(false);
    // The overlap, not the quiet, was what the idle check dealt with.
    expect(call.quietTimed).toBe(false);
  });

  it('hands two overlaps on together, in the order they were spoken', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95, and the best number is the one you are calling from.', { chunks: 6 });
    call.echo(1);
    briefOverlap(call);
    call.speechStopped(400);
    call.callerTurn('c1');
    briefOverlap(call);
    call.speechStopped(400);
    call.callerTurn('c2');
    expect(overlapKeys(call.floor)).toEqual(['c1', 'c2']);
    call.transcribed('c2', 'Yeah.');
    call.echo();
    // One of them still has no words: both wait.
    expect(of(call.log, 'overlap.heard')).toEqual([]);
    call.transcribed('c1', 'Okay.');
    expect(of(call.log, 'overlap.heard')).toEqual([{ type: 'overlap.heard', keys: ['c1', 'c2'], known: true }]);
    expect(call.out.at(-1)).toBe(`overlap ${JSON.stringify({ keys: ['c1', 'c2'], said: 'Okay. Yeah.', known: true })}`);
  });

  it('keeps an overlap waiting while a reply is being generated or its tools are run', () => {
    const call = greeted();
    call.say('a1', 'Is that all correct?', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.callerTurn('c1');
    call.echo();
    call.callerText.set('c1', 'Yes.');

    call.toolsRunning = true;
    expect(call.overlapCheck(false)).toEqual([]);
    call.toolsRunning = false;
    call.responding = true;
    expect(call.overlapCheck(true)).toEqual([]);
    call.responding = false;
    expect(types(call.overlapCheck(false))).toEqual(['timer.clear', 'overlap.heard']);
  });

  // gateway: "barge-in > lets a burst of noise pass, and gives up the reply if the caller then keeps talking"
  it('lets a burst of noise pass, and gives up the reply if the caller then keeps talking', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 3, finish: false });
    const sentBefore = call.count('media');

    call.speechStarted();
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS); // nothing voiced: the reply never stopped
    expect(call.count('cancel')).toBe(0);
    expect(call.count('clear')).toBe(0);
    expect(call.count('media')).toBe(sentBefore); // nothing was stopped, so nothing is sent again
    expect(holdPhase(call.floor)).toBe('resumed');

    const effects = call.callerAudio(LOUD, BARGE_IN_VOICED_MS); // the caller was only drawing breath
    expect(call.count('cancel')).toBe(1);
    expect(call.out).toContain('truncate a1 0');
    // Paused again once they had gone on for 300 ms, then stopped for good.
    expect(types(effects)).toEqual(['timer.arm', 'playback.pause', 'timer.clear', 'playback.stop', 'trail']);
    expect(call.count('clear')).toBe(2);
    // Judged afresh from the second pause: 160 ms from there to the frame that made it an interruption.
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ via: 'gauge', voicedMs: 460, holdMs: 160 })]);
  });

  // gateway: "barge-in > pauses again for a caller who carries on after the reply resumed, and resumes if that was brief too"
  it('pauses again for a caller who carries on after the reply resumed, and resumes if that was brief too', () => {
    // The real call 09ba2f2a: after a pause judged brief, the reply talked
    // over four sentences, each about two seconds long.
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 8, finish: false });
    call.echo(2);

    pausedOverlap(call); // paused for, judged brief, resumed
    expect(call.count('clear')).toBe(1);
    const sentAfterResume = call.count('media');

    call.callerAudio(LOUD, 300); // they carry on
    expect(call.count('clear')).toBe(2);
    expect(holdPhase(call.floor)).toBe('paused');
    expect(call.count('cancel')).toBe(0);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS); // and stop again: the reply picks up where they stopped hearing it
    expect(call.count('media')).toBeGreaterThan(sentAfterResume);
    expect(call.count('cancel')).toBe(0);
    expect(pauses(call.floor)).toBe(2);
  });

  // gateway: "barge-in > answers a brief overlap after a moment even if its words have not arrived"
  it('hands a brief overlap on after a moment even if its words have not arrived', () => {
    const call = greeted();
    call.say('a1', 'What kind of vehicle is it?', { chunks: 2 });
    call.echo(1);

    briefOverlap(call);
    call.callerTurn('c1');
    call.echo();
    expect(of(call.log, 'timer.arm').at(-1)).toEqual({ type: 'timer.arm', name: 'deferred', ms: 1_500 });
    expect(of(call.log, 'overlap.heard')).toEqual([]);

    const before = call.log.length;
    call.advance(1_600);
    expect(call.log.slice(before)).toEqual([
      { type: 'overlap.due', waited: true },
      { type: 'overlap.heard', keys: ['c1'], known: false },
    ]);
    expect(call.out.at(-1)).toBe(`overlap ${JSON.stringify({ keys: ['c1'], said: '', known: false })}`);
  });

  // gateway: "barge-in > keeps a reply the caller has not heard yet, however long they talk over its silence"
  it('keeps a reply the caller has not heard yet, however long they talk over its silence', () => {
    const call = greeted();
    call.callerTurn('c1');
    const r1 = call.begin(); // generating; nothing sent yet
    const sentBefore = call.count('media');

    // Held back from their first sound, not only once it has gone on: a
    // reply must not start on top of the caller.
    expect(call.speechStarted()).toEqual([{ type: 'quiet.clear' }, { type: 'playback.pause' }, { type: 'timer.arm', name: 'hold', ms: 1_200 }]);
    expect(holdPhase(call.floor)).toBe('paused');
    call.callerAudio(LOUD, 100);
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    expect(call.count('media')).toBe(sentBefore);
    expect(call.callerAudio(LOUD, BARGE_IN_VOICED_MS + 100)).toEqual([]);
    expect(call.count('cancel')).toBe(0);
    expect(call.count('media')).toBe(sentBefore); // held until the caller stops

    const effects = call.callerTurn('c2');
    call.done(r1);
    expect(types(effects)).toEqual(['turn.measured', 'timer.clear', 'playback.resume', 'trail', 'idle.check', 'settle.due', 'overlap.due']);
    expect(call.count('media')).toBe(sentBefore + 10); // now played in full
    expect(call.count('truncate')).toBe(0);
    const resumed = call.trail(CallEventType.HOLD_RESUMED);
    expect(resumed).toEqual([expect.objectContaining({ nothingHeard: true, via: 'turn_ended', resumedMs: 200, pausedMs: 660, holdMs: 660, turn: 2 })]);
    expect(resumed[0]).not.toHaveProperty('playedThrough');
    // Held for a reply they had heard none of: no hole was cut in anything.
    expect(pauses(call.floor)).toBe(0);

    // "Hello?" was the caller reacting to the silence: it is handed on as an
    // overlap, for the reply machine to find the reply answered it.
    call.echo();
    call.transcribed('c2', 'Hello? Hello?');
    expect(of(call.log, 'overlap.heard')).toEqual([{ type: 'overlap.heard', keys: ['c2'], known: true }]);
    expect(call.started).toEqual(['c1']);
  });

  it('holds a reply the caller has heard none of past the longest pause, once they have plainly been talking', () => {
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.callerAudio(LOUD, BARGE_IN_VOICED_MS + 100);
    const before = call.log.length;
    call.advance(HOLD_MAX_MS);
    // The timer went off and decided nothing: the hold waits for the turn to end.
    expect(call.log.slice(before)).toEqual([]);
    expect(call.timers.has('hold')).toBe(false);
    expect(call.floor.hold).toMatchObject({ timer: false, paused: true, resumed: false, nothingHeard: true });
    expect(isHeld(call.floor)).toBe(true);
  });

  // gateway: "barge-in > does not add up separate short bursts after a resume into an interruption"
  it('does not add up separate short bursts after a resume into an interruption', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12, and the number is the one you are calling from.', { chunks: 6, finish: false });
    call.echo(1);

    briefOverlap(call); // resumed
    call.callerAudio(LOUD, 400);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    call.callerAudio(LOUD, 400);
    expect(call.count('cancel')).toBe(0);

    call.callerAudio(LOUD, BARGE_IN_VOICED_MS); // one long burst: a real interruption
    expect(call.count('cancel')).toBe(1);
  });

  it('starts the count again after each quiet stretch while it watches a reply that carried on', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12, and the number is the one you are calling from.', { chunks: 2, finish: false });
    call.echo(1);
    briefOverlap(call);
    // "Hello. ... Hello.": each burst too short to pause for, and they never add up.
    for (let i = 0; i < 5; i += 1) {
      call.callerAudio(LOUD, 200);
      expect(call.floor.hold?.gauge.voicedMs).toBe(200);
      call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
      expect(call.floor.hold?.gauge.voicedMs).toBe(0);
    }
    expect(call.count('clear')).toBe(0);
    expect(call.count('cancel')).toBe(0);
    expect(holdPhase(call.floor)).toBe('resumed');
  });

  // gateway: "barge-in > takes OpenAI's word for how long the caller spoke when their turn ends first"
  it("takes OpenAI's word for how long the caller spoke when their turn ends first", () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { finish: false });

    call.speechStarted();
    const effects = call.speechStopped(1_500);
    expect(types(effects)).toEqual(['timer.clear', 'playback.stop', 'trail']);
    expect(call.count('cancel')).toBe(1);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([
      { heardMs: 0, text: 'Where exactly on I-95 are you?', heard: '', holdMs: 0, voicedMs: 0, spokenMs: 1_500, via: 'speech_stopped', loudestRms: 0, minVoicedRms: 250, turn: 0 },
    ]);
    expect(isHolding(call.floor)).toBe(false);
  });

  it("carries on when OpenAI's measure of the speech is short, or the caller had heard none of the reply", () => {
    const brief = greeted();
    brief.say('a1', 'Where exactly on I-95 are you?', { finish: false });
    brief.speechStarted();
    brief.speechStopped(BARGE_IN_VOICED_MS - 1);
    expect(brief.count('cancel')).toBe(0);
    expect(brief.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ via: 'speech_stopped', spokenMs: BARGE_IN_VOICED_MS - 1, playedThrough: true })]);

    const unheard = greeted();
    unheard.begin();
    unheard.speechStarted();
    unheard.speechStopped(3_000);
    expect(unheard.count('cancel')).toBe(0);
    expect(unheard.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ via: 'speech_stopped', spokenMs: 3_000, nothingHeard: true, pausedMs: 0 })]);
  });

  // gateway: "barge-in > does nothing when the caller speaks while the receptionist is silent"
  it('does nothing when the caller speaks while the receptionist is silent', () => {
    const call = greeted();
    // Only the quiet stops being timed.
    expect(call.speechStarted()).toEqual([{ type: 'quiet.clear' }]);
    expect(call.count('clear')).toBe(0);
    expect(call.count('cancel')).toBe(0);
    expect(isHolding(call.floor)).toBe(false);
    expect(call.callerAudio(LOUD, 2_000)).toEqual([]);
    expect(call.speechStopped(2_000)).toEqual([]);
    expect(types(call.callerTurn('c1'))).toEqual(['turn.measured', 'turn.start']);
  });

  it('leaves a hold that is still judging alone when OpenAI reports another onset', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    call.speechStarted();
    call.callerAudio(LOUD, 200);
    const hold = call.floor.hold;
    expect(call.speechStarted()).toEqual([{ type: 'quiet.clear' }]);
    expect(call.floor.hold).toBe(hold);
  });

  it('starts a new hold at an onset that finds the last one resumed and watching', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    briefOverlap(call);
    expect(holdPhase(call.floor)).toBe('resumed');
    const at = call.now;
    expect(call.speechStarted()).toEqual([{ type: 'quiet.clear' }, { type: 'timer.arm', name: 'hold', ms: 1_200 }]);
    expect(call.floor.hold).toMatchObject({ startedAt: at, resumed: false, paused: false, pausedAt: null, nothingHeard: false, timer: true });
    expect(call.floor.hold?.gauge.voicedMs).toBe(0);
  });

  // gateway: "a caller who speaks softly" and interrupt: the hold's gauge takes the bar the caller's level has set, and keeps it.
  it("judges a hold by the caller's level as it stood when the hold began", () => {
    const call = greeted();
    call.speechStarted();
    call.callerAudio(SOFT, 1_000);
    call.speechStopped(1_000);
    call.callerTurn('c1');
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    call.speechStarted();
    expect(call.floor.hold?.gauge.minVoicedRms).toBe(QUIET_VOICED_RMS);
    // A fresh gauge on a typical quiet line.
    expect(call.floor.hold?.gauge.recent).toEqual([60]);
    // The gauge that takes over at a resume keeps the bar, and starts from the floor the first one had learned.
    call.callerAudio(QUIET + 40, HOLD_RESUME_SILENCE_MS);
    expect(call.floor.hold?.gauge).toMatchObject({ minVoicedRms: QUIET_VOICED_RMS, recent: [40], voicedMs: 0, totalMs: 0 });
  });
});

describe('what the trail records of a hold', () => {
  // gateway: "the call trail > records a pause for the caller's acknowledgement, and what decided it"
  it("records a pause for the caller's acknowledgement, and what decided it", () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 4 });
    call.echo(2);
    call.now = 3_000_000;
    call.speechStarted();
    call.callerAudio(LOUD, PLAY_THROUGH_VOICED_MS - 20, 0);
    call.now += 300; // played through so far
    call.callerAudio(LOUD, 120, 0); // playback stops here
    call.now += 400;
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS, 0);

    // The gap the caller heard is the 400 ms playback was stopped for, not the 700 ms since the sound began.
    const resumed = call.trail(CallEventType.HOLD_RESUMED);
    expect(resumed).toEqual([
      { holdMs: 700, voicedMs: 400, via: 'gauge', loudestRms: Math.round(LOUD), minVoicedRms: 250, resumedMs: 600, nothingHeard: false, pausedMs: 400, turn: 0 },
    ]);
    expect(Object.keys(resumed[0]!)).toEqual(['holdMs', 'voicedMs', 'via', 'loudestRms', 'minVoicedRms', 'resumedMs', 'nothingHeard', 'pausedMs', 'turn']);
    expect(resumed[0]).not.toHaveProperty('playedThrough');
  });

  // gateway: "the call trail > records a sound the reply played through as one, and counts only a real pause as a pause"
  it('records a sound the reply played through as one, and counts only a real pause as a pause', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95, and the best number is the one you are calling from.', { chunks: 6 });
    call.echo(2);
    briefOverlap(call); // 200 ms: played through
    pausedOverlap(call); // 400 ms: paused, and the unheard second sent again
    call.teardown();

    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([
      expect.objectContaining({ via: 'gauge', voicedMs: 200, resumedMs: 0, playedThrough: true, nothingHeard: false }),
      expect.objectContaining({ via: 'gauge', voicedMs: 400, resumedMs: 1_000, nothingHeard: false }),
    ]);
    // What finish reads for the call's summary.
    expect(pauses(call.floor)).toBe(1);
  });

  it('stamps what a turn decided with that turn: the hold it ended is recorded after the turn is counted', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    call.speechStarted();
    call.callerAudio(LOUD, 100);
    call.callerTurn('c1');
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ via: 'turn_ended', turn: 1, playedThrough: true })]);
  });
});

describe("the caller's last sound", () => {
  // gateway: "transcript and usage > measures the caller's wait from their last sound, not only from the end of their turn"
  it("measures the caller's wait from their last sound, not only from the end of their turn", () => {
    // The turn's end is OpenAI's, and comes some time after the caller stops.
    // Counted from there alone, that time was in no figure.
    const call = greeted();
    call.speechStarted();
    call.callerAudio(LOUD, 400, 0);
    call.now += 700; // the turn detector deciding they have finished
    call.callerAudio(QUIET, 100, 0);
    call.speechStopped(1_200);
    expect(call.callerTurn('c1')).toEqual([
      expect.objectContaining({ type: 'turn.measured', lastSoundAt: 1_000_000, endpointMs: 700 }),
      { type: 'turn.start', key: 'c1' },
    ]);
    // What askForReply reads for REPLY_REQUESTED, and what the turn's timing is built from.
    expect(endpointMs(call.floor)).toBe(700);
    expect(call.timing).toEqual({ lastSoundAt: 1_000_000, endpointMs: 700 });
    expect(lastSoundAt(call.floor)).toBe(1_000_000);

    call.now += 900; // the model
    call.say('a1', 'Where are you right now?');
    expect(call.out).toContain(`reached a1 ${JSON.stringify({ afterTurnMs: 900, afterLastSoundMs: 1_600 })}`);
    // Spent as the reply went out.
    expect(lastSoundAt(call.floor)).toBeNull();
    call.echo();
    call.teardown();

    // What finish reads for AI_USAGE.
    expect(endpoints(call.floor)).toEqual([700]);
    expect(pauses(call.floor)).toBe(0);
  });

  // gateway: "transcript and usage > counts a filler still playing in the wait for the reply behind it"
  it('is still there for the reply when a filler has played ahead of it', () => {
    const call = greeted();
    call.now = 2_000_000;
    call.speechStarted();
    call.callerAudio(LOUD, 400, 0);
    call.speechStopped(500);
    call.callerTurn('c1');
    // The filler: 200 ms of audio, none of it played yet when the reply arrives.
    call.now += 1_200;
    call.filler('One moment.', 1600);
    // A recording ends no wait, and spends nothing.
    expect(lastSoundAt(call.floor)).toBe(2_000_000);
    call.now += 100;
    call.say('a1', 'Where are you right now?');
    // 1,300 ms until it was sent, and the filler's 200 ms to be heard out first.
    expect(call.out).toContain(`reached a1 ${JSON.stringify({ afterTurnMs: 1_300, afterLastSoundMs: 1_500 })}`);
    expect(lastSoundAt(call.floor)).toBeNull();
  });

  it('counts only sound made while OpenAI hears the caller speaking', () => {
    const call = greeted();
    // Noise on the line before any onset is nobody's last sound.
    call.callerAudio(LOUD, 200);
    expect(call.floor.lastVoicedAt).toBeNull();
    call.speechStarted();
    call.callerAudio(QUIET, 100);
    expect(call.floor.lastVoicedAt).toBeNull();
    call.callerAudio(LOUD, 100);
    const last = call.now;
    expect(call.floor.lastVoicedAt).toBe(last);
    call.speechStopped(300);
    call.callerAudio(LOUD, 100);
    expect(call.floor.lastVoicedAt).toBe(last);
  });

  it('gives no figure for a turn with no sound heard, or one ended too long after it to be its end', () => {
    const silent = greeted();
    expect(silent.callerTurn('c1')[0]).toEqual(expect.objectContaining({ type: 'turn.measured', lastSoundAt: null, endpointMs: null }));
    expect(endpoints(silent.floor)).toEqual([]);

    for (const [late, measured] of [
      [ENDPOINT_MAX_MS, true],
      [ENDPOINT_MAX_MS + 1, false],
    ] as const) {
      const call = greeted();
      call.speechStarted();
      call.callerAudio(LOUD, 20, 0);
      call.now += late;
      expect(call.callerTurn('c1')[0]).toEqual(expect.objectContaining({ type: 'turn.measured', lastSoundAt: measured ? 1_000_000 : null, endpointMs: measured ? late : null }));
      expect(endpoints(call.floor)).toEqual(measured ? [late] : []);
      // Each turn is measured from its own sound: the next finds none.
      expect(call.callerTurn('c2')[0]).toEqual(expect.objectContaining({ type: 'turn.measured', lastSoundAt: null, endpointMs: null }));
      expect(endpointMs(call.floor)).toBeNull();
      expect(endpoints(call.floor)).toEqual(measured ? [late] : []);
    }
  });

  // gateway: stillThinking and nothingSaid, which spend the last sound of a turn that gets no reply.
  it('is spent when the turn is found to need no reply at all', () => {
    const call = greeted();
    call.speechStarted();
    call.callerAudio(LOUD, 100);
    call.speechStopped(300);
    call.callerTurn('c1');
    expect(lastSoundAt(call.floor)).not.toBeNull();
    expect(call.send({ type: 'wait.over' })).toEqual([]);
    expect(lastSoundAt(call.floor)).toBeNull();
    // The figure for the turn stays.
    expect(endpointMs(call.floor)).toBe(0);
  });

  // gateway: "the journal of a call > measures each frame of the caller once, and tells its gauges what it was told"
  it('judges a frame by the level it is given and nothing else', () => {
    const call = greeted();
    call.say('a1', 'Can you tell me the nearest exit', { chunks: 4, finish: false });
    call.echo(2);
    call.speechStarted();
    // A level of 12, whatever the audio was: taken for the quiet it is said to be, and the reply is not stopped.
    const effects = call.callerAudio(12, BARGE_IN_VOICED_MS + 150);
    expect(call.count('clear')).toBe(0);
    expect(call.count('cancel')).toBe(0);
    expect(of(effects, 'playback.stop')).toEqual([]);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ voicedMs: 0, loudestRms: 12, playedThrough: true })]);
  });
});

describe('who is speaking', () => {
  // gateway: "a save made in silence > is left alone while the caller is talking again",
  // "the first reply waits for the caller's words > keeps holding the reply while the caller talks again, and answers their next turn once"
  // and "> asks for the held reply once the caller stops, if no turn of theirs follows": each reads whether the caller is speaking.
  it('says the caller is speaking from the onset OpenAI reports to the end of their speech, with or without a hold', () => {
    const call = greeted();
    expect(isCallerSpeaking(call.floor)).toBe(false);
    call.speechStarted();
    expect(isCallerSpeaking(call.floor)).toBe(true);
    expect(isHolding(call.floor)).toBe(false);
    // A turn does not end their speech; only OpenAI's word does.
    call.callerTurn('c1');
    expect(isCallerSpeaking(call.floor)).toBe(true);
    call.speechStopped(6_000);
    expect(isCallerSpeaking(call.floor)).toBe(false);
  });

  it('remembers when the speech of the next turn began, from its first onset until that turn ends', () => {
    const call = greeted();
    expect(speechBeganAt(call.floor)).toBeNull();
    call.speechStarted();
    const began = call.now;
    call.callerAudio(LOUD, 200);
    call.speechStopped(200);
    // A second onset before the turn ends: the speech began at the first.
    call.advance(300);
    call.speechStarted();
    expect(speechBeganAt(call.floor)).toBe(began);
    call.callerTurn('c1');
    expect(speechBeganAt(call.floor)).toBeNull();
    call.advance(500);
    call.speechStarted();
    expect(speechBeganAt(call.floor)).toBe(call.now);
  });

  it('names the three phases of a hold, and says which of them keep the line from being idle', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 6, finish: false });
    const read = () => [holdPhase(call.floor), isHolding(call.floor), isHeld(call.floor), holdsPlayback(call.floor)];
    expect(read()).toEqual([null, false, false, false]);
    call.speechStarted();
    expect(read()).toEqual(['watching', true, true, false]);
    call.callerAudio(LOUD, 300);
    expect(read()).toEqual(['paused', true, true, true]);
    call.callerAudio(QUIET, 300);
    expect(read()).toEqual(['resumed', true, false, false]);
    call.speechStopped(900);
    expect(read()).toEqual([null, false, false, false]);
  });
});

describe('the end of the call', () => {
  it('lets go of the hold and of both timers', () => {
    const call = greeted();
    call.say('a1', 'Is that all correct?', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.speechStopped(400);
    call.callerTurn('c1');
    call.echo(); // the overlap waits for its words
    call.say('a2', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    call.speechStarted(); // and a hold is judging
    expect([...call.timers.keys()].sort()).toEqual(['deferred', 'hold']);

    expect(call.teardown()).toEqual([
      { type: 'timer.clear', name: 'deferred' },
      { type: 'timer.clear', name: 'hold' },
    ]);
    expect(call.timers.size).toBe(0);
    expect(isHolding(call.floor)).toBe(false);
    // Once only.
    expect(call.send({ type: 'teardown' })).toEqual([]);
  });

  it('begins no hold, and hands nothing on, once the call is over', () => {
    const call = greeted();
    call.say('a1', 'Is that all correct?', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.speechStopped(400);
    call.callerTurn('c1');
    call.teardown();
    call.callerText.set('c1', 'Yes.');

    expect(call.send({ type: 'speech.started', playing: true, responding: true })).toEqual([{ type: 'quiet.clear' }]);
    expect(isHolding(call.floor)).toBe(false);
    expect(call.send({ type: 'overlap.check', waited: true, playing: false, responding: false, toolsRunning: false, wordsKnown: true })).toEqual([]);
    // A turn is still measured, as the gateway measures it before it looks at whether the call is over.
    expect(call.callerTurn('c2')).toEqual([expect.objectContaining({ type: 'turn.measured', lastSoundAt: null, endpointMs: null })]);
    expect(call.started).toEqual([]);
    expect(overlapKeys(call.floor)).toEqual(['c1']);
  });
});

describe('purity', () => {
  it('starts every call from a floor of its own', () => {
    expect(initialFloor()).toEqual(initialFloor());
    expect(initialFloor()).not.toBe(initialFloor());
    expect(initialFloor().ear).not.toBe(initialFloor().ear);
    expect(initialFloor()).toMatchObject({ callerSpeaking: false, hold: null, overlapPending: false, deferredTurns: [], pauses: 0, closed: false });
  });

  it('gives back the state it was given when an event changes nothing', () => {
    const state = deepFreeze(initialFloor());
    const nothing: Input[] = [
      { type: 'wait.over' },
      { type: 'speech.stopped', durationMs: 900 },
      { type: 'overlap.check', waited: true, playing: false, responding: false, toolsRunning: false, wordsKnown: true },
      { type: 'timer.fired', name: 'hold' },
      { type: 'timer.fired', name: 'deferred' },
      { type: 'timer.fired', name: 'line:c1' },
      { type: 'resume.done', resumedMs: 200 },
      { type: 'stop.done', stopped: [] },
      { type: 'settle' },
    ];
    for (const event of nothing) {
      const result = once(state, { ...event, at: 5 } as FloorEvent);
      expect(result.state).toBe(state);
      expect(result.effects).toEqual([]);
    }
    // And a second onset while a hold is judging changes nothing but is still an onset.
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { finish: false });
    call.speechStarted();
    const before = call.floor;
    call.speechStarted();
    expect(call.floor).toBe(before);
  });

  it('copies no more than a frame moves', () => {
    // Every frame is heard by the ear, so every frame gives a new state: the
    // top of it, the ear, and the ear's history of quiet frames when the frame
    // was a quiet one. Nothing else.
    const call = greeted();
    call.speechStarted();
    call.callerAudio(SOFT, 600);
    call.speechStopped(600);
    call.callerTurn('c1');
    const state = deepFreeze(call.floor);

    const quiet = once(state, { type: 'frame', at: 1, rms: 20, ms: 20, playing: false }).state;
    expect(quiet).not.toBe(state);
    expect(quiet.ear).not.toBe(state.ear);
    expect(quiet.ear.recent).not.toBe(state.ear.recent);
    for (const field of ['voice', 'hold', 'endpoints', 'deferredTurns', 'awaiting', 'closing'] as const) expect(quiet[field]).toBe(state[field]);

    // A voiced frame leaves the ear's history as it was.
    const voiced = once(state, { type: 'frame', at: 1, rms: 4_000, ms: 20, playing: false }).state;
    expect(voiced.ear.recent).toBe(state.ear.recent);
    expect(voiced.voice).toBe(state.voice);

    // The caller's level is copied only when a frame is taken into it: they are speaking alone, and it is loud enough to be a voice.
    const speaking = deepFreeze({ ...state, callerSpeaking: true });
    expect(once(speaking, { type: 'frame', at: 1, rms: 4_000, ms: 20, playing: false }).state.voice).not.toBe(speaking.voice);
    expect(once(speaking, { type: 'frame', at: 1, rms: 4_000, ms: 20, playing: true }).state.voice).toBe(speaking.voice);
    expect(once(speaking, { type: 'frame', at: 1, rms: 20, ms: 20, playing: false }).state.voice).toBe(speaking.voice);

    // With a hold on, the hold and its gauge; the caller's level is left alone.
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    call.speechStarted();
    const held = deepFreeze(call.floor);
    const judged = once(held, { type: 'frame', at: 1, rms: 4_000, ms: 20, playing: true }).state;
    expect(judged.hold).not.toBe(held.hold);
    expect(judged.hold?.gauge.recent).toBe(held.hold?.gauge.recent);
    expect(judged.voice).toBe(held.voice);
    expect(judged.endpoints).toBe(held.endpoints);
  });

  it('asks nothing of the shell on a frame that decides nothing', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    expect(call.frame(LOUD)).toEqual([]);
    call.speechStarted();
    expect(call.frame(LOUD)).toEqual([]);
    expect(call.frame(QUIET)).toEqual([]);
  });

  it('ignores an answer from playback it is not waiting for, and a timer it did not arm', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    call.speechStarted();
    call.callerAudio(LOUD, 300);
    const state = call.floor;
    expect(call.send({ type: 'resume.done', resumedMs: 100 })).toEqual([]);
    expect(call.send({ type: 'stop.done', stopped: [{ text: 'x', bytesPlayed: 0, bytesReceived: 8, readBack: true }] })).toEqual([]);
    expect(call.send({ type: 'settle' })).toEqual([]);
    expect(call.send({ type: 'timer.fired', name: 'deferred' })).toEqual([]);
    expect(call.floor).toBe(state);
  });
});

describe('kept as the gateway has it', () => {
  it('a caller who is paused for, judged brief, and then takes the floor has their turn handled as a brief overlap', () => {
    const call = greeted();
    const id = call.say('a1', 'Where exactly on I-95 are you?', { chunks: 6, finish: false });
    call.echo(2);
    pausedOverlap(call); // judged brief
    call.callerAudio(LOUD, BARGE_IN_VOICED_MS); // and then they keep talking: the reply is given up
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toHaveLength(1);
    call.done(id);
    call.speechStopped(2_400);

    // An interruption, and still not an ordinary turn: no reply is started
    // for it, and it waits for its words like a word of acknowledgement.
    expect(types(call.callerTurn('c1'))).toEqual(['turn.measured', 'overlap.due', 'timer.arm']);
    expect(call.started).toEqual([]);
    expect(isOverlap(call.floor, 'c1')).toBe(true);
  });

  it('a caller who speaks in a gap between two chunks of a reply is held as if they had heard none of it, and cannot interrupt it', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you, the nearest exit', { chunks: 2, finish: false });
    call.echo(); // everything sent so far has been heard; more is on its way
    expect(isPlaying(call.playback)).toBe(false);

    expect(types(call.speechStarted())).toEqual(['quiet.clear', 'playback.pause', 'timer.arm']);
    expect(call.floor.hold).toMatchObject({ nothingHeard: true, paused: true });
    call.audio('a1');
    expect(call.callerAudio(LOUD, BARGE_IN_VOICED_MS + 200)).toEqual([]);
    expect(call.count('cancel')).toBe(0);
  });

  it('watching after a resume with nothing playing, a reply is never paused again: at 450 ms it is given up, counted from the first sound', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    call.speechStarted();
    const began = call.now;
    call.callerAudio(LOUD, 200);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS); // played through, and watching
    call.echo(); // all of it heard; the model is still on the reply
    call.advance(2_000);

    const effects = call.callerAudio(LOUD, BARGE_IN_VOICED_MS);
    // No pause at 300 ms: nothing was playing.
    expect(types(effects)).toEqual(['playback.stop', 'trail']);
    expect(call.count('cancel')).toBe(1);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ via: 'gauge', voicedMs: 460, holdMs: call.now - began })]);
    expect(call.now - began).toBe(2_960);
  });

  it('the same with nothing left to stop: playback is told to stop, and nothing is recorded', () => {
    const call = greeted();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2 });
    briefOverlap(call);
    call.echo(); // heard to the end and settled; the hold is still watching
    expect(holdPhase(call.floor)).toBe('resumed');

    const effects = call.callerAudio(LOUD, BARGE_IN_VOICED_MS);
    expect(effects).toEqual([{ type: 'playback.stop', reason: 'interrupted' }]);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([]);
    expect(isHolding(call.floor)).toBe(false);
  });

  it('and when the hold was for a reply they had heard none of, nothing happens from 450 ms on: the count is not started again either', () => {
    const call = greeted();
    call.begin(); // generating; it never says anything
    call.speechStarted();
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS); // resumed, with nothing to send
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ nothingHeard: true, resumedMs: 0, pausedMs: 300 })]);

    expect(call.callerAudio(LOUD, 2_000)).toEqual([]);
    expect(call.callerAudio(QUIET, 600)).toEqual([]);
    expect(call.callerAudio(LOUD, 200)).toEqual([]);
    // The watch counts on and on, through quiet that would have started it again.
    expect(call.floor.hold?.gauge.voicedMs).toBe(2_200);
    expect(holdPhase(call.floor)).toBe('resumed');
  });

  it('TALKED_OVER gives the voiced time of the last burst only, beside the whole of what OpenAI heard', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12, and the number is the one you are calling from.', { chunks: 2, finish: false });
    call.echo(1);
    briefOverlap(call); // 200 ms voiced, judged brief
    call.callerAudio(LOUD, 200);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    call.callerAudio(LOUD, 100);

    expect(call.speechStopped(2_000)).toEqual([
      { type: 'trail', event: CallEventType.TALKED_OVER, payload: { spokenMs: 2_000, voicedMs: 100, loudestRms: Math.round(LOUD), minVoicedRms: 250 } },
    ]);
    // One unit under the mark is not recorded at all.
    const quieter = greeted();
    quieter.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    briefOverlap(quieter);
    expect(quieter.speechStopped(TALKED_OVER_MS - 1)).toEqual([]);
    expect(isHolding(quieter.floor)).toBe(false);
  });

  it('an overlap waiting behind a hold is not looked at again when the end of speech drops the hold, and the quiet is not timed', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.speechStopped(400);
    call.callerTurn('c1'); // waiting: the reply is still playing
    call.callerText.set('c1', 'Okay.');

    // A second sound, and the reply plays out under it.
    call.speechStarted();
    call.echo();
    call.callerAudio(LOUD, 200);
    const resumed = call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    // The idle check of the resume found the overlap, and the hold was still in its way.
    expect(types(resumed)).toEqual(['timer.clear', 'playback.resume', 'trail', 'idle.check']);
    expect(call.speechStopped(600)).toEqual([]);

    // The line is idle, the words are known, and nothing has looked.
    expect(isHolding(call.floor)).toBe(false);
    expect(isPlaying(call.playback)).toBe(false);
    expect(overlapKeys(call.floor)).toEqual(['c1']);
    expect(call.quietTimed).toBe(false);
    expect(call.timers.size).toBe(0);
    // The next thing to happen finds it.
    expect(types(call.overlapCheck(false))).toEqual(['overlap.heard']);
  });

  it('the hold a resume leaves is still in the way while that resume is recorded and the line looked at, and only then dropped', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.speechStopped(400);
    call.callerTurn('c1');
    call.callerText.set('c1', 'Okay.');
    call.speechStarted();
    call.echo();
    call.callerAudio(LOUD, 100);

    // OpenAI ends the speech while the hold is still judging: resumed, the line looked at, then dropped.
    const effects = call.speechStopped(300);
    expect(types(effects)).toEqual(['timer.clear', 'playback.resume', 'trail', 'idle.check', 'settle.due']);
    // The idle check came to the overlap and went no further; nothing after the hold was dropped looked again.
    expect(of(call.log, 'overlap.heard')).toEqual([]);
    expect(call.quietTimed).toBe(false);
    expect(isHolding(call.floor)).toBe(false);
  });

  it('an overlap whose wait for its words runs out while a reply is playing is not handed on then, and waits 1.5 s again', () => {
    const call = greeted();
    call.say('a1', 'What kind of vehicle is it?', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.speechStopped(400);
    call.callerTurn('c1');
    call.echo(); // the wait for its words begins
    expect(call.timers.has('deferred')).toBe(true);

    const id = call.say('a2', 'Take your time.', { chunks: 2, finish: false });
    const before = call.log.length;
    call.advance(OVERLAP_TRANSCRIPT_WAIT_MS);
    expect(call.log.slice(before)).toEqual([{ type: 'overlap.due', waited: true }]);

    // Nothing remembers that the wait was served.
    call.echo();
    call.done(id);
    expect(of(call.log, 'overlap.heard')).toEqual([]);
    expect(of(call.log, 'timer.arm').at(-1)).toEqual({ type: 'timer.arm', name: 'deferred', ms: 1_500 });
    call.advance(OVERLAP_TRANSCRIPT_WAIT_MS);
    expect(of(call.log, 'overlap.heard')).toEqual([{ type: 'overlap.heard', keys: ['c1'], known: false }]);
  });

  it('a turn that ends a hold still judging has the audio held back sent, and not as its own reply: its wait and its last sound are kept', () => {
    // It was sent as the reply to the turn that had just ended, 0 ms after
    // it: the playback machine now takes only a reply begun since the turn
    // ended for the one it waits for.
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    call.callerAudio(LOUD, 700);
    const last = call.now;
    call.advance(200);

    const effects = call.callerTurn('c2');
    expect(effects[0]).toEqual(expect.objectContaining({ type: 'turn.measured', lastSoundAt: last, endpointMs: 200 }));
    expect(of(effects, 'playback.resume')).toEqual([{ type: 'playback.resume', lastSoundAt: last }]);
    // The reply to the turn before: heard now, and no reply to this one.
    expect(call.count('media')).toBeGreaterThan(0);
    expect(call.out.filter((line) => line.startsWith('reached a1'))).toEqual([]);
    expect(call.turnEndedAt).not.toBeNull();
    expect(lastSoundAt(call.floor)).toBe(last);
    expect(call.timing).toEqual({ lastSoundAt: last, endpointMs: 200 });
  });

  it('the last sound of an overlap that needs no reply is not spent: it stays until the next turn is measured', () => {
    const call = greeted();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 2 });
    call.echo(1);
    briefOverlap(call);
    call.speechStopped(400);
    call.onOverlap = () => {
      // noReplyNeeded: the wait is over for the reply machine, and the floor is not told.
      call.turnEndedAt = null;
      call.checkIdle();
    };
    call.callerTurn('c1');
    const last = lastSoundAt(call.floor);
    expect(last).not.toBeNull();
    call.echo();
    call.transcribed('c1', 'Okay.');
    expect(of(call.log, 'overlap.heard')).toHaveLength(1);
    expect(lastSoundAt(call.floor)).toBe(last);

    call.advance(3_000);
    call.callerTurn('c2');
    expect(lastSoundAt(call.floor)).toBeNull();
  });

  it('a message stopped before any of its audio came still begins a hold when that audio arrives late over a caller who is talking', () => {
    const call = greeted();
    // Nothing is playing or being generated as they begin: no hold.
    call.speechStarted();
    call.callerAudio(LOUD, 200);
    expect(holdPhase(call.floor)).toBeNull();
    // A reply begins; its words run ahead of its audio and it is stopped on them, as a live check stops it.
    call.begin();
    call.words('a1', 'That will be ninety dollars.');
    call.play({ type: 'stop', reason: 'guardrail', only: 'a1' });
    expect(itemOf(call.playback, 'a1')?.stopped).toBe('guardrail');
    const sent = call.count('media');
    const cleared = call.count('clear');

    // Its first audio comes all the same. The shell looks at whether the
    // response was dropped, not at whether the message was stopped: a hold is
    // begun, and Twilio cleared for it, though none of this will ever play.
    const before = call.log.length;
    call.audio('a1');
    expect(types(call.log.slice(before))).toEqual(['playback.pause', 'timer.arm']);
    expect(holdPhase(call.floor)).toBe('paused');
    expect(call.floor.hold?.begunOver).toBe(true);
    expect(call.count('clear')).toBe(cleared + 1);
    expect(call.count('media')).toBe(sent);
    // The rest of it begins nothing more: the message has audio now.
    const then = call.log.length;
    call.audio('a1');
    expect(call.log.slice(then)).toEqual([]);
  });
});

describe('put right since, in step with the gateway', () => {
  /**
   * The reply to the first turn is being generated, with nothing of it heard,
   * and the caller speaks through it and stops. It is saving, as in the
   * gateway's test: a tool call has begun.
   */
  function spokenOverSilence(): Call {
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.callerAudio(LOUD, BARGE_IN_VOICED_MS + 200);
    call.speechStopped(1_300, true);
    return call;
  }

  it('gives up a reply the caller heard none of once they plainly took the floor, and hands their turn on as an ordinary one (40098d72)', () => {
    // "I am in 70" was answered, and the caller went on "Second Street on
    // Broadway Avenue" before any of the reply had played. Kept, it asked for
    // a cross street once they stopped, and their answer waited 6.4 s.
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.words('a1', "Okay. What's the nearest exit, cross street, or a business you can see?");
    call.audio('a1');
    const sentBefore = call.count('media');
    call.callerAudio(LOUD, 1_500);
    // Held while they talk, and not given up until they stop.
    expect(call.count('cancel')).toBe(0);
    call.callerAudio(QUIET, 300);
    expect(call.count('media')).toBe(sentBefore);

    call.speechStopped(2_300);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ via: 'speech_stopped', heardMs: 0, voicedMs: 1_500 })]);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([]);
    expect(call.count('media')).toBe(sentBefore);
    expect(of(call.callerTurn('c2'), 'turn.start')).toEqual([{ type: 'turn.start', key: 'c2' }]);
  });

  it('still plays a reply they heard none of after a short sound into the silence ("Hello?")', () => {
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    const sentBefore = call.count('media');
    call.callerAudio(LOUD, 450);
    call.callerAudio(QUIET, 100);
    call.speechStopped(1_100);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([]);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ nothingHeard: true, via: 'speech_stopped' })]);
    expect(call.count('media')).toBeGreaterThan(sentBefore);
  });

  it('holds a reply they heard none of while they are still talking when the longest pause runs out, and plays it once they stop', () => {
    // The sentence of the real call 8b6ae0a9: 500 ms voiced, never 300 ms of
    // quiet, and OpenAI still hears them. Carried on here, the reply started on top of them.
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    const sentBefore = call.count('media');
    call.callerAudio(LOUD, 300);
    call.callerAudio(QUIET, 200);
    call.callerAudio(LOUD, 200);
    call.callerAudio(QUIET, 100);
    call.advance(HOLD_MAX_MS);
    expect(isCallerSpeaking(call.floor)).toBe(true);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([]);
    expect(call.count('media')).toBe(sentBefore);

    // They go quiet: it was brief after all, and the reply goes.
    call.callerAudio(QUIET, 300);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ via: 'gauge', voicedMs: 500, nothingHeard: true })]);
    expect(call.count('media')).toBe(sentBefore + 10);
  });

  it('hands a turn on as an ordinary one when it ended over a reply never heard, with nothing of it there to send', () => {
    // Gateway: 'is answered in the ordinary way: state read, the wait covered, and the reply they never heard given up for its own'.
    const call = spokenOverSilence();
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ nothingHeard: true, via: 'speech_stopped', resumedMs: 0 })]);
    expect(spokeOverSilence(call.floor)).toBe(true);

    const effects = call.callerTurn('c2');
    expect(of(effects, 'turn.start')).toEqual([{ type: 'turn.start', key: 'c2', unheard: true }]);
    expect(of(effects, 'overlap.due')).toEqual([]);
    expect(overlapsWaiting(call.floor)).toBe(false);
    expect([call.floor.overlapPending, spokeOverSilence(call.floor)]).toEqual([false, false]);
    // The turn after it is an ordinary one, and no more.
    expect(of(call.callerTurn('c3'), 'turn.start')).toEqual([{ type: 'turn.start', key: 'c3' }]);
  });

  it('keeps such a turn a brief overlap when the reply reaches the caller before their turn ends', () => {
    // Gateway: 'is still a brief overlap when the reply reaches them before their turn ends'.
    const call = spokenOverSilence();
    call.words('a1', 'Got it. Where exactly on I-95 are you?');
    call.audio('a1');
    expect(spokeOverSilence(call.floor)).toBe(false);

    const effects = call.callerTurn('c2');
    expect(of(effects, 'turn.start')).toEqual([]);
    expect(overlapKeys(call.floor)).toEqual(['c2']);
  });

  it('and when the reply had audio to send as they stopped: it is sent, and their turn is an overlap of it', () => {
    // Gateway: 'keeps a reply the caller has not heard yet, however long they talk over its silence'.
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    call.callerAudio(LOUD, BARGE_IN_VOICED_MS + 100);
    const effects = call.callerTurn('c2');
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ nothingHeard: true, via: 'turn_ended', resumedMs: 200 })]);
    expect(of(effects, 'turn.start')).toEqual([]);
    expect(overlapKeys(call.floor)).toEqual(['c2']);
  });

  /** A reply has been asked for and has not started; the caller begins to speak. Nothing is playing or being generated: no hold. */
  function talkingBeforeTheReply(ms = 200): Call {
    const call = greeted();
    call.callerTurn('c1');
    call.replyOwed = true;
    call.speechStarted();
    call.callerAudio(LOUD, ms);
    expect(isHolding(call.floor)).toBe(false);
    return call;
  }

  it('holds a reply that begins while the caller is already talking, and gives it up when they go on', () => {
    // Gateway: 'is held back from its first instant, and given up when they go on talking: their turn is then answered'.
    const call = talkingBeforeTheReply();
    const sent = call.count('media');
    call.begin();
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    expect(call.count('media')).toBe(sent);
    expect(call.count('clear')).toBe(1);
    expect(holdPhase(call.floor)).toBe('paused');
    expect(call.floor.hold).toMatchObject({ begunOver: true, nothingHeard: false, timer: true });

    // The 200 ms they had said before it began count: 450 ms in all, and they have the floor.
    call.callerAudio(LOUD, BARGE_IN_VOICED_MS - 200 - 20);
    expect(call.count('cancel')).toBe(0);
    call.callerAudio(LOUD, 20);
    expect(call.count('cancel')).toBe(1);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ heard: '', heardMs: 0, via: 'gauge', begunOver: true })]);
    // Counted from before the reply began: 200 ms then, and the rest since.
    expect(Number(call.trail(CallEventType.AI_INTERRUPTED)[0]!.voicedMs)).toBeGreaterThanOrEqual(BARGE_IN_VOICED_MS);
    call.speechStopped(1_600);
    expect(of(call.callerTurn('c2'), 'turn.start')).toEqual([{ type: 'turn.start', key: 'c2' }]);
  });

  it('plays such a reply once they go quiet, without counting a pause, and puts their turn aside as an overlap of it', () => {
    // Gateway: 'plays once they go quiet, when what they said over it was brief, and their turn is put aside as a brief overlap of it'.
    const call = talkingBeforeTheReply();
    const sent = call.count('media');
    call.begin();
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    call.callerAudio(LOUD, 200);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    expect(call.count('media')).toBe(sent + 10);
    // 200 ms before the reply and 200 after: brief, all told.
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ begunOver: true, nothingHeard: false, via: 'gauge', voicedMs: 400 })]);
    expect(pauses(call.floor)).toBe(0);
    call.speechStopped(900);
    expect(of(call.callerTurn('c2'), 'turn.start')).toEqual([]);
  });

  it('gives up a reply that begins once the caller has said a second of something else, and answers what they said', () => {
    // Real call ada4611e: the caller had been giving their address for two seconds when the reply to the turn
    // before came in. Their speech was counted from that moment only (500 ms, "brief"), and the reply began
    // 270 ms after their last word and ran over the rest of the address. What they had already said counts.
    const call = talkingBeforeTheReply(1_000);
    const sent = call.count('media');
    call.begin();
    call.words('a1', 'Sorry, where exactly, a street name or a business you can see?');
    call.audio('a1');
    call.callerAudio(QUIET, 20);
    expect(call.count('cancel')).toBe(1);
    expect(call.count('media')).toBe(sent);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ heard: '', heardMs: 0, via: 'gauge', begunOver: true, voicedMs: 1_000 })]);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([]);
    // They go quiet, and nothing of that reply is played into the quiet.
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS + 200);
    expect(call.count('media')).toBe(sent);
    call.speechStopped(1_500);
    expect(call.trail(CallEventType.TALKED_OVER)).toEqual([]);
    expect(of(call.callerTurn('c2'), 'turn.start')).toEqual([{ type: 'turn.start', key: 'c2' }]);
  });

  it('hears the caller on the line before OpenAI says they are speaking, and not in a click or once a reply is playing', () => {
    const call = greeted();
    call.callerTurn('c1');
    expect(isSounding(call.floor)).toBe(false);
    // Two frames of a click.
    call.callerAudio(LOUD, 40);
    expect(isSounding(call.floor)).toBe(false);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    // A voice: OpenAI has said nothing yet.
    call.callerAudio(LOUD, SOUNDING_VOICED_MS);
    expect(isCallerSpeaking(call.floor)).toBe(false);
    expect(isSounding(call.floor)).toBe(true);
    // Still theirs through a breath, and over once they have been quiet as long as ends a burst.
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS - 20);
    expect(isSounding(call.floor)).toBe(true);
    call.callerAudio(QUIET, 20);
    expect(isSounding(call.floor)).toBe(false);
    expect(call.floor.burstMs).toBe(0);
  });

  describe('a sound on the line as a reply begins, which OpenAI has not called speech (c2f3acef)', () => {
    // A second of sound came from the caller's side as the read-back began. The gateway's own ear took it for the
    // caller taking the floor and gave the read-back up; OpenAI had heard no speech, so no turn of theirs followed
    // and nothing asked for another reply. Nine seconds of nothing, until they said "Hello?".

    /** A reply is owed, and the line is loud with something OpenAI says nothing about. Nothing is held yet. */
    function soundBeforeTheReply(ms: number): Call {
      const call = greeted();
      call.callerTurn('c1');
      call.replyOwed = true;
      call.callerAudio(LOUD, ms);
      expect(isCallerSpeaking(call.floor)).toBe(false);
      expect(isSounding(call.floor)).toBe(true);
      return call;
    }

    it('holds the reply back and does not give it up, however long the sound has gone on: it is said once the line is quiet', () => {
      const call = soundBeforeTheReply(1_000);
      const sent = call.count('media');
      call.begin();
      call.words('a1', "A tow at Big River Drive. We'll call you back on this number. Did I get all that right?");
      call.audio('a1');
      expect(call.count('media')).toBe(sent);
      expect(call.floor.hold).toMatchObject({ begunOver: true, unconfirmed: true, paused: true });
      // More of it, well past what would be an interruption: still held, and not cancelled.
      call.callerAudio(LOUD, 400);
      expect(call.count('cancel')).toBe(0);
      expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([]);
      expect(call.count('media')).toBe(sent);

      call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
      expect(call.count('media')).toBe(sent + 10);
      expect(call.count('cancel')).toBe(0);
      expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ begunOver: true, unconfirmed: true, via: 'gauge', resumedMs: 200 })]);
      expect(pauses(call.floor)).toBe(0);
      // No turn of theirs came of it: their next one is not words put aside as said over that reply.
      expect(call.floor.overlapPending).toBe(false);
    });

    it('says it when the hold has run its time, if the sound goes on and OpenAI still calls none of it speech', () => {
      const call = soundBeforeTheReply(400);
      const sent = call.count('media');
      call.begin();
      call.audio('a1');
      call.callerAudio(LOUD, HOLD_MAX_MS - 20);
      expect(call.count('media')).toBe(sent);
      expect(call.count('cancel')).toBe(0);
      call.advance(HOLD_MAX_MS);
      expect(call.count('media')).toBe(sent + 10);
      expect(call.count('cancel')).toBe(0);
      expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ unconfirmed: true, via: 'timer' })]);
      // And is not stopped for that sound again: a noisy line would have it a third of a second at a time.
      const cleared = call.count('clear');
      call.audio('a1');
      call.callerAudio(LOUD, 1_000);
      expect(call.count('clear')).toBe(cleared);
      expect(call.count('cancel')).toBe(0);
    });

    it('gives it up, as before, once OpenAI says the caller is speaking', () => {
      // Real call ada4611e, where OpenAI's word came 400 ms after the caller began: what they had said by then counts.
      const call = soundBeforeTheReply(500);
      const sent = call.count('media');
      call.begin();
      call.words('a1', 'Sorry, where exactly, a street name or a business you can see?');
      call.audio('a1');
      call.callerAudio(LOUD, 100);
      expect(call.count('cancel')).toBe(0);
      call.speechStarted();
      expect(call.floor.hold?.unconfirmed).toBeUndefined();
      call.callerAudio(LOUD, 60);
      expect(call.count('cancel')).toBe(1);
      expect(call.count('media')).toBe(sent);
      expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ heard: '', heardMs: 0, via: 'gauge', begunOver: true })]);
      expect(call.trail(CallEventType.AI_INTERRUPTED)[0]).not.toHaveProperty('unconfirmed');
    });
  });

  it('sends a reply that came in the quiet after their last sound as soon as that sound is 300 ms old', () => {
    // Gateway: 'goes as soon as their last sound is 300 ms old, when it came in the quiet after it'.
    const call = talkingBeforeTheReply();
    call.callerAudio(QUIET, 200);
    const sent = call.count('media');
    call.begin();
    call.audio('a1');
    expect(call.count('media')).toBe(sent);
    call.callerAudio(QUIET, 80);
    expect(call.count('media')).toBe(sent);
    call.callerAudio(QUIET, 20);
    expect(call.count('media')).toBe(sent + 10);
  });

  it('holds nothing once they have in fact finished, though OpenAI still hears speech: talking is sound less than 300 ms old', () => {
    // Gateway: 'is not held at all once they have in fact finished, though OpenAI still hears speech'.
    const call = talkingBeforeTheReply(400);
    expect(isCallerTalking(call.floor)).toBe(true);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS - 20);
    expect(isCallerTalking(call.floor)).toBe(true);
    call.callerAudio(QUIET, 20);
    expect([isCallerSpeaking(call.floor), isCallerTalking(call.floor)]).toEqual([true, false]);

    const sent = call.count('media');
    call.begin();
    call.audio('a1');
    expect(call.count('media')).toBe(sent + 10);
    expect(isHolding(call.floor)).toBe(false);
    // And a filler may be played then, as it may not while they talk.
    const other = talkingBeforeTheReply(400);
    expect(other.filler('Mm-hm.', 1600)).toBe(false);
    other.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    expect(other.filler('Mm-hm.', 1600)).toBe(true);
  });

  it('leaves a hold that is already judging them alone when a reply begins', () => {
    const call = greeted();
    call.callerTurn('c1');
    call.begin();
    call.speechStarted();
    call.callerAudio(LOUD, 200);
    const before = call.floor.hold;
    call.words('a1', 'Where exactly on I-95 are you?');
    call.audio('a1');
    expect(call.floor.hold).toBe(before);
    expect(call.floor.hold).toMatchObject({ nothingHeard: true, begunOver: false });
  });
});

/* -------------------------------------------------------------------------- */
/*  Long made-up calls, against the gateway's own methods                     */
/* -------------------------------------------------------------------------- */

interface GatewayItem {
  id: string;
  responseId: string | null;
  text: string;
  bytesReceived: number;
  bytesSent: number;
  bytesPlayed: number;
  generated: boolean;
  stopped: StopReason | null;
  settled: boolean;
  synthetic: boolean;
}

interface GatewayTimer {
  name: string;
  due: number;
  fired: () => void;
}

interface GatewayHold {
  startedAt: number;
  gauge: SpeechGauge;
  timer: GatewayTimer | null;
  paused: boolean;
  pausedAt: number | null;
  resumed: boolean;
  nothingHeard: boolean;
  begunOver?: boolean;
  /** Begun on the line's own sound, with OpenAI not having said the caller is speaking: held back, never given up, until it does. */
  unconfirmed?: boolean;
  /** The reply was said after such a hold: not stopped again for that sound until OpenAI calls it speech. */
  earOnly?: boolean;
}

/**
 * The floor of realtime-voice.gateway.ts as it was before the machine took
 * its place (commit d94a260), copied out method by method with its sockets
 * taken away: the media frame handler, interrupt, beginsOverCaller,
 * pausePlayback, holdExpired, judgeHold, speechStopped, endHold,
 * stopSpeaking, measureEndpoint, answerDeferred, checkIdle, and the parts of
 * callerTurn, resolveLine and finish that touch them. Its gauges are the
 * gateway's own classes. The playback it leans on (forwardAudio, sendAudio, handleMark,
 * settleItem) is copied out with it, every item kept in one map, so the two
 * sides share no code but the gauges' arithmetic, which speech-gauge.test.ts
 * holds to what it was. What it would send and record is written to `out` as
 * lines of text, the lines the shell above writes.
 *
 * Where the gateway hands over to the reply (startTurn, and what becomes of
 * an overlap once its words are read), both sides do the same simple thing.
 */
class Gateway {
  now = 1_000_000;
  out: string[] = [];

  readonly items = new Map<string, GatewayItem>();
  readonly marks = new Map<string, { itemId: string; bytes: number }>();
  markCounter = 0;
  currentResponseId: string | null = null;
  responding = false;
  toolsRunning = false;
  callerTurn = 0;

  hold: GatewayHold | null = null;
  callerSpeaking = false;
  readonly voice = new VoiceLevel();
  overlapPending = false;
  overlapUnheard = false;
  readonly deferredTurns: string[] = [];
  deferredTimer: GatewayTimer | null = null;
  readonly callerText = new Map<string, string | null>();
  speechBeganAt: number | null = null;
  turnEndedAt: number | null = null;
  turnReplies: string[] = [];
  readonly ear = new SpeechGauge();
  lastVoicedAt: number | null = null;
  lastSoundAt: number | null = null;
  endpointMs: number | null = null;
  readonly endpoints: number[] = [];
  pauses = 0;

  replyOwed = false;
  ending = false;
  responsesSinceEnding = 0;
  readonly readBacks = new Set<string>();
  readonly asks = new Map<string, { action: string; turn: number }>();
  noInputTimer = false;
  closed = false;

  /** The timers running, in the order they were armed. */
  readonly live: GatewayTimer[] = [];

  get playing(): boolean {
    for (const item of this.items.values()) {
      if (!item.stopped && (item.bytesPlayed < item.bytesSent || item.bytesSent < item.bytesReceived)) return true;
    }
    return false;
  }

  private timer(name: string, ms: number, fired: () => void): GatewayTimer {
    // The gateway never has two of a name running.
    expect(this.live.some((timer) => timer.name === name)).toBe(false);
    const timer = { name, due: this.now + ms, fired };
    this.live.push(timer);
    this.out.push(`timer+ ${name} ${ms}`);
    return timer;
  }

  private clearTimeout(timer: GatewayTimer): void {
    // Nor clears one that is not.
    const index = this.live.indexOf(timer);
    expect(index).toBeGreaterThanOrEqual(0);
    this.live.splice(index, 1);
    this.out.push(`timer- ${timer.name}`);
  }

  /** The next timer due, the earliest armed first among those due together. */
  nextDue(): GatewayTimer | undefined {
    return [...this.live].sort((a, b) => a.due - b.due)[0];
  }

  fire(timer: GatewayTimer): void {
    this.live.splice(this.live.indexOf(timer), 1);
    timer.fired();
  }

  /* handleMessage, the media branch */

  /** Voiced sound in the burst under way, with nothing playing (`FloorState.burstMs`). */
  burstMs = 0;
  /** The same while the receptionist is playing (`FloorState.overMs`): what a new hold is credited with at OpenAI's word. */
  overMs = 0;

  callerSounding(): boolean {
    return this.burstMs >= 120 && this.ear.trailingSilenceMs < 300;
  }

  media(rms: number, ms: number): void {
    const voiced = this.ear.feedLevel(rms, ms, this.voice.minVoicedRms);
    this.burstMs = this.playing ? 0 : voiced ? this.burstMs + ms : this.ear.trailingSilenceMs >= 300 ? 0 : this.burstMs;
    this.overMs = !this.playing ? 0 : voiced ? this.overMs + ms : this.ear.trailingSilenceMs >= 300 ? 0 : this.overMs;
    if (voiced && this.callerSpeaking) this.lastVoicedAt = this.now;
    if (this.hold) this.judgeHold(rms, ms);
    else if (this.callerSpeaking && !this.playing) this.voice.feedLevel(rms);
  }

  /* The conversation's callbacks */

  onSpeechStarted(): void {
    this.callerSpeaking = true;
    this.speechBeganAt ??= this.now;
    this.interrupt();
  }

  onSpeechStopped(durationMs: number): void {
    this.callerSpeaking = false;
    this.burstMs = 0;
    this.speechStopped(durationMs);
  }

  onResponseStarted(responseId: string): void {
    this.turnReplies.push(responseId);
    this.responding = true;
    this.currentResponseId = responseId;
    this.replyOwed = false;
    this.clearNoInputTimer();
  }

  /** callerTurn, without what is the transcript's and the reply's. */
  onCallerTurn(itemId: string): void {
    this.speechBeganAt = null;
    this.burstMs = 0;
    this.callerTurn += 1;
    this.turnEndedAt = this.now;
    this.turnReplies = [];
    this.measureEndpoint(this.turnEndedAt);
    this.out.push(`measured ${JSON.stringify([this.lastSoundAt, this.endpointMs])}`);
    if (this.closed) return;

    if (this.hold) {
      if (!this.hold.resumed) this.endHold('resume', 'turn_ended');
      this.hold = null;
    }
    if (this.overlapPending) {
      this.overlapPending = false;
      const unheard = this.overlapUnheard;
      this.overlapUnheard = false;
      if (!unheard) {
        this.deferredTurns.push(itemId);
        this.answerDeferred();
        return;
      }
      this.out.push(`startTurn ${itemId} unheard`);
      return;
    }
    this.out.push(`startTurn ${itemId}`);
  }

  private measureEndpoint(turnEndedAt: number): void {
    const last = this.lastVoicedAt;
    this.lastVoicedAt = null;
    const measured = last !== null && turnEndedAt - last <= 10_000;
    this.lastSoundAt = measured ? last : null;
    this.endpointMs = measured ? turnEndedAt - last : null;
    if (this.endpointMs !== null) this.endpoints.push(this.endpointMs);
  }

  /** resolveLine, as far as the floor comes into it. */
  onCallerTranscript(key: string, text: string | null): void {
    this.callerText.set(key, text);
    const deferred = this.deferredTurns.includes(key);
    if (deferred) this.answerDeferred();
  }

  /** stillThinking and nothingSaid, as far as the floor comes into it. */
  noReplyToTurn(): void {
    this.turnEndedAt = null;
    this.lastSoundAt = null;
    this.checkIdle();
  }

  answerDeferred(waited = false): void {
    if (this.deferredTurns.length === 0 || this.closed) return;
    if (this.hold || this.playing || this.responding || this.toolsRunning) return;
    if (!waited && !this.deferredTurns.every((id) => this.callerText.has(id))) {
      this.deferredTimer ??= this.timer('deferred', 1_500, () => {
        this.deferredTimer = null;
        this.answerDeferred(true);
      });
      return;
    }
    if (this.deferredTimer) {
      this.clearTimeout(this.deferredTimer);
      this.deferredTimer = null;
    }

    const known = this.deferredTurns.every((id) => this.callerText.has(id));
    const ids = this.deferredTurns.splice(0);
    const said = ids
      .map((id) => this.callerText.get(id))
      .filter((text): text is string => Boolean(text))
      .join(' ')
      .trim();
    this.out.push(`overlap ${JSON.stringify({ keys: ids, said, known })}`);
    // In the place of judgeOverlap and settleOverlap.
    if (known && (!said || said === 'Okay.')) this.noReplyNeeded();
    else this.out.push('startTurn overlap');
  }

  private noReplyNeeded(): void {
    this.out.push('noReply');
    this.turnEndedAt = null;
    this.checkIdle();
  }

  /* Assistant audio and playback */

  private item(itemId: string): GatewayItem {
    let item = this.items.get(itemId);
    if (!item) {
      item = { id: itemId, responseId: this.currentResponseId, text: '', bytesReceived: 0, bytesSent: 0, bytesPlayed: 0, generated: false, stopped: null, settled: false, synthetic: false };
      this.items.set(itemId, item);
    }
    return item;
  }

  forwardAudio(itemId: string, bytes: number): void {
    // The gateway also passes over a message of a response it has dropped (`staleResponses`); none is dropped here.
    if ((this.callerTalking() || this.callerSounding()) && !(this.hold && !this.hold.resumed)) {
      if (!this.closed && (this.items.get(itemId)?.bytesReceived ?? 0) === 0) this.beginsOverCaller();
    }
    const item = this.item(itemId);
    const from = item.bytesReceived;
    item.bytesReceived += bytes;
    if (item.stopped || this.closed) return;
    if (this.hold?.paused && !this.hold.resumed) return;
    this.sendAudio(item, from, bytes);
  }

  /** `from`: where in the item the audio handed to sendAudio begins, which the gateway holds as a buffer. */
  private sendAudio(item: GatewayItem, from: number, length: number): void {
    if (length === 0) return;
    // afterPlayback, on the first frame sent: every item here is a message of the model's.
    this.overlapUnheard = false;
    if (!item.synthetic && this.turnEndedAt !== null && item.responseId !== null && this.turnReplies.includes(item.responseId)) {
      const now = this.now;
      const wait: { afterTurnMs: number; afterLastSoundMs?: number } = { afterTurnMs: now - this.turnEndedAt };
      if (this.lastSoundAt !== null) {
        wait.afterLastSoundMs = now - this.lastSoundAt + this.unplayedMs();
        this.lastSoundAt = null;
      }
      this.turnEndedAt = null;
      this.out.push(`reached ${item.id} ${JSON.stringify(wait)}`);
    }
    let sinceMark = 0;
    for (let offset = 0; offset < length; offset += 160) {
      const frame = Math.min(160, length - offset);
      this.out.push(`send ${item.id} ${from + offset} ${from + offset + frame}`);
      item.bytesSent += frame;
      sinceMark += frame;
      if (sinceMark >= 800) {
        this.mark(item);
        sinceMark = 0;
      }
    }
    if (sinceMark > 0) this.mark(item);
  }

  private unplayedMs(): number {
    let bytes = 0;
    for (const item of this.items.values()) {
      if (!item.stopped && !item.settled) bytes += Math.max(0, item.bytesSent - item.bytesPlayed);
    }
    return Math.round(bytes / 8);
  }

  private mark(item: GatewayItem): void {
    const name = `p${++this.markCounter}`;
    this.marks.set(name, { itemId: item.id, bytes: item.bytesSent });
    this.out.push(`mark ${name}`);
  }

  private sendUnheard(item: GatewayItem): void {
    if (item.bytesSent >= item.bytesReceived) return;
    this.sendAudio(item, item.bytesSent, item.bytesReceived - item.bytesSent);
  }

  handleMark(name: string): void {
    const mark = name ? this.marks.get(name) : undefined;
    if (!name || !mark) return;
    this.marks.delete(name);
    const item = this.items.get(mark.itemId);
    if (!item || item.stopped) return;
    item.bytesPlayed = Math.max(item.bytesPlayed, mark.bytes);
    this.settleItem(item);
    this.checkIdle();
  }

  monitorSpeech(itemId: string, text: string): void {
    const item = this.item(itemId);
    if (item.stopped) return;
    item.text = text;
  }

  responseDone(responseId: string): void {
    this.responding = false;
    if (this.currentResponseId === responseId) this.currentResponseId = null;
    if (this.ending) this.responsesSinceEnding += 1;
    for (const item of this.items.values()) {
      if (item.responseId === responseId || item.responseId === null) {
        item.generated = true;
        this.settleItem(item);
      }
    }
    this.checkIdle();
  }

  private settleItem(item: GatewayItem): void {
    if (item.settled) return;
    const playedInFull = item.generated && item.bytesSent >= item.bytesReceived && item.bytesPlayed >= item.bytesSent;
    if (!item.stopped && !playedInFull) return;
    item.settled = true;
    this.out.push(`settled ${JSON.stringify([item.id, item.text, item.stopped, item.bytesPlayed, item.bytesReceived])}`);
  }

  /* Barge-in */

  private interrupt(): void {
    this.clearNoInputTimer();
    this.out.push('quiet-');
    // OpenAI hears them too: a hold begun on the line's own sound is judged like any other from here.
    if (this.hold?.unconfirmed) this.hold.unconfirmed = false;
    if (this.closed || (this.hold && !this.hold.resumed)) return;
    if (!this.playing && !this.responding) return;

    if (this.hold?.timer) this.clearTimeout(this.hold.timer);
    const nothingHeard = !this.playing;
    if (nothingHeard) this.pausePlayback();
    const startedAt = this.now;
    // What they said before OpenAI's word of it: the line's own burst, what a hold already watching had counted,
    // or, with no hold watching, the sound heard over the reply, up to what it takes to pause.
    const already = nothingHeard ? this.burstMs : this.hold ? Math.min(this.hold.gauge.voicedMs, 400) : Math.min(this.overMs, 300);
    const heard = new SpeechGauge(undefined, this.voice.minVoicedRms);
    heard.heardAlready(already);
    this.hold = {
      startedAt,
      gauge: heard,
      timer: this.timer('hold', 1_200, () => this.holdExpired()),
      paused: nothingHeard,
      pausedAt: nothingHeard ? startedAt : null,
      resumed: false,
      nothingHeard,
    };
  }

  callerTalking(): boolean {
    return this.callerSpeaking && this.ear.trailingSilenceMs < 300;
  }

  private beginsOverCaller(): void {
    if (this.hold?.timer) this.clearTimeout(this.hold.timer);
    this.pausePlayback();
    const startedAt = this.now;
    const gauge = new SpeechGauge(undefined, this.voice.minVoicedRms);
    gauge.heardAlready(this.burstMs);
    if (this.ear.trailingSilenceMs > 0) gauge.feedLevel(Math.min(this.ear.floor, gauge.minVoicedRms - 1), this.ear.trailingSilenceMs);
    this.hold = {
      startedAt,
      gauge,
      timer: this.timer('hold', 1_200, () => this.holdExpired()),
      paused: true,
      pausedAt: startedAt,
      resumed: false,
      nothingHeard: false,
      begunOver: true,
      ...(this.callerSpeaking ? {} : { unconfirmed: true }),
    };
  }

  private pausePlayback(): void {
    this.out.push('clear');
    this.marks.clear();
    for (const item of this.items.values()) {
      if (!item.stopped && !item.settled) item.bytesSent = item.bytesPlayed;
    }
  }

  private holdExpired(): void {
    const hold = this.hold;
    if (!hold) return;
    hold.timer = null;
    const stillTalking = hold.paused && this.callerSpeaking && hold.gauge.trailingSilenceMs < 300;
    if (hold.unconfirmed) this.endHold('resume', 'timer');
    else if (hold.gauge.voicedMs < (hold.nothingHeard ? 650 : 450) && !stillTalking) this.endHold('resume', 'timer');
    else if (!hold.nothingHeard) this.endHold('interrupt', 'timer');
  }

  private judgeHold(rms: number, ms: number): void {
    const hold = this.hold;
    if (!hold) return;
    hold.gauge.feedLevel(rms, ms);

    const earAlone = Boolean(hold.earOnly) && !this.callerSpeaking;
    if (hold.gauge.voicedMs >= (hold.nothingHeard ? 650 : 450) && !hold.unconfirmed && !earAlone) {
      if (!hold.nothingHeard) this.endHold('interrupt', 'gauge');
    } else if (hold.gauge.trailingSilenceMs >= 300) {
      if (!hold.resumed) this.endHold('resume', 'gauge');
      else if (hold.gauge.voicedMs > 0) hold.gauge = new SpeechGauge(hold.gauge.floor, hold.gauge.minVoicedRms);
    } else if (!hold.paused && !hold.resumed && hold.gauge.voicedMs >= 300) {
      hold.paused = true;
      hold.pausedAt = this.now;
      this.pausePlayback();
    } else if (hold.resumed && hold.gauge.voicedMs >= 300 && this.playing && !earAlone) {
      if (hold.timer) this.clearTimeout(hold.timer);
      hold.resumed = false;
      hold.paused = true;
      hold.nothingHeard = false;
      hold.startedAt = this.now;
      hold.pausedAt = hold.startedAt;
      hold.timer = this.timer('hold', 1_200, () => this.holdExpired());
      this.pausePlayback();
    }
  }

  private speechStopped(durationMs: number): void {
    const hold = this.hold;
    if (!hold) return;
    if (!hold.resumed) {
      // A reply they heard none of, by their voiced time: given up once they plainly took the floor (40098d72).
      const interrupt = hold.nothingHeard ? hold.gauge.voicedMs >= 650 : durationMs >= 650 && !hold.begunOver;
      this.endHold(interrupt ? 'interrupt' : 'resume', 'speech_stopped', durationMs);
    } else if (durationMs >= 1_500 && !hold.begunOver) {
      this.logEvent('TALKED_OVER', {
        spokenMs: durationMs,
        voicedMs: Math.round(hold.gauge.voicedMs),
        loudestRms: Math.round(hold.gauge.loudestRms),
        minVoicedRms: hold.gauge.minVoicedRms,
      });
    }
    this.hold = null;
  }

  private endHold(outcome: 'interrupt' | 'resume', via: 'gauge' | 'timer' | 'speech_stopped' | 'turn_ended', spokenMs?: number): void {
    const hold = this.hold;
    if (!hold) return;
    if (hold.timer) this.clearTimeout(hold.timer);
    const holdMs = this.now - hold.startedAt;
    const decided = {
      holdMs,
      voicedMs: Math.round(hold.gauge.voicedMs),
      ...(spokenMs !== undefined ? { spokenMs } : {}),
      via,
      loudestRms: Math.round(hold.gauge.loudestRms),
      minVoicedRms: hold.gauge.minVoicedRms,
      ...(hold.begunOver ? { begunOver: true } : {}),
      ...(hold.unconfirmed ? { unconfirmed: true } : {}),
    };

    if (outcome === 'interrupt') {
      this.hold = null;
      const stopped = this.stopSpeaking('interrupted');
      if (stopped.length > 0) {
        const cut = stopped[0]!;
        this.logEvent('AI_INTERRUPTED', {
          heardMs: Math.round(cut.bytesPlayed / 8),
          text: cut.text,
          heard: heardPortion(cut.text, cut.bytesPlayed, cut.bytesReceived),
          ...decided,
        });
      }
      const readBack = stopped.find((item) => item.responseId && this.readBacks.has(item.responseId));
      if (readBack) {
        const heard = heardPortion(readBack.text, readBack.bytesPlayed, readBack.bytesReceived);
        this.out.push(`op ${JSON.stringify({ kind: 'read_back_cut', heard })}`);
      }
      const ask = stopped.find((item) => item.responseId && this.asks.has(item.responseId));
      if (ask && ask.text.includes('?')) {
        const heard = heardPortion(ask.text, ask.bytesPlayed, ask.bytesReceived);
        const { action, turn } = this.asks.get(ask.responseId!)!;
        if (!heard.includes('?')) this.out.push(`takeBack ${action} ${turn}`);
      }
      return;
    }

    hold.timer = null;
    hold.resumed = true;
    // A sound OpenAI never took for speech: the reply is said, and no turn of the caller's comes of it.
    const unconfirmed = Boolean(hold.unconfirmed);
    hold.unconfirmed = false;
    if (unconfirmed) hold.earOnly = true;
    const spokenOver = !(hold.begunOver && hold.gauge.voicedMs === 0) && !unconfirmed;
    hold.gauge = new SpeechGauge(hold.gauge.floor, hold.gauge.minVoicedRms);
    if (spokenOver) this.overlapPending = true;
    if (hold.paused && !hold.nothingHeard && !hold.begunOver) this.pauses += 1;
    let resumedMs = 0;
    for (const item of this.items.values()) {
      if (item.stopped || item.settled) continue;
      resumedMs += (item.bytesReceived - item.bytesSent) / 8;
      this.sendUnheard(item);
    }
    this.overlapUnheard = hold.nothingHeard && Math.round(resumedMs) === 0;
    const pausedMs = hold.pausedAt === null ? null : this.now - hold.pausedAt;
    this.logEvent('HOLD_RESUMED', {
      ...decided,
      resumedMs: Math.round(resumedMs),
      nothingHeard: hold.nothingHeard,
      ...(pausedMs !== null ? { pausedMs } : { playedThrough: true }),
    });
    this.checkIdle();
  }

  private stopSpeaking(reason: StopReason): GatewayItem[] {
    if (this.responding) this.out.push('cancel');

    const stopped: GatewayItem[] = [];
    for (const item of [...this.items.values()]) {
      if (item.stopped || item.settled) continue;
      item.stopped = reason;
      if (!item.synthetic) this.out.push(`truncate ${item.id} ${item.bytesPlayed / 8}`);
      stopped.push(item);
    }

    this.out.push('clear');
    for (const item of stopped) this.settleItem(item);
    return stopped;
  }

  /* Silence and ending */

  checkIdle(): void {
    if (this.closed || this.responding || this.toolsRunning || this.playing) return;
    if (this.replyOwed) return;
    if (this.hold && !this.hold.resumed) return;

    if (this.ending) {
      if (this.responsesSinceEnding > 0) this.out.push('hangup');
      return;
    }
    if (this.deferredTurns.length > 0) {
      this.out.push('idle: overlaps');
      this.answerDeferred();
      return;
    }
    this.armNoInputTimer();
  }

  private armNoInputTimer(): void {
    this.clearNoInputTimer();
    if (this.closed) return;
    this.noInputTimer = true;
    this.out.push('quiet+');
  }

  private clearNoInputTimer(): void {
    this.noInputTimer = false;
  }

  private logEvent(type: string, payload: Record<string, unknown>): void {
    this.out.push(`trail ${type} ${JSON.stringify(payload)} turn=${this.callerTurn}`);
  }

  /** teardown and finish, as far as the floor and playback come into them. */
  teardown(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearNoInputTimer();
    if (this.deferredTimer) this.clearTimeout(this.deferredTimer);
    if (this.hold?.timer) this.clearTimeout(this.hold.timer);
    this.hold = null;
    for (const item of this.items.values()) {
      if (!item.settled && !item.stopped) {
        item.stopped = 'hangup';
        this.settleItem(item);
      }
    }
  }
}

/** A small fixed generator: the same seed gives the same call. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LINES = ['Where exactly on I-95 are you?', 'Okay. Does it roll? Take your time.', 'So that is a Honda Civic at exit 12 on I-95, and the best number is the one you are calling from.', 'Got it.'];
const SAID = ['Okay.', 'Yes.', 'Hello? Hello?', 'Right, exit 14.', '', null];
const CHUNKS = [1600, 1600, 1600, 3200, 800, 480, 37];
const SPOKEN = [120, 400, 449, 450, 900, 1_499, 1_500, 1_500, 3_000, 3_000];

/** What the rest of the call reads of the floor, and the floor itself, from the machine. */
function ours(call: Call) {
  const floor = call.floor;
  const hold = floor.hold;
  return {
    callerSpeaking: isCallerSpeaking(floor),
    holding: isHolding(floor),
    held: isHeld(floor),
    holdsPlayback: holdsPlayback(floor),
    hold: hold && {
      startedAt: hold.startedAt,
      timer: hold.timer,
      paused: hold.paused,
      pausedAt: hold.pausedAt,
      resumed: hold.resumed,
      nothingHeard: hold.nothingHeard,
      begunOver: hold.begunOver,
      gauge: [hold.gauge.voicedMs, hold.gauge.totalMs, hold.gauge.trailingSilenceMs, hold.gauge.loudestRms, hold.gauge.minVoicedRms, gaugeFloor(hold.gauge)],
    },
    ear: [floor.ear.voicedMs, floor.ear.totalMs, floor.ear.trailingSilenceMs, floor.ear.loudestRms, gaugeFloor(floor.ear)],
    voiceBar: voiceBar(floor),
    speechBeganAt: speechBeganAt(floor),
    lastVoicedAt: floor.lastVoicedAt,
    lastSoundAt: lastSoundAt(floor),
    endpointMs: endpointMs(floor),
    endpoints: endpoints(floor),
    pauses: pauses(floor),
    overlapPending: floor.overlapPending,
    overlapUnheard: spokeOverSilence(floor),
    callerTalking: isCallerTalking(floor),
    overlapsWaiting: overlapsWaiting(floor),
    overlapKeys: overlapKeys(floor),
    closed: floor.closed,
    playing: isPlaying(call.playback),
    turnEndedAt: call.turnEndedAt,
    quietTimed: call.quietTimed,
    timers: [...call.timers].sort((a, b) => a[1] - b[1]),
  };
}

/** The same, from the gateway's fields. */
function theirs(gateway: Gateway): ReturnType<typeof ours> {
  const hold = gateway.hold;
  return {
    callerSpeaking: gateway.callerSpeaking,
    holding: Boolean(hold),
    held: Boolean(hold && !hold.resumed),
    holdsPlayback: Boolean(hold?.paused && !hold.resumed),
    hold: hold && {
      startedAt: hold.startedAt,
      timer: hold.timer !== null,
      paused: hold.paused,
      pausedAt: hold.pausedAt,
      resumed: hold.resumed,
      nothingHeard: hold.nothingHeard,
      begunOver: Boolean(hold.begunOver),
      gauge: [hold.gauge.voicedMs, hold.gauge.totalMs, hold.gauge.trailingSilenceMs, hold.gauge.loudestRms, hold.gauge.minVoicedRms, hold.gauge.floor],
    },
    ear: [gateway.ear.voicedMs, gateway.ear.totalMs, gateway.ear.trailingSilenceMs, gateway.ear.loudestRms, gateway.ear.floor],
    voiceBar: gateway.voice.minVoicedRms,
    speechBeganAt: gateway.speechBeganAt,
    lastVoicedAt: gateway.lastVoicedAt,
    lastSoundAt: gateway.lastSoundAt,
    endpointMs: gateway.endpointMs,
    endpoints: gateway.endpoints,
    pauses: gateway.pauses,
    overlapPending: gateway.overlapPending,
    overlapUnheard: gateway.overlapUnheard,
    callerTalking: gateway.callerTalking(),
    overlapsWaiting: gateway.deferredTurns.length > 0,
    overlapKeys: gateway.deferredTurns,
    closed: gateway.closed,
    playing: gateway.playing,
    turnEndedAt: gateway.turnEndedAt,
    quietTimed: gateway.noInputTimer,
    timers: [...gateway.live].sort((a, b) => a.due - b.due).map((timer): [string, number] => [timer.name, timer.due]),
  };
}

/**
 * One made-up call: a long run of things happening in an order no real call
 * would produce, sent to the machine, through its shell, and to the gateway's
 * methods alike. The model keeps to what the playback machine takes on
 * trust: one response at a time, and nothing more under one that is done.
 */
function madeUpCall(seed: number, length: number) {
  const next = random(seed);
  const chance = (p: number) => next() < p;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));

  const call = new Call();
  const gateway = new Gateway();
  // In the place of judgeOverlap and settleOverlap, as the gateway above has it.
  call.onOverlap = (said, known) => {
    if (known && (!said || said === 'Okay.')) {
      call.out.push('noReply');
      call.turnEndedAt = null;
      call.checkIdle();
    } else {
      call.out.push('startTurn overlap');
    }
  };

  const seen = { holds: 0, resumes: 0, interruptions: 0, talkedOver: 0, overlaps: 0, turns: 0, steps: 0 };
  const kinds = new Set<string>();
  /** Marks sent to Twilio and not yet echoed. One that a pause forgot is echoed all the same, as Twilio echoes it. */
  const pending: string[] = [];

  /** One thing happens, to both; then the two are held together. */
  const both = (toGateway: () => void, toMachine: () => void) => {
    gateway.out = [];
    call.out = [];
    const before = call.floor.hold;
    toGateway();
    toMachine();
    same(call.out, gateway.out);
    same(ours(call), theirs(gateway));
    for (const line of call.out) if (line.startsWith('mark ')) pending.push(line.slice(5));

    // Between one thing and the next nothing is left half done.
    same([call.floor.awaiting, call.floor.closing], [null, null]);
    // The playback machine holds audio back exactly while the floor says a hold has it stopped.
    same(isPaused(call.playback), holdsPlayback(call.floor));

    seen.steps += 1;
    const after = call.floor.hold;
    if (!before && after) seen.holds += 1;
    // What became of a hold that was already on.
    if (before && after && before.resumed && after.resumed && before.gauge.voicedMs > 0 && after.gauge.voicedMs === 0) {
      kinds.add('the count started again while watching');
      if (before.gauge.voicedMs <= 100) kinds.add('the count started again after a click');
    }
    if (before && after && before.resumed && before.nothingHeard && !after.resumed && !after.nothingHeard) kinds.add('a reply they had heard none of, paused again once it was playing');
    if (before && after && before.resumed && !after.resumed && after.startedAt !== before.startedAt && after.paused && before.timer === false) kinds.add('paused again after a resume');
    if (before && after && before.timer && !after.timer && !after.resumed) kinds.add('held past the longest pause');
    if (before && after && before.resumed && after.gauge.voicedMs >= 450) kinds.add('watched on past 450 ms with nothing done');
    // A hold begun at OpenAI's word over a reply being heard, with sound already counted: nothing was watching, so it is the credit (`overMs`).
    if (!before && after && !after.nothingHeard && !after.begunOver && after.gauge.voicedMs > 0) {
      kinds.add('a hold credited with what was heard over the reply before OpenAI said so');
      if (after.gauge.voicedMs === 300) kinds.add('credited with all it takes to pause, and no more');
    }
    for (const line of call.out) {
      if (line.startsWith('trail HOLD_RESUMED')) seen.resumes += 1;
      if (line.startsWith('trail AI_INTERRUPTED')) seen.interruptions += 1;
      if (line.startsWith('trail TALKED_OVER')) seen.talkedOver += 1;
      if (line.startsWith('overlap ')) seen.overlaps += 1;
      if (line.startsWith('startTurn c')) seen.turns += 1;
      if (/^startTurn c\d+ unheard$/.test(line)) kinds.add('a turn that ended over a reply never heard, handed on as an ordinary turn');
      if (line.startsWith('trail HOLD_RESUMED') && line.includes('"begunOver":true')) kinds.add(line.includes('"voicedMs":0,') ? 'a reply that began as they were finishing, sent with nothing said over it' : 'a reply that began over the caller, played once they went quiet');
      if (line.startsWith('trail AI_INTERRUPTED') && line.includes('"begunOver":true')) kinds.add('a reply that began over the caller, given up as they went on');

      // Which ways of ending a hold, and what came of them, the call went through.
      const [, event, via] = /^trail (\w+) .*"via":"(\w+)"/.exec(line) ?? [];
      if (event && via) {
        kinds.add(`${event} ${via}`);
        if (call.out.includes('quiet+')) kinds.add(`the quiet timed as a hold resumed, ${via}`);
        if (line.includes('"nothingHeard":true')) kinds.add('a reply they had heard none of, carried on');
        if (line.includes('"playedThrough":true')) kinds.add('a sound played through');
        if (line.includes('"pausedMs"')) kinds.add('a sound paused for');
      }
      if (line.startsWith('op ')) kinds.add('a read-back cut');
      if (line.startsWith('takeBack ')) kinds.add('an ask taken back');
      if (line === 'timer+ deferred 1500') kinds.add('an overlap waiting for its words');
      if (line.startsWith('overlap ') && line.includes('"known":false')) kinds.add('an overlap handed on without its words');
      if (line === 'noReply') kinds.add('an overlap that needed no reply');
      if (line === 'idle: overlaps' && call.out.some((other) => other.startsWith('trail HOLD_RESUMED'))) {
        // The idle check of a resume came to the overlaps, with the hold still in their way.
        kinds.add(`an overlap found waiting behind a hold as it resumed, ${/"via":"(\w+)"/.exec(call.out.join(' '))?.[1]}`);
      }
    }
  };

  /** Time passes: the timers that come due go off on both, the same ones at the same times. */
  const pass = (ms: number) => {
    const until = call.now + ms;
    for (;;) {
      if (call.timers.size === 0 && gateway.live.length === 0) break;
      const due = [...call.timers].sort((a, b) => a[1] - b[1])[0];
      const timer = gateway.nextDue();
      same(timer ? [timer.name, timer.due] : null, due ?? null);
      if (!due || !timer || due[1] > until) break;
      call.now = due[1];
      gateway.now = due[1];
      both(
        () => gateway.fire(timer),
        () => call.fire(due[0]),
      );
    }
    call.now = until;
    gateway.now = until;
  };

  const frame = (rms: number, ms = 20) =>
    both(
      () => gateway.media(rms, ms),
      () => call.frame(rms, ms),
    );

  /** The level of the next stretch of the caller's audio. */
  const level = () => {
    const kind = next();
    if (kind < 0.3) return () => next() * 40; // a quiet line
    if (kind < 0.65) return () => 1_500 + next() * 5_000; // speech
    if (kind < 0.8) return () => 130 + next() * 110; // a soft voice, under the usual bar
    if (kind < 0.9) return () => 250 + next() * 500; // noise near the bar
    return () => (chance(0.5) ? LOUD : 0);
  };

  let callerKeys = 0;
  let messages = 0;
  let responses = 0;
  // Set from inside `begin`, which the compiler does not follow: without the cast it takes it for always null.
  let current = null as { id: string; keys: string[] } | null;
  const untranscribed: string[] = [];

  const begin = () => {
    const id = `resp-${++responses}`;
    current = { id, keys: [] };
    const readBack = chance(0.15);
    const ask = !readBack && chance(0.4);
    both(
      () => {
        gateway.onResponseStarted(id);
        if (readBack) gateway.readBacks.add(id);
        if (ask) gateway.asks.set(id, { action: 'ASK_LOCATION_DETAIL', turn: gateway.callerTurn });
      },
      () => {
        expect(call.begin()).toBe(id);
        if (readBack) call.readBacks.add(id);
        if (ask) call.asks.set(id, { action: 'ASK_LOCATION_DETAIL', turn: call.callerTurns });
      },
    );
  };
  /** A message of the response under way: one it has begun, or a new one. */
  const message = (): string => {
    const open = current!;
    if (open.keys.length > 0 && !chance(0.15)) return pick(open.keys);
    const key = `a${++messages}`;
    open.keys.push(key);
    return key;
  };
  const echo = (name: string) =>
    both(
      () => gateway.handleMark(name),
      () => call.play({ type: 'mark.echoed', name }),
    );
  const turn = () => {
    const key = `c${++callerKeys}`;
    untranscribed.push(key);
    both(
      () => gateway.onCallerTurn(key),
      () => call.callerTurn(key),
    );
  };
  /** The words so far of a message of the response under way. */
  const words = (key: string) => {
    const text = pick(LINES);
    both(
      () => gateway.monitorSpeech(key, text),
      () => call.words(key, text),
    );
  };
  /** A chunk of audio comes for a message of the response under way, as often as not with its words just ahead of it. */
  const say = () => {
    const key = message();
    if (chance(0.5)) words(key);
    const bytes = pick(CHUNKS);
    both(
      () => gateway.forwardAudio(key, bytes),
      () => call.audio(key, bytes),
    );
  };

  for (let i = 0; i < length; i += 1) {
    const roll = next();
    if (roll < 0.34) {
      // A stretch of the caller's audio at one kind of level, a frame every 20 ms.
      // Over a reply they have heard none of, as often as not they talk on at
      // length; and now and then over one that is being judged.
      const long = (Boolean(call.floor.hold?.nothingHeard) && chance(0.5)) || (isHeld(call.floor) && chance(0.3));
      const rms = long ? () => 1_500 + next() * 5_000 : level();
      // Otherwise anything from a click to a sentence.
      for (let n = long ? 40 : chance(0.3) ? between(1, 6) : between(1, 30); n > 0; n -= 1) {
        pass(20);
        frame(rms(), chance(0.02) ? pick([0, 10, 40]) : 20);
      }
    } else if (roll < 0.42) {
      // The caller starts to speak, more often than not as the receptionist is saying something or about to.
      if (!current && chance(0.6)) begin();
      if (current && chance(0.6)) say();
      both(
        () => gateway.onSpeechStarted(),
        () => call.speechStarted(),
      );
    } else if (roll < 0.48) {
      const durationMs = pick(SPOKEN);
      both(
        () => gateway.onSpeechStopped(durationMs),
        () => call.speechStopped(durationMs),
      );
      // As often as not their turn ends there and then, as OpenAI ends it.
      if (chance(0.5)) turn();
    } else if (roll < 0.54) {
      turn();
    } else if (roll < 0.6) {
      // The transcriber answers for a turn: one spoken over the receptionist
      // before the others, and now and then one it has answered for already.
      const waiting = overlapKeys(call.floor).filter((key) => untranscribed.includes(key));
      const key =
        waiting.length > 0 && chance(0.6)
          ? waiting[0]!
          : untranscribed.length > 0 && !chance(0.1)
            ? pick(untranscribed)
            : `c${between(1, Math.max(1, callerKeys))}`;
      if (untranscribed.includes(key)) untranscribed.splice(untranscribed.indexOf(key), 1);
      const text = pick(SAID);
      both(
        () => gateway.onCallerTranscript(key, text),
        () => call.transcribed(key, text),
      );
    } else if (roll < 0.65) {
      if (!current) begin();
    } else if (roll < 0.77) {
      if (current) say();
    } else if (roll < 0.8) {
      if (current) words(message());
    } else if (roll < 0.84) {
      if (current) {
        const id = current.id;
        current = null;
        both(
          () => gateway.responseDone(id),
          () => call.done(id),
        );
      }
    } else if (roll < 0.93) {
      // Twilio's playback moves on: the next marks in order, now and then one it was never sent.
      if (chance(0.05)) echo('p-none');
      else for (let n = between(1, 5); n > 0 && pending.length > 0; n -= 1) echo(pending.shift()!);
    } else if (roll < 0.95) {
      // The rest of the call moves under the floor: tools run, a reply is owed, the call begins to end. None of it for long.
      const what = pick(['tools', 'tools', 'owed', 'owed', 'ending'] as const);
      const on = chance(0.3);
      both(
        () => {
          if (what === 'tools') gateway.toolsRunning = on;
          else if (what === 'owed') gateway.replyOwed = on;
          else gateway.ending = on;
          gateway.checkIdle();
        },
        () => {
          if (what === 'tools') call.toolsRunning = on;
          else if (what === 'owed') call.replyOwed = on;
          else call.ending = on;
          call.checkIdle();
        },
      );
    } else if (roll < 0.96) {
      // A turn found to be a noise, or a sound of thinking.
      both(
        () => gateway.noReplyToTurn(),
        () => {
          call.turnEndedAt = null;
          call.send({ type: 'wait.over' });
          call.checkIdle();
        },
      );
    } else {
      pass(between(50, 1_600));
    }

    // Left to chance alone, few of these calls would get as far as an overlap
    // handed on. Now and then a caller who was judged brief ends their turn,
    // and now and then the line clears while an overlap waits: the reply
    // finishes and is heard out.
    if (call.floor.overlapPending && chance(0.06)) {
      const durationMs = pick(SPOKEN);
      both(
        () => gateway.onSpeechStopped(durationMs),
        () => call.speechStopped(durationMs),
      );
      turn();
    }
    // Now and then the reply they are talking over the silence of arrives while they talk.
    if (current && call.floor.hold?.nothingHeard && chance(0.3)) say();
    // And now and then the reply plays out under a caller who is still being
    // judged, and their turn ends before OpenAI says their speech has.
    const judging = isHeld(call.floor) && chance(0.15);
    if (judging || (overlapsWaiting(call.floor) && (chance(0.2) || (isHeld(call.floor) && chance(0.5))))) {
      if (current) {
        const id = current.id;
        current = null;
        both(
          () => gateway.responseDone(id),
          () => call.done(id),
        );
      }
      while (pending.length > 0) echo(pending.shift()!);
      // Then the hold is ended on a line gone quiet, each way it can be:
      // their turn ends, the longest pause runs out, they go quiet, OpenAI
      // says they have stopped. Or it is not ended yet.
      const then = judging ? between(1, 5) : 5;
      if (then === 1) turn();
      else if (then === 2) pass(1_300);
      else if (then === 3) {
        for (let n = 16; n > 0; n -= 1) {
          pass(20);
          frame(10);
        }
      } else if (then === 4) {
        both(
          () => gateway.onSpeechStopped(400),
          () => call.speechStopped(400),
        );
      }
    }
    // A sentence with gaps in it, over a reply they are hearing: enough of it
    // to be paused for, then never 300 ms of quiet and never enough voice to
    // settle it, until the longest pause runs out.
    if (isHeld(call.floor) && !call.floor.hold?.nothingHeard && chance(0.12)) {
      for (let n = 0; n < 16 && holdPhase(call.floor) === 'watching'; n += 1) {
        pass(20);
        if (holdPhase(call.floor) === 'watching') frame(3_000);
      }
      for (let n = 0; n < 80 && holdPhase(call.floor) === 'paused'; n += 1) {
        pass(20);
        if (holdPhase(call.floor) === 'paused') frame(n % 10 < 8 ? 10 : 3_000);
      }
    }
    // And now and then a click on the line while a reply that carried on is watched, and quiet after it.
    if (call.floor.hold?.resumed && chance(0.15)) {
      for (let n = between(1, 4); n > 0; n -= 1) {
        pass(20);
        frame(3_000);
      }
      for (let n = 16; n > 0; n -= 1) {
        pass(20);
        frame(10);
      }
    }
  }

  // The stream closes; what still arrives afterwards changes nothing that matters.
  both(
    () => gateway.teardown(),
    () => call.teardown(),
  );
  both(
    () => gateway.onSpeechStarted(),
    () => call.speechStarted(),
  );
  for (let n = 0; n < 5; n += 1) frame(3_000);
  const last = `c${++callerKeys}`;
  both(
    () => gateway.onCallerTurn(last),
    () => call.callerTurn(last),
  );
  both(
    () => gateway.onCallerTranscript(last, 'Hello?'),
    () => call.transcribed(last, 'Hello?'),
  );
  both(
    () => gateway.onSpeechStopped(2_000),
    () => call.speechStopped(2_000),
  );
  both(
    () => gateway.answerDeferred(true),
    () => call.overlapCheck(true),
  );
  pass(5_000);
  expect(call.timers.size).toBe(0);

  return { seen, kinds };
}

describe('half a second of words over a reply, and what was heard of them before OpenAI said so (57e0a497)', () => {
  /** A reply the caller is hearing: 0.2 s of 1.2 s played. */
  function hearing(): { call: Call; id: string } {
    const call = greeted();
    const id = call.say('a1', "Sure, what's going on with the car?", { chunks: 6, finish: false });
    call.echo(2);
    return { call, id };
  }

  it('gives the reply up at 450 ms of voice over it, and not a frame before', () => {
    // "Yeah, how's it going?" was 500 ms of voice: under the old bar of 650, the reply played its last 1.3 s first.
    const { call } = hearing();
    call.speechStarted();
    call.callerAudio(LOUD, BARGE_IN_VOICED_MS - 20);
    expect(holdPhase(call.floor)).toBe('paused');
    expect(call.count('cancel')).toBe(0);
    expect(types(call.callerAudio(LOUD, 20))).toEqual(['timer.clear', 'playback.stop', 'trail']);
    expect(call.count('cancel')).toBe(1);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ via: 'gauge', voicedMs: 460, holdMs: 460, heardMs: 200 })]);
    // Their turn is an ordinary one, answered for what they said.
    call.speechStopped(900);
    expect(of(call.callerTurn('c1'), 'turn.start')).toEqual([{ type: 'turn.start', key: 'c1' }]);
  });

  it('pauses for 300 ms of voice and carries on when quiet follows: a short word stops nothing', () => {
    const { call } = hearing();
    const sentBefore = call.count('media');
    call.speechStarted();
    expect(call.callerAudio(LOUD, 300).map((effect) => effect.type)).toEqual(['playback.pause']);
    expect(holdPhase(call.floor)).toBe('paused');
    const effects = call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    expect(types(effects)).toEqual(['timer.clear', 'playback.resume', 'trail', 'idle.check']);
    expect(call.count('cancel')).toBe(0);
    expect(call.count('truncate')).toBe(0);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([]);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ via: 'gauge', voicedMs: 300, nothingHeard: false })]);
    expect(call.trail(CallEventType.HOLD_RESUMED)[0]).not.toHaveProperty('playedThrough');
    // What the pause held back is sent again from where they stopped hearing it.
    expect(call.count('media')).toBeGreaterThan(sentBefore);
    expect(holdPhase(call.floor)).toBe('resumed');
    // The same just under the bar for an interruption: 440 ms and then quiet.
    const longer = hearing().call;
    longer.speechStarted();
    longer.callerAudio(LOUD, BARGE_IN_VOICED_MS - 20);
    longer.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    expect(longer.count('cancel')).toBe(0);
    expect(longer.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ via: 'gauge', voicedMs: 440 })]);
  });

  it('counts the sound heard over the reply before OpenAI calls it speech, so the reply is paused at their next sound', () => {
    // OpenAI's word comes some 400 ms after they began. Counted from zero, the reply played 300 ms more over them.
    const { call } = hearing();
    // No hold is watching: nothing is decided on the sound alone.
    expect(call.callerAudio(LOUD, 400)).toEqual([]);
    expect(call.floor.overMs).toBe(400);
    expect(isHolding(call.floor)).toBe(false);
    expect(call.count('clear')).toBe(0);

    // OpenAI says they are speaking: the hold starts with what it takes to pause, and no more.
    expect(call.speechStarted()).toEqual([{ type: 'quiet.clear' }, { type: 'timer.arm', name: 'hold', ms: 1_200 }]);
    expect(call.floor.hold).toMatchObject({ paused: false, nothingHeard: false, begunOver: false });
    expect(call.floor.hold?.gauge.voicedMs).toBe(PLAY_THROUGH_VOICED_MS);
    expect(holdPhase(call.floor)).toBe('watching');
    // Their next frame pauses the reply.
    expect(call.callerAudio(LOUD, 20)).toEqual([{ type: 'playback.pause' }]);
    expect(holdPhase(call.floor)).toBe('paused');
    expect(call.count('cancel')).toBe(0);
    // And it is given up at the first frame that takes them to 450 ms, the credit counted: 160 ms after OpenAI's word.
    call.callerAudio(LOUD, BARGE_IN_VOICED_MS - PLAY_THROUGH_VOICED_MS - 40);
    expect(call.count('cancel')).toBe(0);
    call.callerAudio(LOUD, 20);
    expect(call.count('cancel')).toBe(1);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ via: 'gauge', voicedMs: 460, holdMs: 160 })]);
  });

  it('credits only the burst under way: a sound that ended 300 ms before, or one said with nothing playing, counts for nothing', () => {
    const { call } = hearing();
    call.callerAudio(LOUD, 200);
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS - 20);
    expect(call.floor.overMs).toBe(200);
    call.callerAudio(QUIET, 20);
    expect(call.floor.overMs).toBe(0);
    call.speechStarted();
    expect(call.floor.hold?.gauge.voicedMs).toBe(0);

    // A shorter sound is credited as it is, and does not pause the reply by itself.
    const short = hearing().call;
    short.callerAudio(LOUD, 200);
    short.callerAudio(QUIET, 200);
    short.speechStarted();
    expect(short.floor.hold?.gauge.voicedMs).toBe(200);
    expect(short.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS)).not.toContainEqual({ type: 'playback.pause' });
    expect(short.count('clear')).toBe(0);
    expect(short.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ playedThrough: true, voicedMs: 200 })]);

    // With nothing playing there is nothing heard "over" a reply: the line's own burst is what counts there.
    const silent = greeted();
    silent.callerAudio(LOUD, 400);
    expect(silent.floor.overMs).toBe(0);
    expect(silent.floor.burstMs).toBe(400);
  });

  it('still does not give a reply up for an "mm-hm" or an "okay" of 400 ms that ended as OpenAI called it speech', () => {
    const { call, id } = hearing();
    const sentBefore = call.count('media');
    call.callerAudio(LOUD, 400);
    call.speechStarted();
    call.callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    call.done(id);
    // Not given up: nothing is cancelled or cut from the model's memory, and the caller is sent every frame of it.
    // (Whether it is paused for on the way is not held to here: with the credit it is, for the 300 ms of quiet that follow.)
    expect(call.count('cancel')).toBe(0);
    expect(call.count('truncate')).toBe(0);
    expect(call.trail(CallEventType.AI_INTERRUPTED)).toEqual([]);
    expect(call.trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ via: 'gauge' })]);
    expect(call.count('media')).toBeGreaterThanOrEqual(sentBefore);
    expect(holdPhase(call.floor)).toBe('resumed');
  });
});

describe('how much voice a turn held', () => {
  it('measures the voice heard since the turn before, and starts again from nothing for the next', () => {
    const call = greeted();
    // A click before anyone spoke, then half a second of speech OpenAI heard.
    call.callerAudio(LOUD, 40);
    call.callerAudio(QUIET, 400);
    call.speechStarted();
    call.callerAudio(LOUD, 500);
    call.callerAudio(QUIET, 500);
    call.speechStopped(1_300);
    expect(call.callerTurn('c1')[0]).toEqual(expect.objectContaining({ type: 'turn.measured', voicedMs: 540 }));
    expect(call.floor.turnVoicedMs).toBe(0);
    // A turn of two clicks: the turn detector took them for speech.
    call.speechStarted();
    call.callerAudio(LOUD, 60);
    call.callerAudio(QUIET, 500);
    call.speechStopped(900);
    expect(call.callerTurn('c2')[0]).toEqual(expect.objectContaining({ type: 'turn.measured', voicedMs: 60 }));
  });

  it('measures the longest unbroken stretch of it: two clicks a second apart are not one word (116f03e7)', () => {
    const call = greeted();
    // Two sounds of 80 ms, 900 ms apart: 160 ms of voice, and no stretch of it longer than 80.
    call.speechStarted();
    call.callerAudio(LOUD, 80);
    call.callerAudio(QUIET, 900);
    call.callerAudio(LOUD, 80);
    call.callerAudio(QUIET, 500);
    call.speechStopped(1_500);
    expect(call.callerTurn('c1')[0]).toEqual(expect.objectContaining({ type: 'turn.measured', voicedMs: 160, longestMs: 80 }));
    expect(call.floor.turnLongestMs).toBe(0);
    // A word with a short gap inside it is one stretch: the gap does not end it.
    call.speechStarted();
    call.callerAudio(LOUD, 100);
    call.callerAudio(QUIET, 60);
    call.callerAudio(LOUD, 140);
    call.callerAudio(QUIET, 500);
    call.speechStopped(800);
    expect(call.callerTurn('c2')[0]).toEqual(expect.objectContaining({ type: 'turn.measured', voicedMs: 240, longestMs: 240 }));
  });
});

describe('long made-up calls', () => {
  it("does at every step what the gateway's own methods do, and answers every question the same", () => {
    const total = { holds: 0, resumes: 0, interruptions: 0, talkedOver: 0, overlaps: 0, turns: 0, steps: 0 };
    const went = new Set<string>();
    for (let seed = 1; seed <= 20; seed += 1) {
      const { seen, kinds } = madeUpCall(seed, 400);
      for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += seen[key];
      for (const kind of kinds) went.add(kind);
      // The machine was frozen and run twice at every step, by `Call.send`.
    }

    // The calls went everywhere the floor goes, many times over.
    expect(total.steps).toBeGreaterThan(20_000);
    expect(total.holds).toBeGreaterThan(120);
    expect(total.resumes).toBeGreaterThan(90);
    expect(total.interruptions).toBeGreaterThan(25);
    // Fewer since a reply the caller heard none of is held, not carried on, while they talk (40098d72).
    expect(total.talkedOver).toBeGreaterThan(3);
    expect(total.overlaps).toBeGreaterThan(40);
    expect(total.turns).toBeGreaterThan(200);
    expect([...went].sort()).toEqual(
      [
        'AI_INTERRUPTED gauge',
        'AI_INTERRUPTED speech_stopped',
        'AI_INTERRUPTED timer',
        'HOLD_RESUMED gauge',
        'HOLD_RESUMED speech_stopped',
        'HOLD_RESUMED timer',
        'HOLD_RESUMED turn_ended',
        'a read-back cut',
        'a reply that began as they were finishing, sent with nothing said over it',
        'a reply that began over the caller, given up as they went on',
        'a reply that began over the caller, played once they went quiet',
        'a reply they had heard none of, paused again once it was playing',
        'a reply they had heard none of, carried on',
        'a turn that ended over a reply never heard, handed on as an ordinary turn',
        'a sound paused for',
        'a sound played through',
        'an ask taken back',
        'an overlap handed on without its words',
        'an overlap found waiting behind a hold as it resumed, gauge',
        'an overlap found waiting behind a hold as it resumed, speech_stopped',
        'an overlap found waiting behind a hold as it resumed, timer',
        'an overlap found waiting behind a hold as it resumed, turn_ended',
        'an overlap that needed no reply',
        'an overlap waiting for its words',
        'held past the longest pause',
        'paused again after a resume',
        'the count started again after a click',
        'the count started again while watching',
        'the quiet timed as a hold resumed, gauge',
        'the quiet timed as a hold resumed, speech_stopped',
        'the quiet timed as a hold resumed, timer',
        'the quiet timed as a hold resumed, turn_ended',
        'watched on past 450 ms with nothing done',
        'a hold credited with what was heard over the reply before OpenAI said so',
        'credited with all it takes to pause, and no more',
      ].sort(),
    );
  });
});
