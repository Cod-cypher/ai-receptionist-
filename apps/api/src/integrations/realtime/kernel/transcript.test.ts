import { describe, expect, it } from 'vitest';
import { CallEventType } from '@towai/shared';

import {
  TRANSCRIPT_WAIT_MS,
  awaited,
  callerWords,
  initialTranscript,
  isAwaited,
  isPatient,
  keptWords,
  lineTimer,
  questionsHeardOn,
  saidInReplyTo,
  step,
  transcribed,
  type ReplySettled,
  type TranscriptEffect,
  type TranscriptEvent,
  type TranscriptState,
  type TranscriptStep,
} from './transcript';

/**
 * The transcript machine on its own: events in, effects out. Most of these
 * mirror a test of the gateway (realtime-voice.gateway.test.ts), which is the
 * record of what the gateway's transcript code does today; each says which.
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
function once(state: TranscriptState, event: TranscriptEvent): TranscriptStep {
  deepFreeze(state);
  deepFreeze(event);
  const first = step(state, event);
  expect(step(state, event)).toEqual(first);
  return first;
}

/** An event without its time: the shell below stamps it. */
type Timeless<E> = E extends unknown ? Omit<E, 'at'> : never;
type Input = Timeless<TranscriptEvent>;

/**
 * What the gateway will be to the machine: it stores each new state before
 * carrying out any effect, carries the effects out in order, keeps the
 * timers, and comes back with `flush` when asked to.
 */
class Shell {
  state: TranscriptState = initialTranscript();
  /** Every effect carried out, in order. */
  readonly log: TranscriptEffect[] = [];
  /** The timers running, by name. */
  readonly timers = new Set<string>();
  /** What the rest of the call does when it is told a caller's words, for a test that needs it to do something. Once. */
  onWords: (() => void) | null = null;
  /** Sees each effect as it is carried out. */
  watch: ((effect: TranscriptEffect) => void) | null = null;
  private clock = 0;

  /** Sends an event, and returns the effects carried out because of it, in order. */
  send(event: Input): TranscriptEffect[] {
    const from = this.log.length;
    this.clock += 20;
    const result = once(this.state, { ...event, at: this.clock } as TranscriptEvent);
    this.state = result.state;
    let flushDue = false;
    for (const [index, effect] of result.effects.entries()) {
      if (effect.type === 'flush.due') {
        // Always the last thing a step asks for.
        expect(index).toBe(result.effects.length - 1);
        flushDue = true;
      } else {
        this.carryOut(effect);
      }
    }
    if (flushDue) this.send({ type: 'flush' });
    return this.log.slice(from);
  }

  /** The timer for a caller line goes off. It must be running, and is forgotten as it fires. */
  fire(key: string): TranscriptEffect[] {
    expect(this.timers.delete(lineTimer(key))).toBe(true);
    return this.send({ type: 'timer.fired', name: lineTimer(key) });
  }

  private carryOut(effect: TranscriptEffect): void {
    this.log.push(effect);
    if (effect.type === 'timer.arm') {
      expect(this.timers.has(effect.name)).toBe(false);
      this.timers.add(effect.name);
    }
    // Only a running timer is ever cleared: never one that fired, never one twice.
    if (effect.type === 'timer.clear') expect(this.timers.delete(effect.name)).toBe(true);
    this.watch?.(effect);
    if (effect.type === 'caller.words') {
      const act = this.onWords;
      this.onWords = null;
      act?.();
    }
  }
}

const turn = (key: string, n: number): Input => ({ type: 'caller.turn', key, turn: n });
const words = (key: string, text: string | null, echo = false): Input => ({ type: 'caller.transcribed', key, text, echo });
const begins = (key: string, callerTurn?: number): Input => ({ type: 'reply.expected', key, ...(callerTurn !== undefined ? { callerTurn } : {}) });
/** A receptionist line settles: played in full (0.2 s of audio) unless `over` says otherwise. */
const settles = (key: string, text: string, over: Partial<Timeless<ReplySettled>> = {}): Input => ({
  type: 'reply.settled',
  key,
  text,
  stopped: null,
  bytesPlayed: 1600,
  bytesReceived: 1600,
  heardMs: 200,
  audioMs: 200,
  synthetic: false,
  requestedFor: 'caller-turn',
  ...over,
});
/** A filler or an ack: played by the gateway from a recording. */
const recording = { synthetic: true, requestedFor: 'filler' } as const;

/** The lines written, as the gateway tests list them. */
const written = (effects: readonly TranscriptEffect[]): string[] =>
  effects.flatMap((effect) =>
    effect.type === 'write.callerLine' ? [`caller: ${effect.text}`] : effect.type === 'write.replyLine' ? [`ai: ${effect.text}`] : [],
  );
const trail = (effects: readonly TranscriptEffect[], event: CallEventType): Record<string, unknown>[] =>
  effects.flatMap((effect) => (effect.type === 'trail' && effect.event === event ? [effect.payload] : []));
const dropped = (effects: readonly TranscriptEffect[]) => trail(effects, CallEventType.TRANSCRIPT_DROPPED);
const responses = (effects: readonly TranscriptEffect[]) => trail(effects, CallEventType.AI_RESPONSE);
const judgedReplies = (effects: readonly TranscriptEffect[]) => effects.filter((effect) => effect.type === 'judge.reply');
const types = (effects: readonly TranscriptEffect[]) => effects.map((effect) => effect.type);

const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
const QUESTION = 'Got it, Mike. Can you confirm if this is the best number to reach you?';

/** A call whose stored greeting has been spoken and heard: written by the voice webhook, so not written here. */
function greeted(): Shell {
  const shell = new Shell();
  shell.send(begins('greet', 0));
  shell.send(settles('greet', GREETING, { greeting: 'as-stored', requestedFor: 'greeting' }));
  return shell;
}

describe('speaking order', () => {
  it('holds a receptionist line until the caller line before it has its words', () => {
    // Gateway: "writes lines in speaking order even when the caller's words are transcribed late".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    const early = shell.send(settles('a1', 'Sure, where is the vehicle?'));
    expect(written(early)).toEqual([]); // the reply waits for the caller line before it

    const late = shell.send(words('c1', 'I need a tow'));
    expect(written(late)).toEqual(['caller: I need a tow', 'ai: Sure, where is the vehicle?']);
  });

  it('writes lines in speaking order when their texts come in any other', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    shell.send(turn('c2', 2));
    shell.send(begins('a2', 2));

    expect(written(shell.send(settles('a2', 'What kind of vehicle is it?')))).toEqual([]);
    expect(written(shell.send(words('c2', 'Exit 12.')))).toEqual([]);
    expect(written(shell.send(settles('a1', 'Where is the vehicle?')))).toEqual([]);
    expect(written(shell.send(words('c1', 'I need a tow.')))).toEqual([
      'caller: I need a tow.',
      'ai: Where is the vehicle?',
      'caller: Exit 12.',
      'ai: What kind of vehicle is it?',
    ]);
    expect(shell.state.lines).toEqual([]);
  });

  it('writes a line at once when nothing before it is waited for', () => {
    // Gateway: "records what was said and the token usage, then finalises the call".
    const shell = greeted();
    shell.send(turn('c1', 1));
    expect(written(shell.send(words('c1', 'My name is Mike')))).toEqual(['caller: My name is Mike']);
    shell.send(begins('a1', 1));
    expect(written(shell.send(settles('a1', 'Thanks Mike. Where is the vehicle?')))).toEqual(['ai: Thanks Mike. Where is the vehicle?']);
    expect(written(shell.send({ type: 'teardown' }))).toEqual([]);
    expect(written(shell.log)).toEqual(['caller: My name is Mike', 'ai: Thanks Mike. Where is the vehicle?']);
  });

  it('lets the queue move on when a transcription never comes', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    expect(written(shell.send(settles('a1', 'Sure, where is the vehicle?')))).toEqual([]);

    const effects = shell.fire('c1');
    expect(dropped(effects)).toEqual([{ speaker: 'customer', reason: 'timeout', turn: 1 }]);
    expect(written(effects)).toEqual(['ai: Sure, where is the vehicle?']);
    expect(awaited(shell.state)).toEqual([]);
  });

  it('puts a filler in the transcript where it was played', () => {
    // Gateway: "covers a slow reply with a filler line...": caller, filler, reply.
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('filler-1'));
    shell.send(settles('filler-1', 'One moment.', recording));
    shell.send(begins('a1', 1));
    shell.send(settles('a1', 'Where is the vehicle?'));
    expect(written(shell.log)).toEqual([]);

    shell.send(words('c1', 'I need a tow'));
    expect(written(shell.log)).toEqual(['caller: I need a tow', 'ai: One moment.', 'ai: Where is the vehicle?']);
  });

  it('passes each caller line on with the turn it was spoken on', () => {
    // Gateway: "passes each caller line to the backend with the turn it was spoken on".
    const shell = greeted();
    shell.send(turn('c1', 1));
    const first = shell.send(words('c1', 'It is on I-95.'));
    shell.send(turn('c2', 2));
    const second = shell.send(words('c2', 'Yes.'));

    expect(first).toContainEqual({ type: 'write.callerLine', key: 'c1', text: 'It is on I-95.', turn: 1 });
    expect(second).toContainEqual({ type: 'write.callerLine', key: 'c2', text: 'Yes.', turn: 2 });
  });

  it('writes everything that can be written, once, when the call ends', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    shell.send(settles('a1', 'Where is the vehicle?'));
    shell.send(turn('c2', 2));
    shell.send(begins('a2', 2));
    // Still playing as the call closes: the playback ledger settles it first.
    shell.send(settles('a2', 'Where exactly on I-95 are you?', { stopped: 'hangup', bytesPlayed: 800, heardMs: 100 }));
    expect(written(shell.log)).toEqual([]);

    const effects = shell.send({ type: 'teardown' });
    // Each line given up and then written past, in the order they were spoken.
    expect(effects).toEqual([
      { type: 'timer.clear', name: 'line:c1' },
      { type: 'trail', event: CallEventType.TRANSCRIPT_DROPPED, payload: { speaker: 'customer', reason: 'teardown', turn: 1 } },
      { type: 'write.replyLine', key: 'a1', text: 'Where is the vehicle?' },
      { type: 'judge.reply', said: 'Where is the vehicle?', turn: 1 },
      { type: 'timer.clear', name: 'line:c2' },
      { type: 'trail', event: CallEventType.TRANSCRIPT_DROPPED, payload: { speaker: 'customer', reason: 'teardown', turn: 2 } },
      { type: 'write.replyLine', key: 'a2', text: 'Where exactly on I-95 are you? [call ended]' },
      { type: 'judge.reply', said: 'Where exactly on', turn: 2 },
    ]);
    expect(shell.state.lines).toEqual([]);
    expect(shell.timers.size).toBe(0);
    // The transcriber did answer for them, in the end: with nothing.
    expect(callerWords(shell.state, 'c1')).toBeNull();
    expect(callerWords(shell.state, 'c2')).toBeNull();

    expect(shell.send({ type: 'teardown' })).toEqual([]);
  });

  it('passes over a receptionist line that never settled, at teardown, with no record of its own', () => {
    // A reply marked stale as its audio arrived, whose response never finished.
    const shell = greeted();
    shell.send(begins('a1', 1));
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'Exit 12.'));
    expect(written(shell.log)).toEqual([]);

    const effects = shell.send({ type: 'teardown' });
    expect(types(effects)).toEqual(['judge.callerLine', 'write.callerLine']);
    expect(shell.state.lines).toEqual([]);
  });
});

describe('a word written for a blip of sound', () => {
  it('is not a line of the caller\'s: nothing is kept, and the trail says what was written (116f03e7)', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send({ type: 'caller.transcribed', key: 'c1', text: 'The', echo: false, noise: true });

    expect(dropped(shell.log)).toEqual([{ speaker: 'customer', reason: 'noise', text: 'The', turn: 1 }]);
    expect(callerWords(shell.state, 'c1')).toBeNull();
  });
});

describe('a caller line with no words', () => {
  it('records why each is missing: an echo, a failed transcription, one that never came', () => {
    // Gateway: "records why a caller line is missing from the transcript".
    const shell = greeted();
    // The receptionist's own greeting, heard back through the caller's phone.
    shell.send(words('c1', GREETING, true));
    shell.send(words('c2', null));
    shell.send(turn('c3', 1));
    shell.fire('c3');

    // The first two have no turn of their own: the shell stamps the current one, as logEvent does.
    expect(dropped(shell.log)).toEqual([
      { speaker: 'customer', reason: 'echo', text: GREETING },
      { speaker: 'customer', reason: 'failed' },
      { speaker: 'customer', reason: 'timeout', turn: 1 },
    ]);
    expect(written(shell.log)).toEqual([]);
    expect(shell.state.lines).toEqual([]);
  });

  it('ignores the receptionist\'s own words heard back as caller speech', () => {
    // Gateway: "ignores the receptionist's own words heard back as caller speech".
    const shell = greeted();
    shell.send(begins('a1', 0));
    shell.send(settles('a1', 'Where exactly on I-95 are you?'));
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'Thanks for calling Liberty Towing, how can I help?', true));
    shell.send(turn('c2', 2));
    const echo = shell.send(words('c2', 'exactly on I-95 are you', true));
    shell.send(turn('c3', 3));
    shell.send(words('c3', 'Exit 12'));

    expect(written(shell.log)).toEqual(['ai: Where exactly on I-95 are you?', 'caller: Exit 12']);
    // Told to the rest of the call as a line with no words, like a transcription that failed.
    expect(echo).toContainEqual({ type: 'caller.words', key: 'c2', text: null, turn: 2 });
    expect(callerWords(shell.state, 'c2')).toBeNull();
  });

  it('keeps only what was written in Latin script, and says what it left out', () => {
    // Gateway: "never quotes to the model what the transcriber wrote in another script" (real call 09ba2f2a).
    const shell = greeted();
    shell.send(turn('c1', 1));
    const kept = shell.send(words('c1', '5522 ہائی وے'));

    expect(dropped(kept)).toEqual([{ speaker: 'customer', reason: 'script', text: '5522 ہائی وے', kept: '5522', turn: 1 }]);
    expect(kept).toContainEqual({ type: 'caller.words', key: 'c1', text: '5522', turn: 1 });
    expect(written(kept)).toEqual(['caller: 5522']);
    expect(callerWords(shell.state, 'c1')).toBe('5522');

    // Nothing left of the line: as when a transcription fails, but recorded once, as the script.
    shell.send(turn('c2', 2));
    const nothing = shell.send(words('c2', 'السلام علیکم'));
    expect(dropped(nothing)).toEqual([{ speaker: 'customer', reason: 'script', text: 'السلام علیکم', kept: '', turn: 2 }]);
    expect(nothing).toContainEqual({ type: 'caller.words', key: 'c2', text: null, turn: 2 });
    expect(written(nothing)).toEqual([]);
    expect(transcribed(shell.state, 'c2')).toBe(true);
    expect(callerWords(shell.state, 'c2')).toBeNull();
  });

  it('records both when what is left of another script is the receptionist\'s own words', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.send(words('c1', `${GREETING} شکریہ`, true));

    expect(dropped(effects)).toEqual([
      { speaker: 'customer', reason: 'script', text: `${GREETING} شکریہ`, kept: GREETING, turn: 1 },
      { speaker: 'customer', reason: 'echo', text: GREETING, turn: 1 },
    ]);
    expect(written(effects)).toEqual([]);
  });

  it('gives the words the echo check is made on: what is kept, not what was written', () => {
    expect(keptWords('5522 ہائی وے')).toBe('5522');
    expect(keptWords('Exit 12.')).toBe('Exit 12.');
    expect(keptWords('السلام علیکم')).toBeNull();
    expect(keptWords(null)).toBeNull();
  });

  it('records a line still waited for when the call ends', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.send({ type: 'teardown' });

    expect(dropped(effects)).toEqual([{ speaker: 'customer', reason: 'teardown', turn: 1 }]);
    // Nothing is left to act on the words: the call is closed.
    expect(types(effects)).toEqual(['timer.clear', 'trail']);
  });

  it('tells the rest of the call that no words came, so a reply held for them goes without', () => {
    // Gateway: "asks at once, without words, when the transcription fails".
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.send(words('c1', null));

    expect(effects).toEqual([
      { type: 'timer.clear', name: 'line:c1' },
      { type: 'trail', event: CallEventType.TRANSCRIPT_DROPPED, payload: { speaker: 'customer', reason: 'failed', turn: 1 } },
      { type: 'caller.words', key: 'c1', text: null, turn: 1 },
    ]);
  });
});

describe('late and repeated transcriptions, kept as the gateway has them', () => {
  it('keeps words that come after their line timed out and was written past on the trail, as late, and out of the transcript', () => {
    // Gateway: the guard at the top of callerTranscript. Before it, these words were written at the end of the queue.
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.fire('c1');
    shell.send(turn('c2', 2));

    // The line was given up and written past: the words take no place in the queue.
    // They carry no turn: the shell stamps the current one, as logEvent does.
    const before = shell.state;
    const late = shell.send(words('c1', 'I need a tow'));
    expect(late).toEqual([{ type: 'trail', event: CallEventType.TRANSCRIPT_DROPPED, payload: { speaker: 'customer', reason: 'late', text: 'I need a tow' } }]);
    expect(shell.state).toBe(before);
    // Nothing is told to the rest of the call, and the line stays one with no words.
    expect(callerWords(shell.state, 'c1')).toBeNull();

    expect(written(shell.send(words('c2', 'Exit 12.')))).toEqual(['caller: Exit 12.']);
    expect(written(shell.log)).toEqual(['caller: Exit 12.']);
  });

  it('makes no record of a late transcription that has no words', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.fire('c1');

    const before = shell.state;
    expect(shell.send(words('c1', null))).toEqual([]);
    expect(shell.send(words('c1', ''))).toEqual([]);
    expect(shell.state).toBe(before);
  });

  it('ignores words that come after their line timed out while the line is still queued', () => {
    const shell = greeted();
    shell.send(begins('a1', 0));
    shell.send(turn('c1', 1));
    shell.fire('c1');

    const before = shell.state;
    expect(shell.send(words('c1', 'I need a tow'))).toEqual([]);
    expect(shell.state).toBe(before);
    expect(callerWords(shell.state, 'c1')).toBeNull();

    expect(written(shell.send(settles('a1', 'Where is the vehicle?')))).toEqual(['ai: Where is the vehicle?']);
  });

  it('ignores the same transcription a second time while its line is queued', () => {
    const shell = greeted();
    shell.send(begins('a1', 0));
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'Yes.'));

    expect(shell.send(words('c1', 'Yes.'))).toEqual([]);
    expect(written(shell.send(settles('a1', 'Is that all correct?')))).toEqual(['ai: Is that all correct?', 'caller: Yes.']);
  });

  it('keeps the same transcription, sent again once its line has been written, on the trail as late', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    expect(written(shell.send(words('c1', 'Yes.')))).toEqual(['caller: Yes.']);

    const before = shell.state;
    const again = shell.send(words('c1', 'Yes.'));
    // Not written twice, no line reserved, no timer started, and nothing told to the rest of the call.
    expect(again).toEqual([{ type: 'trail', event: CallEventType.TRANSCRIPT_DROPPED, payload: { speaker: 'customer', reason: 'late', text: 'Yes.' } }]);
    expect(shell.state).toBe(before);
    expect(shell.timers.size).toBe(0);
    expect(callerWords(shell.state, 'c1')).toBe('Yes.');
  });

  it('reserves a second line for a turn whose words came first, which holds the queue until it times out', () => {
    const shell = greeted();
    // The words, before the turn has been counted: written with no turn.
    expect(shell.send(words('c1', 'I need a tow'))).toContainEqual({ type: 'write.callerLine', key: 'c1', text: 'I need a tow' });

    expect(shell.send(turn('c1', 1))).toEqual([{ type: 'timer.arm', name: 'line:c1', ms: TRANSCRIPT_WAIT_MS }]);
    shell.send(begins('a1', 1));
    expect(written(shell.send(settles('a1', 'Where is the vehicle?')))).toEqual([]);

    const effects = shell.fire('c1');
    expect(dropped(effects)).toEqual([{ speaker: 'customer', reason: 'timeout', turn: 1 }]);
    expect(written(effects)).toEqual(['ai: Where is the vehicle?']);
    // The words the rest of the call reads for that turn are gone.
    expect(callerWords(shell.state, 'c1')).toBeNull();
  });

  it('writes the words a second time when they are sent again for that second line', () => {
    const shell = greeted();
    expect(written(shell.send(words('c1', 'I need a tow')))).toEqual(['caller: I need a tow']);
    shell.send(turn('c1', 1));

    // Not late: a line of that audio is queued again, and takes them, with its turn.
    const again = shell.send(words('c1', 'I need a tow'));
    expect(again[0]).toEqual({ type: 'timer.clear', name: 'line:c1' });
    expect(again).toContainEqual({ type: 'write.callerLine', key: 'c1', text: 'I need a tow', turn: 1 });
    expect(written(shell.log)).toEqual(['caller: I need a tow', 'caller: I need a tow']);
    expect(shell.timers.size).toBe(0);
  });

  it('holds every later line behind a receptionist line that never settles, until the call ends', () => {
    const shell = greeted();
    shell.send(begins('a1', 0));
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'I need a tow'));
    shell.send(turn('c2', 2));
    shell.send(words('c2', 'Exit 12.'));
    expect(written(shell.log)).toEqual([]);
    expect(shell.timers.size).toBe(0);

    expect(written(shell.send({ type: 'teardown' }))).toEqual(['caller: I need a tow', 'caller: Exit 12.']);
  });

});

describe('a line that is only tidied', () => {
  it('is not recorded as written in another script, and is passed on tidied', () => {
    // Was kept as the gateway had it: any difference from what `inLatinScript`
    // gave back counted as another script, and it also tidies spacing and
    // the punctuation in front of a line.
    const shell = greeted();
    shell.send(turn('c1', 1));
    const spaced = shell.send(words('c1', 'Okay  then'));
    expect(dropped(spaced)).toEqual([]);
    expect(spaced).toContainEqual({ type: 'caller.words', key: 'c1', text: 'Okay then', turn: 1 });
    expect(written(spaced)).toEqual(['caller: Okay then']);

    shell.send(turn('c2', 2));
    const dashed = shell.send(words('c2', "- It's a  Honda Civic."));
    expect(dropped(dashed)).toEqual([]);
    expect(written(dashed)).toEqual(["caller: It's a Honda Civic."]);
    expect(callerWords(shell.state, 'c2')).toBe("It's a Honda Civic.");
  });

  it('is still recorded when something in another script was taken out of it as well', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.send(words('c1', '- 5522  ہائی وے'));

    expect(dropped(effects)).toEqual([{ speaker: 'customer', reason: 'script', text: '- 5522  ہائی وے', kept: '5522', turn: 1 }]);
    expect(written(effects)).toEqual(['caller: 5522']);
  });

  it('is a line with no words when nothing but punctuation was written, recorded with what was written and not as another script', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.send(words('c1', '...'));

    expect(dropped(effects)).toEqual([{ speaker: 'customer', reason: 'failed', text: '...', turn: 1 }]);
    expect(effects).toContainEqual({ type: 'caller.words', key: 'c1', text: null, turn: 1 });
    expect(written(effects)).toEqual([]);
    expect(transcribed(shell.state, 'c1')).toBe(true);
  });
});

describe('the receptionist\'s lines', () => {
  it('does not write the greeting again when it is spoken as stored', () => {
    // Gateway: "does not record the greeting twice when it is spoken as stored".
    const shell = new Shell();
    shell.send(begins('greet', 0));
    const effects = shell.send(settles('greet', GREETING, { greeting: 'as-stored', requestedFor: 'greeting' }));

    expect(written(effects)).toEqual([]);
    expect(responses(effects)).toEqual([{ text: GREETING, stopped: null, heardMs: 200, audioMs: 200, inReplyTo: 'greeting', greeting: true }]);
    expect(judgedReplies(effects)).toEqual([]);
    expect(shell.state.lines).toEqual([]);
  });

  it('does not write the greeting again when the caller speaks over it', () => {
    // Gateway: "does not record the greeting twice when the caller speaks over it".
    const shell = new Shell();
    shell.send(begins('greet', 0));
    const effects = shell.send(
      settles('greet', GREETING, { greeting: 'as-stored', requestedFor: 'greeting', stopped: 'interrupted', bytesPlayed: 1600, bytesReceived: 6400, heardMs: 200, audioMs: 800 }),
    );

    expect(written(effects)).toEqual([]);
    // The interruption is still on record.
    expect(responses(effects)).toEqual([
      { text: GREETING, stopped: 'interrupted', heard: 'Thanks for', heardMs: 200, audioMs: 800, inReplyTo: 'greeting', greeting: true },
    ]);
  });

  it('writes a greeting the model put in its own words', () => {
    // Gateway: "records a greeting the model put in its own words".
    const shell = new Shell();
    shell.send(begins('greet', 0));
    const effects = shell.send(settles('greet', 'Hi, Liberty Towing here. What can I do for you?', { greeting: 'reworded', requestedFor: 'greeting' }));

    expect(written(effects)).toEqual(['ai: Hi, Liberty Towing here. What can I do for you?']);
    expect(responses(effects)).toEqual([expect.objectContaining({ greeting: true, inReplyTo: 'greeting' })]);
    expect(judgedReplies(effects)).toEqual([]);
  });

  it('records a greeting played from a recording as the greeting, not as a filler', () => {
    // Gateway: "a greeting recorded in the call voice": played, on record, not written again.
    const shell = new Shell();
    shell.send(begins('greeting'));
    const effects = shell.send(settles('greeting', GREETING, { synthetic: true, greeting: 'as-stored', requestedFor: null }));

    expect(written(effects)).toEqual([]);
    expect(responses(effects)).toEqual([{ text: GREETING, stopped: null, heardMs: 200, audioMs: 200, inReplyTo: 'greeting', greeting: true }]);
  });

  it('writes a filler, records it as one, and has neither it nor the greeting judged as a reply', () => {
    // Gateway: "records a filler as a reply the gateway played", "does not have the greeting or a filler judged as a reply".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('filler-1'));
    shell.send(settles('filler-1', 'One moment.', recording));
    shell.send(words('c1', 'I need a tow'));

    expect(responses(shell.log)).toContainEqual({ text: 'One moment.', stopped: null, heardMs: 200, audioMs: 200, inReplyTo: 'filler', filler: true });
    expect(written(shell.log)).toEqual(['caller: I need a tow', 'ai: One moment.']);
    expect(judgedReplies(shell.log)).toEqual([]);
    expect(questionsHeardOn(shell.state, 1)).toBeUndefined();
  });

  it('records the recorded ack for a silent save as an ack', () => {
    // Gateway: the silent-save ack, recorded with `filler: true, ack: true`. The turn is the shell's stamp.
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'It is a semi truck.'));
    shell.send(begins('filler-1'));
    const effects = shell.send(settles('filler-1', 'One moment.', { ...recording, saveAck: true }));

    expect(responses(effects)).toEqual([{ text: 'One moment.', stopped: null, heardMs: 200, audioMs: 200, inReplyTo: 'filler', filler: true, ack: true }]);
    expect(written(effects)).toEqual(['ai: One moment.']);
  });

  it('writes a filler cut short like any line that was', () => {
    // The gateway's test of a filler spoken over looks for no such line and finds none
    // only because the caller's line before it is still waited for when the test ends.
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('filler-1'));
    shell.send(settles('filler-1', 'One moment.', { ...recording, stopped: 'interrupted', bytesPlayed: 800, heardMs: 100 }));
    expect(written(shell.log)).toEqual([]);

    expect(written(shell.send(words('c1', 'I need a tow')))).toEqual(['caller: I need a tow', 'ai: One moment. [interrupted]']);
  });

  it('records a reply with what asked for it, how much was heard, and the turn it replies to', () => {
    // Gateway: the AI_RESPONSE of an ordinary reply, and the wait recorded on the first reply to a turn.
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'My semi broke down on I-95.'));
    shell.send(begins('a1', 1));
    const effects = shell.send(settles('a1', '  Where exactly on I-95 are you? ', { wait: { afterTurnMs: 900, afterLastSoundMs: 1_600 } }));

    expect(responses(effects)).toEqual([
      { text: 'Where exactly on I-95 are you?', stopped: null, heardMs: 200, audioMs: 200, inReplyTo: 'caller-turn', afterTurnMs: 900, afterLastSoundMs: 1_600, turn: 1 },
    ]);
    expect(written(effects)).toEqual(['ai: Where exactly on I-95 are you?']);
    // The record goes on the trail before the line is written.
    expect(types(effects)).toEqual(['trail', 'write.replyLine', 'judge.reply']);
  });

  it('keeps every word of a reply stopped before any playback was confirmed, and has nothing of it judged', () => {
    // Gateway: "keeps every word of a reply stopped before any playback was confirmed".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'My semi broke down on I-95.'));
    shell.send(begins('a1', 1));
    const effects = shell.send(settles('a1', QUESTION, { stopped: 'redirected', bytesPlayed: 0, heardMs: 0 }));

    expect(written(effects)).toEqual([`ai: ${QUESTION} [stopped]`]);
    expect(responses(effects)).toEqual([expect.objectContaining({ stopped: 'redirected', heard: '', heardMs: 0 })]);
    expect(judgedReplies(effects)).toEqual([]);
    expect(questionsHeardOn(shell.state, 1)).toBeUndefined();
  });

  it('writes a reply the caller cut short whole, marked, and has it judged by the words they heard', () => {
    // Gateway: "stops the reply, clears Twilio..." and "judges a reply by the words the caller heard".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'Who will call me back?'));
    shell.send(begins('a1', 1));
    const effects = shell.send(
      settles('a1', 'Okay, the towing team will call you about that.', { stopped: 'interrupted', bytesPlayed: 3200, bytesReceived: 6400, heardMs: 400, audioMs: 800 }),
    );

    expect(written(effects)).toEqual(['ai: Okay, the towing team will call you about that. [interrupted]']);
    expect(judgedReplies(effects)).toEqual([{ type: 'judge.reply', said: 'Okay, the towing team', turn: 1 }]);
    expect(responses(effects)).toEqual([expect.objectContaining({ stopped: 'interrupted', heard: 'Okay, the towing team', heardMs: 400 })]);
  });

  it('keeps a line still playing when the call ends, marked as cut off by the end of the call', () => {
    // Gateway: "keeps a line still playing when the call ends...".
    const shell = greeted();
    shell.send(begins('a1', 0));
    const effects = shell.send(settles('a1', 'Where exactly on I-95 are you?', { stopped: 'hangup', bytesPlayed: 1600, bytesReceived: 3200, heardMs: 200, audioMs: 400 }));

    expect(written(effects)).toEqual(['ai: Where exactly on I-95 are you? [call ended]']);
  });

  it('leaves a reply the caller never heard out of the transcript, and keeps it on the trail', () => {
    // Gateway: "cancels a reply under way that the caller has heard none of, and keeps it out of the transcript",
    // "is dropped unheard if it only arrives once the call is ending".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'My name is Ali'));
    shell.send(begins('late', 1));
    const stale = shell.send(settles('late', 'Is this the best number to reach you?', { stopped: 'stale', bytesPlayed: 0, heardMs: 0 }));
    shell.send(begins('bye', 1));
    shell.send(settles('bye', 'The towing team will contact you. Goodbye.', { requestedFor: 'turn-limit-goodbye' }));

    expect(written(stale)).toEqual([]);
    expect(judgedReplies(stale)).toEqual([]);
    expect(responses(stale)).toEqual([
      { text: 'Is this the best number to reach you?', stopped: 'stale', heard: '', heardMs: 0, audioMs: 200, inReplyTo: 'caller-turn', turn: 1 },
    ]);
    expect(questionsHeardOn(shell.state, 1)).toBeUndefined();
    expect(written(shell.log)).toEqual(['caller: My name is Ali', 'ai: The towing team will contact you. Goodbye.']);
  });

  it('makes no line and no record of an item that said nothing', () => {
    const shell = greeted();
    shell.send(begins('a1', 1));
    expect(shell.send(settles('a1', '  ', { bytesPlayed: 0, bytesReceived: 0, heardMs: 0, audioMs: 0 }))).toEqual([]);
    expect(shell.state.lines).toEqual([]);
  });

  it('records audio that came with no words, and makes no line of it', () => {
    const shell = greeted();
    shell.send(begins('a1', 1));
    const effects = shell.send(settles('a1', '', { stopped: 'interrupted', bytesPlayed: 800, heardMs: 100 }));

    expect(types(effects)).toEqual(['trail']);
    expect(responses(effects)).toEqual([{ text: '', stopped: 'interrupted', heard: '', heardMs: 100, audioMs: 200, inReplyTo: 'caller-turn', turn: 1 }]);
  });

  it('has everything said in reply to a turn judged against that turn, as it grows', () => {
    // Gateway: "has everything it said in reply to a turn judged against that turn, once the caller has heard it".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'How much will it cost me?'));
    shell.send(begins('a1', 1));
    const first = shell.send(settles('a1', "I don't have the current price on this line."));
    shell.send(begins('a2', 1));
    const second = shell.send(settles('a2', "Where's the vehicle?"));

    expect(judgedReplies(first)).toEqual([{ type: 'judge.reply', said: "I don't have the current price on this line.", turn: 1 }]);
    expect(judgedReplies(second)).toEqual([{ type: 'judge.reply', said: "I don't have the current price on this line. Where's the vehicle?", turn: 1 }]);
    expect(saidInReplyTo(shell.state, 1)).toBe("I don't have the current price on this line. Where's the vehicle?");
    expect(saidInReplyTo(shell.state, 2)).toBeUndefined();
  });

  it('has a reply judged only once it is written: not while the caller line before it is waited for', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    expect(judgedReplies(shell.send(settles('a1', 'Where is the vehicle?')))).toEqual([]);
    expect(saidInReplyTo(shell.state, 1)).toBeUndefined();

    expect(judgedReplies(shell.send(words('c1', 'I need a tow')))).toEqual([{ type: 'judge.reply', said: 'Where is the vehicle?', turn: 1 }]);
  });

  it('writes a line once, however often it is settled', () => {
    // Once per item is the playback ledger's to keep (`item.settled`); the queue holds here even if it slips.
    const shell = greeted();
    shell.send(begins('a1', 1));
    expect(written(shell.send(settles('a1', 'Where is the vehicle?')))).toEqual(['ai: Where is the vehicle?']);

    const again = shell.send(settles('a1', 'Where is the vehicle?'));
    expect(written(again)).toEqual([]);
    expect(types(again)).toEqual(['trail']);
  });

  describe('the questions the caller heard', () => {
    it('are kept by the turn they were asked on, by what they were about', () => {
      // Gateway: "an ask the caller never heard ... stays counted when the caller heard the question".
      const shell = greeted();
      shell.send(turn('c1', 1));
      shell.send(begins('a1', 1));
      shell.send(settles('a1', 'Where on I-95 are you, the nearest exit or a mile marker?'));
      shell.send(turn('c2', 2));
      shell.send(begins('a2', 2));
      // A question the word lists cannot place may be the same one, differently put.
      shell.send(settles('a2', 'Whereabouts, roughly?'));

      expect(questionsHeardOn(shell.state, 1)?.has('location')).toBe(true);
      expect([...(questionsHeardOn(shell.state, 2) ?? [])]).toEqual(['unplaced']);
      expect(questionsHeardOn(shell.state, 3)).toBeUndefined();
    });

    it('are known as soon as the reply settles, while its line still waits to be written', () => {
      const shell = greeted();
      shell.send(turn('c1', 1));
      shell.send(begins('a1', 1));
      shell.send(settles('a1', 'Where on I-95 are you, the nearest exit or a mile marker?'));

      expect(isAwaited(shell.state, 'c1')).toBe(true);
      expect(questionsHeardOn(shell.state, 1)?.has('location')).toBe(true);
    });

    it('do not include one the caller did not hear', () => {
      // Gateway: "is taken back when the turn went by without the question being put".
      const shell = greeted();
      shell.send(turn('c1', 1));
      shell.send(begins('a1', 1));
      shell.send(settles('a1', 'Okay, a semi truck.'));
      expect(questionsHeardOn(shell.state, 1)).toBeUndefined();

      // Cut off before the question mark: the ask was not heard.
      shell.send(turn('c2', 2));
      shell.send(begins('a2', 2));
      shell.send(settles('a2', QUESTION, { stopped: 'interrupted', bytesPlayed: 800, heardMs: 100 }));
      expect(questionsHeardOn(shell.state, 2)).toBeUndefined();
    });

    it('add up over the replies to one turn, each topic once', () => {
      const shell = greeted();
      shell.send(turn('c1', 1));
      shell.send(begins('a1', 1));
      shell.send(settles('a1', 'Whereabouts, roughly?'));
      shell.send(begins('a2', 1));
      shell.send(settles('a2', 'Sorry, whereabouts?'));
      shell.send(begins('a3', 1));
      shell.send(settles('a3', 'Where on I-95 are you, the nearest exit or a mile marker?'));

      const heard = [...(questionsHeardOn(shell.state, 1) ?? [])];
      expect(heard.filter((topic) => topic === 'unplaced')).toHaveLength(1);
      expect(heard).toContain('location');
    });
  });
});

describe('what the rest of the call is told', () => {
  const at = 0;

  it('marks a caller line ready and stops, and writes it in a step of its own', () => {
    let state = initialTranscript();
    state = once(state, { type: 'caller.turn', at, key: 'c1', turn: 1 }).state;

    const told = once(state, { type: 'caller.transcribed', at, key: 'c1', text: 'I need a tow', echo: false });
    expect(told.effects).toEqual([
      { type: 'timer.clear', name: 'line:c1' },
      { type: 'caller.words', key: 'c1', text: 'I need a tow', turn: 1 },
      { type: 'flush.due' },
    ]);
    // Known to the rest of the call already, and still at the head of the queue.
    expect(callerWords(told.state, 'c1')).toBe('I need a tow');
    expect(told.state.lines).toEqual([{ speaker: 'customer', key: 'c1', text: 'I need a tow', ready: true, turn: 1 }]);
    expect(isAwaited(told.state, 'c1')).toBe(false);

    const flushed = once(told.state, { type: 'flush', at });
    // Judged beside the call, and asked for before the write.
    expect(flushed.effects).toEqual([
      { type: 'judge.callerLine', key: 'c1', text: 'I need a tow', turn: 1 },
      { type: 'write.callerLine', key: 'c1', text: 'I need a tow', turn: 1 },
    ]);
    expect(flushed.state.lines).toEqual([]);
    expect(once(flushed.state, { type: 'flush', at }).effects).toEqual([]);
  });

  it('asks for no flush while an earlier line is still waited for', () => {
    const shell = greeted();
    shell.send(begins('a1', 0));
    shell.send(turn('c1', 1));
    const told = once(shell.state, { type: 'caller.transcribed', at, key: 'c1', text: 'I need a tow', echo: false });

    expect(types(told.effects)).toEqual(['timer.clear', 'caller.words']);
  });

  it('writes a reply stopped on hearing the caller\'s words after their line, not before it', () => {
    // What the gateway's wordsKnown can do from inside resolveLine: stop the reply under way.
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    shell.onWords = () => shell.send(settles('a1', 'Could you describe', { stopped: 'interrupted', bytesPlayed: 800, heardMs: 100 }));
    const effects = shell.send(words('c1', 'I asked you something else.'));

    expect(written(effects)).toEqual(['caller: I asked you something else.', 'ai: Could you describe [interrupted]']);
    // The caller's line is written by the reply's own step, as flushLines writes it today.
    expect(types(effects)).toEqual(['timer.clear', 'caller.words', 'trail', 'judge.callerLine', 'write.callerLine', 'write.replyLine', 'judge.reply']);
  });

  it('leaves a reply dropped unheard on hearing the caller\'s words out, and still writes their line', () => {
    // Gateway: "cancels a reply under way that the caller has heard none of, and keeps it out of the transcript".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    shell.onWords = () => shell.send(settles('a1', 'Could you describe', { stopped: 'stale', bytesPlayed: 0, bytesReceived: 0, heardMs: 0, audioMs: 0 }));
    const effects = shell.send(words('c1', 'I asked you something else.'));

    expect(written(effects)).toEqual(['caller: I asked you something else.']);
    expect(responses(effects)).toEqual([expect.objectContaining({ text: 'Could you describe', stopped: 'stale' })]);
    expect(shell.state.lines).toEqual([]);
  });

  it('gives the judge the line by its audio item, so the shell can read the live words for it', () => {
    // Gateway: "has the judge read the live words when they open with a yes the transcript dropped".
    // Which words the judge reads is the shell's choice (wordsToJudge); the transcript's are what is written.
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.send(words('c1', 'How long do you think it will take for them to come?'));

    expect(effects).toContainEqual({ type: 'judge.callerLine', key: 'c1', text: 'How long do you think it will take for them to come?', turn: 1 });
    expect(types(effects).indexOf('judge.callerLine')).toBeLessThan(types(effects).indexOf('write.callerLine'));
  });

  it('gives a caller who asked for a moment longer, until they speak again', () => {
    // Gateway: "gives a caller who asked for a moment longer before checking in".
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    shell.send(settles('a1', 'Sure, take your time.'));
    expect(isPatient(shell.state)).toBe(false);

    const effects = shell.send(words('c1', 'Hold on, let me go and find the exit number.'));
    expect(isPatient(shell.state)).toBe(true);
    // After the rest of the call has been told, and before anything is written.
    expect(types(effects).slice(0, 3)).toEqual(['timer.clear', 'caller.words', 'quiet.retime']);

    expect(types(shell.send(turn('c2', 2)))).toEqual(['timer.arm']);
    expect(isPatient(shell.state)).toBe(false);
    shell.send(words('c2', 'Exit 12.'));
    expect(isPatient(shell.state)).toBe(false);
  });

  it('does not take a line with no words, or an echo, as asking for a moment', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.send(words('c1', 'Hold on, let me check.', true));

    expect(types(effects)).not.toContain('quiet.retime');
    expect(isPatient(shell.state)).toBe(false);
  });

  it('asks for the call to be closed when the backend ended it on a caller line', () => {
    // Gateway: "hangs up even when the turn-limit goodbye never plays": the turn limit, reached on caller_speech.
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'And another thing.'));

    expect(shell.send({ type: 'callerLine.saved', key: 'c1', ended: false })).toEqual([]);
    expect(shell.send({ type: 'callerLine.saved', key: 'c1', ended: true })).toEqual([{ type: 'call.end', reason: 'turn-limit' }]);
  });

  it('answers for a caller line only once the transcriber has', () => {
    const shell = greeted();
    expect(transcribed(shell.state, 'c1')).toBe(false);
    expect(callerWords(shell.state, 'c1')).toBeUndefined();
    expect(isAwaited(shell.state, 'c1')).toBe(false);

    shell.send(turn('c1', 1));
    expect(transcribed(shell.state, 'c1')).toBe(false);
    expect(callerWords(shell.state, 'c1')).toBeUndefined();
    expect(isAwaited(shell.state, 'c1')).toBe(true);
    expect(awaited(shell.state)).toEqual(['c1']);

    shell.send(words('c1', 'Exit 12.'));
    expect(transcribed(shell.state, 'c1')).toBe(true);
    expect(callerWords(shell.state, 'c1')).toBe('Exit 12.');
    expect(isAwaited(shell.state, 'c1')).toBe(false);
    // A name every object has is not a line.
    expect(transcribed(shell.state, 'constructor')).toBe(false);
    expect(callerWords(shell.state, 'toString')).toBeUndefined();
  });
});

describe('timers', () => {
  it('arms one for a caller line as it is spoken, and clears it when the words arrive', () => {
    const shell = greeted();
    expect(TRANSCRIPT_WAIT_MS).toBe(8_000);
    expect(shell.send(turn('c1', 1))).toEqual([{ type: 'timer.arm', name: 'line:c1', ms: 8_000 }]);
    expect(shell.timers).toEqual(new Set(['line:c1']));

    expect(shell.send(words('c1', 'Exit 12.'))[0]).toEqual({ type: 'timer.clear', name: 'line:c1' });
    expect(shell.timers.size).toBe(0);
  });

  it('tells the lines apart by name', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(turn('c2', 2));
    expect(shell.timers).toEqual(new Set(['line:c1', 'line:c2']));

    shell.send(words('c2', 'Exit 12.'));
    expect(shell.timers).toEqual(new Set(['line:c1']));
  });

  it('arms none for a receptionist line', () => {
    const shell = new Shell();
    expect(shell.send(begins('a1', 1))).toEqual([]);
    expect(shell.send(begins('filler-1'))).toEqual([]);
  });

  it('arms one once for a line, however often its turn is reported', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    expect(shell.send(turn('c1', 1))).toEqual([]);
    expect(shell.state.lines).toHaveLength(1);
  });

  it('neither arms nor clears one for words that come with no turn before them', () => {
    const shell = greeted();
    const effects = shell.send(words('c1', 'Exit 12.'));

    expect(types(effects)).toEqual(['caller.words', 'judge.callerLine', 'write.callerLine']);
  });

  it('never clears one that fired', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    const effects = shell.fire('c1');

    expect(types(effects)).toEqual(['trail', 'caller.words']);
    expect(effects).toContainEqual({ type: 'caller.words', key: 'c1', text: null, turn: 1 });
    // Nor at the end of the call.
    expect(shell.send({ type: 'teardown' })).toEqual([]);
  });

  it('ignores one that goes off for a line that has its words, or for no line of its own', () => {
    const shell = greeted();
    shell.send(begins('a1', 0));
    shell.send(turn('c1', 1));
    shell.send(words('c1', 'Exit 12.'));
    const before = shell.state;

    // A timer the shell failed to stop, one for a receptionist line, and one that is not this machine's.
    for (const name of ['line:c1', 'line:a1', 'line:c9', 'filler']) {
      const result = once(shell.state, { type: 'timer.fired', at: 0, name });
      expect(result.effects).toEqual([]);
      expect(result.state).toBe(before);
    }
  });

  it('clears those still running when the call ends', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(turn('c2', 2));
    shell.fire('c1');

    const effects = shell.send({ type: 'teardown' });
    expect(effects.filter((effect) => effect.type === 'timer.clear')).toEqual([{ type: 'timer.clear', name: 'line:c2' }]);
    expect(shell.timers.size).toBe(0);
  });
});

describe('purity', () => {
  it('leaves the state it was given as it was, and shares what did not change', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    shell.send(begins('a1', 1));
    const before = shell.state;
    const copy = structuredClone(before);

    const result = step(before, { type: 'reply.settled', at: 0, key: 'a1', text: 'Where is the vehicle?', stopped: null, bytesPlayed: 1600, bytesReceived: 1600, heardMs: 200, audioMs: 200, synthetic: false, requestedFor: 'caller-turn' });
    expect(before).toEqual(copy);
    expect(result.state).not.toBe(before);
    expect(result.state.lines).not.toBe(before.lines);
    // Nothing was written, nothing transcribed: those parts are the same objects.
    expect(result.state.callerText).toBe(before.callerText);
    expect(result.state.replies).toBe(before.replies);
  });

  it('gives back the very state it was given when an event changes nothing', () => {
    const shell = greeted();
    shell.send(turn('c1', 1));
    const state = shell.state;

    expect(step(state, { type: 'flush', at: 0 }).state).toBe(state);
    expect(step(state, { type: 'timer.fired', at: 0, name: 'line:c2' }).state).toBe(state);
    expect(step(state, { type: 'callerLine.saved', at: 0, key: 'c1', ended: true }).state).toBe(state);
    expect(step(state, { type: 'reply.expected', at: 0, key: 'c1' }).state).toBe(state);
  });

  it('takes no notice of when an event happened', () => {
    const state = greeted().state;
    const early = step(state, { type: 'caller.turn', at: 1, key: 'c1', turn: 1 });
    const late = step(state, { type: 'caller.turn', at: 999_999, key: 'c1', turn: 1 });

    expect(late).toEqual(early);
  });

  it('starts every call with nothing', () => {
    expect(initialTranscript()).toEqual({ lines: [], callerText: {}, replies: {}, heardQuestions: {}, patient: false });
    expect(initialTranscript()).not.toBe(initialTranscript());
  });
});

describe('any order of events', () => {
  /** A fixed, simple generator: the same seed gives the same call. */
  function generator(seed: number): () => number {
    let value = seed >>> 0;
    return () => {
      value = (Math.imul(value, 1_664_525) + 1_013_904_223) >>> 0;
      return value / 2 ** 32;
    };
  }

  interface Spoken {
    index: number;
    key: string;
    speaker: 'customer' | 'ai';
    /** Brings the line's text, or settles that it has none. Returns what should be written for it, if anything. */
    deliver: () => string | null;
    /** Its text has been sent in, or it has been given up. */
    delivered: boolean;
    /** What should be written for it; null for nothing. Known once delivered. */
    expected: string | null;
  }

  /**
   * One made-up call: lines spoken in order, their texts arriving in any
   * order after them (or never), then the end of the call. Checked as it
   * goes and at the end.
   */
  function playOut(seed: number): void {
    const random = generator(seed);
    const chance = (p: number) => random() < p;
    const shell = new Shell();
    const spoken: Spoken[] = [];
    const waiting: Spoken[] = [];
    const count = 6 + Math.floor(random() * 14);
    let turns = 0;
    let scriptKept = 0;

    // As each line is written: later than every line written before it, never
    // twice, with the text it should have, and with nothing before it still waited for.
    const writtenKeys: string[] = [];
    shell.watch = (effect) => {
      if (effect.type !== 'write.callerLine' && effect.type !== 'write.replyLine') return;
      const line = spoken.find((candidate) => candidate.key === effect.key);
      expect(line, `seed ${seed}: ${effect.key} was never spoken`).toBeDefined();
      expect(writtenKeys, `seed ${seed}: ${effect.key} written twice`).not.toContain(effect.key);
      const last = writtenKeys.at(-1);
      if (last !== undefined) expect(spoken.find((candidate) => candidate.key === last)!.index, `seed ${seed}: ${effect.key} written out of order`).toBeLessThan(line!.index);
      for (const earlier of spoken.slice(0, line!.index)) {
        expect(earlier.delivered || !isAwaited(shell.state, earlier.key), `seed ${seed}: ${effect.key} written while ${earlier.key} was waited for`).toBe(true);
      }
      expect(`${effect.type === 'write.callerLine' ? 'caller' : 'ai'}: ${effect.text}`, `seed ${seed}`).toBe(line!.expected);
      writtenKeys.push(effect.key);
    };

    const deliver = (line: Spoken) => {
      line.delivered = true;
      // Each sets what should be written before its event goes in: the line may be written in that very step.
      line.expected = line.deliver();
    };

    /** `counted`: the line's turn is counted before its words come, so a timer runs for it. */
    function speakCaller(index: number, counted: boolean): Spoken {
      const key = `c${index}`;
      const said = `said ${index}`;
      const line: Spoken = { index, key, speaker: 'customer', delivered: false, expected: null, deliver: () => null };
      const sendWords = (text: string | null, echo: boolean, expected: string | null) => {
        line.expected = expected;
        // Now and then the rest of the call, on hearing the words, settles a reply that is under way.
        if (chance(0.3)) {
          const reply = waiting.find((candidate) => candidate.speaker === 'ai');
          if (reply) {
            shell.onWords = () => {
              waiting.splice(waiting.indexOf(reply), 1);
              deliver(reply);
            };
          }
        }
        shell.send(words(key, text, echo));
        shell.onWords = null;
        return expected;
      };
      const roll = random();
      const fate =
        roll < 0.5
          ? () => sendWords(said, false, `caller: ${said}`)
          : roll < 0.6
            ? () => sendWords(null, false, null)
            : roll < 0.7
              ? () => sendWords(said, true, null)
              : roll < 0.78
                ? () => {
                    scriptKept += 1;
                    return sendWords(`${said} ہائی وے`, false, `caller: ${said}`);
                  }
                : roll < 0.85
                  ? () => sendWords('السلام علیکم', false, null)
                  : counted
                    ? () => {
                        shell.fire(key);
                        return null;
                      }
                    : // No timer runs for a line with no turn: its transcription fails instead.
                      () => sendWords(null, false, null);
      line.deliver = fate;
      return line;
    }

    function speakReply(index: number): Spoken {
      const key = `a${index}`;
      const said = `reply ${index}?`;
      const filler = chance(0.2);
      shell.send(filler ? begins(key) : begins(key, turns));
      const line: Spoken = { index, key, speaker: 'ai', delivered: false, expected: null, deliver: () => null };
      const settle = (text: string, over: Partial<Timeless<ReplySettled>>, expected: string | null) => {
        line.expected = expected;
        shell.send(settles(key, text, { ...(filler ? recording : {}), ...over }));
        return expected;
      };
      const roll = random();
      line.deliver =
        roll < 0.5
          ? () => settle(said, {}, `ai: ${said}`)
          : roll < 0.7
            ? () => settle(said, { stopped: 'interrupted', bytesPlayed: 800, heardMs: 100 }, `ai: ${said} [interrupted]`)
            : roll < 0.8
              ? () => settle(said, { stopped: 'stale', bytesPlayed: 0, heardMs: 0 }, null)
              : roll < 0.9
                ? () => settle(said, { greeting: 'as-stored' }, null)
                : () => settle('', { bytesPlayed: 0, bytesReceived: 0, heardMs: 0, audioMs: 0 }, null);
      return line;
    }

    let next = 0;
    while (next < count || waiting.length > 0) {
      // Some calls end with lines still waited for.
      if (next > count / 2 && chance(0.04)) break;
      if (next < count && (waiting.length === 0 || chance(0.5))) {
        const index = next++;
        if (chance(0.5)) {
          const counted = !chance(0.15);
          const line = speakCaller(index, counted);
          spoken.push(line);
          if (!counted) {
            // Words that come with no turn before them: spoken and transcribed in one go.
            deliver(line);
          } else {
            turns += 1;
            shell.send(turn(line.key, turns));
            waiting.push(line);
          }
        } else {
          const line = speakReply(index);
          spoken.push(line);
          waiting.push(line);
        }
      } else {
        const [line] = waiting.splice(Math.floor(random() * waiting.length), 1);
        // A timer can only fire for a line whose turn was counted; every caller line waiting here had one.
        deliver(line!);
      }
    }

    const leftWaiting = [...waiting];
    shell.send({ type: 'teardown' });

    // Nothing is waited for, nothing is queued, no timer is left running.
    expect(shell.state.lines, `seed ${seed}`).toEqual([]);
    expect(awaited(shell.state), `seed ${seed}`).toEqual([]);
    expect(shell.timers.size, `seed ${seed}`).toBe(0);
    // Every line that had text was written, in speaking order; a line given up at the end was not.
    const expected = spoken.filter((line) => line.delivered && line.expected !== null).map((line) => line.expected);
    expect(written(shell.log), `seed ${seed}`).toEqual(expected);
    // Every caller line with nothing written has its reason on the trail, once.
    const callers = spoken.filter((line) => line.speaker === 'customer');
    const silent = callers.filter((line) => !line.delivered || line.expected === null).length;
    expect(dropped(shell.log), `seed ${seed}`).toHaveLength(silent + scriptKept);
    expect(dropped(shell.log).filter((payload) => payload.reason === 'teardown'), `seed ${seed}`).toHaveLength(leftWaiting.filter((line) => line.speaker === 'customer').length);
    // And the end of the call can come twice without a second word.
    expect(shell.send({ type: 'teardown' }), `seed ${seed}`).toEqual([]);
  }

  it('writes lines in speaking order, each at most once, and leaves nothing waited for after teardown', () => {
    for (let seed = 1; seed <= 400; seed += 1) playOut(seed);
  });

  it('plays the same call out the same way twice', () => {
    const run = (seed: number) => {
      const random = generator(seed);
      const shell = new Shell();
      for (let index = 0; index < 30; index += 1) {
        const key = `k${Math.floor(random() * 6)}`;
        const roll = random();
        if (roll < 0.25) shell.send(turn(key, index));
        else if (roll < 0.5) shell.send(words(key, roll < 0.4 ? `said ${index}` : null, roll > 0.45));
        else if (roll < 0.7) shell.send(begins(`a${key}`, index));
        else if (roll < 0.9) shell.send(settles(`a${key}`, `reply ${index}`));
        else if (shell.timers.has(lineTimer(key))) shell.fire(key);
      }
      shell.send({ type: 'teardown' });
      return { log: shell.log, state: shell.state };
    };

    for (let seed = 1; seed <= 50; seed += 1) {
      const first = run(seed);
      expect(run(seed)).toEqual(first);
      // Whatever came in, in whatever order, the end of the call leaves nothing behind.
      expect(first.state.lines).toEqual([]);
    }
  });
});
