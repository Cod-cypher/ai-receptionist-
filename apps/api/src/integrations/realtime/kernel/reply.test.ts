import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  FAILED_REPLY_RETRIES,
  FAILED_REPLY_RETRY_MS,
  FILLER_AFTER_MS,
  ACK_COVERS_MS,
  FILLER_AFTER_REQUEST_MS,
  GOODBYE_LIMIT_MS,
  GUARDRAIL_STOPS_PER_TURN,
  REPLY_STALL_LIMIT,
  REPLY_STALL_MS,
  REQUEST_REASON,
  UNFINISHED_RECHECK_MS,
  UNFINISHED_WAIT_MS,
  WORDS_WAIT_RECHECK_MS,
  areToolsRunning,
  callerTurns,
  coversSilence,
  currentResponse,
  goodbyeHeard,
  heldForWords,
  initialReply,
  isClosed,
  isEnding,
  isGoodbyeKind,
  isGoodbyeRequested,
  isOrdinary,
  isOwed,
  isReplanning,
  isResponding,
  isStale,
  kindOfReason,
  mayAnswer,
  replyPhase,
  requestSeq,
  step,
  turnEndedAt,
  turnReplies,
  waitingForMore,
  type AskFacts,
  type ReplyEffect,
  type ReplyEvent,
  type ReplySettings,
  type ReplyState,
  type ReplyStep,
  type RequestKind,
  type TurnRef,
} from './reply';

/**
 * The reply machine: events in, effects out. What a call does with the
 * machine in place is recorded by the gateway's own tests
 * (realtime-voice.gateway.test.ts), the golden calls and the fuzzer. What
 * holds the machine to what the gateway did before it is the last block here:
 * the gateway's own reply code as it was (realtime-voice.gateway.ts at
 * fe9deea), copied out below method by method with its content taken away,
 * is run beside the machine through long made-up calls, and the two are held
 * together at every step.
 *
 * Before it took the gateway's place the machine was held to the gateway
 * itself, by a probe that is not kept: the gateway's reply methods were
 * wrapped at run time, and at each call of one the machine was stepped from
 * the session's fields as they stood and its state set against the session's
 * afterwards. Over 1,000 fuzzed calls (248,417 such steps) and the gateway's
 * 249 tests (3,424) none differed but by the clock: on the real clock the
 * gateway read the time more than once in a method, a millisecond apart,
 * where the machine is given it once. The probe could not reach the tail of
 * runTools, which is no method of its own. For that the copy below was read
 * against the gateway's source line by line (264 of the 316 lines that touch
 * a reply field are in it word for word; the other 52 carry content that is
 * taken away), and the wiring was held to the journals of 1,000 fuzzed calls
 * and the 48 golden ones, which came out the same byte for byte.
 *
 * Both are driven the way the gateway drives the machine: by a shell that
 * stores each state before carrying out its effects, and stands in for the
 * rest of the call. What the rest of the call would say (is anything playing,
 * is the caller talking, do their words break off) is a `World` of plain
 * answers, the same for both.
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

/** One step, held to being pure: state and event frozen all the way down, and taken twice. */
function once(state: ReplyState, event: ReplyEvent): ReplyStep {
  deepFreeze(state);
  deepFreeze(event);
  const first = step(state, event);
  same(step(state, event), first);
  return first;
}

function same(actual: unknown, expected: unknown): void {
  if (!isDeepStrictEqual(actual, expected)) expect(actual).toEqual(expected);
}

type Timeless<E> = E extends unknown ? Omit<E, 'at'> : never;
type Input = Timeless<ReplyEvent>;
type Effect<T extends ReplyEffect['type']> = Extract<ReplyEffect, { type: T }>;
const of = <T extends ReplyEffect['type']>(effects: ReplyEffect[], type: T): Effect<T>[] => effects.filter((effect): effect is Effect<T> => effect.type === type);
const types = (effects: ReplyEffect[]) => effects.map((effect) => effect.type);

/** What the rest of the call would answer, when asked. */
interface World {
  /* playback */
  playing: boolean;
  canDrop: boolean;
  /* the floor */
  speaking: boolean;
  holding: boolean;
  held: boolean;
  talking: boolean;
  overlaps: boolean;
  /* the stream and the filler bank */
  open: boolean;
  clip: boolean;
  fillersEmpty: boolean;
  /* the caller's words and the backend's state */
  hesitation: boolean;
  unfinished: boolean;
  speakFirst: boolean;
  hasState: boolean;
  wordsIn: boolean;
  noWords: boolean;
  takeLive: boolean;
  deferred: boolean;
  replace: boolean;
  /* a reply that finished */
  bareAck: boolean;
  /* tool results */
  tryAck: boolean;
  caller: boolean;
  readBack: boolean;
  note: boolean;
}

const calm = (): World => ({
  playing: false,
  canDrop: true,
  speaking: false,
  holding: false,
  held: false,
  talking: false,
  overlaps: false,
  open: true,
  clip: true,
  fillersEmpty: false,
  hesitation: false,
  unfinished: false,
  speakFirst: false,
  hasState: true,
  wordsIn: false,
  noWords: false,
  takeLive: true,
  deferred: false,
  replace: true,
  bareAck: false,
  tryAck: false,
  caller: false,
  readBack: false,
  note: true,
});

/** askForReply's reading of the words, which holds only for the caller's own words on a turn the backend has not answered. */
function factsFor(w: World, turn: { reason: string; overlap: boolean; answered?: string }): AskFacts {
  const plain = (turn.reason === 'callerTurn' || turn.reason === 'caller-turn') && !turn.overlap && !turn.answered;
  return { hesitation: w.hesitation && plain, unfinished: w.unfinished && plain, speakFirst: w.speakFirst && plain, canDrop: w.canDrop };
}

const turnLine = (turn: { reason: string; turn: number; overlap: boolean; answered?: string; ref?: number }) =>
  JSON.stringify({ reason: turn.reason, turn: turn.turn, overlap: turn.overlap, ...(turn.answered !== undefined ? { answered: turn.answered } : {}), ...(turn.ref !== undefined ? { ref: turn.ref } : {}) });

const SETTINGS: ReplySettings = { fillers: true, wordsWaitMs: 500 };

/**
 * What the gateway will be to the machine. Everything that would reach the
 * outside is written down as a line of text, by kind: `t` the timers, `s`
 * what is said at once (to the model, playback, Twilio, the floor, the filler
 * bank), `q` what is queued for the backend or only kept.
 */
class Call {
  state: ReplyState;
  now = 1_000_000;
  w: World = calm();
  readonly log: ReplyEffect[] = [];
  t: string[] = [];
  s: string[] = [];
  q: string[] = [];
  readonly timers = new Map<string, number>();
  /** State reads asked for and not back, in order. */
  readonly reads: TurnRef[] = [];
  /** Tool runs under way. */
  readonly tools: string[] = [];
  failure: string | null = null;
  quietTimed = false;

  constructor(settings: ReplySettings = SETTINGS) {
    this.state = initialReply(settings);
  }

  send(event: Input): ReplyEffect[] {
    const from = this.log.length;
    const result = once(this.state, { ...event, at: this.now } as ReplyEvent);
    this.state = result.state;
    result.effects.forEach((effect, index) => {
      if (effect.type === 'idle.due' || effect.type === 'results.due') expect(index).toBe(result.effects.length - 1);
      this.carry(effect);
    });
    return this.log.slice(from);
  }

  private carry(effect: ReplyEffect): void {
    this.log.push(effect);
    switch (effect.type) {
      case 'timer.arm':
        // One timer of a name at a time, while the call lasts.
        if (!isClosed(this.state)) expect(this.timers.has(effect.name)).toBe(false);
        this.timers.delete(effect.name);
        this.timers.set(effect.name, this.now + effect.ms);
        this.t.push(`+${effect.name} ${effect.ms}`);
        break;
      case 'timer.clear':
        // Only a running timer is cleared, until the call is over.
        if (this.timers.delete(effect.name)) this.t.push(`-${effect.name}`);
        else expect(isClosed(this.state)).toBe(true);
        break;
      case 'quiet.clear':
        if (this.quietTimed) this.t.push('quiet-');
        this.quietTimed = false;
        break;
      case 'quiet.time':
        if (this.quietTimed) this.t.push('quiet-');
        this.quietTimed = true;
        this.t.push('quiet+');
        break;
      case 'request': {
        const { kind, tag, turn, type: _type, ...rest } = effect;
        this.s.push(`request ${REQUEST_REASON[kind]} #${tag} ${JSON.stringify(rest)}${turn ? ` ${turnLine({ ...turn, reason: REQUEST_REASON[turn.reason] })}` : ''}`);
        break;
      }
      case 'results.submit':
        this.s.push(`submit ${effect.kind ? REQUEST_REASON[effect.kind] : 'none'} #${effect.tag}`);
        break;
      case 'model.cancel':
        this.s.push('cancel');
        break;
      case 'playback.drop':
        this.s.push(`drop ${effect.responseId} ${effect.why}`);
        break;
      case 'playback.done':
        this.s.push(`done ${effect.responseId}`);
        break;
      case 'reply.begun':
        this.s.push(`begun ${effect.responseId}`);
        break;
      case 'state.read':
        this.reads.push(effect.turn);
        this.q.push(`read ${turnLine({ ...effect.turn, reason: REQUEST_REASON[effect.turn.reason] })}`);
        break;
      case 'words.hold':
        this.q.push(`hold ${effect.turn.turn}`);
        break;
      case 'words.waited':
        this.q.push(`waited ${effect.turn} ${effect.waitedMs}`);
        break;
      case 'more.wait':
        this.q.push(`more ${effect.turn.turn}`);
        break;
      case 'no.reply':
        this.q.push(`noreply ${effect.why}`);
        break;
      case 'floor.wait.over':
        this.s.push('wait.over');
        break;
      case 'idle.due':
        this.idle();
        break;
      case 'overlap.check':
        this.s.push('overlap.check');
        break;
      case 'hangup':
        this.s.push('hangup');
        break;
      case 'filler.play':
        this.filler(effect.stalled ? 'stall' : 'turn');
        break;
      case 'stalled':
        this.q.push(`stalled ${effect.waitedMs}`);
        break;
      case 'provider.error':
        this.q.push(`error ${effect.stage} ${effect.message}`);
        break;
      case 'fail':
        // fail: once, and not on a call that is over.
        if (isClosed(this.state) || this.failure) break;
        this.failure = effect.why;
        this.q.push(`fail ${effect.why}`);
        break;
      case 'ending.begun':
        this.s.push('ending');
        break;
      case 'tools.run':
        this.tools.push(effect.responseId);
        this.q.push(`tools ${effect.responseId} ${JSON.stringify(effect.after)}`);
        break;
      case 'results.due': {
        // runTools, once the tools are run: the ack for a silent save, then what goes back.
        const { closing, spokeMeanwhile } = effect;
        if (this.w.tryAck) this.ack();
        const readBack = this.w.readBack && !closing;
        this.send({ type: 'results.ready', readBack, note: this.w.note && !closing, caller: this.w.caller && !closing && !readBack && !spokeMeanwhile });
        break;
      }
      case 'unsaved.check':
        this.q.push(`unsaved ${effect.responseId}`);
        break;
      case 'ack.follow':
        if (this.w.bareAck) this.send({ type: 'ask', kind: 'afterAck' });
        break;
      case 'guardrail.record':
        this.q.push(`record ${effect.attempt}`);
        break;
      case 'plan.adopt':
        this.s.push('adopt');
        break;
    }
  }

  /** checkIdle. */
  idle(): ReplyEffect[] {
    return this.send({ type: 'idle.check', playing: this.w.playing, held: this.w.held, overlaps: this.w.overlaps });
  }

  /** playFiller: the reply's own conditions through its selectors, then playback's, the floor's and the stream's. */
  filler(kind: 'stall' | 'turn' | 'ack'): boolean {
    if (isClosed(this.state) || isEnding(this.state) || this.w.playing || this.w.holding) return false;
    if (this.w.talking) return false;
    if (kind !== 'stall' && turnEndedAt(this.state) === null) return false;
    if (!this.w.open) return false;
    if (!this.state.settings.fillers) return false;
    this.s.push(`next ${kind}`);
    if (!this.w.clip) return false;
    this.s.push(`filler ${kind}`);
    this.w.playing = true;
    this.send({ type: 'filler.played', kind });
    return true;
  }

  /** ackSilentSave. */
  ack(): boolean {
    if (turnEndedAt(this.state) === null || this.w.speaking || this.w.overlaps) return false;
    return this.filler('ack');
  }

  /** toolCallStarted, for a save. */
  toolCall(responseId: string): void {
    if (isClosed(this.state) || isEnding(this.state) || isStale(this.state, responseId)) return;
    this.ack();
  }

  fire(name: string): ReplyEffect[] {
    expect(this.timers.delete(name)).toBe(true);
    const busy = this.w.speaking || this.w.holding;
    if (name === 'wordsWait') {
      const held = heldForWords(this.state);
      return this.send({ type: 'timer.fired', name, busy, noWords: this.w.noWords, ask: factsFor(this.w, held ? held.turn : { reason: '', overlap: false }) });
    }
    if (name === 'unfinished') {
      const line = waitingForMore(this.state);
      return this.send({ type: 'timer.fired', name, busy, ask: factsFor(this.w, line ?? { reason: '', overlap: false }) });
    }
    return this.send({ type: 'timer.fired', name: name as 'stall' | 'retry' | 'filler' | 'end' });
  }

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

  /** The caller's turn ends and is handed on by the floor as an ordinary one. */
  turn(unheard = false): ReplyEffect[] {
    const from = this.log.length;
    this.send({ type: 'caller.turn' });
    this.send({ type: 'turn.start', overlap: false, ...(unheard ? { unheard } : {}) });
    return this.log.slice(from);
  }

  /** The oldest state read comes back. */
  ready(ended = false): ReplyEffect[] {
    const turn = this.reads.shift();
    expect(turn).toBeDefined();
    const key = callerTurns(this.state) > 0 ? `c${callerTurns(this.state)}` : null;
    // The caller's words are read for an ordinary turn, and for no other.
    const ask = isOrdinary(this.state, turn!) ? factsFor(this.w, turn!) : factsFor(this.w, { reason: '', overlap: false });
    // Words that are in and are none: only for an ordinary turn, as the gateway reads them.
    const noWords = isOrdinary(this.state, turn!) && this.w.wordsIn && this.w.noWords;
    return this.send({ type: 'state.ready', turn: turn!, ended, hasState: this.w.hasState, key, wordsIn: this.w.wordsIn, fillersEmpty: this.w.fillersEmpty, ...(noWords ? { noWords } : {}), ask });
  }

  /** wordsArrived and liveWordsHeard, as far as the held reply goes. */
  wordsIn(live = false): ReplyEffect[] {
    const held = heldForWords(this.state);
    const busy = this.w.speaking || this.w.holding;
    if (!held) return [];
    if (live && (isClosed(this.state) || isEnding(this.state) || busy || !this.w.takeLive)) return [];
    return this.send({ type: 'words.in', busy, noWords: this.w.noWords, ask: factsFor(this.w, held.turn) });
  }

  wordsKnown(): ReplyEffect[] {
    const line = waitingForMore(this.state);
    return this.send({
      type: 'words.known',
      busy: this.w.speaking || this.w.holding,
      deferred: this.w.deferred,
      unfinished: this.w.unfinished,
      replace: this.w.replace,
      canDrop: this.w.canDrop,
      playing: this.w.playing,
      ask: factsFor(this.w, line ?? { reason: '', overlap: false }),
    });
  }

  starts(responseId: string, tag?: string, reason?: string): ReplyEffect[] {
    return this.send({ type: 'response.started', responseId, ...(tag !== undefined ? { tag } : {}), kind: kindOfReason(reason) });
  }

  ends(responseId: string, options: { status?: string; toolCalls?: number; reason?: string; greeting?: boolean; detail?: string } = {}): ReplyEffect[] {
    return this.send({
      type: 'response.done',
      responseId,
      status: options.status ?? 'completed',
      toolCalls: options.toolCalls ?? 0,
      kind: kindOfReason(options.reason),
      greeting: options.greeting ?? false,
      detail: options.detail ?? 'no reason given',
    });
  }

  toolsDone(ended = false): ReplyEffect[] {
    expect(this.tools.shift()).toBeDefined();
    return this.send({ type: 'tools.done', ended });
  }

  teardown(): ReplyEffect[] {
    if (this.quietTimed) this.t.push('quiet-');
    this.quietTimed = false;
    return this.send({ type: 'teardown' });
  }

  /** The requests sent to the model so far, as `reason #tag`. */
  get requests(): string[] {
    return [...of(this.log, 'request'), ...of(this.log, 'results.submit').filter((effect) => effect.kind !== null)]
      .map((effect) => ({ tag: Number(effect.tag), line: `${REQUEST_REASON[effect.kind as RequestKind]} #${effect.tag}` }))
      .sort((a, b) => a.tag - b.tag)
      .map((entry) => entry.line);
  }
}

/** A call on which the caller has spoken once and the reply to it has been asked for, with their words (number 1). */
function asked(settings: ReplySettings = SETTINGS): Call {
  const call = new Call(settings);
  call.w.wordsIn = true;
  call.turn();
  call.ready();
  expect(call.requests).toEqual(['caller-turn #1']);
  return call;
}

describe('the constants and the reasons', () => {
  it("are the gateway's", () => {
    expect([REPLY_STALL_MS, REPLY_STALL_LIMIT, FAILED_REPLY_RETRIES, FAILED_REPLY_RETRY_MS, GUARDRAIL_STOPS_PER_TURN]).toEqual([5_000, 6, 2, 1_500, 3]);
    expect([FILLER_AFTER_MS, FILLER_AFTER_REQUEST_MS, WORDS_WAIT_RECHECK_MS, UNFINISHED_WAIT_MS, UNFINISHED_RECHECK_MS, GOODBYE_LIMIT_MS]).toEqual([1_100, 1_200, 200, 1_200, 300, 20_000]);
  });

  it('sends every kind of request under the reason the gateway journals, and reads each back', () => {
    expect(Object.values(REQUEST_REASON).sort()).toEqual(
      [
        'after-ack',
        'caller-turn',
        'caller-words',
        'confirmed-goodbye',
        'greeting',
        'guardrail-fallback',
        'guardrail-fallback-goodbye',
        'guardrail-recovery',
        'guardrail-recovery-goodbye',
        'judged-yes',
        'not-caught',
        'read-back',
        'redirect',
        'retry',
        'retry-goodbye',
        'save-after',
        'self-talk-recovery',
        'self-talk-recovery-goodbye',
        'silence-check',
        'silence-goodbye',
        'speak-first',
        'time-limit-goodbye',
        'tool-results',
        'tool-results-goodbye',
        'turn-limit-goodbye',
        'unconfirmed-goodbye',
      ].sort(),
    );
    for (const kind of Object.keys(REQUEST_REASON) as RequestKind[]) {
      expect(kindOfReason(REQUEST_REASON[kind])).toBe(kind);
      // isGoodbye: the reason ends in "goodbye".
      expect(isGoodbyeKind(kind)).toBe(REQUEST_REASON[kind].endsWith('goodbye'));
    }
    // What the gateway records for a reply nobody numbered.
    expect([kindOfReason(undefined), kindOfReason('requested'), kindOfReason('not requested')]).toEqual([null, null, null]);
    expect(isGoodbyeKind(null)).toBe(false);
  });
});

describe('a caller turn', () => {
  it('is owed a reply from the moment it ends: the state is read, a filler armed, and the reply asked for with their words', () => {
    const call = new Call();
    call.w.wordsIn = true;
    expect(call.turn()).toEqual([
      { type: 'quiet.clear' },
      { type: 'timer.arm', name: 'stall', ms: 5_000 },
      { type: 'timer.arm', name: 'filler', ms: 1_100 },
      { type: 'state.read', turn: { reason: 'callerTurn', overlap: false, turn: 1 } },
    ]);
    expect([isOwed(call.state), replyPhase(call.state), turnEndedAt(call.state)]).toEqual([true, 'owed', call.now]);

    call.now += 100;
    // The filler is due in a second: the reply just asked for is given 1.2 s to start first.
    expect(call.ready()).toEqual([
      { type: 'quiet.clear' },
      { type: 'timer.clear', name: 'filler' },
      { type: 'timer.arm', name: 'filler', ms: 1_200 },
      { type: 'request', kind: 'callerTurn', tag: '1', turn: { reason: 'callerTurn', overlap: false, turn: 1 } },
    ]);
    expect(requestSeq(call.state)).toBe(1);

    // It starts: no longer owed. The clock runs on, covering the silence, until they hear it.
    expect(call.starts('r1', '1', 'caller-turn')).toEqual([{ type: 'quiet.clear' }, { type: 'reply.begun', responseId: 'r1' }]);
    expect([isOwed(call.state), isResponding(call.state), currentResponse(call.state), coversSilence(call.state)]).toEqual([false, true, 'r1', true]);
    expect([turnReplies(call.state), mayAnswer(call.state, 'r1'), mayAnswer(call.state, 'filler'), mayAnswer(call.state, null)]).toEqual([['r1'], true, false, false]);
    expect(call.send({ type: 'reply.heard', responseId: 'r1' })).toEqual([{ type: 'timer.clear', name: 'stall' }]);
    expect(call.send({ type: 'reply.reached' })).toEqual([{ type: 'timer.clear', name: 'filler' }]);
    expect(turnEndedAt(call.state)).toBeNull();

    // Done, with nothing to follow: the line is looked at, and the quiet is the caller's.
    expect(types(call.ends('r1', { reason: 'caller-turn' }))).toEqual(['playback.done', 'unsaved.check', 'ack.follow', 'idle.due', 'quiet.time']);
    expect(replyPhase(call.state)).toBe('quiet');
  });

  it('holds its first reply for their words, to the end of the wait counted from the end of the turn', () => {
    const call = new Call();
    call.turn();
    call.now += 120;
    expect(call.ready()).toEqual([
      { type: 'words.hold', turn: { reason: 'callerTurn', overlap: false, turn: 1 } },
      { type: 'timer.arm', name: 'wordsWait', ms: 380 },
    ]);
    expect(heldForWords(call.state)).toEqual({ key: 'c1', turn: { reason: 'callerTurn', overlap: false, turn: 1 } });
    call.now += 200;
    const effects = call.wordsIn();
    expect(types(effects)).toEqual(['timer.clear', 'quiet.clear', 'words.waited', 'quiet.clear', 'timer.clear', 'timer.arm', 'request']);
    expect(of(effects, 'words.waited')).toEqual([{ type: 'words.waited', turn: 1, waitedMs: 200 }]);
    expect(of(effects, 'request')[0]).toMatchObject({ kind: 'callerTurn', tag: '1', waitedMs: 200 });
    expect(heldForWords(call.state)).toBeNull();
  });

  it('asks at once when there is nothing to wait for or nothing to cover the wait', () => {
    const asksAtOnce = (settings: ReplySettings, change: (call: Call) => void) => {
      const call = new Call(settings);
      call.turn();
      change(call);
      expect(types(call.ready())).toContain('request');
    };
    asksAtOnce({ ...SETTINGS, wordsWaitMs: 0 }, () => undefined);
    asksAtOnce(SETTINGS, (call) => (call.w.fillersEmpty = true));
    asksAtOnce(SETTINGS, (call) => (call.w.hasState = false));
    asksAtOnce(SETTINGS, (call) => (call.w.wordsIn = true));
    asksAtOnce(SETTINGS, (call) => (call.now += 500));
  });

  it('while the caller talks again, keeps the held reply back, looks again every 200 ms, and stops the stall clock', () => {
    const call = new Call();
    call.turn();
    call.ready();
    call.w.speaking = true;
    expect(call.fire('wordsWait')).toEqual([
      { type: 'timer.clear', name: 'stall' },
      { type: 'timer.arm', name: 'wordsWait', ms: 200 },
    ]);
    call.w.speaking = false;
    call.now += 200;
    // Owed again, which starts the clock again; then asked for.
    expect(types(call.fire('wordsWait'))).toEqual(['quiet.clear', 'timer.arm', 'words.waited', 'quiet.clear', 'timer.clear', 'timer.arm', 'request']);
  });

  it('gets no reply for a sound of thinking, or for a noise neither transcriber made a word of', () => {
    const thinking = new Call();
    thinking.w.wordsIn = true;
    thinking.w.hesitation = true;
    thinking.turn();
    expect(thinking.ready()).toEqual([
      { type: 'no.reply', why: 'thinking' },
      { type: 'timer.clear', name: 'stall' },
      { type: 'timer.clear', name: 'filler' },
      { type: 'floor.wait.over' },
      { type: 'idle.due' },
      { type: 'quiet.time' },
    ]);
    expect([isOwed(thinking.state), turnEndedAt(thinking.state), thinking.requests]).toEqual([false, null, []]);

    const noise = new Call();
    noise.turn();
    noise.ready();
    noise.w.noWords = true;
    expect(types(noise.wordsIn())).toEqual(['timer.clear', 'quiet.clear', 'no.reply', 'timer.clear', 'timer.clear', 'floor.wait.over', 'idle.due', 'quiet.time']);
    expect(noise.requests).toEqual([]);
  });

  it('gives a caller who broke off a moment to go on, with no filler, and asks once it has passed', () => {
    const call = new Call();
    call.w.wordsIn = true;
    call.w.unfinished = true;
    call.turn();
    expect(call.ready()).toEqual([
      { type: 'more.wait', turn: { reason: 'callerTurn', overlap: false, turn: 1 } },
      { type: 'timer.clear', name: 'filler' },
      { type: 'timer.arm', name: 'unfinished', ms: 1_200 },
    ]);
    expect(waitingForMore(call.state)).toEqual({ reason: 'callerTurn', overlap: false, turn: 1 });
    // Talking again as it runs out: looked at every 300 ms.
    call.w.speaking = true;
    expect(call.fire('unfinished')).toEqual([{ type: 'timer.arm', name: 'unfinished', ms: 300 }]);
    call.w.speaking = false;
    // The words still break off: given time already, the reply goes.
    expect(types(call.fire('unfinished'))).toEqual(['quiet.clear', 'quiet.clear', 'request']);
    expect(waitingForMore(call.state)).toBeNull();

    // A new turn takes the line broken off with it.
    const next = new Call();
    next.w.wordsIn = true;
    next.w.unfinished = true;
    next.turn();
    next.ready();
    expect(of(next.turn(), 'timer.clear')).toContainEqual({ type: 'timer.clear', name: 'unfinished' });
    expect(waitingForMore(next.state)).toBeNull();
  });

  it('that ends while tools run or a save is pending is covered by their results', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.send({ type: 'reply.heard', responseId: 'r1' });
    expect(of(call.ends('r1', { toolCalls: 1, reason: 'caller-turn' }), 'tools.run')).toEqual([{ type: 'tools.run', responseId: 'r1', after: null }]);
    expect([areToolsRunning(call.state), replyPhase(call.state)]).toEqual([true, 'tools']);
    // No state read: only the clock, to cover the wait.
    call.send({ type: 'caller.turn' });
    expect(call.send({ type: 'turn.start', overlap: false })).toEqual([{ type: 'timer.arm', name: 'stall', ms: 5_000 }]);
    expect(coversSilence(call.state)).toBe(true);
    // The results' reply is asked for whoever is answering a question: the caller spoke meanwhile.
    call.w.caller = true;
    const effects = call.toolsDone();
    expect(of(effects, 'results.due')).toEqual([{ type: 'results.due', closing: false, spokeMeanwhile: true }]);
    expect(of(effects, 'results.submit')).toEqual([{ type: 'results.submit', kind: 'toolResults', tag: '2' }]);
    expect([areToolsRunning(call.state), isOwed(call.state)]).toEqual([false, true]);
  });
});

describe('the stall clock', () => {
  it('covers a reply that does not start with a filler every five seconds, records it once, and gives up after six', () => {
    const call = asked();
    call.fire('filler');
    call.w.playing = false;
    const first = call.fire('stall');
    expect(first).toEqual([
      { type: 'stalled', waitedMs: 5_000 },
      { type: 'provider.error', stage: 'reply_stalled', message: 'No reply had started 5000ms after it was requested' },
      { type: 'filler.play', stalled: true },
      { type: 'timer.arm', name: 'stall', ms: 5_000 },
    ]);
    expect(call.s.filter((line) => line.startsWith('filler'))).toEqual(['filler turn', 'filler stall']);
    for (let n = 2; n < REPLY_STALL_LIMIT; n += 1) expect(types(call.fire('stall'))).toEqual(['stalled', 'filler.play', 'timer.arm']);
    expect(call.fire('stall')).toEqual([
      { type: 'stalled', waitedMs: 30_000 },
      { type: 'fail', why: 'No reply from the model 30s after it was asked for' },
    ]);
    expect([isOwed(call.state), call.timers.has('stall')]).toEqual([false, false]);
  });

  it('gives up on a reply that starts and never says anything after as long', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    for (let n = 1; n < REPLY_STALL_LIMIT; n += 1) expect(types(call.fire('stall'))).toEqual(['filler.play', 'timer.arm']);
    expect(call.fire('stall')).toEqual([{ type: 'fail', why: 'The caller has heard no reply for 30s, though one had started' }]);
  });

  it('comes to nothing when the reply came to nothing and nothing was asked for in its place', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.w.playing = true;
    call.ends('r1', { status: 'cancelled' });
    call.w.playing = false;
    expect(call.fire('stall')).toEqual([]);
    expect(call.timers.size).toBe(1); // the turn's filler
  });

  it('is the next reply’s from the moment the caller hears this one, when another has been asked for', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.send({ type: 'guardrail.stopped', selfTalk: false });
    expect(isOwed(call.state)).toBe(true);
    expect(call.send({ type: 'reply.heard', responseId: 'r1' })).toEqual([
      { type: 'timer.clear', name: 'stall' },
      { type: 'timer.arm', name: 'stall', ms: 5_000 },
    ]);
    expect([coversSilence(call.state), call.state.stallCounts]).toEqual([false, true]);
  });

  it('stops for the save that follows a question already heard, unless the caller has spoken again', () => {
    const call = new Call();
    call.w.wordsIn = true;
    call.w.speakFirst = true;
    call.turn();
    expect(of(call.ready(), 'request')[0]).toMatchObject({ kind: 'speakFirst', tag: '1' });
    call.starts('r1', '1', 'speak-first');
    call.send({ type: 'reply.heard', responseId: 'r1' });
    // The question is done: the answer is saved in a reply of its own, and nothing else follows.
    expect(types(call.ends('r1', { reason: 'speak-first' }))).toEqual(['playback.done', 'quiet.clear', 'timer.arm', 'request']);
    expect(call.requests).toEqual(['speak-first #1', 'save-after #2']);
    expect(call.starts('r2', '2', 'save-after')).toEqual([{ type: 'timer.clear', name: 'stall' }, { type: 'quiet.clear' }, { type: 'reply.begun', responseId: 'r2' }]);
    // Its tools are the save: `after` names the reply the caller heard.
    expect(of(call.ends('r2', { toolCalls: 1, reason: 'save-after' }), 'tools.run')).toEqual([{ type: 'tools.run', responseId: 'r2', after: { responseId: 'r1' } }]);
  });

  it('looks at the line once results have gone back with no reply asked for: nothing else comes to answer what was said meanwhile', () => {
    const call = new Call();
    call.w.wordsIn = true;
    call.w.speakFirst = true;
    call.turn();
    call.ready();
    call.starts('r1', '1', 'speak-first');
    call.send({ type: 'reply.heard', responseId: 'r1' });
    call.ends('r1', { reason: 'speak-first' });
    call.starts('r2', '2', 'save-after');
    call.ends('r2', { toolCalls: 1, reason: 'save-after' });
    // The caller is answering the question they heard: the results go back with no request, and the idle check follows them.
    call.w.caller = true;
    const effects = call.toolsDone();
    expect(of(effects, 'results.submit')).toEqual([{ type: 'results.submit', kind: null, tag: null }]);
    expect(types(effects).indexOf('idle.due')).toBeGreaterThan(types(effects).indexOf('results.submit'));
    expect(areToolsRunning(call.state)).toBe(false);

    // With a reply asked for, the line is not looked at here: that reply's own end does it.
    const replied = asked();
    replied.starts('r1', '1', 'caller-turn');
    replied.ends('r1', { toolCalls: 1, reason: 'caller-turn' });
    const asking = replied.toolsDone();
    expect(of(asking, 'results.submit')).toEqual([{ type: 'results.submit', kind: 'toolResults', tag: '2' }]);
    expect(types(asking)).not.toContain('idle.due');
  });

  it('asks for no save of its own after a reply that spoke first and was stopped for breaking a rule (fuzz seeds 111, 154, 161)', () => {
    const call = new Call();
    call.w.wordsIn = true;
    call.w.speakFirst = true;
    call.turn();
    call.ready();
    call.starts('r1', '1', 'speak-first');
    expect(call.state.spokenFirst).toMatchObject({ turn: 1, responseId: 'r1' });
    // Stopped: the reply that replaces it may save as well as speak.
    expect(of(call.send({ type: 'guardrail.stopped', selfTalk: false }), 'request')[0]).toMatchObject({ kind: 'guardrailRecovery' });
    expect(call.state.spokenFirst).toBeNull();
    call.ends('r1', { status: 'cancelled', reason: 'speak-first' });
    expect(call.requests).toEqual(['speak-first #1', 'guardrail-recovery #2']);
    expect(call.state.savePending).toBe(false);
  });
});

describe('which reply counts', () => {
  it('drops a reply asked for before the plan changed as it starts, and goes on owing the one asked for after', () => {
    const call = asked();
    // The backend took a yes with the reply asked for and not started.
    const effects = call.send({ type: 'judged', ended: false, changed: true, holding: false, asked: false, said: 'Yes.', canDrop: false });
    expect(of(effects, 'state.read')).toEqual([{ type: 'state.read', turn: { reason: 'judgedYes', overlap: false, answered: 'Yes.', turn: 1 } }]);
    call.ready();
    expect(call.requests).toEqual(['caller-turn #1', 'judged-yes #2']);
    expect(call.starts('r1', '1', 'caller-turn')).toEqual([
      { type: 'quiet.clear' },
      { type: 'playback.drop', responseId: 'r1', why: 'superseded' },
      { type: 'model.cancel' },
      { type: 'quiet.clear' },
    ]);
    // Owed again, on the clock that was already running: it is left to run.
    expect([isStale(call.state, 'r1'), isOwed(call.state), call.timers.has('stall')]).toEqual([true, true, true]);
    // Done, it is followed by nothing but a look at the line.
    expect(types(call.ends('r1', { status: 'cancelled', toolCalls: 2 }))).toEqual(['playback.done', 'idle.due']);
    expect(types(call.starts('r2', '2', 'judged-yes'))).toEqual(['quiet.clear', 'reply.begun']);
  });

  it('asks once for the reply to a change of plan when two judgments land together', () => {
    // Real call ada4611e: two caller lines were judged at once, each judgment changed the plan, and the reply was
    // asked for at 29.13 s and again at 29.14 s. The state is read after both: one reply, under the plan as it then is.
    const call = asked();
    const judgment = { type: 'judged', ended: false, changed: true, holding: false, asked: false, canDrop: false } as const;
    expect(of(call.send({ ...judgment, said: 'I am at seventy-seventh' }), 'state.read')).toHaveLength(1);
    // The second lands before the state for the first has been read: nothing more is begun.
    expect(call.send({ ...judgment, said: 'Evening' })).toEqual([]);
    call.ready();
    expect(call.requests).toEqual(['caller-turn #1', 'judged-yes #2']);

    // A judgment that changes the plan once that reply has been asked for is a new change, and is still acted on.
    expect(of(call.send({ ...judgment, said: 'Yes.' }), 'state.read')).toHaveLength(1);
    call.ready();
    expect(call.requests).toEqual(['caller-turn #1', 'judged-yes #2', 'judged-yes #3']);
  });

  it('begins the reply to a change of plan again on the next turn, whatever was left unread on the one before', () => {
    const call = asked();
    const judgment = { type: 'judged', ended: false, changed: true, holding: false, asked: false, canDrop: false } as const;
    call.send({ ...judgment, said: 'Yes.' });
    // Its state never came (the read failed), and the caller spoke again.
    call.turn();
    call.ready();
    // While that turn's own state is being read, a change of plan needs no reply of its own: the reading has it.
    expect(of(call.send({ ...judgment, said: 'Yes, that one.' }), 'state.read')).toHaveLength(0);
    // Once it has been read, one does again.
    call.ready();
    expect(of(call.send({ ...judgment, said: 'Yes, that one.' }), 'state.read')).toHaveLength(1);
  });

  it('asks for no reply to a change of plan while the reply to the caller\'s latest turn is being made ready (c2f3acef)', () => {
    // "I don't know." and then "It's an SUV." a third of a second apart. The judgment of the first came back while
    // the state for the second was being read, and a reply to the change of plan took the place of the reply to
    // "It's an SUV.": nothing of it was in that reply, the vehicle was never saved, and the team was sent to ask.
    const call = asked();
    call.turn();
    const judged = call.send({ type: 'judged', ended: false, changed: true, holding: false, asked: false, said: "I don't know.", canDrop: false });
    expect(of(judged, 'state.read')).toEqual([]);
    expect(of(judged, 'plan.adopt')).toEqual([]);
    // The turn's own reply is the one asked for, once.
    expect(of(call.ready(), 'request')).toEqual([expect.objectContaining({ kind: 'callerTurn' })]);
  });

  it('gives the reply to a yes up for the reply to a turn that ends before it starts', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.send({ type: 'reply.heard', responseId: 'r1' });
    call.ends('r1');
    call.send({ type: 'judged', ended: false, changed: true, holding: false, asked: false, said: 'Yes.', canDrop: false });
    call.ready();
    call.turn();
    expect(call.state.supersededBelow).toBe(3);
    expect(of(call.starts('r2', '2', 'judged-yes'), 'playback.drop')).toHaveLength(1);
  });

  it('lets a change of plan follow the reply under way, and does nothing after a reply that asked something', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    expect(call.send({ type: 'judged', ended: false, changed: true, holding: false, asked: false, said: 'Yep.', canDrop: false })).toEqual([{ type: 'plan.adopt' }]);
    expect(isReplanning(call.state)).toBe(true);
    expect(of(call.ends('r1'), 'state.read')).toEqual([{ type: 'state.read', turn: { reason: 'judgedYes', overlap: false, answered: 'Yep.', turn: 1 } }]);
    expect(isReplanning(call.state)).toBe(false);
    call.ready();
    call.starts('r2', '2', 'judged-yes');
    call.ends('r2');
    expect(call.send({ type: 'judged', ended: false, changed: true, holding: false, asked: true, said: 'Yes.', canDrop: false })).toEqual([]);
    expect(call.send({ type: 'judged', ended: false, changed: false, holding: false, asked: false, said: 'Yes.', canDrop: false })).toEqual([]);
  });

  it('asks again with words that came late, replacing a reply not started, one under way and unheard, or one that said nothing', () => {
    const notStarted = asked();
    expect(of(notStarted.wordsKnown(), 'request')).toEqual([{ type: 'request', kind: 'callerWords', tag: '2', superseded: 'asked' }]);
    expect(notStarted.state.supersededBelow).toBe(2);

    const underWay = asked();
    underWay.starts('r1', '1', 'caller-turn');
    expect(types(underWay.wordsKnown())).toEqual(['model.cancel', 'playback.drop', 'quiet.clear', 'request']);
    expect(of(underWay.log, 'request').at(-1)).toMatchObject({ superseded: 'started' });

    const empty = asked();
    empty.starts('r1', '1', 'caller-turn');
    empty.ends('r1');
    expect(of(empty.wordsKnown(), 'request')[0]).toMatchObject({ superseded: 'empty' });

    // Being heard: left alone.
    const heard = asked();
    heard.starts('r1', '1', 'caller-turn');
    heard.w.canDrop = false;
    expect(heard.wordsKnown()).toEqual([]);
    // And nothing at all once the reply has reached them, while tools run, or when the words do not call for it.
    heard.send({ type: 'reply.reached' });
    heard.w.canDrop = true;
    expect(heard.wordsKnown()).toEqual([]);
    const plain = asked();
    plain.w.replace = false;
    expect(plain.wordsKnown()).toEqual([]);
  });

  it('gives up the reply the caller never heard once the turn that ended over it gets a reply of its own', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.w.wordsIn = true;
    call.turn(true);
    expect(call.state.unheardTurn).toBe(2);
    expect(types(call.ready())).toEqual(['model.cancel', 'playback.drop', 'quiet.clear', 'timer.clear', 'timer.arm', 'request']);
    expect([call.state.unheardTurn, call.state.supersededBelow, isStale(call.state, 'r1')]).toEqual([0, 2, true]);
  });

  it('gives up a reply asked for before an ordinary turn ended, unheard, with no hold to say so (be577e89)', () => {
    // They said more before the reply to their last turn had begun: no hold
    // was made, and the turn is not marked unheard. The reply is still given up.
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.turn();
    expect(call.state.unheardTurn).toBe(0);
    expect(types(call.ready())).toEqual(['model.cancel', 'playback.drop', 'quiet.clear', 'timer.clear', 'timer.arm', 'request']);
    expect([call.state.supersededBelow, isStale(call.state, 'r1')]).toEqual([2, true]);

    // Asked for and not started: dropped when it starts.
    const notStarted = asked();
    notStarted.turn();
    notStarted.ready();
    expect(types(notStarted.starts('r1', '1', 'caller-turn'))).toContain('playback.drop');

    // One they are hearing plays on.
    const heard = asked();
    heard.starts('r1', '1', 'caller-turn');
    heard.w.canDrop = false;
    heard.turn();
    expect(types(heard.ready())).not.toContain('playback.drop');
    expect(isStale(heard.state, 'r1')).toBe(false);
  });

  it('keeps the greeting through the first turn', () => {
    const call = new Call();
    call.w.wordsIn = true;
    call.send({ type: 'ask', kind: 'greeting' });
    call.starts('r0', '1', 'greeting');
    call.turn();
    expect(types(call.ready())).not.toContain('playback.drop');
    expect(isStale(call.state, 'r0')).toBe(false);
  });

  it('does not take a reply asked for before the turn ended for the reply to it', () => {
    const call = asked();
    call.send({ type: 'caller.turn' });
    call.starts('r1', '1', 'caller-turn');
    expect(turnReplies(call.state)).toEqual([]);
    expect(call.send({ type: 'reply.heard', responseId: 'r1' })).toEqual([]);
  });
});

describe('failed replies', () => {
  it('asks again after a second and a half, twice per caller turn, then ends the call as a failure', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    expect(call.ends('r1', { status: 'failed', detail: 'server_error' })).toEqual([
      { type: 'playback.done', responseId: 'r1' },
      { type: 'provider.error', stage: 'response_failed', message: 'server_error' },
      { type: 'quiet.clear' },
      { type: 'timer.arm', name: 'retry', ms: 1_500 },
    ]);
    expect(call.fire('retry')).toEqual([{ type: 'request', kind: 'retry', tag: '2' }]);
    call.starts('r2', '2', 'retry');
    call.ends('r2', { status: 'failed' });
    call.fire('retry');
    call.starts('r3', '3', 'retry');
    expect(of(call.ends('r3', { status: 'failed', detail: 'server_error' }), 'fail')).toEqual([{ type: 'fail', why: 'OpenAI failed the reply 3 times (server_error)' }]);
  });

  it('does not ask again once another reply has been asked for or has started', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.ends('r1', { status: 'failed' });
    expect(of(call.send({ type: 'goodbye', kind: 'timeLimitGoodbye' }), 'timer.clear')).toContainEqual({ type: 'timer.clear', name: 'retry' });
    expect(call.timers.has('retry')).toBe(false);
  });

  it('asks for the greeting as it was the first time, until the caller has spoken; and under the fresh plan when it changed', () => {
    const call = new Call();
    call.send({ type: 'ask', kind: 'greeting' });
    call.starts('g', '1', 'greeting');
    call.ends('g', { status: 'failed', greeting: true });
    expect(of(call.fire('retry'), 'request')).toEqual([{ type: 'request', kind: 'retry', tag: '2', greeting: true }]);

    const spoke = new Call();
    spoke.send({ type: 'ask', kind: 'greeting' });
    spoke.starts('g', '1', 'greeting');
    spoke.ends('g', { status: 'failed', greeting: true });
    spoke.send({ type: 'caller.turn' });
    expect(of(spoke.fire('retry'), 'request')).toEqual([{ type: 'request', kind: 'retry', tag: '2' }]);

    const replanned = asked();
    replanned.starts('r1', '1', 'caller-turn');
    replanned.send({ type: 'judged', ended: false, changed: true, holding: false, asked: false, said: 'Yes.', canDrop: false });
    replanned.ends('r1', { status: 'failed' });
    expect(types(replanned.fire('retry'))).toEqual(['quiet.clear', 'state.read']);
  });
});

describe('live checks', () => {
  it('lets the model recover in its own words once, then asks for the fixed line; past three stops on a turn the call fails', () => {
    const call = asked();
    const kinds = () => of(call.log, 'request').map((effect) => effect.kind);
    expect(types(call.send({ type: 'guardrail.stopped', selfTalk: false }))).toEqual(['guardrail.record', 'quiet.clear', 'request']);
    call.send({ type: 'guardrail.stopped', selfTalk: true });
    call.send({ type: 'guardrail.stopped', selfTalk: true });
    expect(kinds().slice(1)).toEqual(['guardrailRecovery', 'selfTalkRecovery', 'guardrailFallback']);
    expect(call.send({ type: 'guardrail.stopped', selfTalk: false })).toEqual([
      { type: 'guardrail.record', attempt: 4 },
      { type: 'fail', why: '4 replies on one caller turn were stopped for breaking a rule' },
    ]);
  });

  it('asks for a goodbye that broke a rule as a goodbye', () => {
    const call = asked();
    call.send({ type: 'goodbye', kind: 'turnLimitGoodbye' });
    expect(of(call.send({ type: 'guardrail.stopped', selfTalk: false }), 'request')[0]).toMatchObject({ kind: 'guardrailRecoveryGoodbye' });
  });

  it('redirects with the fresh plan first when the backend took an answer meanwhile', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    expect(of(call.send({ type: 'redirect', ref: 7 }), 'request')).toEqual([{ type: 'request', kind: 'redirect', tag: '2', ref: 7 }]);
    call.send({ type: 'judged', ended: false, changed: true, holding: false, asked: false, said: 'Yes.', canDrop: false });
    expect(of(call.send({ type: 'redirect', ref: 8 }), 'state.read')).toEqual([{ type: 'state.read', turn: { reason: 'redirect', overlap: false, answered: 'Yes.', ref: 8, turn: 1 } }]);
  });
});

describe('the turn filler and the ack', () => {
  it('plays a filler only while a turn is waiting, and never once the call is ending', () => {
    const call = asked();
    expect(call.fire('filler')).toEqual([{ type: 'filler.play', stalled: false }]);
    const reached = asked();
    reached.send({ type: 'reply.reached' });
    expect(reached.timers.has('filler')).toBe(false);
    const ending = asked();
    ending.send({ type: 'goodbye', kind: 'timeLimitGoodbye' });
    expect(ending.fire('filler')).toEqual([]);
    // Without filler lines none is armed.
    const none = new Call({ ...SETTINGS, fillers: false });
    expect(types(none.turn())).toEqual(['quiet.clear', 'timer.arm', 'state.read']);
  });

  it('is not armed again for a turn that was a brief overlap, and is put off by the ack for a silent save', () => {
    const call = asked();
    expect(call.send({ type: 'overlap.turn' })).toEqual([{ type: 'timer.clear', name: 'filler' }]);
    const saved = asked();
    saved.starts('r1', '1', 'caller-turn');
    saved.toolCall('r1');
    expect(saved.s).toContain('filler ack');
    // The clock covering their silence starts again from the ack, and the filler that was due is let go.
    expect(of(saved.log, 'timer.clear').slice(-2)).toEqual([
      { type: 'timer.clear', name: 'stall' },
      { type: 'timer.clear', name: 'filler' },
    ]);
    // Not for good, as it used to be: the ack covers a reply that comes as replies do. One that does not is
    // covered again ACK_COVERS_MS after the ack, where the caller used to hear nothing for five seconds.
    expect(ACK_COVERS_MS).toBe(2_500);
    expect(saved.log.at(-1)).toEqual({ type: 'timer.arm', name: 'filler', ms: ACK_COVERS_MS });
    expect(saved.timers.has('filler')).toBe(true);
    expect(saved.fire('filler')).toEqual([{ type: 'filler.play', stalled: false }]);
  });

  it('lets the filler go after an ack when none was due and no reply is owed: there is nothing left to cover', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.send({ type: 'reply.reached' });
    expect(call.timers.has('filler')).toBe(false);
    expect(of(call.send({ type: 'filler.played', kind: 'ack' }), 'timer.arm').filter((effect) => effect.name === 'filler')).toEqual([]);
    expect(call.timers.has('filler')).toBe(false);
  });
});

describe('the ending', () => {
  it('drops whatever starts that is not a goodbye, and hangs up once the goodbye is done and heard out', () => {
    const call = asked();
    expect(call.send({ type: 'goodbye', kind: 'timeLimitGoodbye' })).toEqual([
      { type: 'ending.begun' },
      { type: 'quiet.clear' },
      { type: 'timer.arm', name: 'end', ms: 20_000 },
      { type: 'quiet.clear' },
      { type: 'request', kind: 'timeLimitGoodbye', tag: '2' },
    ]);
    expect([isEnding(call.state), isGoodbyeRequested(call.state), replyPhase(call.state)]).toEqual([true, true, 'ending']);
    expect(types(call.starts('r1', '1', 'caller-turn'))).toEqual(['quiet.clear', 'reply.begun', 'playback.drop', 'model.cancel', 'quiet.clear']);
    call.ends('r1', { status: 'cancelled' });
    expect(goodbyeHeard(call.state)).toBe(false);
    call.starts('r2', '2', 'time-limit-goodbye');
    call.w.playing = true;
    expect(of(call.ends('r2'), 'hangup')).toEqual([]);
    call.w.playing = false;
    expect(call.idle()).toEqual([{ type: 'hangup' }]);
    expect(goodbyeHeard(call.state)).toBe(true);
    // A second limit changes nothing.
    expect(call.send({ type: 'goodbye', kind: 'turnLimitGoodbye' })).toEqual([]);
  });

  it('hangs up when the goodbye never plays, reads no state for a turn, and sends results back with the goodbye once', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.ends('r1', { toolCalls: 1 });
    // The tool ended the call: the results' reply is the goodbye.
    const effects = call.toolsDone(true);
    expect(of(effects, 'results.due')).toEqual([{ type: 'results.due', closing: true, spokeMeanwhile: false }]);
    expect(of(effects, 'results.submit')).toEqual([{ type: 'results.submit', kind: 'toolResultsGoodbye', tag: '2' }]);
    expect(of(call.turn(), 'state.read')).toEqual([]);
    call.advance(GOODBYE_LIMIT_MS);
    expect(call.s).toContain('hangup');

    // With the goodbye asked for already, the results go back with no request.
    const said = asked();
    said.starts('r1', '1', 'caller-turn');
    said.ends('r1', { toolCalls: 1 });
    said.send({ type: 'goodbye', kind: 'timeLimitGoodbye' });
    expect(of(said.toolsDone(), 'results.submit')).toEqual([{ type: 'results.submit', kind: null, tag: null }]);
  });

  it('says goodbye once when the backend completes the request on a yes, dropping a reply the caller has not heard', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    const effects = call.send({ type: 'judged', ended: true, changed: false, holding: false, asked: false, said: 'Yes.', canDrop: true });
    expect(types(effects)).toEqual(['ending.begun', 'quiet.clear', 'timer.arm', 'model.cancel', 'playback.drop', 'quiet.clear', 'request']);
    expect(of(effects, 'request')[0]).toMatchObject({ kind: 'confirmedGoodbye' });
  });

  it('ends on a state read that says the call is over, and on one silence too many', () => {
    const call = new Call();
    call.turn();
    expect(of(call.ready(true), 'request')[0]).toMatchObject({ kind: 'unconfirmedGoodbye' });
    const silent = new Call();
    expect(of(silent.send({ type: 'silence', ended: false }), 'request')[0]).toMatchObject({ kind: 'silenceCheck' });
    expect(of(silent.send({ type: 'silence', ended: true }), 'request')[0]).toMatchObject({ kind: 'silenceGoodbye' });
  });
});

describe('the line', () => {
  it('is not idle while a reply is owed, under way, playing or held, or tools run; an overlap waiting is looked at before the quiet is timed', () => {
    const call = asked();
    expect(call.idle()).toEqual([]);
    call.starts('r1', '1', 'caller-turn');
    expect(call.idle()).toEqual([]);
    call.w.playing = true;
    call.ends('r1', { status: 'cancelled' });
    expect(call.idle()).toEqual([]);
    call.w = { ...calm(), held: true };
    expect(call.idle()).toEqual([]);
    call.w = { ...calm(), overlaps: true };
    expect(call.idle()).toEqual([{ type: 'overlap.check' }]);
    call.w = calm();
    expect(call.idle()).toEqual([{ type: 'timer.clear', name: 'stall' }, { type: 'quiet.time' }]);
    // An overlap that needed no reply ends the wait and looks at the line.
    expect(types(call.send({ type: 'overlap.none' }))).toEqual(['idle.due', 'quiet.time']);
    expect(turnEndedAt(call.state)).toBeNull();
  });
});

describe('purity', () => {
  it('gives back the state it was given when an event changes nothing, and ignores what it is not waiting for', () => {
    const call = asked();
    const before = call.state;
    for (const event of [
      { type: 'timer.fired', name: 'retry' },
      { type: 'timer.fired', name: 'end' },
      { type: 'timer.fired', name: 'unfinished', busy: false, ask: factsFor(calm(), { reason: '', overlap: false }) },
      { type: 'timer.fired', name: 'wordsWait', busy: false, noWords: false, ask: factsFor(calm(), { reason: '', overlap: false }) },
      { type: 'results.ready', caller: false, readBack: false, note: true },
      { type: 'reply.heard', responseId: 'nobody' },
      { type: 'idle.check', playing: true, held: false, overlaps: false },
      { type: 'filler.played', kind: 'stall' },
    ] satisfies Input[]) {
      const result = once(call.state, { ...event, at: call.now } as ReplyEvent);
      expect(result.effects).toEqual([]);
      expect(result.state).toBe(before);
    }
  });

  it('starts every call from a state of its own, and does nothing once the call is over but stop', () => {
    expect(initialReply(SETTINGS)).not.toBe(initialReply(SETTINGS));
    const call = asked();
    expect(call.teardown()).toEqual([
      { type: 'timer.clear', name: 'filler' },
      { type: 'timer.clear', name: 'stall' },
    ]);
    expect([isClosed(call.state), replyPhase(call.state), call.timers.size]).toEqual([true, 'closed', 0]);
    expect(call.turn()).toEqual([]);
    expect(call.idle()).toEqual([]);
    expect(call.teardown()).toEqual([]);
  });
});

describe('kept as the gateway has it', () => {
  it('a reply held for words while the caller talks again stops the stall clock but not its count: the next turn does not clear the stalls unheard', () => {
    const call = asked();
    // One stall: the clock is counting.
    call.fire('stall');
    expect(call.state.unheardStalls).toBe(1);
    call.w.wordsIn = false;
    call.turn();
    call.ready();
    call.w.speaking = true;
    call.fire('wordsWait');
    expect([call.state.stall, call.state.stallCounts]).toEqual([false, true]);
    call.send({ type: 'caller.turn' });
    expect(call.state.unheardStalls).toBe(1);
  });

  it('a reply held for words that finds tools running stays owed, and is recorded as stalled though nobody asked for it', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.send({ type: 'reply.heard', responseId: 'r1' });
    call.send({ type: 'reply.reached' });
    call.w.wordsIn = false;
    call.turn();
    call.ready();
    call.ends('r1', { toolCalls: 1 });
    // The tools started with the reply held: it is dropped for their results, as a turn that ended meanwhile.
    expect([heldForWords(call.state), call.state.turnDuringTools, isOwed(call.state)]).toEqual([null, true, true]);
    expect(of(call.fire('stall'), 'provider.error')).toHaveLength(1);
    expect(call.requests).toEqual(['caller-turn #1']);
  });

  it('a silence counted on a call already ending is still answered: a check that is dropped as it starts, or a second goodbye', () => {
    const call = asked();
    call.send({ type: 'goodbye', kind: 'timeLimitGoodbye' });
    call.send({ type: 'silence', ended: false });
    call.send({ type: 'silence', ended: true });
    expect(call.requests).toEqual(['caller-turn #1', 'time-limit-goodbye #2', 'silence-check #3', 'silence-goodbye #4']);
  });

  it('a reply asked for before the caller has spoken is taken for one to a turn that ended over an unheard reply, and supersedes every reply asked for so far', () => {
    const call = new Call();
    call.send({ type: 'ask', kind: 'greeting' });
    call.starts('g', '1', 'greeting');
    call.send({ type: 'judged', ended: false, changed: true, holding: false, asked: false, said: 'Yes.', canDrop: false });
    call.ends('g');
    call.ready();
    expect([callerTurns(call.state), call.state.supersededBelow]).toEqual([0, 1]);
  });

  it('an overlap handed on with no words to quote is an ordinary turn: its reply is held for words', () => {
    const call = new Call();
    call.send({ type: 'caller.turn' });
    call.send({ type: 'turn.start', overlap: false, ref: 3 });
    expect(types(call.ready())).toEqual(['words.hold', 'timer.arm']);
    const quoted = new Call();
    quoted.send({ type: 'caller.turn' });
    quoted.send({ type: 'turn.start', overlap: true, ref: 3 });
    expect(of(quoted.ready(), 'request')[0]).toMatchObject({ turn: { reason: 'callerTurn', overlap: true, ref: 3, turn: 1 } });
  });

  it('a reply with no number may answer the turn, and is never dropped as superseded', () => {
    const call = asked();
    call.wordsKnown();
    expect(call.state.supersededBelow).toBe(2);
    expect(types(call.starts('unasked'))).toEqual(['quiet.clear', 'reply.begun']);
    expect(mayAnswer(call.state, 'unasked')).toBe(true);
  });

  it('a reply dropped as it starts because the call is ending is counted as a read-back or an ask first; one superseded is not', () => {
    const call = asked();
    call.send({ type: 'goodbye', kind: 'timeLimitGoodbye' });
    expect(types(call.starts('r1', '1', 'caller-turn')).slice(0, 3)).toEqual(['quiet.clear', 'reply.begun', 'playback.drop']);
    const superseded = asked();
    superseded.wordsKnown();
    expect(of(superseded.starts('r1', '1', 'caller-turn'), 'reply.begun')).toEqual([]);
  });

  it('a save asked for on its own that fails leaves the turn that ended meanwhile waiting on its retry; one that only saved nothing starts that turn', () => {
    const spokeFirst = () => {
      const call = new Call();
      call.w.wordsIn = true;
      call.w.speakFirst = true;
      call.turn();
      call.ready();
      call.starts('r1', '1', 'speak-first');
      call.ends('r1', { reason: 'speak-first' });
      call.starts('r2', '2', 'save-after');
      call.w.speakFirst = false;
      call.turn();
      // Covered by the save's results: no state is read for it.
      expect([call.state.turnDuringTools, call.state.savePending, call.reads.length]).toEqual([true, true, 0]);
      return call;
    };
    const failed = spokeFirst();
    expect(types(failed.ends('r2', { status: 'failed', reason: 'save-after' }))).toEqual(['playback.done', 'provider.error', 'quiet.clear', 'timer.arm']);
    expect([failed.state.turnDuringTools, failed.state.savePending, failed.reads.length]).toEqual([true, false, 0]);

    const empty = spokeFirst();
    expect(of(empty.ends('r2', { reason: 'save-after' }), 'state.read')).toHaveLength(1);
    expect(empty.state.turnDuringTools).toBe(false);
  });

  it('the reply that takes the place of a failed one, and the save after a question, are asked for with no look at the line after', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    expect(types(call.ends('r1', { status: 'failed' }))).not.toContain('idle.due');
  });

  it('a filler or an ack played while the clock covers the silence starts its five seconds again; one played for a stall does not', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.now += 1_000;
    expect(call.send({ type: 'filler.played', kind: 'turn' })).toEqual([
      { type: 'timer.clear', name: 'stall' },
      { type: 'timer.arm', name: 'stall', ms: 5_000 },
    ]);
    expect(call.send({ type: 'filler.played', kind: 'stall' })).toEqual([]);
    // And none of it for a clock that counts a reply not started.
    const counting = asked();
    expect(counting.send({ type: 'filler.played', kind: 'turn' })).toEqual([]);
  });

  it('guardrail stops are counted over the call for the recovery and over the turn for giving up', () => {
    const call = asked();
    call.send({ type: 'guardrail.stopped', selfTalk: false });
    call.turn();
    // A new turn: the first stop on it is the call's second, and gets the fixed line.
    expect(of(call.send({ type: 'guardrail.stopped', selfTalk: false }), 'request')[0]).toMatchObject({ kind: 'guardrailFallback' });
    expect([call.state.guardrailTrips, call.state.guardrailStopsThisTurn]).toEqual([2, 1]);
  });

  it('the timers stopped as the call ends are not forgotten: a request made after it arms the filler again and clears a retry that is not running', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.ends('r1', { status: 'failed' });
    call.teardown();
    expect([call.state.filler !== null, call.state.retry !== null, call.timers.size]).toEqual([true, true, 0]);
    call.now += 2_000;
    expect(call.send({ type: 'guardrail.stopped', selfTalk: false })).toEqual([
      { type: 'guardrail.record', attempt: 1 },
      { type: 'timer.clear', name: 'retry' },
      { type: 'timer.clear', name: 'filler' },
      { type: 'timer.arm', name: 'filler', ms: 1_200 },
      { type: 'request', kind: 'guardrailRecovery', tag: '2' },
    ]);
    expect([...call.timers.keys()]).toEqual(['filler']);
  });

  it('tools that fail leave a turn that ended meanwhile marked as covered by their results', () => {
    const call = asked();
    call.starts('r1', '1', 'caller-turn');
    call.ends('r1', { toolCalls: 1 });
    call.turn();
    call.send({ type: 'tools.failed' });
    expect([areToolsRunning(call.state), call.state.turnDuringTools]).toEqual([false, true]);
  });
});

/* -------------------------------------------------------------------------- */
/*  The gateway's own reply code, and long made-up calls through both         */
/* -------------------------------------------------------------------------- */

interface GatewayTimer {
  name: string;
  due: number;
  fired: () => void;
}

type GatewayReason = 'caller-turn' | 'judged-yes' | 'redirect';

interface GatewayOptions {
  overlap?: boolean;
  reason?: GatewayReason;
  answered?: string;
  ref?: number;
}

interface GatewayReply {
  reason: GatewayReason;
  options: GatewayOptions;
  callerTurn: number;
}

interface GatewayResponse {
  id: string;
  status: string;
  toolCalls: number;
  greeting: boolean;
  detail: string;
}

const isGoodbye = (reason: string | undefined) => Boolean(reason?.endsWith('goodbye'));

/**
 * The reply code of realtime-voice.gateway.ts at fe9deea, copied out method
 * by method under the gateway's own names, `session.` written `this.`:
 * owe, replyStarted, armStallTimer, stopStallClock, replyStalled, replyFailed
 * and its retry, request, numbered, callerTurn, startTurn and what follows
 * its state read, askForReply, waitForMore, moreNeverCame, dropUnfinished,
 * stillThinking, holdForWords, wordsWaitOver, askHeldReply, nothingSaid,
 * dropWordsWait, liveWordsHeard, wordsKnown, armFiller, playFiller,
 * ackSilentSave, toolCallStarted, onResponseStarted, responseDone, runTools,
 * followBareAck, checkGuardrails, checkRequiredAction, judged,
 * endOnConfirmation, dropUnheardReply, beginEnding, checkIdle, handleSilence
 * and finish, as far as each touches the reply. Its timers are handles, as
 * the gateway's are: one that has fired or been cleared is still a handle.
 *
 * What the gateway read of the caller's words, the backend's state, playback
 * and the floor it reads here of its `World`, at the point where the gateway
 * read it. Where the gateway awaited (the state read, the tools), the method
 * is cut in two at the await. What it would send, queue and arm is written
 * down as the lines the shell above writes.
 */
class Gateway {
  now = 1_000_000;
  w: World = calm();
  t: string[] = [];
  s: string[] = [];
  q: string[] = [];
  readonly live: GatewayTimer[] = [];
  readonly reads: Array<(ended: boolean) => void> = [];
  readonly tools: Array<{ finish: (ended: boolean) => void; fail: () => void }> = [];

  currentResponseId: string | null = null;
  responding = false;
  toolsRunning = false;
  callerTurn = 0;
  turnDuringTools = false;
  unheardTurn = 0;
  wordsWait: { key: string; reply: GatewayReply; since: number; timer: GatewayTimer | null } | null = null;
  spokenFirst: { turn: number; tag: string; responseId: string | null } | null = null;
  savePending = false;
  unfinished: { reply: GatewayReply; timer: GatewayTimer | null } | null = null;
  turnEndedAt: number | null = null;
  turnSeq = 0;
  readonly turnReplies: string[] = [];
  fillerTimer: GatewayTimer | null = null;
  fillerDueAt = 0;
  replyOwed = false;
  stallTimer: GatewayTimer | null = null;
  stallCounts = false;
  stalls = 0;
  unheardStalls = 0;
  failedThisTurn = 0;
  retryTimer: GatewayTimer | null = null;
  ending = false;
  responsesSinceEnding = 0;
  endTimer: GatewayTimer | null = null;
  failure: string | null = null;
  readonly staleResponses = new Set<string>();
  readonly responseReasons = new Map<string, string>();
  requestSeq = 0;
  supersededBelow = 0;
  judgedYesSeq: number | null = null;
  judgedStarting = false;
  /** The caller turn whose state is being read for its reply (`ReplyState.turnReading`). */
  turnReading: number | null = null;
  replanPending: string | null = null;
  goodbyeRequested = false;
  guardrailTrips = 0;
  guardrailStopsThisTurn = 0;
  noInputTimer = false;
  closed = false;

  constructor(
    private readonly fillers: boolean,
    private readonly wordsWaitMs: number,
  ) {}

  private timer(name: string, ms: number, fired: () => void): GatewayTimer {
    const timer = { name, due: this.now + ms, fired };
    this.live.push(timer);
    this.t.push(`+${name} ${ms}`);
    return timer;
  }

  private clearTimeout(timer: GatewayTimer): void {
    const index = this.live.indexOf(timer);
    if (index < 0) return;
    this.live.splice(index, 1);
    this.t.push(`-${timer.name}`);
  }

  nextDue(): GatewayTimer | undefined {
    return [...this.live].sort((a, b) => a.due - b.due)[0];
  }

  fire(timer: GatewayTimer): void {
    this.live.splice(this.live.indexOf(timer), 1);
    timer.fired();
  }

  private requestLine(reason: string, tag: string, detail: Record<string, unknown>, reply?: GatewayReply): string {
    const turn = reply ? ` ${turnLine({ reason: reply.reason, turn: reply.callerTurn, overlap: Boolean(reply.options.overlap), answered: reply.options.answered, ref: reply.options.ref })}` : '';
    return `request ${reason} #${tag} ${JSON.stringify(detail)}${turn}`;
  }

  /* onResponseStarted */

  onResponseStarted(responseId: string, requested: boolean, reason?: string, tag?: string): void {
    this.responseReasons.set(responseId, reason ?? (requested ? 'requested' : 'not requested'));
    const seq = tag === undefined ? NaN : Number(tag);
    if (this.spokenFirst && tag !== undefined && this.spokenFirst.tag === tag) this.spokenFirst.responseId = responseId;
    if (seq === this.judgedYesSeq) this.judgedYesSeq = null;
    if (!(seq <= this.turnSeq)) this.turnReplies.push(responseId);
    this.responding = true;
    this.currentResponseId = responseId;
    this.replyStarted();
    if (reason === 'save-after' && !this.turnDuringTools) this.stopStallClock();
    this.clearNoInputTimer();
    if (!this.ending && seq < this.supersededBelow) {
      this.staleResponses.add(responseId);
      this.s.push(`drop ${responseId} superseded`);
      this.s.push('cancel');
      this.owe();
      return;
    }
    // readBacks and asks.
    this.s.push(`begun ${responseId}`);
    if (this.ending && !isGoodbye(reason)) {
      this.staleResponses.add(responseId);
      this.s.push(`drop ${responseId} ending`);
      this.s.push('cancel');
      this.owe();
    }
  }

  private respond(reason: string, detail: Record<string, unknown> = {}): void {
    this.request(reason, detail);
  }

  private request(reason: string, detail: Record<string, unknown> = {}, reply?: GatewayReply): void {
    this.owe();
    this.s.push(this.requestLine(reason, this.numbered(reason), detail, reply));
  }

  private numbered(reason: string): string {
    if (isGoodbye(reason)) this.goodbyeRequested = true;
    if (this.retryTimer) {
      this.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const tag = String(++this.requestSeq);
    if (this.fillerTimer && this.fillerDueAt - this.now < 1_200) this.armFiller(1_200);
    return tag;
  }

  private owe(): void {
    if (this.closed) return;
    this.clearNoInputTimer();
    if (!this.replyOwed) {
      this.replyOwed = true;
      this.stalls = 0;
    }
    if (!this.stallTimer) this.armStallTimer(true);
  }

  private replyStarted(): void {
    this.replyOwed = false;
    this.stalls = 0;
    this.stallCounts = false;
    if (this.retryTimer) {
      this.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private armStallTimer(counts: boolean): void {
    if (this.stallTimer) this.clearTimeout(this.stallTimer);
    this.stallCounts = counts;
    this.stallTimer = this.timer('stall', 5_000, () => this.replyStalled());
  }

  private stopStallClock(): void {
    this.unheardStalls = 0;
    if (!this.stallTimer) return;
    this.clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  private replyStalled(): void {
    this.stallTimer = null;
    if (this.closed) return;
    if (!this.stallCounts || !this.replyOwed) {
      if (!this.replyOwed && !this.responding && !this.toolsRunning) return;
      this.unheardStalls += 1;
      if (this.unheardStalls >= 6) {
        this.replyOwed = false;
        this.fail(`The caller has heard no reply for ${(this.unheardStalls * 5_000) / 1000}s, though one had started`);
        return;
      }
      this.playFiller(true);
      this.armStallTimer(this.replyOwed);
      return;
    }
    this.unheardStalls += 1;
    this.stalls += 1;
    const waited = this.stalls * 5_000;
    this.q.push(`stalled ${waited}`);
    if (this.stalls === 1) {
      this.q.push(`error reply_stalled No reply had started ${waited}ms after it was requested`);
    }
    if (this.stalls >= 6 || this.unheardStalls >= 6) {
      this.replyOwed = false;
      this.fail(`No reply from the model ${waited / 1000}s after it was asked for`);
      return;
    }
    this.playFiller(true);
    this.armStallTimer(true);
  }

  private replyFailed(response: GatewayResponse): void {
    this.failedThisTurn += 1;
    const detail = response.detail;
    this.q.push(`error response_failed ${detail}`);
    if (this.closed) return;
    if (this.failedThisTurn > 2) {
      this.fail(`OpenAI failed the reply ${this.failedThisTurn} times (${detail})`);
      return;
    }
    this.owe();
    const greeting = response.greeting;
    const turnBefore = this.callerTurn;
    if (this.retryTimer) this.clearTimeout(this.retryTimer);
    this.retryTimer = this.timer('retry', 1_500, () => {
      this.retryTimer = null;
      if (this.closed) return;
      if (greeting && !this.ending && this.callerTurn === turnBefore) {
        this.respond('retry', { greeting: true });
        return;
      }
      if (this.replanPending !== null && !this.ending) {
        const answered = this.replanPending;
        this.replanPending = null;
        this.startTurn({ reason: 'judged-yes', answered });
        return;
      }
      const reason = this.ending ? 'retry-goodbye' : 'retry';
      this.s.push(this.requestLine(reason, this.numbered(reason), {}));
    });
  }

  /* Turns */

  onCallerTurn(): void {
    if (this.spokenFirst && !this.savePending) this.spokenFirst = null;
    this.callerTurn += 1;
    this.failedThisTurn = 0;
    this.guardrailStopsThisTurn = 0;
    this.turnEndedAt = this.now;
    this.turnSeq = this.requestSeq;
    this.judgedStarting = false;
    this.turnReplies.length = 0;
    if (!this.stallCounts) this.stopStallClock();
    if (!this.closed) this.unheardTurn = 0;
  }

  /** afterFloor, on `turn.start`. */
  turnStart(unheard: boolean, options: GatewayOptions): void {
    if (unheard) this.unheardTurn = this.callerTurn;
    this.startTurn(options);
  }

  startTurn(options: GatewayOptions = {}): void {
    if (this.closed) return;
    const { overlap } = options;
    const reason = options.reason ?? 'caller-turn';
    this.dropWordsWait();
    if (this.toolsRunning || this.savePending) {
      if (reason === 'caller-turn') {
        this.turnDuringTools = true;
        if (!this.stallTimer) this.armStallTimer(false);
      }
      return;
    }
    if (reason === 'caller-turn') {
      this.replanPending = null;
      if (this.judgedYesSeq !== null) {
        this.supersededBelow = Math.max(this.supersededBelow, this.judgedYesSeq + 1);
        this.judgedYesSeq = null;
      }
    }
    if (this.ending) return;
    const callerTurn = this.callerTurn;
    this.owe();
    if (reason === 'caller-turn') {
      this.armFiller();
      this.turnReading = callerTurn;
    }
    this.q.push(`read ${turnLine({ reason, turn: callerTurn, overlap: Boolean(overlap), answered: options.answered, ref: options.ref })}`);
    this.reads.push((ended) => {
      if (reason === 'judged-yes') this.judgedStarting = false;
      if (reason === 'caller-turn' && callerTurn === this.turnReading) this.turnReading = null;
      if (this.closed || this.ending) return;
      if (ended) {
        this.beginEnding();
        this.respond('unconfirmed-goodbye');
        return;
      }
      const reply: GatewayReply = { reason, options, callerTurn };
      const ordinary = reason === 'caller-turn' && !overlap && this.callerTurn === callerTurn;
      if (ordinary && this.holdForWords(reply)) return;
      // The words are in and there are none: a noise, as when the wait for them finds none.
      if (ordinary && this.w.wordsIn && this.w.noWords && !this.toolsRunning && !this.savePending && this.replanPending === null) {
        this.nothingSaid();
        return;
      }
      this.askForReply(reply, ordinary);
    });
  }

  /** `words`: the caller's words were given to quote (what they say is the world's to answer). */
  private askForReply(reply: GatewayReply, words: boolean, waitedMs?: number, givenTime = false): void {
    const { reason, options, callerTurn } = reply;
    const { overlap, answered } = options;
    // The words and the state, as the gateway read them here.
    const plain = words && reason === 'caller-turn' && !overlap && !answered;
    if (waitedMs !== undefined) this.q.push(`waited ${callerTurn} ${waitedMs}`);
    if (plain && this.w.hesitation) {
      this.stillThinking();
      return;
    }
    if (plain && this.w.unfinished && !givenTime) {
      this.waitForMore(reply);
      return;
    }
    // An ordinary turn after the first gives up a reply asked for before it ended, too (be577e89).
    const unheard = this.unheardTurn === callerTurn;
    if (unheard) this.unheardTurn = 0;
    const ordinary = reason === 'caller-turn' && !overlap && this.callerTurn === callerTurn;
    if (unheard || (ordinary && callerTurn > 1)) {
      const current = this.currentResponseId;
      if (current !== null && !this.turnReplies.includes(current)) this.dropUnheardReply();
      this.supersededBelow = Math.max(this.supersededBelow, this.turnSeq + 1);
    }
    const detail = { ...(waitedMs !== undefined ? { waitedMs } : {}) };
    if (plain && this.w.speakFirst) {
      this.request('speak-first', detail, reply);
      this.spokenFirst = { turn: callerTurn, tag: String(this.requestSeq), responseId: null };
      return;
    }
    this.request(reason, detail, reply);
    if (reason === 'judged-yes') this.judgedYesSeq = this.requestSeq;
  }

  private waitForMore(reply: GatewayReply): void {
    this.dropUnfinished();
    this.q.push(`more ${reply.callerTurn}`);
    if (this.fillerTimer) {
      this.clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }
    const line: NonNullable<Gateway['unfinished']> = { reply, timer: null };
    line.timer = this.timer('unfinished', 1_200, () => this.moreNeverCame(line));
    this.unfinished = line;
  }

  private moreNeverCame(line: NonNullable<Gateway['unfinished']>): void {
    if (this.unfinished !== line) return;
    line.timer = null;
    if (this.closed || this.ending) {
      this.unfinished = null;
      return;
    }
    if (this.w.speaking || this.w.holding) {
      line.timer = this.timer('unfinished', 300, () => this.moreNeverCame(line));
      return;
    }
    this.unfinished = null;
    this.owe();
    this.askForReply(line.reply, true, undefined, true);
  }

  private dropUnfinished(): void {
    const line = this.unfinished;
    if (!line) return;
    if (line.timer) this.clearTimeout(line.timer);
    this.unfinished = null;
  }

  private stillThinking(): void {
    this.q.push('noreply thinking');
    this.replyStarted();
    this.stopStallClock();
    if (this.fillerTimer) {
      this.clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }
    this.turnEndedAt = null;
    this.s.push('wait.over');
    this.checkIdle();
  }

  private holdForWords(reply: GatewayReply): boolean {
    const key = this.callerTurn > 0 ? `c${this.callerTurn}` : null;
    if (this.wordsWaitMs <= 0 || !this.w.hasState || !key || this.turnEndedAt === null) return false;
    if (this.w.fillersEmpty) return false;
    if (this.w.wordsIn) return false;
    if (this.toolsRunning) return false;
    const left = this.wordsWaitMs - (this.now - this.turnEndedAt);
    if (left <= 0) return false;
    this.dropWordsWait();
    const wait: NonNullable<Gateway['wordsWait']> = { key, reply, since: this.now, timer: null };
    this.q.push(`hold ${reply.callerTurn}`);
    wait.timer = this.timer('wordsWait', left, () => this.wordsWaitOver(wait));
    this.wordsWait = wait;
    return true;
  }

  private wordsWaitOver(wait: NonNullable<Gateway['wordsWait']>): void {
    if (this.wordsWait !== wait) return;
    if (wait.timer) this.clearTimeout(wait.timer);
    wait.timer = null;
    if (this.w.speaking || this.w.holding) {
      if (this.stallTimer) {
        this.clearTimeout(this.stallTimer);
        this.stallTimer = null;
      }
      wait.timer = this.timer('wordsWait', 200, () => this.wordsWaitOver(wait));
      return;
    }
    this.wordsWait = null;
    this.owe();
    this.askHeldReply(wait);
  }

  private askHeldReply(wait: NonNullable<Gateway['wordsWait']>): void {
    if (this.closed || this.ending) return;
    if (this.toolsRunning || this.savePending) {
      this.turnDuringTools = true;
      return;
    }
    if (this.replanPending !== null) {
      if (this.responding || this.retryTimer) return;
      const answered = this.replanPending;
      this.replanPending = null;
      this.startTurn({ reason: 'judged-yes', answered });
      return;
    }
    if (this.w.noWords) {
      this.nothingSaid();
      return;
    }
    this.askForReply(wait.reply, true, this.now - wait.since);
  }

  private nothingSaid(): void {
    this.q.push('noreply noise');
    this.replyStarted();
    this.stopStallClock();
    if (this.fillerTimer) {
      this.clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }
    this.turnEndedAt = null;
    this.s.push('wait.over');
    this.checkIdle();
  }

  private dropWordsWait(): void {
    this.dropUnfinished();
    const wait = this.wordsWait;
    if (!wait) return;
    if (wait.timer) this.clearTimeout(wait.timer);
    this.wordsWait = null;
  }

  liveWordsHeard(): void {
    const wait = this.wordsWait;
    if (!wait || this.closed || this.ending || this.w.speaking || this.w.holding) return;
    if (this.w.takeLive) this.wordsWaitOver(wait);
  }

  /** wordsArrived, as far as the held reply goes. */
  wordsArrived(): void {
    if (this.wordsWait) this.wordsWaitOver(this.wordsWait);
  }

  wordsKnown(): void {
    if (this.closed || this.ending) return;
    if (this.toolsRunning) return;
    if (this.w.holding || this.w.speaking) return;
    if (this.w.deferred) return;
    const broken = this.unfinished;
    if (broken) {
      if (this.w.unfinished) return;
      this.dropUnfinished();
      this.owe();
      this.askForReply(broken.reply, true, undefined, true);
      return;
    }
    if (this.replanPending !== null) return;
    if (this.turnEndedAt === null) return;
    // pinned, answered, the words as before, an exact line, their kinds: the checks of content.
    if (!this.w.replace) return;
    let superseded: 'asked' | 'started' | 'empty';
    if (this.dropUnheardReply()) superseded = 'started';
    else if (this.replyOwed) superseded = 'asked';
    else if (!this.responding && !this.w.playing) superseded = 'empty';
    else return;
    this.supersededBelow = this.requestSeq + 1;
    if (this.retryTimer) {
      this.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.request('caller-words', { superseded });
  }

  /** callTooLong and the transcript's `call.end`, once the backend has answered. */
  limit(reason: 'time-limit-goodbye' | 'turn-limit-goodbye'): void {
    if (this.closed || this.ending) return;
    this.beginEnding();
    this.respond(reason);
  }

  /* The filler and the ack */

  private armFiller(after = 1_100): void {
    if (!this.fillers) return;
    if (this.fillerTimer) this.clearTimeout(this.fillerTimer);
    this.fillerDueAt = this.now + after;
    this.fillerTimer = this.timer('filler', after, () => {
      this.fillerTimer = null;
      this.playFiller();
    });
  }

  private playFiller(stalled = false, kind?: 'detail'): string | null {
    if (this.closed || this.ending || this.w.playing || this.w.holding) return null;
    if (this.w.talking) return null;
    if (!stalled && this.turnEndedAt === null) return null;
    if (!this.w.open) return null;
    if (!this.fillers) return null;
    const name = stalled ? 'stall' : kind === 'detail' ? 'ack' : 'turn';
    this.s.push(`next ${name}`);
    if (!this.w.clip) return null;
    this.s.push(`filler ${name}`);
    this.w.playing = true;
    if (this.stallTimer && !this.stallCounts) this.armStallTimer(this.replyOwed);
    return name;
  }

  private ackSilentSave(): string | null {
    if (this.turnEndedAt === null || this.w.speaking || this.w.overlaps) return null;
    const said = this.playFiller(false, 'detail');
    if (said === null) return null;
    // The ack covers the wait for a reply that comes as replies do: the next sound is due 2.5 s after it (`ACK_COVERS_MS`).
    if (this.fillerTimer || this.replyOwed) this.armFiller(2_500);
    return said;
  }

  toolCallStarted(responseId: string): void {
    if (this.closed || this.ending || this.staleResponses.has(responseId)) return;
    this.ackSilentSave();
  }

  /** afterPlayback, on `timing.replyReached`. */
  replyReached(): void {
    this.turnEndedAt = null;
    if (this.fillerTimer) {
      this.clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }
  }

  /** afterPlayback, on `audio.send`, for an item of this response. */
  audioSent(responseId: string): void {
    if (this.stallTimer && !this.stallCounts && this.turnReplies.includes(responseId)) {
      this.unheardStalls = 0;
      if (this.replyOwed) this.armStallTimer(true);
      else this.stopStallClock();
    }
  }

  /** afterFloor, on `overlap.due` with `waited` false. */
  overlapDue(): void {
    if (this.fillerTimer) {
      this.clearTimeout(this.fillerTimer);
      this.fillerTimer = null;
    }
  }

  noReplyNeeded(): void {
    this.turnEndedAt = null;
    this.checkIdle();
  }

  /* responseDone and the tools */

  responseDone(response: GatewayResponse): void {
    const stale = this.staleResponses.has(response.id);
    this.responding = false;
    if (this.currentResponseId === response.id) this.currentResponseId = null;
    if (this.ending && !stale && response.status !== 'failed') this.responsesSinceEnding += 1;
    this.s.push(`done ${response.id}`);
    if (stale) {
      this.checkIdle();
      return;
    }
    const reason = this.responseReasons.get(response.id);
    if (reason === 'save-after' && response.toolCalls === 0) {
      this.savePending = false;
      this.spokenFirst = null;
      if (response.status !== 'failed' && this.turnDuringTools && !this.ending) {
        this.turnDuringTools = false;
        this.startTurn();
      }
    }
    if (response.status === 'failed') {
      if (this.spokenFirst?.responseId === response.id) this.spokenFirst = null;
      this.replyFailed(response);
      return;
    }
    const first = this.spokenFirst;
    if (first && first.responseId === response.id) {
      if (this.ending || first.turn !== this.callerTurn) {
        this.spokenFirst = null;
      } else {
        this.savePending = true;
        this.request('save-after');
        return;
      }
    }
    if (response.toolCalls === 0 && response.status === 'completed') this.q.push(`unsaved ${response.id}`);
    if (response.toolCalls > 0) {
      this.runTools(response);
    } else if (this.replanPending !== null && response.status === 'completed' && !this.ending) {
      const answered = this.replanPending;
      this.replanPending = null;
      this.startTurn({ reason: 'judged-yes', answered });
    } else if (response.status === 'completed') {
      this.followBareAck();
    }
    this.checkIdle();
  }

  private runTools(response: GatewayResponse): void {
    this.toolsRunning = true;
    const savedAfter = this.responseReasons.get(response.id) === 'save-after' ? this.spokenFirst : null;
    if (savedAfter) {
      this.spokenFirst = null;
      this.savePending = false;
    }
    if (this.wordsWait) {
      this.dropWordsWait();
      this.turnDuringTools = true;
    }
    this.q.push(`tools ${response.id} ${JSON.stringify(savedAfter ? { responseId: savedAfter.responseId } : null)}`);
    // try { for (...) await this.enqueue(...)
    this.tools.push({
      finish: (ended) => {
        let looked = false;
        try {
          if (ended) this.beginEnding();
          const closing = ended || this.ending;
          const callerSpokeMeanwhile = this.turnDuringTools;
          this.turnDuringTools = false;
          if (!this.closed) {
            if (this.w.tryAck) this.ackSilentSave();
            const readBack = this.w.readBack && !closing;
            const caller = this.w.caller && !closing && !readBack && !callerSpokeMeanwhile;
            const note = this.w.note && !closing;
            const asked = closing ? (this.goodbyeRequested ? null : 'tool-results-goodbye') : caller ? null : readBack ? 'read-back' : 'tool-results';
            const tag = asked ? this.numbered(asked) : null;
            if (note) this.replanPending = null;
            this.s.push(`submit ${asked ?? 'none'} #${tag}`);
            if (asked) this.owe();
            // Nothing is said to these results: the line is looked at now, as the machine does with the save over.
            if (!asked) looked = true;
          }
        } finally {
          this.toolsRunning = false;
        }
        if (looked) this.checkIdle();
      },
      fail: () => {
        this.toolsRunning = false;
      },
    });
  }

  private followBareAck(): void {
    // closed, ending, once per turn, the plan, the floor, the words: the checks of content.
    if (!this.w.bareAck) return;
    this.request('after-ack');
  }

  /** handleStart, when the model is to speak the greeting. */
  greet(): void {
    this.respond('greeting');
  }

  private fail(why: string): void {
    if (this.closed || this.failure) return;
    this.failure = why;
    this.q.push(`fail ${why}`);
  }

  private beginEnding(): void {
    if (this.ending || this.closed) return;
    this.ending = true;
    this.responsesSinceEnding = 0;
    this.s.push('ending');
    this.dropWordsWait();
    this.clearNoInputTimer();
    this.endTimer = this.timer('end', 20_000, () => this.s.push('hangup'));
  }

  /* Live checks, judgments and silence */

  /** checkGuardrails, once the reply is stopped. */
  checkGuardrails(selfTalk: boolean): void {
    this.guardrailTrips += 1;
    // A reply that spoke first and was stopped is replaced by one that may save as well as speak: no save of its own is asked for.
    if (this.spokenFirst && !this.savePending) this.spokenFirst = null;
    const attempt = this.guardrailTrips;
    this.q.push(`record ${attempt}`);
    this.guardrailStopsThisTurn += 1;
    if (this.guardrailStopsThisTurn > 3) {
      this.fail(`${this.guardrailStopsThisTurn} replies on one caller turn were stopped for breaking a rule`);
      return;
    }
    const suffix = this.ending ? '-goodbye' : '';
    if (selfTalk && attempt <= 2) {
      this.request(`self-talk-recovery${suffix}`);
    } else if (attempt === 1) {
      this.request(`guardrail-recovery${suffix}`);
    } else {
      this.respond(`guardrail-fallback${suffix}`);
    }
    if (!this.ending) this.coverReplacement();
  }

  /** A reply stopped and another asked for in its place: a filler covers the wait for it, as for any reply. */
  private coverReplacement(): void {
    if (this.closed || this.fillerTimer) return;
    this.turnEndedAt ??= this.now;
    this.armFiller(1_200);
  }

  /** checkRequiredAction, once the question is stopped. */
  checkRequiredAction(ref: number): void {
    // As for a reply stopped for breaking a rule: no save of its own is asked for beside the one asked for in its place.
    if (this.spokenFirst && !this.savePending) this.spokenFirst = null;
    if (this.replanPending !== null) {
      const answered = this.replanPending;
      this.replanPending = null;
      this.startTurn({ reason: 'redirect', answered, ref });
      return;
    }
    this.request('redirect', { ref });
    this.coverReplacement();
  }

  checkIdle(): void {
    if (this.closed || this.responding || this.toolsRunning || this.w.playing) return;
    if (this.replyOwed) return;
    if (this.w.held) return;
    if (this.ending) {
      if (this.responsesSinceEnding > 0) this.s.push('hangup');
      return;
    }
    if (this.w.overlaps) {
      this.s.push('overlap.check');
      return;
    }
    this.stopStallClock();
    this.armNoInputTimer();
  }

  private armNoInputTimer(): void {
    this.clearNoInputTimer();
    if (this.closed) return;
    this.noInputTimer = true;
    this.t.push('quiet+');
  }

  private clearNoInputTimer(): void {
    if (this.noInputTimer) {
      this.t.push('quiet-');
      this.noInputTimer = false;
    }
  }

  /** handleSilence, once the backend has counted the silence and the checks after it have passed. */
  handleSilence(ended: boolean): void {
    if (ended) {
      this.beginEnding();
      this.respond('silence-goodbye');
    } else {
      this.respond('silence-check');
    }
  }

  judged(ended: boolean, changed: boolean, asked: boolean, said: string): void {
    if (this.closed || this.ending) return;
    if (ended) {
      this.endOnConfirmation();
      return;
    }
    if (!changed) return;
    if (this.toolsRunning || this.w.holding) return;
    // The reply to a turn whose state is being read now has the fresh plan, and the caller's latest words besides.
    if (this.turnReading !== null) return;
    if (this.responding) {
      this.s.push('adopt');
      this.replanPending = said;
      return;
    }
    // One is on its way already, its state not yet read (`ReplyState.judgedStarting`).
    if (this.judgedStarting) return;
    if (this.replyOwed) {
      this.supersededBelow = this.requestSeq + 1;
    } else if (asked) {
      return;
    }
    const reads = this.reads.length;
    this.startTurn({ reason: 'judged-yes', answered: said });
    this.judgedStarting = this.reads.length > reads;
  }

  private endOnConfirmation(): void {
    this.beginEnding();
    this.dropUnheardReply();
    if (!this.goodbyeRequested) {
      this.respond('confirmed-goodbye');
    }
  }

  private dropUnheardReply(): boolean {
    const current = this.currentResponseId;
    if (!this.responding || current === null || this.staleResponses.has(current)) return false;
    if (!this.w.canDrop) return false;
    this.staleResponses.add(current);
    this.s.push('cancel');
    this.s.push(`drop ${current} unheard`);
    return true;
  }

  /** teardown and finish. */
  teardown(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearNoInputTimer();
    if (this.endTimer) this.clearTimeout(this.endTimer);
    if (this.fillerTimer) this.clearTimeout(this.fillerTimer);
    if (this.stallTimer) this.clearTimeout(this.stallTimer);
    if (this.retryTimer) this.clearTimeout(this.retryTimer);
    this.dropWordsWait();
  }
}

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

/** The reply, from the machine: its state field by field, and what the rest of the call reads of it. */
function ours(call: Call) {
  const state = call.state;
  const held = heldForWords(state);
  const line = waitingForMore(state);
  return {
    closed: isClosed(state),
    ending: isEnding(state),
    goodbyeRequested: isGoodbyeRequested(state),
    goodbyeHeard: goodbyeHeard(state),
    responsesSinceEnding: state.responsesSinceEnding,
    callerTurn: callerTurns(state),
    turnEndedAt: turnEndedAt(state),
    unheardTurn: state.unheardTurn,
    replyOwed: isOwed(state),
    stallTimer: state.stall,
    stallCounts: state.stallCounts,
    coversSilence: coversSilence(state),
    stalls: state.stalls,
    unheardStalls: state.unheardStalls,
    requestSeq: requestSeq(state),
    supersededBelow: state.supersededBelow,
    judgedYesSeq: state.judgedYesSeq,
    turnSeq: state.turnSeq,
    turnReplies: turnReplies(state),
    responding: isResponding(state),
    currentResponseId: currentResponse(state),
    stale: [...state.stale].sort(),
    failedThisTurn: state.failedThisTurn,
    retryTimer: state.retry !== null,
    guardrailTrips: state.guardrailTrips,
    guardrailStopsThisTurn: state.guardrailStopsThisTurn,
    fillerTimer: state.filler !== null,
    wordsWait: held && { key: held.key, turn: turnLine({ ...held.turn, reason: REQUEST_REASON[held.turn.reason] }), since: state.wordsWait!.since },
    unfinished: line && turnLine({ ...line, reason: REQUEST_REASON[line.reason] }),
    toolsRunning: areToolsRunning(state),
    savePending: state.savePending,
    turnDuringTools: state.turnDuringTools,
    spokenFirst: state.spokenFirst,
    replanPending: state.replan,
    replanning: isReplanning(state),
    failure: call.failure,
    quietTimed: call.quietTimed,
    reads: call.reads.length,
    tools: call.tools.length,
    timers: [...call.timers].sort((a, b) => a[1] - b[1]),
  };
}

/** The same, from the gateway's fields. */
function theirs(gateway: Gateway): ReturnType<typeof ours> {
  const describeReply = (reply: GatewayReply) =>
    turnLine({ reason: reply.reason, turn: reply.callerTurn, overlap: Boolean(reply.options.overlap), answered: reply.options.answered, ref: reply.options.ref });
  return {
    closed: gateway.closed,
    ending: gateway.ending,
    goodbyeRequested: gateway.goodbyeRequested,
    goodbyeHeard: gateway.responsesSinceEnding > 0,
    responsesSinceEnding: gateway.responsesSinceEnding,
    callerTurn: gateway.callerTurn,
    turnEndedAt: gateway.turnEndedAt,
    unheardTurn: gateway.unheardTurn,
    replyOwed: gateway.replyOwed,
    stallTimer: gateway.stallTimer !== null,
    stallCounts: gateway.stallCounts,
    coversSilence: Boolean(gateway.stallTimer && !gateway.stallCounts),
    stalls: gateway.stalls,
    unheardStalls: gateway.unheardStalls,
    requestSeq: gateway.requestSeq,
    supersededBelow: gateway.supersededBelow,
    judgedYesSeq: gateway.judgedYesSeq,
    turnSeq: gateway.turnSeq,
    turnReplies: [...gateway.turnReplies],
    responding: gateway.responding,
    currentResponseId: gateway.currentResponseId,
    stale: [...gateway.staleResponses].sort(),
    failedThisTurn: gateway.failedThisTurn,
    retryTimer: gateway.retryTimer !== null,
    guardrailTrips: gateway.guardrailTrips,
    guardrailStopsThisTurn: gateway.guardrailStopsThisTurn,
    fillerTimer: gateway.fillerTimer !== null,
    wordsWait: gateway.wordsWait && { key: gateway.wordsWait.key, turn: describeReply(gateway.wordsWait.reply), since: gateway.wordsWait.since },
    unfinished: gateway.unfinished && describeReply(gateway.unfinished.reply),
    toolsRunning: gateway.toolsRunning,
    savePending: gateway.savePending,
    turnDuringTools: gateway.turnDuringTools,
    spokenFirst: gateway.spokenFirst && { ...gateway.spokenFirst },
    replanPending: gateway.replanPending,
    replanning: gateway.replanPending !== null,
    failure: gateway.failure,
    quietTimed: gateway.noInputTimer,
    reads: gateway.reads.length,
    tools: gateway.tools.length,
    timers: [...gateway.live].sort((a, b) => a.due - b.due).map((timer): [string, number] => [timer.name, timer.due]),
  };
}

/**
 * One made-up call: a long run of things happening in an order no real call
 * would produce, sent to the machine, through its shell, and to the gateway's
 * methods alike. The model keeps to what the gateway takes on trust: one
 * response at a time, each request answered in the order asked.
 */
function madeUpCall(seed: number, length: number) {
  const next = random(seed);
  const chance = (p: number) => next() < p;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));

  const settings: ReplySettings = { fillers: !chance(0.1), wordsWaitMs: pick([500, 500, 500, 300, 0]) };
  const call = new Call(settings);
  const gateway = new Gateway(settings.fillers, settings.wordsWaitMs);

  const kinds = new Set<string>();
  const seen = { steps: 0, requests: 0, dropped: 0, stalls: 0, fillers: 0, turns: 0 };

  /** What the rest of the call would answer for the next thing that happens. */
  const world = (): World => ({
    playing: chance(0.25),
    canDrop: chance(0.6),
    speaking: chance(0.12),
    holding: chance(0.08),
    held: chance(0.05),
    talking: chance(0.08),
    overlaps: chance(0.08),
    open: !chance(0.03),
    clip: !chance(0.1),
    fillersEmpty: chance(0.08),
    hesitation: chance(0.06),
    unfinished: chance(0.1),
    speakFirst: chance(0.2),
    hasState: !chance(0.08),
    wordsIn: chance(0.4),
    noWords: chance(0.08),
    takeLive: chance(0.7),
    deferred: chance(0.1),
    replace: chance(0.5),
    bareAck: chance(0.2),
    tryAck: chance(0.5),
    caller: chance(0.25),
    readBack: chance(0.15),
    note: !chance(0.15),
  });

  /** The requests the model has been sent and not begun, in order; and the response under way. */
  const queue: Array<{ reason: string; tag: string }> = [];
  // Set from inside `begin`, which the compiler does not follow: without the cast it takes it for always null.
  let current = null as { id: string; reason?: string; cancelled: boolean } | null;
  let responses = 0;

  /** One thing happens, to both, in the same world; then the two are held together. */
  const both = (toGateway: () => void, toMachine: () => void) => {
    const w = world();
    gateway.w = { ...w };
    call.w = { ...w };
    gateway.t = [];
    gateway.s = [];
    gateway.q = [];
    call.t = [];
    call.s = [];
    call.q = [];
    const before = call.state;
    toGateway();
    toMachine();
    same(call.t, gateway.t);
    same(call.s, gateway.s);
    same(call.q, gateway.q);
    same(ours(call), theirs(gateway));
    same(call.w, gateway.w);
    // Between one thing and the next nothing is left half done.
    same(call.state.results, null);

    seen.steps += 1;
    const after = call.state;
    for (const line of call.s) {
      const sent = /^(?:request|submit) (\S+) #(\d+)/.exec(line);
      if (sent) {
        queue.push({ reason: sent[1]!, tag: sent[2]! });
        seen.requests += 1;
        kinds.add(`asked: ${sent[1]}`);
        if (after.closed) kinds.add('a request after the call was over');
      }
      if (line === 'submit none #null') kinds.add('results sent back with no request');
      if (line === 'cancel' && current) current.cancelled = true;
      const dropped = /^drop \S+ (\w+)/.exec(line);
      if (dropped) {
        seen.dropped += 1;
        kinds.add(`dropped: ${dropped[1]}`);
      }
      if (line.startsWith('filler ')) {
        seen.fillers += 1;
        kinds.add(`played: ${line}`);
      }
      if (line === 'next stall' || line === 'next turn' || line === 'next ack') if (!call.s.includes(line.replace('next', 'filler'))) kinds.add('no clip to play');
      if (line === 'hangup') kinds.add(after.end ? 'hung up after the goodbye' : 'hung up when the goodbye never played');
      if (line === 'overlap.check') kinds.add('an overlap looked at as the line cleared');
      if (line === 'adopt') kinds.add('a change of plan left to follow the reply under way');
    }
    for (const line of call.q) {
      if (line.startsWith('stalled')) seen.stalls += 1;
      if (line.startsWith('fail ')) kinds.add(`failed: ${line.replace(/\d+/g, 'N').slice(5, 40)}`);
      if (line.startsWith('noreply')) kinds.add(line);
      if (line.startsWith('more ')) kinds.add('given a moment to go on');
      if (line.startsWith('hold ')) kinds.add('held for words');
      if (line.startsWith('waited ')) kinds.add('asked for after the wait for words');
      if (line.startsWith('tools ') && !line.endsWith('null')) kinds.add('a save after a reply that spoke first');
    }
    if (call.t.includes('+wordsWait 200')) kinds.add('a held reply kept back while the caller talks');
    if (call.t.includes('+unfinished 300')) kinds.add('a moment to go on drawn out while the caller talks');
    if (before.unheardStalls > 0 && after.unheardStalls === 0) kinds.add('the caller heard a reply after a stall');
    if (!before.stall && after.stall && !after.stallCounts && after.toolsRunning) kinds.add('a turn during tools, covered');
    if (before.wordsWait && !after.wordsWait && after.turnDuringTools && !before.turnDuringTools) kinds.add('a held reply left to the results');
    if (before.unheardTurn > 0 && after.unheardTurn === 0 && after.supersededBelow > before.supersededBelow) kinds.add('the reply never heard given up for the turn’s own');
    if (before.retry && !after.retry && call.t.includes('-retry')) kinds.add('a retry not wanted any more');
    if (!before.stall && before.stallCounts && after.stall) kinds.add('the clock started again after it was stopped with its count left');
  };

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
      kinds.add(`timer: ${due[0]}`);
    }
    call.now = until;
    gateway.now = until;
  };

  const turn = () => {
    seen.turns += 1;
    both(
      () => gateway.onCallerTurn(),
      () => call.send({ type: 'caller.turn' }),
    );
    const how = next();
    if (how < 0.7) {
      // An ordinary turn; now and then one that ended over a reply never heard.
      const unheard = chance(0.15);
      both(
        () => gateway.turnStart(unheard, {}),
        () => call.send({ type: 'turn.start', overlap: false, ...(unheard ? { unheard } : {}) }),
      );
    } else if (how < 0.9) {
      // A brief overlap of a reply that carried on: judged later, or never.
      both(
        () => gateway.overlapDue(),
        () => call.send({ type: 'overlap.turn' }),
      );
    }
  };

  const begin = () => {
    if (current) return;
    const asked = chance(0.08) ? undefined : queue.shift();
    const id = `r${++responses}`;
    current = { id, cancelled: false, ...(asked ? { reason: asked.reason } : {}) };
    both(
      () => gateway.onResponseStarted(id, asked !== undefined || chance(0.5), asked?.reason, asked?.tag),
      () => call.starts(id, asked?.tag, asked?.reason),
    );
  };

  /** `well`: it runs to its end, and a save saves. `badly`: it fails. */
  const done = (well = false, badly = false) => {
    if (!current) return;
    const { id, reason, cancelled } = current;
    current = null;
    const status = cancelled ? 'cancelled' : well ? 'completed' : badly ? 'failed' : pick(['completed', 'completed', 'completed', 'completed', 'completed', 'failed', 'incomplete', 'cancelled']);
    const toolCalls = status === 'completed' && chance(reason === 'save-after' ? (well ? 1 : 0.8) : 0.35) ? between(1, 2) : 0;
    const response: GatewayResponse = { id, status, toolCalls, greeting: reason === 'greeting', detail: pick(['server_error', 'rate_limit_exceeded: slow down', 'no reason given']) };
    both(
      () => gateway.responseDone(response),
      () => call.ends(id, { status, toolCalls, greeting: response.greeting, detail: response.detail, ...(reason ? { reason } : {}) }),
    );
    kinds.add(`done: ${status}${toolCalls > 0 ? ' with tools' : ''}`);
  };

  // The greeting, spoken by the model on most calls.
  if (chance(0.7)) {
    both(
      () => gateway.greet(),
      () => call.send({ type: 'ask', kind: 'greeting' }),
    );
  }

  let overAt = -1;
  for (let i = 0; i < length; i += 1) {
    // A call that has failed is hung up soon after; one that is over stays over.
    if ((call.failure || call.s.includes('hangup')) && overAt < 0) overAt = i + between(0, 4);
    if (i === overAt) {
      both(
        () => gateway.teardown(),
        () => call.teardown(),
      );
    }
    const roll = next();
    if (roll < 0.1) {
      turn();
    } else if (roll < 0.24) {
      // The backend's state comes back, in the order it was asked for.
      const run = gateway.reads.shift();
      same(Boolean(run), call.reads.length > 0);
      if (run) {
        const ended = chance(0.02);
        both(
          () => run(ended),
          () => call.ready(ended),
        );
      }
    } else if (roll < 0.36) {
      begin();
    } else if (roll < 0.47) {
      done();
    } else if (roll < 0.53) {
      // The tools of a reply are run, or cannot be.
      const run = gateway.tools.shift();
      same(Boolean(run), call.tools.length > 0);
      if (run) {
        if (chance(0.05)) {
          call.tools.shift();
          both(
            () => run.fail(),
            () => call.send({ type: 'tools.failed' }),
          );
          kinds.add('tools that failed');
        } else {
          const ended = chance(0.04);
          both(
            () => run.finish(ended),
            () => call.toolsDone(ended),
          );
        }
      }
    } else if (roll < 0.58) {
      // The words of the turn held for them arrive: the session's, or the live transcriber's.
      const live = chance(0.4);
      both(
        () => (live ? gateway.liveWordsHeard() : gateway.wordsArrived()),
        () => call.wordsIn(live),
      );
    } else if (roll < 0.64) {
      both(
        () => gateway.wordsKnown(),
        () => call.wordsKnown(),
      );
    } else if (roll < 0.7) {
      // Audio of a reply goes out: the one under way, or the one before.
      const id = current && !chance(0.2) ? current.id : `r${between(1, Math.max(1, responses))}`;
      both(
        () => gateway.audioSent(id),
        () => {
          if (coversSilence(call.state) && mayAnswer(call.state, id)) call.send({ type: 'reply.heard', responseId: id });
        },
      );
      if (chance(0.6) && turnEndedAt(call.state) !== null && mayAnswer(call.state, id)) {
        both(
          () => gateway.replyReached(),
          () => call.send({ type: 'reply.reached' }),
        );
      }
    } else if (roll < 0.74) {
      both(
        () => gateway.checkIdle(),
        () => call.idle(),
      );
    } else if (roll < 0.76) {
      if (current) {
        const id = current.id;
        both(
          () => gateway.toolCallStarted(id),
          () => call.toolCall(id),
        );
      }
    } else if (roll < 0.79) {
      // What was said over the receptionist is judged: no reply, or a turn to answer, with words to quote or without.
      if (chance(0.5)) {
        both(
          () => gateway.noReplyNeeded(),
          () => call.send({ type: 'overlap.none' }),
        );
      } else {
        const overlap = chance(0.7);
        const ref = between(1, 9);
        both(
          () => gateway.startTurn({ overlap, ref }),
          () => call.send({ type: 'turn.start', overlap, ref }),
        );
      }
    } else if (roll < 0.82) {
      const selfTalk = chance(0.3);
      both(
        () => gateway.checkGuardrails(selfTalk),
        () => call.send({ type: 'guardrail.stopped', selfTalk }),
      );
    } else if (roll < 0.84) {
      const ref = between(1, 9);
      both(
        () => gateway.checkRequiredAction(ref),
        () => call.send({ type: 'redirect', ref }),
      );
    } else if (roll < 0.89) {
      const [ended, changed, asked, said] = [chance(0.04), chance(0.7), chance(0.3), pick(['Yes.', 'Yep, that is right.'])];
      both(
        () => gateway.judged(ended, changed, asked, said),
        () => call.send({ type: 'judged', ended, changed, asked, said, holding: call.w.holding, canDrop: call.w.canDrop }),
      );
    } else if (roll < 0.905) {
      // A silence is counted: not with a reply owed or under way, as handleSilence checks. The ending is not looked at again.
      if (!isClosed(call.state) && !isResponding(call.state) && !isOwed(call.state) && (!isEnding(call.state) || chance(0.3))) {
        const ended = chance(0.2);
        both(
          () => gateway.handleSilence(ended),
          () => call.send({ type: 'silence', ended }),
        );
      }
    } else if (roll < 0.91) {
      const kind = pick(['timeLimitGoodbye', 'turnLimitGoodbye'] as const);
      if (chance(0.3)) {
        both(
          () => gateway.limit(REQUEST_REASON[kind]),
          () => call.send({ type: 'goodbye', kind }),
        );
      }
    } else {
      pass(pick([20, 100, 300, 600, 1_300, 2_000, 5_200, 5_200, chance(0.15) ? 31_000 : 600]));
    }

    // The model does not sit on a request for ever, nor leave a cancelled response open.
    if (!current && queue.length > 0 && chance(0.25)) begin();
    if (current?.cancelled && chance(0.6)) done();
    // A reply that has failed now and then fails again when it is asked for again.
    if (call.state.failedThisTurn > 0 && chance(0.25)) {
      if (!current) begin();
      done(false, true);
    }
    // A reply that asks the next question first, and the save after it, mostly go as they are meant to.
    const first = call.state.spokenFirst;
    if (first && chance(0.5)) {
      if (!current && queue[0] && (queue[0].tag === first.tag || queue[0].reason === 'save-after')) begin();
      if (current && !current.cancelled && (current.id === first.responseId || current.reason === 'save-after')) done(true);
    }
    // A reply held for words, or for the rest of a sentence, mostly runs its course.
    if ((call.state.wordsWait || call.state.unfinished) && chance(0.3)) pass(pick([200, 500, 1_300]));
  }

  // The stream closes; what still arrives afterwards is handled as the gateway handles it.
  both(
    () => gateway.teardown(),
    () => call.teardown(),
  );
  turn();
  begin();
  both(
    () => gateway.checkGuardrails(false),
    () => call.send({ type: 'guardrail.stopped', selfTalk: false }),
  );
  both(
    () => gateway.wordsKnown(),
    () => call.wordsKnown(),
  );
  done();
  for (;;) {
    const run = gateway.reads.shift();
    if (!run) break;
    both(
      () => run(false),
      () => call.ready(false),
    );
  }
  for (;;) {
    const run = gateway.tools.shift();
    if (!run) break;
    both(
      () => run.finish(false),
      () => call.toolsDone(false),
    );
  }
  both(
    () => gateway.checkIdle(),
    () => call.idle(),
  );
  pass(30_000);

  return { seen, kinds };
}

describe('long made-up calls', () => {
  it("does at every step what the gateway's own methods do, and answers every question the same", () => {
    const total = { steps: 0, requests: 0, dropped: 0, stalls: 0, fillers: 0, turns: 0 };
    const went = new Set<string>();
    for (let seed = 1; seed <= 400; seed += 1) {
      const { seen, kinds } = madeUpCall(seed, 120);
      for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += seen[key];
      for (const kind of kinds) went.add(kind);
    }

    // The calls went everywhere the reply goes, many times over.
    expect(total.steps).toBeGreaterThan(40_000);
    expect(total.turns).toBeGreaterThan(4_000);
    expect(total.requests).toBeGreaterThan(4_000);
    expect(total.dropped).toBeGreaterThan(2_000);
    expect(total.stalls).toBeGreaterThan(300);
    expect(total.fillers).toBeGreaterThan(500);
    expect([...went].sort()).toEqual(
      [
        'a change of plan left to follow the reply under way',
        'a held reply kept back while the caller talks',
        'a held reply left to the results',
        'a moment to go on drawn out while the caller talks',
        'a request after the call was over',
        'a retry not wanted any more',
        'a save after a reply that spoke first',
        'a turn during tools, covered',
        'an overlap looked at as the line cleared',
        'asked for after the wait for words',
        'asked: after-ack',
        'asked: caller-turn',
        'asked: caller-words',
        'asked: confirmed-goodbye',
        'asked: greeting',
        'asked: guardrail-fallback',
        'asked: guardrail-fallback-goodbye',
        'asked: guardrail-recovery',
        'asked: guardrail-recovery-goodbye',
        'asked: judged-yes',
        'asked: read-back',
        'asked: redirect',
        'asked: retry',
        'asked: retry-goodbye',
        'asked: save-after',
        'asked: self-talk-recovery',
        'asked: self-talk-recovery-goodbye',
        'asked: silence-check',
        'asked: silence-goodbye',
        'asked: speak-first',
        'asked: time-limit-goodbye',
        'asked: tool-results',
        'asked: tool-results-goodbye',
        'asked: turn-limit-goodbye',
        'asked: unconfirmed-goodbye',
        'done: cancelled',
        'done: completed',
        'done: completed with tools',
        'done: failed',
        'done: incomplete',
        'dropped: ending',
        'dropped: superseded',
        'dropped: unheard',
        'failed: N replies on one caller turn were s',
        'failed: No reply from the model Ns after it',
        'failed: OpenAI failed the reply N times (no',
        'failed: OpenAI failed the reply N times (ra',
        'failed: OpenAI failed the reply N times (se',
        'failed: The caller has heard no reply for N',
        'given a moment to go on',
        'held for words',
        'hung up after the goodbye',
        'hung up when the goodbye never played',
        'no clip to play',
        'noreply noise',
        'noreply thinking',
        'played: filler ack',
        'played: filler stall',
        'played: filler turn',
        'results sent back with no request',
        'the caller heard a reply after a stall',
        'the clock started again after it was stopped with its count left',
        'the reply never heard given up for the turn’s own',
        'timer: end',
        'timer: filler',
        'timer: retry',
        'timer: stall',
        'timer: unfinished',
        'timer: wordsWait',
        'tools that failed',
      ].sort(),
    );
  });
});
