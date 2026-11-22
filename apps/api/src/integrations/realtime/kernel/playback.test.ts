import { describe, expect, it } from 'vitest';

import {
  BYTES_PER_MS,
  FRAME_BYTES,
  MARK_EVERY_BYTES,
  bytesToMs,
  canDropUnheard,
  fillersPlayed,
  hasAudio,
  heardMs,
  heardOf,
  heardPortion,
  initialPlayback,
  isPaused,
  isPlaying,
  itemOf,
  lastReplyText,
  playedInFull,
  replyBeingSaid,
  saidBy,
  spokenLines,
  step,
  stillSpeaking,
  unplayedMs,
  wordsOf,
  type PlaybackEffect,
  type PlaybackEvent,
  type PlaybackItem,
  type PlaybackState,
  type PlaybackStep,
  type StopReason,
} from './playback';

/**
 * The playback machine on its own: events in, effects out. Most of these
 * mirror a test of the gateway (realtime-voice.gateway.test.ts), which is the
 * record of what the gateway's playback code does today; each says which. The
 * last block runs long made-up calls through the machine and through the
 * gateway's own playback code, copied out below, and holds the two together.
 */

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/**
 * One step, held to being pure: the state and the event are frozen all the
 * way down, so a write to either throws, and the step is taken twice to see
 * that the same state and event give the same result.
 */
function once(state: PlaybackState, event: PlaybackEvent): PlaybackStep {
  deepFreeze(state);
  deepFreeze(event);
  const first = step(state, event);
  expect(step(state, event)).toEqual(first);
  return first;
}

type Effect<T extends PlaybackEffect['type']> = Extract<PlaybackEffect, { type: T }>;
const of = <T extends PlaybackEffect['type']>(effects: PlaybackEffect[], type: T): Effect<T>[] =>
  effects.filter((effect): effect is Effect<T> => effect.type === type);
const types = (effects: PlaybackEffect[]) => effects.map((effect) => effect.type);

/** An event without its time: the shell below stamps it. */
type Timeless<E> = E extends unknown ? Omit<E, 'at'> : never;
type Input = Timeless<PlaybackEvent>;

/** The media frames that carry bytes `from`..`to` of an item. */
function frames(key: string, from: number, to: number): PlaybackEffect[] {
  const out: PlaybackEffect[] = [];
  for (let offset = from; offset < to; offset += FRAME_BYTES) out.push({ type: 'audio.send', key, from: offset, to: Math.min(offset + FRAME_BYTES, to) });
  return out;
}

/**
 * What the gateway will be to the machine, with Twilio and the model as the
 * gateway's tests have them: the model says a line as chunks of 0.2 s of
 * audio, and Twilio echoes marks when told that playback has reached them.
 * It keeps the audio the machine says to keep, and checks that every frame
 * the machine sends is audio it was told to keep and has not been told to
 * forget.
 */
class Call {
  state: PlaybackState = initialPlayback();
  /** Every effect carried out, in order. */
  readonly log: PlaybackEffect[] = [];
  now = 1_000_000;
  /** The response under way. */
  response: string | null = null;
  open = true;
  /** The caller turn waiting for its reply, as the gateway holds it. */
  private waitingSince: number | null = null;
  lastSoundAt: number | null = null;
  /** The responses begun since that turn ended, as the gateway holds them (`turnReplies`): only one of these can be its reply. */
  replies: string[] = [];
  /** The marks sent to Twilio, in order, and how many of them it has echoed. */
  readonly marksSent: string[] = [];
  private echoed = 0;
  private responses = 0;
  private readonly kept = new Map<string, Array<[number, number]>>();
  /** What the player does from inside a `clear`, for a test in which it answers at once, as a fake one does. Once. */
  insideClear: (() => void) | null = null;

  get turnEndedAt(): number | null {
    return this.waitingSince;
  }

  /** A caller turn ends, or its wait does. Whatever began before a turn ended is no reply to it. */
  set turnEndedAt(at: number | null) {
    this.waitingSince = at;
    if (at !== null) this.replies = [];
  }

  /**
   * Sends an event, stamped with the time, and returns the effects carried
   * out because of it, in order. The new state is stored before any of them
   * is, and `rewind` is sent when a pause asks for it.
   */
  send(event: Input): PlaybackEffect[] {
    const from = this.log.length;
    const result = once(this.state, { ...event, at: this.now } as PlaybackEvent);
    this.state = result.state;
    for (const [index, effect] of result.effects.entries()) {
      this.log.push(effect);
      this.carryOut(effect);
      if (effect.type === 'rewind.due') {
        // Always the last thing a step asks for.
        expect(index).toBe(result.effects.length - 1);
        this.send({ type: 'rewind' });
      }
    }
    return this.log.slice(from);
  }

  private carryOut(effect: PlaybackEffect): void {
    switch (effect.type) {
      case 'audio.clear': {
        const act = this.insideClear;
        this.insideClear = null;
        act?.();
        break;
      }
      case 'audio.keep':
        this.kept.set(effect.key, [...(this.kept.get(effect.key) ?? []), [effect.from, effect.to]]);
        break;
      case 'audio.forget':
        this.kept.delete(effect.key);
        break;
      case 'audio.send': {
        // Every byte of the frame is audio the shell still holds.
        let covered = effect.from;
        for (const [from, to] of [...(this.kept.get(effect.key) ?? [])].sort((a, b) => a[0] - b[0])) {
          if (from <= covered && to > covered) covered = to;
        }
        expect(effect.to).toBeGreaterThan(effect.from);
        expect(effect.to - effect.from).toBeLessThanOrEqual(FRAME_BYTES);
        expect(covered).toBeGreaterThanOrEqual(effect.to);
        break;
      }
      case 'mark.send':
        this.marksSent.push(effect.name);
        break;
      case 'timing.replyReached':
        // The gateway stops waiting: the reply is here.
        this.turnEndedAt = null;
        this.lastSoundAt = null;
        break;
      default:
        break;
    }
  }

  /** The model starts a response: one that may be the reply to the turn that is waiting. */
  begin(): string {
    this.response = `resp-${++this.responses}`;
    this.replies.push(this.response);
    return this.response;
  }

  audio(key: string, bytes = 1600): PlaybackEffect[] {
    return this.send({ type: 'audio.received', key, responseId: this.response, bytes, open: this.open, turnEndedAt: this.turnEndedAt, lastSoundAt: this.lastSoundAt, replies: [...this.replies] });
  }

  words(key: string, text: string): PlaybackEffect[] {
    return this.send({ type: 'words.received', key, responseId: this.response, text });
  }

  done(responseId: string): PlaybackEffect[] {
    if (this.response === responseId) this.response = null;
    return this.send({ type: 'response.done', responseId });
  }

  /** As the gateway tests' `model.say`: a response starts, says `text` as `chunks` × 0.2 s of audio, and finishes unless told not to. */
  say(key: string, text: string, options: { chunks?: number; finish?: boolean } = {}): string {
    const id = this.begin();
    this.words(key, text);
    for (let i = 0; i < (options.chunks ?? 1); i += 1) this.audio(key);
    if (options.finish !== false) this.done(id);
    return id;
  }

  /** As the gateway tests' `socket.play`: Twilio echoes the next `n` marks it was sent (all by default), discarded or not. */
  play(n = Infinity): PlaybackEffect[] {
    const effects: PlaybackEffect[] = [];
    for (const name of this.marksSent.slice(this.echoed).slice(0, n)) {
      this.echoed += 1;
      effects.push(...this.send({ type: 'mark.echoed', name }));
    }
    return effects;
  }

  filler(text = 'One moment.', bytes = 1600, saveAck = false): PlaybackEffect[] {
    return this.send({ type: 'recording.played', kind: 'filler', text, bytes, saveAck });
  }

  pause(): PlaybackEffect[] {
    return this.send({ type: 'pause' });
  }

  resume(): PlaybackEffect[] {
    return this.send({ type: 'resume', turnEndedAt: this.turnEndedAt, lastSoundAt: this.lastSoundAt, replies: [...this.replies] });
  }

  stop(reason: StopReason, only?: string): PlaybackEffect[] {
    return this.send({ type: 'stop', reason, ...(only !== undefined ? { only } : {}) });
  }

  get playing(): boolean {
    return isPlaying(this.state);
  }

  item(key: string): PlaybackItem {
    return itemOf(this.state, key)!;
  }
}

describe('audio of the model, on its way to Twilio', () => {
  it('goes out as 160-byte frames, with a mark every 800 bytes and one at the end of the chunk', () => {
    const call = new Call();
    call.begin();
    expect(call.audio('a1')).toEqual([
      { type: 'reply.expected', key: 'a1', synthetic: false },
      { type: 'timing.firstAudio', key: 'a1', responseId: 'resp-1', at: call.now },
      { type: 'audio.keep', key: 'a1', from: 0, to: 1600 },
      ...frames('a1', 0, 800),
      { type: 'mark.send', name: 'p1', key: 'a1', bytes: 800 },
      ...frames('a1', 800, 1600),
      { type: 'mark.send', name: 'p2', key: 'a1', bytes: 1600 },
    ]);
    expect(of(call.log, 'audio.send')).toHaveLength(10);
    expect(call.item('a1')).toMatchObject({ bytesReceived: 1600, bytesSent: 1600, bytesPlayed: 0 });
  });

  it('ends a chunk that is not a whole number of frames with a short frame, and marks its end', () => {
    const call = new Call();
    call.begin();
    const effects = call.audio('a1', 1000);
    expect(of(effects, 'audio.send').map((frame) => [frame.from, frame.to])).toEqual([
      [0, 160],
      [160, 320],
      [320, 480],
      [480, 640],
      [640, 800],
      [800, 960],
      [960, 1000],
    ]);
    expect(of(effects, 'mark.send').map((mark) => [mark.name, mark.bytes])).toEqual([
      ['p1', 800],
      ['p2', 1000],
    ]);
    // The mark every 800 bytes comes straight after the frame that reaches it.
    expect(types(effects).slice(3)).toEqual([...Array(5).fill('audio.send'), 'mark.send', 'audio.send', 'audio.send', 'mark.send']);

    // The next chunk starts its own frames and its own count towards a mark.
    const more = call.audio('a1', 100);
    expect(more).toEqual([
      { type: 'audio.keep', key: 'a1', from: 1000, to: 1100 },
      { type: 'audio.send', key: 'a1', from: 1000, to: 1100 },
      { type: 'mark.send', name: 'p3', key: 'a1', bytes: 1100 },
    ]);
  });

  it('sends nothing for a chunk of no bytes', () => {
    const call = new Call();
    call.begin();
    const effects = call.audio('a1', 0);
    expect(types(effects)).toEqual(['reply.expected', 'timing.firstAudio']);
    expect(call.playing).toBe(false);
  });

  it('numbers the marks through the call, across items', () => {
    const call = new Call();
    call.say('a1', 'Where is the vehicle?');
    call.filler();
    call.say('a2', 'What kind of vehicle is it?');
    expect(call.marksSent).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    expect(call.state.marks.map((mark) => mark.key)).toEqual(['a1', 'a1', 'filler-1', 'filler-1', 'a2', 'a2']);
  });

  it('opens an item at its first words or its first audio, under the response then under way, and asks for its line once', () => {
    const call = new Call();
    const id = call.begin();
    expect(call.words('a1', 'Where')).toEqual([
      { type: 'reply.expected', key: 'a1', synthetic: false },
      { type: 'words.check', key: 'a1', text: 'Where' },
    ]);
    expect(of(call.audio('a1'), 'reply.expected')).toEqual([]);
    expect(of(call.words('a1', 'Where exactly'), 'reply.expected')).toEqual([]);
    expect(call.item('a1')).toMatchObject({ responseId: id, text: 'Where exactly', synthetic: false, generated: false, order: 1 });
  });

  it('has the words checked each time more of them come, and last of all', () => {
    const call = new Call();
    call.begin();
    call.audio('a1');
    expect(call.words('a1', 'No problem, a truck')).toEqual([{ type: 'words.check', key: 'a1', text: 'No problem, a truck' }]);
  });

  it('counts audio that comes while the line cannot carry it, and sends none of it', () => {
    const call = new Call();
    call.begin();
    call.open = false;
    const effects = call.audio('a1');
    expect(of(effects, 'audio.send')).toEqual([]);
    expect(of(effects, 'mark.send')).toEqual([]);
    expect(call.item('a1')).toMatchObject({ bytesReceived: 1600, bytesSent: 0 });
  });

  it('marks the first audio of an item, for the model\'s share of the wait, and no later audio', () => {
    // The gateway: forwardAudio sets `timed.audioAt` when `item.bytesReceived === 0`.
    const call = new Call();
    const id = call.begin();
    call.now = 5_000;
    expect(of(call.audio('a1'), 'timing.firstAudio')).toEqual([{ type: 'timing.firstAudio', key: 'a1', responseId: id, at: 5_000 }]);
    expect(of(call.audio('a1'), 'timing.firstAudio')).toEqual([]);
  });
});

describe('the wait for a reply', () => {
  it("measures it from the caller's last sound, not only from the end of their turn", () => {
    // Gateway test of the same name: the turn ended 700 ms after the last sound, the reply came 900 ms after that.
    const call = new Call();
    call.lastSoundAt = call.now;
    call.now += 700;
    call.turnEndedAt = call.now;
    call.now += 900;
    call.begin();
    const effects = call.audio('a1');
    expect(of(effects, 'timing.replyReached')).toEqual([{ type: 'timing.replyReached', key: 'a1', at: call.now, afterTurnMs: 900, afterLastSoundMs: 1_600 }]);
    // Asked for before the frames it is about.
    expect(types(effects).indexOf('timing.replyReached')).toBeLessThan(types(effects).indexOf('audio.send'));

    // The gateway has stopped waiting: the next chunk ends no wait.
    expect(of(call.audio('a1'), 'timing.replyReached')).toEqual([]);

    // The wait goes with the item to its record.
    call.done('resp-1');
    const settled = of(call.play(), 'reply.settled');
    expect(settled).toEqual([expect.objectContaining({ key: 'a1', wait: { afterTurnMs: 900, afterLastSoundMs: 1_600 } })]);
  });

  it('counts a filler still playing in the wait for the reply behind it', () => {
    // Gateway test of the same name: 1,300 ms until it was sent, and the filler's 200 ms to be heard out first.
    const call = new Call();
    call.turnEndedAt = call.now;
    call.lastSoundAt = call.now;
    call.now += 1_200;
    // A recording ends no wait.
    expect(of(call.filler(), 'timing.replyReached')).toEqual([]);
    expect(call.turnEndedAt).not.toBeNull();
    call.now += 100;
    call.begin();
    expect(of(call.audio('a1'), 'timing.replyReached')).toEqual([expect.objectContaining({ afterTurnMs: 1_300, afterLastSoundMs: 1_500 })]);
  });

  it('gives no figure from the last sound when none was measured, and none at all when no turn is waiting', () => {
    const call = new Call();
    call.begin();
    expect(of(call.audio('a1'), 'timing.replyReached')).toEqual([]);
    expect(call.item('a1').wait).toBeUndefined();

    call.turnEndedAt = call.now;
    call.now += 400;
    call.begin();
    expect(of(call.audio('a2'), 'timing.replyReached')).toEqual([{ type: 'timing.replyReached', key: 'a2', at: call.now, afterTurnMs: 400 }]);
    expect(call.item('a2').wait).toEqual({ afterTurnMs: 400 });
  });

  it('is not ended by the tail of the reply before, still arriving as the turn ends', () => {
    // It was: on a simulated call the caller spoke over a question that
    // played on, the rest of the question was taken for the reply to their
    // turn, and the real reply was recorded as having taken 10 ms.
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { finish: false });
    call.turnEndedAt = call.now;
    call.now += 40;
    const tail = call.audio('a1');
    expect(of(tail, 'audio.send')).toHaveLength(10);
    expect(of(tail, 'timing.replyReached')).toEqual([]);
    expect(call.item('a1').wait).toBeUndefined();
    expect(call.turnEndedAt).not.toBeNull();

    // The reply that began after the turn ended is the one it was waiting for.
    call.done('resp-1');
    call.now += 800;
    call.begin();
    expect(of(call.audio('a2'), 'timing.replyReached')).toEqual([{ type: 'timing.replyReached', key: 'a2', at: call.now, afterTurnMs: 840 }]);
    expect(call.item('a2').wait).toEqual({ afterTurnMs: 840 });
  });

  it('is not ended by a paused reply carrying on, when that reply began before the turn ended', () => {
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    call.play(1);
    call.pause();
    call.turnEndedAt = call.now;
    const resumed = call.resume();
    expect(of(resumed, 'audio.send').length).toBeGreaterThan(0);
    expect(of(resumed, 'timing.replyReached')).toEqual([]);
    expect(call.turnEndedAt).not.toBeNull();
  });
});

describe('what the caller has heard', () => {
  it('goes by the marks Twilio echoes', () => {
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    expect(heardMs(call.state, 'a1')).toBe(0);
    expect(unplayedMs(call.state)).toBe(400);

    call.play(1);
    expect(heardMs(call.state, 'a1')).toBe(100);
    expect(unplayedMs(call.state)).toBe(300);
    call.play(3);
    expect(heardMs(call.state, 'a1')).toBe(400);
    expect(unplayedMs(call.state)).toBe(0);
    expect(call.state.marks).toEqual([]);
  });

  it('asks for the idle check after each mark that counts, last of all', () => {
    const call = new Call();
    call.say('a1', 'Where is the vehicle?', { finish: false });
    expect(call.play(1)).toEqual([{ type: 'idle.check' }]);
  });

  it('is not moved by a mark it never sent, or one echoed twice', () => {
    const call = new Call();
    call.say('a1', 'Where is the vehicle?', { finish: false });
    call.play(1);
    const before = call.state;
    expect(call.send({ type: 'mark.echoed', name: 'p1' })).toEqual([]);
    expect(call.send({ type: 'mark.echoed', name: 'nothing-of-ours' })).toEqual([]);
    expect(call.send({ type: 'mark.echoed', name: '' })).toEqual([]);
    // Nothing changed, so the very same state comes back.
    expect(call.state).toBe(before);
  });

  it('never goes backwards when marks are echoed out of order', () => {
    const call = new Call();
    call.say('a1', 'Where is the vehicle?', { finish: false });
    call.send({ type: 'mark.echoed', name: 'p2' });
    call.send({ type: 'mark.echoed', name: 'p1' });
    expect(call.item('a1').bytesPlayed).toBe(1600);
  });

  it('settles a reply once the model has finished it and all of it has played: what was said, how much was heard', () => {
    // Gateway: 'records each reply: what was said, how much was heard, and what it answered'.
    const call = new Call();
    const id = call.say('a1', 'Where exactly on I-95 are you?');
    expect(of(call.log, 'reply.settled')).toEqual([]);

    expect(call.play(1)).toEqual([{ type: 'idle.check' }]);
    expect(call.play()).toEqual([
      { type: 'audio.forget', key: 'a1' },
      {
        type: 'reply.settled',
        key: 'a1',
        responseId: id,
        text: 'Where exactly on I-95 are you?',
        stopped: null,
        bytesPlayed: 1600,
        bytesReceived: 1600,
        heardMs: 200,
        audioMs: 200,
        synthetic: false,
      },
      { type: 'idle.check' },
    ]);
  });

  it('does not settle a reply that has played out while the model is still on it; the end of the response settles it', () => {
    const call = new Call();
    const id = call.say('a1', 'Where exactly', { finish: false });
    call.play();
    expect(of(call.log, 'reply.settled')).toEqual([]);
    expect(replyBeingSaid(call.state)).toBe(true);

    expect(types(call.done(id))).toEqual(['audio.forget', 'reply.settled']);
    // And once only.
    expect(call.done(id)).toEqual([]);
  });

  it('settles a message that had words and no audio when its response is done', () => {
    const call = new Call();
    const id = call.begin();
    call.words('a1', 'Okay.');
    expect(of(call.done(id), 'reply.settled')).toEqual([expect.objectContaining({ key: 'a1', text: 'Okay.', stopped: null, bytesReceived: 0, audioMs: 0 })]);
  });
});

describe('isPlaying', () => {
  it('is true from the first audio sent until the caller has heard the last of it', () => {
    const call = new Call();
    expect(call.playing).toBe(false);
    call.begin();
    call.words('a1', 'Where');
    // Words alone are nothing to hear.
    expect(call.playing).toBe(false);
    call.audio('a1');
    expect(call.playing).toBe(true);
    call.play(1);
    expect(call.playing).toBe(true);
    call.play();
    expect(call.playing).toBe(false);
    // Whether the model has finished makes no difference to it.
    call.done('resp-1');
    expect(call.playing).toBe(false);
  });

  it('is true while audio is held back, and false once everything is stopped', () => {
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    call.play();
    expect(call.playing).toBe(false);
    call.pause();
    expect(call.playing).toBe(false);
    call.audio('a1'); // held back: received, not sent
    expect(call.playing).toBe(true);
    call.stop('interrupted');
    expect(call.playing).toBe(false);
  });

  it('counts a filler and a reply each, and is false only when both are heard', () => {
    const call = new Call();
    call.filler();
    call.say('a1', 'Where is the vehicle?');
    expect(call.state.unheard).toBe(2);
    call.play(2);
    expect(call.state.unheard).toBe(1);
    expect(call.playing).toBe(true);
    call.play();
    expect(call.playing).toBe(false);
    expect(call.state.unheard).toBe(0);
  });

  it('is true for audio the line could not carry, until the call ends', () => {
    const call = new Call();
    call.begin();
    call.open = false;
    call.audio('a1');
    expect(call.playing).toBe(true);
    call.send({ type: 'teardown' });
    expect(call.playing).toBe(false);
  });
});

describe('a recording played by the gateway', () => {
  it('plays the greeting whole the instant it is asked to, as an item of its own', () => {
    // Gateway: 'plays the recording the instant the stream starts ...': 3,200 bytes, 20 frames.
    const call = new Call();
    const effects = call.send({ type: 'recording.played', kind: 'greeting', text: 'Thanks for calling Liberty Towing. How can I help?', bytes: 3_200 });
    expect(effects.slice(0, 2)).toEqual([
      { type: 'reply.expected', key: 'greeting', synthetic: true },
      { type: 'audio.keep', key: 'greeting', from: 0, to: 3_200 },
    ]);
    expect(of(effects, 'audio.send')).toHaveLength(3_200 / 160);
    expect(of(effects, 'mark.send').map((mark) => mark.bytes)).toEqual([800, 1600, 2400, 3200]);
    // A recording is no reply of the model's: no first audio to time, no wait to end.
    expect(of(effects, 'timing.firstAudio')).toEqual([]);
    expect(call.item('greeting')).toMatchObject({ responseId: 'greeting', synthetic: true, generated: true });

    // Its playing is still on record.
    expect(of(call.play(), 'reply.settled')).toEqual([
      expect.objectContaining({ key: 'greeting', responseId: 'greeting', synthetic: true, stopped: null, heardMs: 400, audioMs: 400 }),
    ]);
  });

  it('plays a filler beside a reply: each its own item, heard in the order sent', () => {
    // Gateway: 'is covered by a filler line in the receptionist's voice ...'.
    const call = new Call();
    const filler = call.filler();
    expect(of(filler, 'reply.expected')).toEqual([{ type: 'reply.expected', key: 'filler-1', synthetic: true }]);
    expect(of(filler, 'audio.send')).toHaveLength(10);
    expect(call.item('filler-1')).toMatchObject({ responseId: 'filler', text: 'One moment.', synthetic: true });

    call.say('a1', 'Where is the vehicle?');
    call.play();
    expect(of(call.log, 'reply.settled').map((settled) => [settled.key, settled.synthetic, settled.stopped])).toEqual([
      ['filler-1', true, null],
      ['a1', false, null],
    ]);

    call.filler('Mm-hm.');
    expect(itemOf(call.state, 'filler-2')?.text).toBe('Mm-hm.');
    expect(fillersPlayed(call.state)).toBe(2);
  });

  it('is sent even while playback is held back: the gateway plays none during a hold', () => {
    const call = new Call();
    call.pause();
    expect(of(call.filler(), 'audio.send')).toHaveLength(10);
  });

  it('records the ack for a silent save as an ack', () => {
    // Gateway: 'is covered as soon as the model begins the save ...': `ack: true` in the trail.
    const call = new Call();
    call.filler('Got it.', 1600, true);
    call.filler('One moment.');
    call.play();
    expect(of(call.log, 'reply.settled')).toEqual([
      expect.objectContaining({ key: 'filler-1', saveAck: true }),
      expect.not.objectContaining({ saveAck: expect.anything() }),
    ]);
  });

  it("is not truncated in the model's memory when the caller speaks over it", () => {
    // Gateway: 'does not play a filler over the model's reply, and does not truncate a filler in the model's memory'.
    const call = new Call();
    call.filler();
    call.play(1);
    const effects = call.stop('interrupted');
    expect(of(effects, 'model.truncate')).toEqual([]);
    expect(types(effects)).toEqual(['audio.clear', 'audio.forget', 'reply.settled']);
    expect(of(effects, 'reply.settled')).toEqual([expect.objectContaining({ key: 'filler-1', stopped: 'interrupted', heardMs: 100 })]);
  });
});

describe('barge-in', () => {
  it("stops the reply, clears Twilio, and truncates the model's memory to what was heard", () => {
    // Gateway test of the same name.
    const call = new Call();
    const id = call.say('a1', 'Can you tell me the nearest exit', { chunks: 2, finish: false });
    call.play(2); // the caller heard the first 0.2 s of 0.4 s

    // Playback stops once the sound has gone on; the reply is not given up yet.
    expect(call.pause()).toEqual([{ type: 'audio.clear' }, { type: 'rewind.due' }]);
    expect(of(call.log, 'model.truncate')).toEqual([]);

    // The caller has taken the floor.
    expect(call.stop('interrupted')).toEqual([
      { type: 'model.truncate', key: 'a1', audioEndMs: 200 },
      { type: 'audio.clear' },
      { type: 'audio.forget', key: 'a1' },
      {
        type: 'reply.settled',
        key: 'a1',
        responseId: id,
        text: 'Can you tell me the nearest exit',
        stopped: 'interrupted',
        bytesPlayed: 1600,
        bytesReceived: 3200,
        heardMs: 200,
        audioMs: 400,
        synthetic: false,
      },
    ]);
    expect(heardPortion('Can you tell me the nearest exit', 1600, 3200)).toBe('Can you tell');

    // Audio still arriving for the stopped reply goes nowhere, and is not kept.
    const late = call.audio('a1');
    expect(late).toEqual([]);
    expect(call.playing).toBe(false);
    expect(isPaused(call.state)).toBe(false);
  });

  it('pauses for a word or two of acknowledgement and carries on from where the caller stopped hearing', () => {
    // Gateway test of the same name: 0.8 s of audio, 0.2 s heard, the unheard 0.6 s (30 frames) sent again.
    const call = new Call();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95, and the best number is the one you are calling from.', { chunks: 4 });
    call.play(2);

    // The clear, and then, in a step of its own, the winding back.
    expect(call.pause()).toEqual([{ type: 'audio.clear' }, { type: 'rewind.due' }]);
    // The marks of what Twilio threw away are forgotten, and "sent" is wound back to "heard".
    expect(call.state.marks).toEqual([]);
    expect(call.item('a1')).toMatchObject({ bytesReceived: 6400, bytesSent: 1600, bytesPlayed: 1600 });
    expect(unplayedMs(call.state)).toBe(0);
    expect(call.playing).toBe(true);
    expect(isPaused(call.state)).toBe(true);

    // Twilio echoes the marks of the audio it discarded: they are not heard.
    const paused = call.state;
    expect(call.play()).toEqual([]);
    expect(call.state).toBe(paused);

    const resumed = call.resume();
    expect(of(resumed, 'audio.send')).toEqual(frames('a1', 1600, 6400));
    expect(of(resumed, 'audio.send')).toHaveLength(30);
    expect(of(resumed, 'mark.send').map((mark) => [mark.name, mark.bytes])).toEqual([
      ['p9', 2400],
      ['p10', 3200],
      ['p11', 4000],
      ['p12', 4800],
      ['p13', 5600],
      ['p14', 6400],
    ]);
    expect(resumed.at(-1)).toEqual({ type: 'resume.done', resumedMs: 600 });
    expect(of(resumed, 'audio.clear')).toEqual([]);
    expect(of(resumed, 'model.truncate')).toEqual([]);
    expect(isPaused(call.state)).toBe(false);

    // Heard out, it is a line like any other.
    expect(of(call.play(), 'reply.settled')).toEqual([expect.objectContaining({ key: 'a1', stopped: null, heardMs: 800 })]);
    expect(of(call.log, 'model.truncate')).toEqual([]);
  });

  it('counts a mark reported from inside the clear as heard, and winds back to it', () => {
    // A player that answers a `clear` at once hands back the marks of the audio it dropped from
    // inside the call. The gateway had not forgotten them yet, so they counted; Twilio's own come
    // later, and do not. (Gateway replay test: 'reports dropped marks from inside the clear, as a fake player does'.)
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 4, finish: false });
    call.play(2);

    call.insideClear = () => call.play(3);
    expect(types(call.pause())).toEqual(['audio.clear', 'idle.check', 'idle.check', 'idle.check', 'rewind.due']);
    expect(call.item('a1')).toMatchObject({ bytesReceived: 6400, bytesSent: 4000, bytesPlayed: 4000 });
    expect(call.state.marks).toEqual([]);

    // What is reported once the pause has been dealt with is not heard.
    expect(call.play()).toEqual([]);
    expect(of(call.resume(), 'audio.send')).toEqual(frames('a1', 4000, 6400));
  });

  it('holds audio back from the moment of the pause, and winds back only when asked to', () => {
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    call.play(1);

    const paused = step(call.state, { type: 'pause', at: call.now });
    expect(paused.effects).toEqual([{ type: 'audio.clear' }, { type: 'rewind.due' }]);
    expect(isPaused(paused.state)).toBe(true);
    // Not wound back yet: the marks are still out, and what was sent still counts as sent.
    expect(paused.state.marks).toBe(call.state.marks);
    expect(paused.state.items).toBe(call.state.items);

    const wound = step(paused.state, { type: 'rewind', at: call.now });
    expect(wound.effects).toEqual([]);
    expect(wound.state.marks).toEqual([]);
    expect(itemOf(wound.state, 'a1')).toMatchObject({ bytesSent: 800, bytesPlayed: 800 });
  });

  it('says how much it sent again, for the trail', () => {
    // Gateway: 'records a sound the reply played through as one ...': 6 chunks, 2 marks heard, `resumedMs: 1_000`.
    const call = new Call();
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 6 });
    call.play(2);
    call.pause();
    expect(of(call.resume(), 'resume.done')).toEqual([{ type: 'resume.done', resumedMs: 1_000 }]);
  });

  it('talks straight through a short sound: nothing was stopped, so nothing is sent a second time', () => {
    // Gateway test of the same name: the hold only watched, audio kept flowing, and the resume sends nothing.
    const call = new Call();
    const id = call.say('a1', 'Please stay well away from the traffic.', { chunks: 4, finish: false });
    call.play(2);
    // The rest of the reply still reaches the caller while the sound is watched.
    expect(of(call.audio('a1'), 'audio.send')).toHaveLength(10);
    expect(call.resume()).toEqual([{ type: 'resume.done', resumedMs: 0 }]);
    call.done(id);
    expect(of(call.log, 'audio.clear')).toEqual([]);
  });

  it('keeps a reply the caller has not heard yet, and plays it in full once they stop', () => {
    // Gateway: 'keeps a reply the caller has not heard yet, however long they talk over its silence'.
    const call = new Call();
    call.turnEndedAt = call.now;
    const id = call.begin(); // generating; nothing sent yet
    call.pause(); // held back from the caller's first sound
    call.now += 100;
    call.words('a1', 'Where exactly on I-95 are you?');
    const held = call.audio('a1');
    expect(types(held)).toEqual(['timing.firstAudio', 'audio.keep']);
    expect(call.item('a1')).toMatchObject({ bytesReceived: 1600, bytesSent: 0 });
    expect(call.playing).toBe(true);
    // Not sent, so it has not ended the caller's wait either.
    expect(call.turnEndedAt).not.toBeNull();

    call.now += 900;
    const resumed = call.resume();
    expect(of(resumed, 'audio.send')).toEqual(frames('a1', 0, 1600));
    expect(resumed.at(-1)).toEqual({ type: 'resume.done', resumedMs: 200 });
    // Now it reaches the caller: this is where their wait ends.
    expect(of(resumed, 'timing.replyReached')).toEqual([expect.objectContaining({ key: 'a1', afterTurnMs: 1_000 })]);
    expect(of(call.log, 'model.truncate')).toEqual([]);

    call.done(id);
    expect(of(call.play(), 'reply.settled')).toEqual([expect.objectContaining({ key: 'a1', stopped: null })]);
  });

  it('lets a burst of noise pass, and gives up the reply if the caller then keeps talking', () => {
    // Gateway test of the same name: nothing heard, so the model is told none of it was; two clears in all.
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 3, finish: false });
    expect(call.resume()).toEqual([{ type: 'resume.done', resumedMs: 0 }]); // nothing voiced: the reply never stopped
    call.pause(); // they went on for 300 ms
    const stopped = call.stop('interrupted');
    expect(of(stopped, 'model.truncate')).toEqual([{ type: 'model.truncate', key: 'a1', audioEndMs: 0 }]);
    expect(of(call.log, 'audio.clear')).toHaveLength(2);
  });

  it('pauses again for a caller who carries on after the reply resumed, and resumes from what they have heard by then', () => {
    // Gateway test of the same name.
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 8, finish: false });
    call.play(2);
    call.pause();
    expect(of(call.resume(), 'audio.send')).toEqual(frames('a1', 1600, 12_800));

    // They hear another 0.3 s of the resumed audio, then carry on.
    call.send({ type: 'mark.echoed', name: 'p17' });
    call.send({ type: 'mark.echoed', name: 'p18' });
    call.send({ type: 'mark.echoed', name: 'p19' });
    call.pause();
    expect(call.item('a1')).toMatchObject({ bytesSent: 4000, bytesPlayed: 4000 });
    const again = call.resume();
    expect(of(again, 'audio.send')).toEqual(frames('a1', 4000, 12_800));
    expect(of(again, 'resume.done')).toEqual([{ type: 'resume.done', resumedMs: 1_100 }]);
    expect(of(call.log, 'audio.clear')).toHaveLength(2);
  });

  it('holds back a filler and a reply alike, and sends what was unheard of each in the order they were opened', () => {
    const call = new Call();
    call.filler();
    call.say('a1', 'Where is the vehicle?');
    call.play(1); // 0.1 s of the filler
    call.pause();
    const resumed = call.resume();
    expect(of(resumed, 'audio.send')).toEqual([...frames('filler-1', 800, 1600), ...frames('a1', 0, 1600)]);
    expect(of(resumed, 'resume.done')).toEqual([{ type: 'resume.done', resumedMs: 300 }]);
  });

  it('leaves what is already stopped or settled alone when pausing and resuming', () => {
    const call = new Call();
    const id = call.say('a1', 'A tow is about $80', { chunks: 2, finish: false });
    call.stop('guardrail', 'a1');
    const settledAt = call.item('a1');
    call.pause();
    expect(call.item('a1')).toBe(settledAt);
    expect(of(call.resume(), 'audio.send')).toEqual([]);
    call.done(id);
  });

  it('sends audio for a new reply once an interruption has ended the hold', () => {
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { finish: false });
    call.pause();
    call.stop('interrupted');
    call.done('resp-1');
    call.say('a2', 'Sorry, go ahead.');
    expect(of(call.log, 'audio.send').filter((frame) => frame.key === 'a2')).toHaveLength(10);
  });

  it('ignores marks for a stopped reply, without asking for the idle check', () => {
    // The gateway: handleMark returns before checkIdle for a stopped item.
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    call.play(1);
    call.stop('interrupted');
    expect(call.play()).toEqual([]);
    expect(call.item('a1').bytesPlayed).toBe(800);
    expect(call.state.marks).toEqual([]);
  });
});

describe('a reply stopped by a live check', () => {
  it('is stopped alone: cleared from Twilio, truncated to nothing heard, and settled', () => {
    // Gateway: 'stop a reply that promises an arrival time ...': `truncate('a1', 0)`, one clear.
    const call = new Call();
    const id = call.begin();
    call.words('a1', 'No problem, a truck will be there in 20 minutes');
    call.audio('a1');
    expect(call.stop('guardrail', 'a1')).toEqual([
      { type: 'model.truncate', key: 'a1', audioEndMs: 0 },
      { type: 'audio.clear' },
      { type: 'audio.forget', key: 'a1' },
      expect.objectContaining({ type: 'reply.settled', key: 'a1', responseId: id, stopped: 'guardrail', heardMs: 0, audioMs: 200 }),
    ]);
    // A stop of one item does not end a hold.
    expect(stillSpeaking(call.state, id)).toEqual([]);
  });

  it('tells how much of a stopped question the caller heard', () => {
    // Gateway: 'tells the model what the caller heard of a stopped question ...': 4 chunks, 4 marks, `heardMs: 400`.
    const QUESTION = 'Got it, Mike. Can you confirm if this is the best number to reach you?';
    const call = new Call();
    call.begin();
    for (let i = 0; i < 4; i += 1) call.audio('a1');
    call.play(4);
    call.words('a1', QUESTION);
    const settled = of(call.stop('redirected', 'a1'), 'reply.settled')[0]!;
    expect(settled).toMatchObject({ stopped: 'redirected', heardMs: 400 });
    expect(heardPortion(settled.text, settled.bytesPlayed, settled.bytesReceived)).toBe('Got it, Mike. Can you confirm if');
  });

  it('takes no more words for it, and asks for no check of them', () => {
    const call = new Call();
    call.begin();
    call.words('a1', 'A tow is about $80');
    call.stop('guardrail', 'a1');
    expect(call.words('a1', 'A tow is about $80, give or take')).toEqual([]);
    expect(call.item('a1').text).toBe('A tow is about $80');
  });

  it('leaves the other items of the reply for the gateway to stop one by one', () => {
    // The gateway: stopStrayQuestion stops each item of the reply that is still being said.
    const call = new Call();
    const id = call.begin();
    call.words('a1', 'Exit 42, got it.');
    call.audio('a1');
    call.words('a2', 'Does it roll?');
    call.audio('a2');
    call.audio('a3'); // audio with no words yet
    expect(stillSpeaking(call.state, id)).toEqual(['a1', 'a2']);
    call.stop('redirected', 'a1');
    expect(stillSpeaking(call.state, id)).toEqual(['a2']);
    expect(call.item('a2').stopped).toBeNull();
  });
});

describe('a reply dropped unheard', () => {
  it('is settled as never said, and its audio and words still arriving go nowhere', () => {
    // Gateway: 'cancels a reply under way that the caller has heard none of, and keeps it out of the transcript'.
    const call = new Call();
    const id = call.begin();
    call.words('a1', 'Could you describe'); // its first words are known, none of its audio has arrived
    expect(canDropUnheard(call.state, id)).toBe(true);

    expect(call.send({ type: 'response.dropped', responseId: id })).toEqual([
      { type: 'audio.forget', key: 'a1' },
      expect.objectContaining({ type: 'reply.settled', key: 'a1', stopped: 'stale', text: 'Could you describe', bytesReceived: 0, heardMs: 0 }),
    ]);
    // Nothing of the model's is truncated: it never played.
    expect(of(call.log, 'model.truncate')).toEqual([]);
    expect(of(call.log, 'audio.clear')).toEqual([]);

    // Its audio still arriving, before the cancel lands, goes nowhere.
    expect(call.audio('a1')).toEqual([]);
    expect(call.words('a1', 'Could you describe the location?')).toEqual([]);
    expect(call.done(id)).toEqual([]);
    expect(of(call.log, 'audio.send')).toEqual([]);
    expect(itemOf(call.state, 'a1')).toMatchObject({ text: 'Could you describe', bytesReceived: 0, stopped: 'stale' });
  });

  it('can be dropped while a pause holds all of it back, and what was held is never sent', () => {
    // The gateway's own comment: "audio held back during a pause was sent when the pause ended".
    const call = new Call();
    const id = call.begin();
    call.pause();
    call.words('a1', 'Could you describe');
    call.audio('a1');
    expect(canDropUnheard(call.state, id)).toBe(true);
    call.send({ type: 'response.dropped', responseId: id });
    expect(of(call.resume(), 'audio.send')).toEqual([]);
    expect(call.playing).toBe(false);
  });

  it('cannot be dropped once the caller has begun to hear it, or once it has been stopped', () => {
    // Gateway: 'leaves a reply the caller has begun to hear'.
    const call = new Call();
    const heard = call.say('a1', 'Where exactly on I-95 are you?', { finish: false });
    expect(canDropUnheard(call.state, heard)).toBe(false);
    call.done(heard);

    // Stopped already (redirected, or by a guardrail): its cancel has been sent.
    const stopped = call.begin();
    call.words('a2', 'A tow is about $80');
    call.stop('guardrail', 'a2');
    expect(canDropUnheard(call.state, stopped)).toBe(false);

    // A reply that has started and made nothing yet can be.
    expect(canDropUnheard(call.state, call.begin())).toBe(true);
  });

  it('is dropped as it starts when it was asked for before the plan changed: nothing of it is sent or counted', () => {
    // Gateway: 'is dropped unheard if it only arrives once the call is ending ...' and
    // 'asks again with words the reply was planned without, and drops the first reply when it starts'.
    const call = new Call();
    const id = call.begin();
    expect(call.send({ type: 'response.dropped', responseId: id })).toEqual([]);

    expect(call.words('late', 'Is this the best number to reach you?')).toEqual([{ type: 'reply.expected', key: 'late', synthetic: false }]);
    expect(call.audio('late')).toEqual([]);
    expect(call.item('late')).toMatchObject({ stopped: 'stale', settled: false, text: '', bytesReceived: 0 });
    expect(call.playing).toBe(false);

    // Its line is given up when the response is done: no words, no audio.
    expect(of(call.done(id), 'reply.settled')).toEqual([expect.objectContaining({ key: 'late', stopped: 'stale', text: '', bytesReceived: 0 })]);

    // The reply that replaces it plays.
    call.say('bye', 'The towing team will contact you. Goodbye.');
    expect(of(call.log, 'audio.send').every((frame) => frame.key === 'bye')).toBe(true);
    expect(of(call.log, 'audio.send')).toHaveLength(10);
  });
});

describe('the end of the call', () => {
  it('keeps a line still playing when the call ends, marked as cut off by the end of the call', () => {
    // Gateway test of the same name.
    const call = new Call();
    const id = call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2 });
    call.play(1);
    expect(call.send({ type: 'teardown' })).toEqual([
      { type: 'audio.forget', key: 'a1' },
      expect.objectContaining({ type: 'reply.settled', key: 'a1', responseId: id, stopped: 'hangup', heardMs: 100, audioMs: 400 }),
    ]);
    expect(call.playing).toBe(false);
  });

  it('settles everything still in play, in the order it was opened, and nothing twice', () => {
    const call = new Call();
    call.say('a0', 'Thanks for calling.');
    call.play();
    call.filler();
    call.say('a1', 'Where exactly', { finish: false });
    const effects = call.send({ type: 'teardown' });
    expect(of(effects, 'reply.settled').map((settled) => [settled.key, settled.stopped])).toEqual([
      ['filler-1', 'hangup'],
      ['a1', 'hangup'],
    ]);
    // Twilio is gone and so is the model: nothing to clear, nothing to truncate.
    expect(of(effects, 'audio.clear')).toEqual([]);
    expect(of(effects, 'model.truncate')).toEqual([]);
    expect(call.send({ type: 'teardown' })).toEqual([]);
  });
});

describe('what the rest of the call reads', () => {
  it('lastReplyText: the last line the caller could hear in full, a filler included, a stopped one not', () => {
    // The gateway's getter: the last item, in the order opened, with words and not stopped.
    const call = new Call();
    expect(lastReplyText(call.state)).toBe('');
    call.say('a1', 'So that is a Honda Civic at exit 12 on I-95.');
    expect(lastReplyText(call.state)).toBe('So that is a Honda Civic at exit 12 on I-95.');
    call.play();
    expect(lastReplyText(call.state)).toBe('So that is a Honda Civic at exit 12 on I-95.');

    call.say('a2', ' Is that all correct? ', { finish: false });
    // As it is, not trimmed.
    expect(lastReplyText(call.state)).toBe(' Is that all correct? ');
    call.stop('interrupted');
    expect(lastReplyText(call.state)).toBe('So that is a Honda Civic at exit 12 on I-95.');

    call.filler('One moment.');
    expect(lastReplyText(call.state)).toBe('One moment.');
    call.begin();
    call.words('a3', '   ');
    expect(lastReplyText(call.state)).toBe('One moment.');
  });

  it('heardOf: a reply by the words the caller heard, not every word the model produced', () => {
    // Gateway: 'judges a reply by the words the caller heard ...': half of it played, then the caller took the floor.
    const call = new Call();
    const id = call.say('a1', 'Okay, the towing team will call you about that.', { chunks: 4, finish: false });
    call.play(4);
    expect(heardOf(call.state, id)).toBe('Okay, the towing team will call you about that.');
    call.stop('interrupted');
    expect(heardOf(call.state, id)).toBe('Okay, the towing team');
    expect(wordsOf(call.state, id)).toBe('Okay, the towing team will call you about that.');
    expect(saidBy(call.state, id)).toBe('');
    expect(playedInFull(call.state, id)).toBe(false);
  });

  it('saidBy, heardOf, wordsOf and playedInFull over a reply of several messages', () => {
    const call = new Call();
    const id = call.begin();
    call.words('a1', ' Exit 42, got it. ');
    call.audio('a1');
    call.words('a2', 'Does it roll or is it stuck?');
    call.audio('a2');
    call.audio('a2');
    call.audio('a3'); // a message with audio and no words is no part of what was said
    expect(saidBy(call.state, id)).toBe('Exit 42, got it. Does it roll or is it stuck?');
    expect(playedInFull(call.state, id)).toBe(false);

    call.done(id);
    call.play(4); // all of the first, half of the second
    expect(playedInFull(call.state, id)).toBe(false);
    call.stop('redirected', 'a2');
    expect(saidBy(call.state, id)).toBe('Exit 42, got it.');
    expect(heardOf(call.state, id)).toBe('Exit 42, got it. Does it roll');
    expect(wordsOf(call.state, id)).toBe('Exit 42, got it. Does it roll or is it stuck?');
    expect(playedInFull(call.state, id)).toBe(false);
  });

  it('playedInFull: only once every worded message of the reply has settled unstopped', () => {
    // The gateway: runTools asks whether a stray question was heard to the end.
    const call = new Call();
    const id = call.say('a1', 'Does it roll?');
    expect(playedInFull(call.state, id)).toBe(false);
    call.play();
    expect(playedInFull(call.state, id)).toBe(true);
    // A reply that said nothing was not played in full.
    const silent = call.begin();
    call.done(silent);
    expect(playedInFull(call.state, silent)).toBe(false);
    expect(playedInFull(call.state, 'never-was')).toBe(false);
  });

  it('hasAudio: whether the model spoke in a reply before its tool call', () => {
    // Gateway: 'is not covered as it begins when the model spoke first in the same reply'.
    const call = new Call();
    const silent = call.begin();
    expect(hasAudio(call.state, silent)).toBe(false);
    call.words('a1', 'Exit 42');
    expect(hasAudio(call.state, silent)).toBe(false);
    call.done(silent);
    const spoke = call.say('a2', 'Exit 42, got it.', { finish: false });
    expect(hasAudio(call.state, spoke)).toBe(true);
  });

  it('replyBeingSaid: while a message of the model\'s is neither settled nor stopped; a filler is not one', () => {
    // Gateway: 'an ask the caller never heard ... is left alone while the reply is still being said'.
    const call = new Call();
    call.filler();
    expect(replyBeingSaid(call.state)).toBe(false);
    call.say('a1', 'Where on I-95 are you, the nearest exit or a mile marker?', { chunks: 4 });
    call.play(3);
    expect(replyBeingSaid(call.state)).toBe(true);
    call.play();
    expect(replyBeingSaid(call.state)).toBe(false);
  });

  it('spokenLines: every line of the call, for telling the caller\'s words from the receptionist\'s own heard back', () => {
    // Gateway: 'ignores the receptionist's own words heard back as caller speech'.
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?');
    call.play();
    call.filler('One moment.');
    call.say('a2', 'A tow is about $80', { finish: false });
    call.stop('guardrail', 'a2');
    call.begin();
    call.audio('a3'); // no words
    expect(spokenLines(call.state).sort()).toEqual(['A tow is about $80', 'One moment.', 'Where exactly on I-95 are you?']);
  });

  it('heardMs and itemOf: by id, for an item in play or one that has left', () => {
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2 });
    call.play(3);
    expect(heardMs(call.state, 'a1')).toBe(300);
    call.stop('interrupted');
    expect(call.state.items).toEqual([]);
    expect(heardMs(call.state, 'a1')).toBe(300);
    expect(itemOf(call.state, 'a1')).toMatchObject({ stopped: 'interrupted', bytesPlayed: 2400, bytesReceived: 3200 });
    expect(heardMs(call.state, 'never-was')).toBe(0);
    expect(itemOf(call.state, 'never-was')).toBeUndefined();
  });
});

describe('heardPortion', () => {
  it('keeps the share of words matching the share of audio played', () => {
    // Gateway test of the same name.
    expect(heardPortion('one two three four', 800, 1600)).toBe('one two');
    expect(heardPortion('one two three four', 0, 1600)).toBe('');
    expect(heardPortion('one two', 5000, 1600)).toBe('one two');
    expect(heardPortion('one two', 800, 0)).toBe('');
  });

  it('goes with the same arithmetic as the gateway: 8 bytes a millisecond, 160 a frame, a mark every 100 ms', () => {
    expect([BYTES_PER_MS, FRAME_BYTES, MARK_EVERY_BYTES]).toEqual([8, 160, 800]);
    expect(bytesToMs(1600)).toBe(200);
    expect(bytesToMs(1604)).toBe(201); // rounded, as `heardMs` and `audioMs` are
  });
});

describe('what leaves the ledger', () => {
  /** Every answer the rest of the call can ask for, about everything in the call. */
  const answers = (call: Call, responses: string[], keys: string[]) => ({
    playing: isPlaying(call.state),
    unplayedMs: unplayedMs(call.state),
    lastReplyText: lastReplyText(call.state),
    replyBeingSaid: replyBeingSaid(call.state),
    spokenLines: spokenLines(call.state).sort(),
    fillers: fillersPlayed(call.state),
    responses: responses.map((id) => ({
      playedInFull: playedInFull(call.state, id),
      saidBy: saidBy(call.state, id),
      heardOf: heardOf(call.state, id),
      wordsOf: wordsOf(call.state, id),
      hasAudio: hasAudio(call.state, id),
      canDropUnheard: canDropUnheard(call.state, id),
      stillSpeaking: stillSpeaking(call.state, id),
    })),
    items: keys.map((key) => [heardMs(call.state, key), itemOf(call.state, key)]),
  });

  it('a reply leaves once its response is done and all of it has been heard, and every answer stays the same', () => {
    const call = new Call();
    const id = call.say('a1', 'Where exactly on I-95 are you?');
    call.play(1);
    expect(call.state.items.map((item) => item.id)).toEqual(['a1']);

    // The last mark settles it. Read just before it leaves: settled, by hand.
    const settledInPlace = (state: PlaybackState): PlaybackState => ({
      ...state,
      items: state.items.map((item) => ({ ...item, bytesPlayed: 1600, settled: true })),
      marks: [],
      unheard: 0,
    });
    const kept = new Call();
    kept.state = settledInPlace(call.state);
    const before = answers(kept, [id], ['a1']);

    call.play();
    expect(call.state.items).toEqual([]);
    expect(call.state.past[id]?.map((item) => item.id)).toEqual(['a1']);
    expect(answers(call, [id], ['a1'])).toEqual(before);
  });

  it('the messages of one reply leave one by one, and the reply still reads in the order it was said', () => {
    const call = new Call();
    const id = call.begin();
    call.words('a1', 'Exit 42, got it.');
    call.audio('a1');
    call.words('a2', 'Does it roll?');
    call.audio('a2');
    call.done(id);
    // The second is heard out first, as far as the marks say.
    call.send({ type: 'mark.echoed', name: 'p4' });
    expect(of(call.log, 'reply.settled').map((settled) => settled.key)).toEqual(['a2']);
    expect(call.state.items.map((item) => item.id)).toEqual(['a1']);
    expect(saidBy(call.state, id)).toBe('Exit 42, got it. Does it roll?');
    expect(playedInFull(call.state, id)).toBe(false);
    call.play();
    expect(call.state.items).toEqual([]);
    expect(saidBy(call.state, id)).toBe('Exit 42, got it. Does it roll?');
    expect(heardOf(call.state, id)).toBe('Exit 42, got it. Does it roll?');
    expect(playedInFull(call.state, id)).toBe(true);
  });

  it('a stopped reply stays until its response is done, so audio still arriving for it is counted as the gateway counts it', () => {
    const call = new Call();
    const id = call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
    call.stop('interrupted');
    expect(call.state.items.map((item) => item.id)).toEqual(['a1']);
    call.audio('a1');
    expect(call.item('a1').bytesReceived).toBe(4800);
    call.done(id);
    expect(call.state.items).toEqual([]);
    expect(call.state.gone).toEqual({ a1: true });
  });

  it('a recording leaves as soon as it has settled', () => {
    const call = new Call();
    call.filler();
    call.play(1);
    expect(call.state.items).toHaveLength(1);
    call.play();
    expect(call.state.items).toEqual([]);
    expect(call.state.past.filler?.map((item) => item.id)).toEqual(['filler-1']);
    // Its id is never the model's: nothing is remembered to drop.
    call.filler();
    call.stop('interrupted');
    expect(call.state.gone).toEqual({});
  });

  it('a message opened under no response stays for the call: nothing says the model has finished with it', () => {
    const call = new Call();
    call.audio('orphan'); // no response under way
    call.words('orphan', 'Hello?');
    const id = call.say('a1', 'Where is the vehicle?');
    // Any response that finishes marks it generated, as the gateway does.
    expect(call.item('orphan')).toMatchObject({ responseId: null, generated: true });
    call.play();
    expect(of(call.log, 'reply.settled').map((settled) => settled.key)).toEqual(['orphan', 'a1']);
    expect(call.state.items.map((item) => item.id)).toEqual(['orphan']);
    expect(call.state.past[id]).toHaveLength(1);
  });

  it('audio and words that still arrive for a reply that left stopped are dropped, and change nothing', () => {
    const call = new Call();
    const id = call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2 });
    call.play(1);
    call.stop('interrupted');
    expect(call.state.items).toEqual([]);

    const before = call.state;
    call.response = id;
    expect(call.audio('a1')).toEqual([]);
    expect(call.words('a1', 'Where exactly on I-95 are you? Take your time.')).toEqual([]);
    expect(call.state).toBe(before);
    expect(of(call.stop('guardrail', 'a1'), 'reply.settled')).toEqual([]);
  });

  it('the marks of a reply that left stopped are forgotten with it; one of a reply that left heard still asks for the idle check', () => {
    const stopped = new Call();
    stopped.say('a1', 'Where exactly on I-95 are you?');
    stopped.stop('interrupted');
    expect(stopped.state.marks).toEqual([]);
    const before = stopped.state;
    expect(stopped.play()).toEqual([]);
    expect(stopped.state).toBe(before);

    // Echoed out of order: the last mark first settles the reply, and it leaves with a mark still out.
    const heard = new Call();
    heard.say('a1', 'Where exactly on I-95 are you?');
    heard.send({ type: 'mark.echoed', name: 'p2' });
    expect(heard.state.items).toEqual([]);
    expect(heard.state.marks.map((mark) => mark.name)).toEqual(['p1']);
    expect(heard.send({ type: 'mark.echoed', name: 'p1' })).toEqual([{ type: 'idle.check' }]);
    expect(heard.state.marks).toEqual([]);
  });

  it('keeps the last line that left for lastReplyText, and gives way to a later one still in play', () => {
    const call = new Call();
    call.say('a1', 'Is that all correct?');
    call.play();
    expect(call.state.items).toEqual([]);
    expect(lastReplyText(call.state)).toBe('Is that all correct?');
    call.say('a2', 'Thanks, Mike.', { finish: false });
    expect(lastReplyText(call.state)).toBe('Thanks, Mike.');
    call.stop('interrupted');
    expect(lastReplyText(call.state)).toBe('Is that all correct?');
  });
});

describe('purity', () => {
  it('starts every call from a ledger of its own', () => {
    expect(initialPlayback()).toEqual(initialPlayback());
    expect(initialPlayback()).not.toBe(initialPlayback());
    expect(isPlaying(initialPlayback())).toBe(false);
  });

  it('never writes to the state it is given, and shares what a step leaves alone', () => {
    const call = new Call();
    call.say('a1', 'Where is the vehicle?');
    call.play();
    call.say('a2', 'What kind of vehicle is it?', { finish: false });
    const before = call.state;
    const copy = structuredClone(before);
    call.send({ type: 'mark.echoed', name: 'p3' });
    // `send` froze `before` all the way down and took the step twice; it reads as it did.
    expect(before).toEqual(copy);
    expect(call.state).not.toBe(before);
    expect(call.state.past).toBe(before.past);
    expect(call.state.stale).toBe(before.stale);
    expect(call.state.gone).toBe(before.gone);
  });
});

describe('what the stop of one reply cuts off of the others', () => {
  // Was kept as the gateway had it: the stop cleared all of Twilio and forgot
  // no marks, so a filler ahead of the reply, thrown away with it, was
  // counted as heard to the end when Twilio echoed its marks.
  it('is not counted as heard when Twilio echoes its marks, and is sent again from where the caller heard it to', () => {
    const call = new Call();
    call.filler();
    call.play(1); // the caller has heard its first 100 ms
    call.begin();
    call.words('a1', 'A tow is about $80');
    call.audio('a1');
    const before = call.marksSent.length;

    const effects = call.stop('guardrail', 'a1');
    // The reply is stopped, Twilio is cleared, and the rest of the filler follows the clear.
    expect(effects.slice(0, 2)).toEqual([{ type: 'model.truncate', key: 'a1', audioEndMs: 0 }, { type: 'audio.clear' }]);
    expect(of(effects, 'reply.settled')).toEqual([expect.objectContaining({ key: 'a1', stopped: 'guardrail', heardMs: 0 })]);
    expect(of(effects, 'audio.send')).toEqual(frames('filler-1', 800, 1600));
    expect(of(effects, 'mark.send')).toEqual([{ type: 'mark.send', name: `p${before + 1}`, key: 'filler-1', bytes: 1600 }]);
    expect(call.item('filler-1')).toMatchObject({ stopped: null, settled: false, bytesPlayed: 800, bytesSent: 1600 });
    expect(call.playing).toBe(true);

    // Twilio echoes the marks of what it threw away: the filler's second, and the reply's. Neither counts.
    expect(call.play(before - 1)).toEqual([]);
    expect(call.item('filler-1').bytesPlayed).toBe(800);
    // The mark of what was sent again does: the filler has now been heard to its end.
    expect(of(call.play(), 'reply.settled')).toEqual([expect.objectContaining({ key: 'filler-1', stopped: null, heardMs: 200, audioMs: 200 })]);
    expect(call.playing).toBe(false);
  });

  it('is the rest of the reply before, as much as of a filler, and no turn is taken to have been waiting for it', () => {
    const call = new Call();
    call.say('a1', 'If you are in danger, call 911 right now.', { chunks: 3 });
    call.play(2);
    // The caller's turn ends, and the reply to it names a price before any of its audio has come.
    call.turnEndedAt = call.now;
    call.lastSoundAt = call.now - 300;
    call.begin();
    const effects = call.words('a2', 'That will be $95');
    expect(types(effects)).toEqual(['reply.expected', 'words.check']);

    const stopped = call.stop('guardrail', 'a2');
    expect(of(stopped, 'audio.send')).toEqual(frames('a1', 1600, 4800));
    // Old audio: the turn is still waiting for its reply.
    expect(of(stopped, 'timing.replyReached')).toEqual([]);
    expect(call.turnEndedAt).not.toBeNull();
    expect(call.item('a1').wait).toBeUndefined();

    call.play();
    expect(call.item('a1')).toMatchObject({ stopped: null, settled: true, bytesPlayed: 4800 });
  });

  it('waits for the end of the hold when playback is paused for the caller\'s speech', () => {
    const call = new Call();
    call.say('a1', 'Where exactly on I-95 are you?', { chunks: 2 });
    call.play(1);
    call.pause();
    call.begin();
    call.words('a2', 'A tow is about $80');

    // Nothing is sent while the caller is speaking: the pause has wound the question back already.
    expect(types(call.stop('guardrail', 'a2'))).toEqual(['model.truncate', 'audio.clear', 'audio.forget', 'reply.settled']);
    expect(of(call.resume(), 'audio.send')).toEqual(frames('a1', 800, 3200));
  });

  it('sends nothing again when nothing else was waiting to be played', () => {
    const call = new Call();
    call.say('a1', 'Where is the vehicle?');
    call.play();
    call.begin();
    call.words('a2', 'A tow is about $80');
    call.audio('a2');
    expect(types(call.stop('guardrail', 'a2'))).toEqual(['model.truncate', 'audio.clear', 'audio.forget', 'reply.settled']);
  });
});

describe('kept as the gateway has it', () => {
  it('a stop that finds nothing to stop still clears Twilio', () => {
    const call = new Call();
    call.say('a1', 'Where is the vehicle?');
    call.play();
    expect(call.stop('guardrail', 'a1')).toEqual([{ type: 'audio.clear' }]);
    expect(call.stop('interrupted')).toEqual([{ type: 'audio.clear' }]);
  });

  it('audio that arrives for a stopped reply is still counted, so the share heard, read later, is smaller', () => {
    const call = new Call();
    const id = call.say('a1', 'one two three four', { chunks: 2, finish: false });
    call.play(2);
    const settled = of(call.stop('interrupted'), 'reply.settled')[0]!;
    expect(heardPortion(settled.text, settled.bytesPlayed, settled.bytesReceived)).toBe('one two');
    call.audio('a1');
    call.audio('a1');
    expect(heardOf(call.state, id)).toBe('one');
  });

  it('a message of a dropped reply opened after the drop is never settled if the call ends before its response does', () => {
    const call = new Call();
    const id = call.begin();
    call.send({ type: 'response.dropped', responseId: id });
    call.audio('late');
    expect(call.send({ type: 'teardown' })).toEqual([]);
    expect(call.item('late')).toMatchObject({ stopped: 'stale', settled: false });
  });

  it('audio for a message that had settled played in full plays, cannot be stopped, and after a pause counts as playing for good', () => {
    const call = new Call();
    call.audio('orphan'); // under no response
    call.say('a1', 'Where is the vehicle?');
    call.play();
    expect(call.item('orphan')).toMatchObject({ settled: true, stopped: null });

    expect(of(call.audio('orphan'), 'audio.send')).toHaveLength(10);
    expect(call.playing).toBe(true);
    expect(of(call.stop('interrupted'), 'reply.settled')).toEqual([]);
    expect(call.item('orphan').stopped).toBeNull();
    call.pause();
    // Not wound back, its marks forgotten: nothing will ever count it as heard.
    expect(call.item('orphan')).toMatchObject({ bytesSent: 3200, bytesPlayed: 1600 });
    expect(of(call.resume(), 'audio.send')).toEqual([]);
    call.play();
    expect(call.playing).toBe(true);
  });

  it('audio that follows audio the line could not carry is sent, and counted as if the first had been', () => {
    const call = new Call();
    call.begin();
    call.open = false;
    call.audio('a1');
    call.open = true;
    expect(of(call.audio('a1'), 'audio.send')).toEqual(frames('a1', 1600, 3200));
    expect(call.item('a1')).toMatchObject({ bytesReceived: 3200, bytesSent: 1600 });
    // A resume starts from the count, not from what went out.
    expect(of(call.resume(), 'audio.send')).toEqual(frames('a1', 1600, 3200));
  });

  it('a recording of no bytes is not settled before the call ends', () => {
    const call = new Call();
    expect(types(call.filler('One moment.', 0))).toEqual(['reply.expected']);
    expect(call.playing).toBe(false);
    expect(call.state.items.map((item) => item.id)).toEqual(['filler-1']);
    expect(of(call.send({ type: 'teardown' }), 'reply.settled')).toEqual([expect.objectContaining({ key: 'filler-1', stopped: 'hangup' })]);
  });
});

/* -------------------------------------------------------------------------- */
/*  Long made-up calls, against the gateway's own playback code               */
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
  saveAck?: boolean;
  wait?: { afterTurnMs: number; afterLastSoundMs?: number };
}

/**
 * The playback code of realtime-voice.gateway.ts, copied out method by method
 * with its sockets taken away: every item kept for the whole call in one map,
 * every answer found by walking it. What it would send and record is written
 * to `out` as lines of text. Kept apart from the machine on purpose: the two
 * share no code, so agreeing means something.
 */
class GatewayPlayback {
  readonly items = new Map<string, GatewayItem>();
  readonly marks = new Map<string, { itemId: string; bytes: number }>();
  markCounter = 0;
  fillerCounter = 0;
  readonly staleResponses = new Set<string>();
  /** `session.hold?.paused && !session.hold.resumed`. */
  held = false;
  turnEndedAt: number | null = null;
  lastSoundAt: number | null = null;
  /** `session.turnReplies`: the responses begun since the waiting turn ended. */
  turnReplies: string[] = [];
  out: string[] = [];

  get playing(): boolean {
    for (const item of this.items.values()) {
      if (!item.stopped && (item.bytesPlayed < item.bytesSent || item.bytesSent < item.bytesReceived)) return true;
    }
    return false;
  }

  get lastReplyText(): string {
    let text = '';
    for (const item of this.items.values()) if (!item.stopped && item.text.trim()) text = item.text;
    return text;
  }

  private item(itemId: string, currentResponseId: string | null): GatewayItem {
    let item = this.items.get(itemId);
    if (!item) {
      item = { id: itemId, responseId: currentResponseId, text: '', bytesReceived: 0, bytesSent: 0, bytesPlayed: 0, generated: false, stopped: null, settled: false, synthetic: false };
      this.items.set(itemId, item);
      this.out.push(`expected ${itemId} model`);
    }
    return item;
  }

  private dropIfStale(item: GatewayItem): boolean {
    if (!item.responseId || !this.staleResponses.has(item.responseId)) return false;
    item.stopped ??= 'stale';
    return true;
  }

  forwardAudio(itemId: string, bytes: number, currentResponseId: string | null, open: boolean, now: number): void {
    const item = this.item(itemId, currentResponseId);
    if (this.dropIfStale(item)) return;
    if (item.bytesReceived === 0 && item.responseId) this.out.push(`first ${itemId} ${item.responseId} ${now}`);
    const from = item.bytesReceived;
    item.bytesReceived += bytes;
    if (item.stopped || !open) return;
    if (this.held) return;
    this.sendAudio(item, from, bytes, now);
  }

  /**
   * `from`: where in the item the audio handed to sendAudio begins, which the gateway holds as a buffer.
   * `again`: audio a stop of another item threw out of Twilio, sent a second time: no turn was waiting for it.
   */
  private sendAudio(item: GatewayItem, from: number, length: number, now: number, again = false): void {
    if (length === 0) return;
    if (!item.synthetic && this.turnEndedAt !== null && !again && item.responseId !== null && this.turnReplies.includes(item.responseId)) {
      const afterTurnMs = now - this.turnEndedAt;
      item.wait = { afterTurnMs };
      if (this.lastSoundAt !== null) {
        item.wait.afterLastSoundMs = now - this.lastSoundAt + this.unplayedMs();
        this.lastSoundAt = null;
      }
      this.turnEndedAt = null;
      this.out.push(`reached ${item.id} ${JSON.stringify(item.wait)}`);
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

  unplayedMs(): number {
    let bytes = 0;
    for (const item of this.items.values()) {
      if (!item.stopped && !item.settled) bytes += Math.max(0, item.bytesSent - item.bytesPlayed);
    }
    return Math.round(bytes / 8);
  }

  private mark(item: GatewayItem): void {
    const name = `p${++this.markCounter}`;
    this.marks.set(name, { itemId: item.id, bytes: item.bytesSent });
    this.out.push(`mark ${name} ${item.id} ${item.bytesSent}`);
  }

  handleMark(name: string): void {
    const mark = name ? this.marks.get(name) : undefined;
    if (!name || !mark) return;
    this.marks.delete(name);
    const item = this.items.get(mark.itemId);
    if (!item || item.stopped) return;
    item.bytesPlayed = Math.max(item.bytesPlayed, mark.bytes);
    this.settleItem(item);
    this.out.push('idle');
  }

  responseDone(responseId: string): void {
    for (const item of this.items.values()) {
      if (item.responseId === responseId || item.responseId === null) {
        item.generated = true;
        this.settleItem(item);
      }
    }
  }

  monitorSpeech(itemId: string, text: string, currentResponseId: string | null): void {
    const item = this.item(itemId, currentResponseId);
    if (this.dropIfStale(item)) return;
    if (item.stopped) return;
    item.text = text;
    this.out.push(`check ${itemId} ${JSON.stringify(text)}`);
  }

  playFiller(text: string, bytes: number, saveAck: boolean, now: number): void {
    const item: GatewayItem = {
      id: `filler-${++this.fillerCounter}`,
      responseId: 'filler',
      text,
      bytesReceived: bytes,
      bytesSent: 0,
      bytesPlayed: 0,
      generated: true,
      stopped: null,
      settled: false,
      synthetic: true,
      ...(saveAck ? { saveAck: true } : {}),
    };
    this.items.set(item.id, item);
    this.out.push(`expected ${item.id} recording`);
    this.sendAudio(item, 0, bytes, now);
  }

  playGreeting(text: string, bytes: number, now: number): void {
    const item: GatewayItem = { id: 'greeting', responseId: 'greeting', text, bytesReceived: bytes, bytesSent: 0, bytesPlayed: 0, generated: true, stopped: null, settled: false, synthetic: true };
    this.items.set(item.id, item);
    this.out.push(`expected ${item.id} recording`);
    this.sendAudio(item, 0, bytes, now);
  }

  pausePlayback(): void {
    this.out.push('clear');
    this.marks.clear();
    for (const item of this.items.values()) {
      if (!item.stopped && !item.settled) item.bytesSent = item.bytesPlayed;
    }
    this.held = true;
  }

  /** The resume branch of endHold. */
  resume(now: number): void {
    this.held = false;
    let resumedMs = 0;
    for (const item of this.items.values()) {
      if (item.stopped || item.settled) continue;
      resumedMs += (item.bytesReceived - item.bytesSent) / 8;
      if (item.bytesSent < item.bytesReceived) this.sendAudio(item, item.bytesSent, item.bytesReceived - item.bytesSent, now);
    }
    this.out.push(`resumed ${Math.round(resumedMs)}`);
  }

  /**
   * Not as the gateway had it, on purpose. Its stop of one item cleared
   * Twilio and left the marks and the other items as they were, so what the
   * clear threw away of them was counted as heard when its marks came back.
   * This is that method with what was decided in its place: the marks are
   * forgotten, as in pausePlayback, and the other items are wound back and
   * sent again from where the caller heard them to, unless playback is held.
   */
  stopSpeaking(reason: StopReason, only?: string, now = 0): void {
    const stopped: GatewayItem[] = [];
    const candidates = only !== undefined ? [this.items.get(only)].filter((item): item is GatewayItem => Boolean(item)) : [...this.items.values()];
    for (const item of candidates) {
      if (item.stopped || item.settled) continue;
      item.stopped = reason;
      if (!item.synthetic) this.out.push(`truncate ${item.id} ${item.bytesPlayed / 8}`);
      stopped.push(item);
    }
    this.out.push('clear');
    for (const item of stopped) this.settleItem(item);
    // An interruption: endHold has already set `session.hold = null`.
    if (only === undefined) {
      this.held = false;
      return;
    }
    this.marks.clear();
    for (const item of this.items.values()) {
      if (item.stopped || item.settled || item.bytesSent === item.bytesPlayed) continue;
      item.bytesSent = item.bytesPlayed;
      if (!this.held) this.sendAudio(item, item.bytesSent, item.bytesReceived - item.bytesSent, now, true);
    }
  }

  private settleItem(item: GatewayItem): void {
    if (item.settled) return;
    const playedInFull = item.generated && item.bytesSent >= item.bytesReceived && item.bytesPlayed >= item.bytesSent;
    if (!item.stopped && !playedInFull) return;
    item.settled = true;
    this.out.push(
      `settled ${JSON.stringify([item.id, item.responseId, item.text, item.stopped, item.bytesPlayed, item.bytesReceived, item.synthetic, item.saveAck ?? false, item.wait ?? null])}`,
    );
  }

  /** The loop of dropUnheardReply, and the bare `staleResponses.add` of onResponseStarted, which finds no items. */
  dropResponse(responseId: string): void {
    this.staleResponses.add(responseId);
    for (const item of [...this.items.values()].filter((other) => other.responseId === responseId)) {
      item.stopped ??= 'stale';
      this.settleItem(item);
    }
  }

  teardown(): void {
    this.held = false;
    for (const item of this.items.values()) {
      if (!item.settled && !item.stopped) {
        item.stopped = 'hangup';
        this.settleItem(item);
      }
    }
  }

  private under(responseId: string): GatewayItem[] {
    return [...this.items.values()].filter((item) => item.responseId === responseId);
  }

  playedInFull(responseId: string): boolean {
    const items = this.under(responseId).filter((item) => item.text.trim());
    return items.length > 0 && items.every((item) => item.settled && !item.stopped);
  }

  /** runTools `spoken`, followBareAck, recordUnsavedFollowUp. */
  said(responseId: string): string {
    return this.under(responseId)
      .filter((item) => !item.stopped && item.text.trim())
      .map((item) => item.text.trim())
      .join(' ');
  }

  /** responseDone `first.said`, stopStrayQuestion `heard`. */
  heard(responseId: string): string {
    return this.under(responseId)
      .filter((item) => item.text.trim())
      .map((item) => (item.stopped ? heardPortion(item.text, item.bytesPlayed, item.bytesReceived) : item.text.trim()))
      .filter(Boolean)
      .join(' ');
  }

  /** stopStrayQuestion `question`. */
  question(responseId: string): string {
    return this.under(responseId)
      .filter((item) => item.text.trim())
      .map((item) => item.text.trim())
      .join(' ');
  }

  /** stopStrayQuestion's loop. */
  toStop(responseId: string): string[] {
    return this.under(responseId)
      .filter((item) => item.text.trim() && !item.stopped && !item.settled)
      .map((item) => item.id);
  }

  /** toolCallStarted. */
  spoke(responseId: string): boolean {
    return this.under(responseId).some((item) => item.bytesReceived > 0);
  }

  /** dropUnheardReply's two checks. */
  canDrop(responseId: string): boolean {
    const items = this.under(responseId);
    if (items.some((item) => item.bytesSent > 0)) return false;
    return !(items.length > 0 && items.every((item) => item.stopped));
  }

  /** takeBackUnputQuestion. */
  beingSaid(): boolean {
    for (const item of this.items.values()) {
      if (!item.synthetic && !item.settled && !item.stopped) return true;
    }
    return false;
  }
}

/** The machine's effects as the same lines of text. Keeping and forgetting audio is the shell's own business. */
function asLines(effects: PlaybackEffect[]): string[] {
  const lines: string[] = [];
  for (const effect of effects) {
    switch (effect.type) {
      case 'reply.expected':
        lines.push(`expected ${effect.key} ${effect.synthetic ? 'recording' : 'model'}`);
        break;
      case 'timing.firstAudio':
        lines.push(`first ${effect.key} ${effect.responseId} ${effect.at}`);
        break;
      case 'timing.replyReached':
        lines.push(
          `reached ${effect.key} ${JSON.stringify({ afterTurnMs: effect.afterTurnMs, ...(effect.afterLastSoundMs !== undefined ? { afterLastSoundMs: effect.afterLastSoundMs } : {}) })}`,
        );
        break;
      case 'audio.send':
        lines.push(`send ${effect.key} ${effect.from} ${effect.to}`);
        break;
      case 'mark.send':
        lines.push(`mark ${effect.name} ${effect.key} ${effect.bytes}`);
        break;
      case 'audio.clear':
        lines.push('clear');
        break;
      case 'model.truncate':
        lines.push(`truncate ${effect.key} ${effect.audioEndMs}`);
        break;
      case 'reply.settled':
        expect(effect.heardMs).toBe(Math.round(effect.bytesPlayed / 8));
        expect(effect.audioMs).toBe(Math.round(effect.bytesReceived / 8));
        lines.push(
          `settled ${JSON.stringify([effect.key, effect.responseId, effect.text, effect.stopped, effect.bytesPlayed, effect.bytesReceived, effect.synthetic, effect.saveAck ?? false, effect.wait ?? null])}`,
        );
        break;
      case 'words.check':
        lines.push(`check ${effect.key} ${JSON.stringify(effect.text)}`);
        break;
      case 'idle.check':
        lines.push('idle');
        break;
      case 'resume.done':
        lines.push(`resumed ${effect.resumedMs}`);
        break;
      case 'audio.keep':
      case 'audio.forget':
      // The second step of a pause is the shell's to ask for: the gateway's code did both in one.
      case 'rewind.due':
        break;
    }
  }
  return lines;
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

const WORDS = ['Okay.', 'Where', 'exactly', 'on', 'I-95', 'are', 'you?', 'Got', 'it.', 'Does', 'it', 'roll?', 'Thanks,', 'Mike.'];
const CHUNKS = [1600, 1600, 1600, 800, 3200, 1000, 160, 37, 0];

/** Nothing can change this item any more, worked out here from its numbers alone. */
const finished = (item: PlaybackItem) =>
  item.settled && item.generated && (item.stopped !== null || (item.bytesPlayed >= item.bytesSent && item.bytesSent >= item.bytesReceived));

/**
 * One made-up call: a long run of events in an order no real call would
 * produce, sent to the machine and to the gateway's code alike. The model
 * keeps to the one thing the machine takes on trust: once a response is done
 * it says no more under it, and it is not dropped.
 */
function madeUpCall(seed: number, length: number) {
  const next = random(seed);
  const chance = (p: number) => next() < p;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;

  const call = new Call();
  const gateway = new GatewayPlayback();

  /** The model's side: responses not yet done, and the response each message belongs to. */
  const openResponses: string[] = [];
  const allResponses: string[] = ['filler', 'greeting'];
  const owner = new Map<string, string | null>();
  const text = new Map<string, string>();
  const received = new Map<string, number>();
  const keys: string[] = [];
  let messages = 0;
  let orphans = 0;
  /** Marks Twilio holds and has not echoed. */
  const pending: string[] = [];
  let mostInLedger = 0;

  /** A message the model may still speak in, or a new one. */
  const message = (): string | null => {
    const speakable = [...owner.entries()].filter(([, response]) => response === null || openResponses.includes(response)).map(([key]) => key);
    const mayOpen = call.response !== null || orphans < 2;
    if (speakable.length > 0 && !(mayOpen && chance(0.2))) return pick(speakable);
    if (!mayOpen) return null;
    if (call.response === null) orphans += 1;
    const key = `m${++messages}`;
    owner.set(key, call.response);
    keys.push(key);
    return key;
  };

  /** Sends one event to both, and holds them together. */
  const both = (event: Parameters<Call['send']>[0], toGateway: () => void) => {
    gateway.out = [];
    toGateway();
    const effects = call.send(event);
    expect(asLines(effects)).toEqual(gateway.out);

    for (const effect of effects) {
      if (effect.type === 'mark.send') pending.push(effect.name);
      if (effect.type === 'audio.send') {
        const item = gateway.items.get(effect.key)!;
        // Never beyond what was received, and never a byte of a stopped item.
        expect(effect.to).toBeLessThanOrEqual(received.get(effect.key) ?? item.bytesReceived);
        expect(item.stopped).toBeNull();
      }
    }
    // The gateway's own copy of the waiting turn is spent as the shell's is.
    expect([call.turnEndedAt, call.lastSoundAt]).toEqual([gateway.turnEndedAt, gateway.lastSoundAt]);

    // isPlaying, kept as a count, against a walk of every item of the call.
    expect(isPlaying(call.state)).toBe(gateway.playing);
    // And every other answer, about every response and every item there has been, pruned or not.
    const state = call.state;
    const ours = {
      paused: isPaused(state),
      unplayedMs: unplayedMs(state),
      lastReplyText: lastReplyText(state),
      replyBeingSaid: replyBeingSaid(state),
      fillers: fillersPlayed(state),
      spokenLines: spokenLines(state).sort(),
      responses: allResponses.map((id) => [
        playedInFull(state, id),
        saidBy(state, id),
        heardOf(state, id),
        wordsOf(state, id),
        stillSpeaking(state, id),
        hasAudio(state, id),
        canDropUnheard(state, id),
      ]),
      items: [...gateway.items.keys()].map((id) => [{ ...itemOf(state, id), order: undefined }, heardMs(state, id)]),
    };
    const theirs = {
      paused: gateway.held,
      unplayedMs: gateway.unplayedMs(),
      lastReplyText: gateway.lastReplyText,
      replyBeingSaid: gateway.beingSaid(),
      fillers: gateway.fillerCounter,
      spokenLines: [...gateway.items.values()].map((item) => item.text).filter(Boolean).sort(),
      responses: allResponses.map((id) => [
        gateway.playedInFull(id),
        gateway.said(id),
        gateway.heard(id),
        gateway.question(id),
        gateway.toStop(id),
        gateway.spoke(id),
        gateway.canDrop(id),
      ]),
      items: [...gateway.items.values()].map((item) => [{ ...item, order: undefined }, Math.round(item.bytesPlayed / 8)]),
    };
    expect(ours).toEqual(theirs);
    expect(call.state.marks.length).toBeLessThanOrEqual(gateway.marks.size);

    // Nothing lingers in the ledger: each item there can still change, or was opened under no response.
    expect(call.state.items.filter((item) => item.responseId !== null && finished(item))).toEqual([]);
    mostInLedger = Math.max(mostInLedger, call.state.items.length);
  };

  const audio = (key: string) => {
    const bytes = pick(CHUNKS);
    const open = !chance(0.03);
    call.open = open;
    received.set(key, (received.get(key) ?? 0) + bytes);
    both(
      { type: 'audio.received', key, responseId: call.response, bytes, open, turnEndedAt: call.turnEndedAt, lastSoundAt: call.lastSoundAt, replies: [...call.replies] },
      () => gateway.forwardAudio(key, bytes, call.response, open, call.now),
    );
  };
  const words = (key: string) => {
    const said = chance(0.05) ? '  ' : [text.get(key), pick(WORDS)].filter(Boolean).join(' ');
    text.set(key, said);
    both({ type: 'words.received', key, responseId: call.response, text: said }, () => gateway.monitorSpeech(key, said, call.response));
  };
  const done = (id: string) => {
    openResponses.splice(openResponses.indexOf(id), 1);
    if (call.response === id) call.response = null;
    both({ type: 'response.done', responseId: id }, () => gateway.responseDone(id));
  };
  const echo = (name: string) => both({ type: 'mark.echoed', name }, () => gateway.handleMark(name));

  if (chance(0.5)) {
    both({ type: 'recording.played', kind: 'greeting', text: 'Thanks for calling Liberty Towing.', bytes: 3_200 }, () =>
      gateway.playGreeting('Thanks for calling Liberty Towing.', 3_200, call.now),
    );
  }

  for (let i = 0; i < length; i += 1) {
    call.now += Math.floor(next() * 60);
    const roll = next();
    if (roll < 0.06) {
      // The model starts a response; now and then one is dropped as it starts.
      if (openResponses.length < 2) {
        const id = call.begin();
        gateway.turnReplies.push(id);
        openResponses.push(id);
        allResponses.push(id);
        if (chance(0.1)) both({ type: 'response.dropped', responseId: id }, () => gateway.dropResponse(id));
      }
    } else if (roll < 0.36) {
      const key = message();
      if (key) audio(key);
    } else if (roll < 0.46) {
      const key = message();
      if (key) words(key);
    } else if (roll < 0.52) {
      if (openResponses.length > 0) done(pick(openResponses));
    } else if (roll < 0.76) {
      // Twilio's playback moves on: mostly the next marks in order, now and then one out of order, or none of ours.
      if (chance(0.04)) echo('p-none');
      else if (pending.length > 0 && chance(0.08)) echo(pending.splice(Math.floor(next() * pending.length), 1)[0]!);
      else for (let n = 1 + Math.floor(next() * 4); n > 0 && pending.length > 0; n -= 1) echo(pending.shift()!);
    } else if (roll < 0.8) {
      both({ type: 'pause' }, () => gateway.pausePlayback());
    } else if (roll < 0.85) {
      both({ type: 'resume', turnEndedAt: call.turnEndedAt, lastSoundAt: call.lastSoundAt, replies: [...call.replies] }, () => gateway.resume(call.now));
    } else if (roll < 0.88) {
      both({ type: 'stop', reason: 'interrupted' }, () => gateway.stopSpeaking('interrupted'));
    } else if (roll < 0.91) {
      const all = [...keys, 'filler-1', 'greeting', 'no-such-item'];
      const only = pick(all);
      const reason = pick(['guardrail', 'redirected'] as const);
      both({ type: 'stop', reason, only }, () => gateway.stopSpeaking(reason, only, call.now));
    } else if (roll < 0.93) {
      if (openResponses.length > 0) {
        const id = pick(openResponses);
        both({ type: 'response.dropped', responseId: id }, () => gateway.dropResponse(id));
      }
    } else if (roll < 0.97) {
      const bytes = pick([1600, 3200, 480, 0]);
      const saveAck = chance(0.3);
      const line = pick(['Mm-hm.', 'One moment.', 'Got it.']);
      both({ type: 'recording.played', kind: 'filler', text: line, bytes, saveAck }, () => gateway.playFiller(line, bytes, saveAck, call.now));
    } else {
      // The caller's turn ends: a reply is now waited for.
      call.turnEndedAt = call.now;
      call.lastSoundAt = chance(0.7) ? call.now - Math.floor(next() * 900) : null;
      gateway.turnEndedAt = call.turnEndedAt;
      gateway.lastSoundAt = call.lastSoundAt;
      gateway.turnReplies = [];
    }
  }

  // The call winds down: every response finishes, Twilio echoes what it holds, the stream closes.
  for (const id of [...openResponses]) done(id);
  while (pending.length > 0) echo(pending.shift()!);
  both({ type: 'teardown' }, () => gateway.teardown());

  return { call, gateway, mostInLedger };
}

describe('long made-up calls', () => {
  it('does at every step what the gateway\'s own playback code does, and answers every question the same', () => {
    let opened = 0;
    for (let seed = 1; seed <= 24; seed += 1) {
      const { call, gateway, mostInLedger } = madeUpCall(seed, 400);
      opened += gateway.items.size;

      // What is left in the ledger after the call: only what was opened under no response.
      expect(call.state.items.filter((item) => item.responseId !== null)).toEqual([]);
      // The ledger stayed small while the gateway's map grew with the call.
      expect(gateway.items.size).toBeGreaterThan(20);
      expect(mostInLedger).toBeLessThan(gateway.items.size / 2);
      // The machine was frozen and run twice at every step, by `Call.send`.
    }
    expect(opened).toBeGreaterThan(500);
  });
});
