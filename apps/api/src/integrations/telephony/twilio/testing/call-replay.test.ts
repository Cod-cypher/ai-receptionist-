import 'reflect-metadata';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SlotValues } from '@towai/shared';

import { describeIntake } from '../../../../conversation/intake';
import { determineNextAction } from '../../../../conversation/next-action';
import { initialContext } from '../../../../conversation/types';
import {
  JOURNAL_VERSION,
  MemoryJournalSink,
  parseJournal,
  serializeJournal,
  type JournalEntry,
  type JournalHeader,
  type JournalSettings,
  type ParsedJournal,
} from '../../../realtime/journal/call-journal';
import type { SttProvider, SttSession, SttSessionCallbacks } from '../../../stt/stt-provider.interface';
import { RealtimeVoiceGateway } from '../realtime-voice.gateway';
import { FakeConversation, FakeTwilioSocket, settle } from './call-fakes';
import { compareJournals, describeDifference, replayJournal, type ReplayResult } from './replay';
import { PLAIN_TOW, runSimulatedCall } from './simulated-call';

/**
 * A recorded call, run through the gateway again, must do the same things.
 *
 *  - The comparison itself, on entries written by hand.
 *  - The replay's stand-ins for Twilio, the model and the backend, on a
 *    small journal written by hand.
 *  - The round trip: a call driven here with the fakes, journalled, written
 *    out and read back as a file would be, replayed, and compared. Two calls
 *    that have little in common.
 *  - Every journal kept in apps/api/test/journals.
 *  - With CALL_JOURNAL_FILE set (`npm run call:replay`), that one journal
 *    and nothing else.
 */

/** apps/api/test/journals: recorded calls kept as tests. Journals of real calls hold names and numbers and are not kept there. */
const JOURNALS = resolve(__dirname, '../../../../../test/journals');
const ONE_FILE = process.env.CALL_JOURNAL_FILE?.trim() || null;

/** A replay of a long call feeds tens of thousands of frames. */
const REPLAY_TIMEOUT_MS = 120_000;

beforeAll(() => {
  // The gateway logs every call it handles; none of it is what these tests are about.
  Logger.overrideLogger(false);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Fails with where the replay parted from the recording, in words. */
function expectSame(result: ReplayResult): void {
  if (result.comparison.same) return;
  throw new Error(describeDifference(result.recorded.entries, result.replayed.entries, { notes: result.notes }));
}

/**
 * How far a duration may be out in the replay of a journal read from a file.
 * A call recorded on a real clock (a phone call, a live eval run) has the
 * gateway reading the clock between two journal entries, and on about half
 * of such calls one of those reads fell a millisecond after the entry before
 * it. Nothing in the journal says so, so the figure the gateway worked out
 * from it (`askedMs`, `endpointMs`) comes out a millisecond different in
 * the replay. 0 here holds such journals to the millisecond, and fails them.
 */
const REAL_CLOCK_SLACK_MS = 2;

/**
 * How far it may be out when real time passed while the gateway was handling
 * one input. A replay handles an input in no time at all; the machine that
 * recorded the call did not. On the first live sessions replayed (three eval
 * runs, two at a time on one laptop, 22 November 2026) every output and
 * timer was the same, in the same order, with the same data, and two of the
 * three had figures out: one by 4 ms, and one by 93 ms, where the first
 * caller line of the process was read by code never run before (regular
 * expressions not yet compiled) between two reads of the clock. Each of
 * these is tried in turn, and the first that fits is reported with the
 * verdict. Beyond the last, the replay has parted from the recording and
 * the test fails. The cure is for the gateway to read the clock once for
 * each input; until then a figure worked out inside one handler can differ.
 */
const BUSY_MACHINE_SLACKS_MS = [5, 10, 25, 50, 100, 250];

/**
 * The same, for a journal read from a file: the same outputs and timers in
 * the same order with the same data, exactly, or with its durations and
 * times within what a real clock and a busy machine put them out by.
 * Returns what to say of it.
 */
function expectSameAsRecorded(result: ReplayResult): string {
  const { recorded, replayed, notes } = result;
  if (result.comparison.same) return describeDifference(recorded.entries, replayed.entries);
  const exact = describeDifference(recorded.entries, replayed.entries, { before: 0 }).split('\n').slice(1).join('\n');
  const options = { clockSlackMs: REAL_CLOCK_SLACK_MS, notes };
  if (compareJournals(recorded.entries, replayed.entries, options).same) {
    return `${describeDifference(recorded.entries, replayed.entries, options)}\nNot to the millisecond: the call was recorded on a real clock, read between two entries. The first figure that is out:\n${exact}`;
  }
  for (const clockSlackMs of BUSY_MACHINE_SLACKS_MS) {
    const late = { clockSlackMs, notes };
    if (!compareJournals(recorded.entries, replayed.entries, late).same) continue;
    return (
      `${describeDifference(recorded.entries, replayed.entries, late)}\n` +
      `The decisions are the recording's; some of its figures are not. Durations and times are out by up to ${clockSlackMs} ms: on the machine that recorded the call, real time passed while one input was being handled, and in a replay none does. The first figure that is out:\n${exact}`
    );
  }
  throw new Error(describeDifference(recorded.entries, replayed.entries, options));
}

const SETTINGS: JournalSettings = { wordsWaitMs: 0, speakFirst: false, liveWords: false, fillers: false, gate: false, greetings: false, judge: false };

/** Entries as a journal numbers them, from the parts that matter to a test. */
function entries(...parts: Array<[dir: 'in' | 'out', source: JournalEntry['source'], name: string, data?: unknown, t?: number]>): JournalEntry[] {
  return parts.map(([dir, source, name, data = {}, t = 1_000], seq) => ({ seq, t, dir, source, name, data }));
}

describe.skipIf(ONE_FILE)('comparing a replay with its recording', () => {
  const recorded = entries(
    ['in', 'twilio', 'start', { streamSid: 'MZ1' }],
    ['out', 'call', 'businessConfig.load', { args: {} }],
    ['in', 'result', 'businessConfig.load', { of: 1, value: { flow: {} } }, 1_020],
    ['out', 'model', 'requestResponse', { request: { reason: 'greeting', tag: '1' } }, 1_020],
    ['out', 'twilio', 'media', { item: 'a1', bytes: 160 }, 1_500],
    ['out', 'twilio', 'mark', { name: 'p1' }, 1_500],
    ['in', 'timer', 'noInput', {}, 8_500],
    ['out', 'model', 'requestResponse', { request: { reason: 'silence-check', tag: '2' } }, 8_500],
  );
  const copy = () => recorded.map((entry) => ({ ...entry }));

  it('finds two journals the same when the outputs and timer firings agree', () => {
    const comparison = compareJournals(recorded, copy());
    expect(comparison).toEqual({ same: true, counts: { recorded: 6, replayed: 6, matched: 6 } });
    expect(describeDifference(recorded, copy())).toMatch(/^The replay did what the recording did: 6 outputs and timer firings/);
  });

  it('does not compare the inputs, which were given and not done', () => {
    const replayed = copy();
    replayed[0] = { ...replayed[0]!, data: { streamSid: 'another' } };
    replayed[2] = { ...replayed[2]!, t: 1_019 };
    expect(compareJournals(recorded, replayed).same).toBe(true);
  });

  it('reads a journal that has been through a file as the one still in memory', () => {
    const inMemory = entries(['out', 'model', 'addNote', { text: 'x', pinned: false, note: undefined }]);
    const fromFile = parseJournal(serializeJournal({ header: { journal: JOURNAL_VERSION, callId: null, businessId: null, startedAt: 0, settings: SETTINGS }, entries: inMemory })).entries;
    expect(compareJournals(fromFile, inMemory).same).toBe(true);
  });

  it('finds data that differs, and says where', () => {
    const replayed = copy();
    replayed[3] = { ...replayed[3]!, data: { request: { reason: 'greeting', tag: '7' } } };
    const comparison = compareJournals(recorded, replayed);

    expect(comparison.same).toBe(false);
    expect(comparison.firstDifference).toEqual({ index: 1, recorded: recorded[3], replayed: replayed[3] });
    expect(comparison.counts).toEqual({ recorded: 6, replayed: 6, matched: 1 });

    const text = describeDifference(recorded, replayed);
    expect(text).toContain('parted from the recording at entry 2 of the 6 compared');
    expect(text).toContain('Both did, just before:');
    expect(text).toContain('-> call businessConfig.load');
    expect(text).toMatch(/Recorded: .*"tag":"1"/);
    expect(text).toMatch(/Replayed: .*"tag":"7"/);
    expect(text).toContain('the data differs at request.tag');
  });

  it('finds an output made at another time', () => {
    const replayed = copy();
    replayed[4] = { ...replayed[4]!, t: 1_540 };
    const comparison = compareJournals(recorded, replayed);

    expect(comparison.firstDifference?.index).toBe(2);
    expect(describeDifference(recorded, replayed)).toContain('the time differs: recorded at 1500, replayed at 1540 (+40 ms)');
  });

  it('finds another output in the place of the recorded one', () => {
    const replayed = copy();
    replayed[3] = { ...replayed[3]!, name: 'addNote', data: { text: 'x', pinned: true } };
    expect(describeDifference(recorded, replayed)).toContain('the recording has the model requestResponse output here, the replay the model addNote output');
  });

  it('finds a timer that fired in one and not in the other', () => {
    const replayed = copy().filter((entry) => entry.source !== 'timer');
    const comparison = compareJournals(recorded, replayed);

    expect(comparison.firstDifference).toEqual({ index: 4, recorded: recorded[6], replayed: replayed[6] });
    expect(describeDifference(recorded, replayed)).toContain('the recording has the noInput timer firing here, the replay the model requestResponse output');
  });

  it('finds a replay that stopped short', () => {
    const replayed = copy().slice(0, 6);
    const comparison = compareJournals(recorded, replayed);

    expect(comparison.same).toBe(false);
    expect(comparison.firstDifference).toEqual({ index: 4, recorded: recorded[6] });
    expect(comparison.counts).toEqual({ recorded: 6, replayed: 4, matched: 4 });
    const text = describeDifference(recorded, replayed);
    expect(text).toContain('Replayed:  nothing more: the replay stopped here');
    expect(text).toContain('the replay never made the noInput timer firing');
  });

  it('finds a replay that did more than the recording', () => {
    const extra: JournalEntry = { seq: 8, t: 8_500, dir: 'out', source: 'twilio', name: 'clear', data: {} };
    const replayed = [...copy(), extra];
    const comparison = compareJournals(recorded, replayed);

    expect(comparison.firstDifference).toEqual({ index: 6, replayed: extra });
    const text = describeDifference(recorded, replayed);
    expect(text).toContain('Recorded:  nothing more: the recording ends here');
    expect(text).toContain('the replay made the twilio clear output, which the recording does not have');
  });

  it('leaves the audio frames and marks out when only the decisions are compared', () => {
    // The same decisions, with the frame and its mark the other way round and a frame more.
    const replayed = [...copy().slice(0, 4), recorded[5]!, recorded[4]!, recorded[4]!, ...copy().slice(6)];

    expect(compareJournals(recorded, replayed).same).toBe(false);
    expect(compareJournals(recorded, replayed, { decisionsOnly: true })).toEqual({ same: true, counts: { recorded: 4, replayed: 4, matched: 4 } });
    // A decision that differs is still found.
    replayed[replayed.length - 1] = { ...replayed.at(-1)!, data: { request: { reason: 'goodbye' } } };
    expect(compareJournals(recorded, replayed, { decisionsOnly: true }).firstDifference?.index).toBe(3);
  });

  it('can allow a clock read a millisecond apart, for a call recorded on a real clock', () => {
    const real = entries(['out', 'call', 'callSession.logCallEvent', { args: { type: 'TURN_TIMING', payload: { turn: 2, stateMs: 41 } } }, 2_000]);
    const replayed = entries(['out', 'call', 'callSession.logCallEvent', { args: { type: 'TURN_TIMING', payload: { turn: 2, stateMs: 42 } } }, 2_001]);

    expect(compareJournals(real, replayed).same).toBe(false);
    expect(compareJournals(real, replayed, { clockSlackMs: 1 }).same).toBe(true);
    // Only times: a count that differs by one is a difference.
    const anotherTurn = entries(['out', 'call', 'callSession.logCallEvent', { args: { type: 'TURN_TIMING', payload: { turn: 3, stateMs: 41 } } }, 2_000]);
    expect(compareJournals(real, anotherTurn, { clockSlackMs: 1 }).same).toBe(false);
  });

  it('adds the replay\'s own notes to what it says of a difference', () => {
    const text = describeDifference(recorded, copy().slice(0, 2), { notes: ['The replay made call 2 to gate.admit; the recording has 1.'] });
    expect(text).toContain('Note: The replay made call 2 to gate.admit; the recording has 1.');
  });
});

/* -------------------------------------------------------------------------- */
/*  Calls to record                                                           */
/* -------------------------------------------------------------------------- */

const STARTED_AT = Date.UTC(2026, 10, 21, 15, 0, 0);
const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
const FACTS = { name: 'Liberty Towing', tone: 'calm', serviceAreas: [], services: [], emergencyContact: null, businessInstructions: null };

/** μ-law frames from the caller: full-scale (speech) or digital silence. */
const LOUD = Buffer.alloc(160, 0x00);
const QUIET = Buffer.alloc(160, 0xff);

/** What the backend would return for a call holding `values`. */
function backend(values: SlotValues, ended = false) {
  const ctx = initialContext({ customerPhone: '+18174098408', ...values });
  const plan = determineNextAction(ctx, { emergencyNumber: '911' });
  return { output: { state: describeIntake(ctx, plan) }, ended, outcome: null, plan };
}

/** A socket that reports the marks of dropped audio from inside the `clear`, as the eval harness's player does. */
class PlayerSocket extends FakeTwilioSocket {
  override send(data: string): void {
    super.send(data);
    if (data.startsWith('{"event":"clear"')) this.play();
  }
}

interface Rig {
  socket: FakeTwilioSocket;
  sink: MemoryJournalSink;
  model: () => FakeConversation;
  /** What the backend holds for the call: every operation answers with its state. */
  saved: SlotValues;
  callSession: Record<'applyIntakeOperation' | 'judgeCallerLine' | 'judgeReply' | 'appendAiTranscriptLine' | 'logCallEvent' | 'handleEvent', ReturnType<typeof vi.fn>>;
  transcriber: { callbacks: SttSessionCallbacks | null; open: () => void };
  /** Lets everything the gateway is waiting on come back. */
  rest: () => Promise<void>;
}

/** A gateway that keeps a journal, on the fakes, with the clock at the start of the call. */
function record(options: {
  wordsWaitMs?: number;
  speakFirst?: boolean;
  fillers?: boolean;
  recordedGreeting?: boolean;
  gate?: boolean;
  judge?: boolean;
  liveWords?: boolean;
  socket?: FakeTwilioSocket;
  /**
   * How long the backend takes to answer, as a database does: each kind of
   * work a different share of it, so answers come back in another order than
   * they were asked for, and between other things. Not given: at once.
   */
  backendMs?: number;
  /** The real clock and real timers, as on a live call. Not given: both faked, from `STARTED_AT`. */
  realClock?: boolean;
}): Rig {
  if (!options.realClock) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(STARTED_AT);
  }

  const { backendMs } = options;
  const answer = <T>(share: number, value: T): Promise<T> =>
    backendMs ? new Promise<T>((resolve) => setTimeout(() => resolve(value), Math.round(backendMs * share))) : Promise.resolve(value);

  let model: FakeConversation | null = null;
  const rig: Rig = {
    socket: options.socket ?? new FakeTwilioSocket(),
    sink: new MemoryJournalSink(),
    model: () => model!,
    saved: {},
    callSession: {
      applyIntakeOperation: vi.fn((_b: string, _c: string, op: { kind: string; slots?: SlotValues }) => {
        if (op.kind === 'update') Object.assign(rig.saved, op.slots);
        return answer(1, backend({ ...rig.saved }, op.kind === 'end'));
      }),
      judgeCallerLine: vi.fn(() => answer(4, null)),
      judgeReply: vi.fn(() => answer(2.5, null)),
      appendAiTranscriptLine: vi.fn(() => answer(0.6, undefined)),
      logCallEvent: vi.fn(() => answer(0.3, undefined)),
      handleEvent: vi.fn(() => answer(2, { reply: '', ended: true, state: 'ENDED', outcome: null })),
    },
    transcriber: { callbacks: null, open: () => undefined },
    // With a backend that takes time, its answers need the clock to move and the promises to run, turn about.
    rest: async () => {
      if (backendMs) await vi.advanceTimersByTimeAsync(backendMs * 6);
      await settle();
    },
  };

  const liveWords: SttProvider = {
    name: 'fake',
    open: (opened) =>
      new Promise<SttSession>((opening) => {
        rig.transcriber.callbacks = opened.callbacks;
        rig.transcriber.open = () => opening({ write: () => undefined, finish: async () => undefined, close: () => undefined });
      }),
  };
  const filler = { next: (kind?: string) => ({ text: kind === 'stall' ? 'One moment.' : 'Mm-hm.', audio: Buffer.alloc(2_400, 0xff) }) };

  const gateway = new RealtimeVoiceGateway(
    rig.callSession as never,
    { load: vi.fn(() => answer(1.5, { flow: { facts: FACTS } })) } as never,
    ({ instructions, callbacks, transcriptionPrompt }) => (model = new FakeConversation(instructions, callbacks, transcriptionPrompt)),
    options.fillers ? { ...filler, forCall: () => filler } : undefined,
    options.judge ? { judgeOverlap: async () => null } : undefined,
    options.gate
      ? { admit: async () => ({ ok: true as const, call: { businessId: 'biz-1', callId: 'call-1', callerNumber: '+18174098408', greeting: GREETING } }) }
      : undefined,
    options.recordedGreeting
      ? { get: (text: string) => ({ text, audio: Buffer.alloc(8_000, 0xff) }), record: async () => null }
      : undefined,
    options.wordsWaitMs ?? 0,
    options.liveWords ? liveWords : null,
    options.speakFirst ?? false,
    rig.sink,
  );
  gateway.handleConnection(rig.socket as never);
  return rig;
}

/** Time passes on the call: the timers due in it fire. */
const pass = (ms: number) => vi.advanceTimersByTime(ms);

/** The caller's audio, a frame every 20 ms. */
function callerAudio(rig: Rig, frame: Buffer, ms: number): void {
  for (let i = 0; i < ms / 20; i += 1) {
    rig.socket.fromTwilio({ event: 'media', streamSid: 'MZ1', media: { payload: frame.toString('base64') } });
    pass(20);
  }
}

/** The caller says something: speech, then the quiet that ends the turn, then its words some time after. */
async function callerSays(rig: Rig, itemId: string, text: string, options: { speechMs?: number; wordsAfterMs?: number } = {}): Promise<void> {
  const speechMs = options.speechMs ?? 800;
  rig.model().callbacks.onSpeechStarted();
  callerAudio(rig, LOUD, speechMs);
  callerAudio(rig, QUIET, 400);
  rig.model().callbacks.onSpeechStopped?.(speechMs + 400);
  rig.model().callbacks.onCallerTurn(itemId);
  await rig.rest();
  pass(options.wordsAfterMs ?? 420);
  rig.model().callbacks.onCallerTranscript(itemId, text);
  await rig.rest();
}

/** The receptionist's reply is played to the end: Twilio reports each mark as its audio goes by. */
async function heard(rig: Rig, ms = 600): Promise<void> {
  pass(ms);
  rig.socket.play();
  await rig.rest();
}

/** The journal the gateway kept, written out and read back as a file would be. */
function journalOf(rig: Rig): ParsedJournal {
  const journal = rig.sink.last;
  if (!journal) throw new Error('The gateway handed over no journal: it has not been torn down, or it keeps none.');
  return parseJournal(serializeJournal(journal));
}

const names = (recorded: ParsedJournal, dir: 'in' | 'out', source: string) =>
  recorded.entries.filter((entry) => entry.dir === dir && entry.source === source).map((entry) => entry.name);

/**
 * A caller with a breakdown: the greeting from a recording, a detail that is
 * saved with a tool call, a wait that a filler covers, a reply the caller
 * talks over and stops, and a hang-up in the middle of the next one.
 */
async function recordABreakdown(backendMs?: number): Promise<ParsedJournal> {
  const rig = record({ wordsWaitMs: 500, fillers: true, recordedGreeting: true, judge: true, backendMs });

  rig.socket.fromTwilio({
    event: 'start',
    streamSid: 'MZ1',
    start: { callSid: 'CA1', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING, callerNumber: '+18174098408', token: 'secret' } },
  });
  await rig.rest();
  await heard(rig, 1_000);

  // A detail, whose words come after the wait for them is over: saved by a tool call, then the next question.
  await callerSays(rig, 'c1', 'My truck broke down on I-95 and I need a tow.', { wordsAfterMs: 650 });
  pass(300);
  rig.model().callTools([
    { callId: 't1', name: 'update_call_information', arguments: { serviceType: 'tow', vehicleType: 'truck', vehicleCondition: 'broke down', location: 'I-95' } },
  ]);
  await rig.rest();
  pass(350);
  rig.model().say('a1', 'Where on I-95 are you, an exit number or a mile marker?', { chunks: 4 });
  await rig.rest();
  await heard(rig);

  // The model is slow to answer: a filler covers the wait, then the reply comes.
  await callerSays(rig, 'c2', 'How long is this going to take?', { speechMs: 600 });
  pass(1_500);
  await rig.rest();
  rig.model().say('a2', 'A driver is found as soon as we have your details. Can I get your name, and the number of the exit you are nearest to on the highway?', {
    chunks: 12,
    finish: false,
  });
  pass(300);
  rig.socket.play(4);
  await rig.rest();

  // The caller talks over it and keeps talking: the reply is stopped.
  rig.model().callbacks.onSpeechStarted();
  callerAudio(rig, LOUD, 900);
  await rig.rest();
  rig.model().callbacks.onResponseDone({ id: 'resp-3', status: 'cancelled', toolCalls: [] });
  pass(40);
  rig.socket.play();
  callerAudio(rig, QUIET, 400);
  rig.model().callbacks.onSpeechStopped?.(1_300);
  rig.model().callbacks.onCallerTurn('c3');
  await rig.rest();
  pass(450);
  rig.model().callbacks.onCallerTranscript('c3', "It's Mike, exit 42.");
  await rig.rest();
  rig.model().callTools([{ callId: 't2', name: 'update_call_information', arguments: { customerName: 'Mike', location: 'I-95, exit 42' } }]);
  await rig.rest();
  pass(280);
  rig.model().say('a3', 'Thanks, Mike. Is this the best number to reach you on?', { chunks: 5 });
  pass(200);
  rig.socket.play(2);
  await rig.rest();

  // And hangs up while it plays.
  pass(100);
  rig.socket.fromTwilio({ event: 'stop' });
  await rig.rest();
  rig.socket.close();
  await rig.rest();

  return journalOf(rig);
}

/**
 * A caller who goes quiet: a stream checked at the gate, a live transcriber
 * beside the session, the greeting spoken by the model, a short word over
 * the reply that it talks through, a silence the receptionist checks on, and
 * a call the backend ends, with the receptionist hanging up.
 */
async function recordAQuietCaller(): Promise<ParsedJournal> {
  const rig = record({ wordsWaitMs: 0, speakFirst: true, gate: true, liveWords: true, socket: new PlayerSocket() });

  rig.socket.fromTwilio({ event: 'start', streamSid: 'MZ2', start: { callSid: 'CA2', customParameters: { businessId: 'biz-1', callId: 'call-1', token: 'signed' } } });
  await rig.rest();
  pass(180);
  rig.transcriber.open();
  await rig.rest();
  pass(900);
  rig.model().say('g1', GREETING, { chunks: 10 });
  await rig.rest();
  await heard(rig, 2_100);

  // The live transcriber has the words before the turn ends.
  rig.model().callbacks.onSpeechStarted();
  callerAudio(rig, LOUD, 500);
  rig.transcriber.callbacks?.onInterimTranscript?.('I locked my keys');
  callerAudio(rig, LOUD, 300);
  rig.transcriber.callbacks?.onSettledSegment?.('I locked my keys in my car.');
  callerAudio(rig, QUIET, 300);
  rig.model().callbacks.onSpeechStopped?.(1_100);
  rig.model().callbacks.onCallerTurn('c1');
  await rig.rest();
  pass(60);
  rig.model().say('a1', "Oh no. What's going on with the car?", { chunks: 8, finish: false });
  pass(380);
  rig.model().callbacks.onCallerTranscript('c1', 'I locked my keys in my car.');
  await rig.rest();
  rig.socket.play(3);

  // "Yeah, yeah" over the question: playback pauses, the player reports the
  // marks of what it dropped, and the question carries on.
  rig.model().callbacks.onSpeechStarted();
  callerAudio(rig, LOUD, 400);
  callerAudio(rig, QUIET, 320);
  rig.model().callbacks.onSpeechStopped?.(720);
  rig.model().callbacks.onResponseDone({ id: 'resp-2', status: 'completed', toolCalls: [] });
  rig.model().callbacks.onCallerTurn('c2');
  await rig.rest();
  // The question was asked first, so what they said is saved now, in a reply of its own that says nothing.
  pass(150);
  rig.model().callbacks.onResponseStarted('resp-save', true, 'save-after', rig.model().lastRequest()?.tag);
  rig.model().callbacks.onResponseDone({
    id: 'resp-save',
    status: 'completed',
    toolCalls: [{ callId: 't0', name: 'update_call_information', arguments: JSON.stringify({ vehicleCondition: 'keys locked in the car' }) }],
  });
  await rig.rest();
  pass(250);
  rig.model().callbacks.onCallerTranscript('c2', 'Yeah.');
  await heard(rig, 900);
  pass(250);
  rig.model().say('a2', 'Is it locked with the engine running?', { chunks: 5 });
  await heard(rig, 1_100);

  // Then nothing: the receptionist asks whether they are still there.
  pass(7_200);
  await rig.rest();
  rig.model().say('a3', 'Are you still there?', { chunks: 3 });
  await heard(rig);

  // The caller wants to stop; the backend ends the call and the goodbye is said.
  await callerSays(rig, 'c3', 'Never mind, I found my spare key. Bye.', { speechMs: 700, wordsAfterMs: 300 });
  rig.model().callTools([{ callId: 't1', name: 'end_call', arguments: { reason: 'The caller no longer needs help.' } }]);
  await rig.rest();
  pass(500);
  rig.model().say('a4', 'Glad to hear it. Take care!', { chunks: 4 });
  await rig.rest();
  await heard(rig, 900);
  pass(25_000);
  await rig.rest();

  return journalOf(rig);
}

/** What each provider said of one caller line beside its words, as on the real call 4dbce454: the two disagreed. */
const HEARD = {
  // OpenAI's turn detector: its own count of the audio it was sent.
  onset: { audioStartMs: 9_180, itemId: 'c1' },
  end: { audioStartMs: 9_180, audioEndMs: 11_784, itemId: 'c1' },
  transcribed: { status: 'completed', raw: " He's not signing.\n", contentIndex: 0 },
  // The live transcriber: its own count, from another origin.
  interim: { confidence: 0.52, startMs: 8_900, endMs: 9_900, isFinal: false, speechFinal: false, words: [{ word: 'So', startMs: 9_310, endMs: 9_470, confidence: 0.52 }] },
  settled: {
    confidence: 0.68,
    startMs: 8_900,
    endMs: 11_020,
    isFinal: true,
    speechFinal: true,
    words: [
      { word: 'So', startMs: 9_310, endMs: 9_470, confidence: 0.71 },
      { word: "it's", startMs: 9_470, endMs: 9_700, confidence: 0.83 },
      { word: 'not', startMs: 9_700, endMs: 9_950, confidence: 0.97 },
      { word: 'static.', startMs: 9_950, endMs: 10_520, confidence: 0.41 },
    ],
  },
} as const;

/**
 * A caller says one line and hangs up, with a live transcriber listening.
 * `meta`: each provider's callbacks come with what it said beside the words,
 * as its client now passes it; without, they come as they always did.
 */
async function recordAHeardCaller(meta: boolean): Promise<ParsedJournal> {
  const rig = record({ wordsWaitMs: 0, liveWords: true });
  const model = () => rig.model().callbacks;
  const transcriber = () => rig.transcriber.callbacks!;

  rig.socket.fromTwilio({ event: 'start', streamSid: 'MZ4', start: { callSid: 'CA4', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING } } });
  await rig.rest();
  pass(180);
  rig.transcriber.open();
  await rig.rest();
  pass(600);
  rig.model().say('g1', GREETING, { chunks: 6 });
  await rig.rest();
  await heard(rig, 1_500);

  if (meta) model().onSpeechStarted({ ...HEARD.onset });
  else model().onSpeechStarted();
  callerAudio(rig, LOUD, 500);
  if (meta) transcriber().onInterimTranscript?.('So', { ...HEARD.interim, words: [...HEARD.interim.words] });
  else transcriber().onInterimTranscript?.('So');
  callerAudio(rig, LOUD, 900);
  if (meta) transcriber().onSettledSegment?.("So it's not static.", { ...HEARD.settled, words: [...HEARD.settled.words] });
  else transcriber().onSettledSegment?.("So it's not static.");
  if (meta) transcriber().onFinalTranscript("So it's not static.", 0.68, { ...HEARD.settled, words: [...HEARD.settled.words] });
  else transcriber().onFinalTranscript("So it's not static.", 0.68);
  callerAudio(rig, QUIET, 400);
  if (meta) model().onSpeechStopped?.(2_604, { ...HEARD.end });
  else model().onSpeechStopped?.(2_604);
  model().onCallerTurn('c1');
  await rig.rest();
  pass(440);
  if (meta) model().onCallerTranscript('c1', "He's not signing.", { ...HEARD.transcribed });
  else model().onCallerTranscript('c1', "He's not signing.");
  await rig.rest();
  rig.model().say('a1', 'Sorry, what happened with the car?', { chunks: 5 });
  await rig.rest();
  await heard(rig, 900);

  rig.socket.fromTwilio({ event: 'stop' });
  await rig.rest();
  return journalOf(rig);
}

/**
 * The start of the reply is playing when the caller says a word or two over
 * it: playback pauses and carries on. `echo`: when Twilio's report of the
 * marks it dropped arrives, at the same instant as the pause by the clock.
 */
async function recordAPause(echo: 'inside the clear' | 'after the gateway has dealt with the pause'): Promise<ParsedJournal> {
  const rig = record({ socket: echo === 'inside the clear' ? new PlayerSocket() : new FakeTwilioSocket() });

  rig.socket.fromTwilio({ event: 'start', streamSid: 'MZ3', start: { callSid: 'CA3', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING } } });
  await rig.rest();
  pass(700);
  rig.model().say('g1', GREETING, { chunks: 10, finish: false });
  pass(400);
  rig.socket.play(3);
  rig.model().callbacks.onSpeechStarted();
  // The frame that pauses playback is the last of these; the marks are reported with no time gone by.
  for (let i = 0; i < 20 && rig.socket.count('clear') === 0; i += 1) {
    rig.socket.fromTwilio({ event: 'media', streamSid: 'MZ3', media: { payload: LOUD.toString('base64') } });
    if (rig.socket.count('clear') === 0) pass(20);
  }
  rig.socket.play();
  pass(20);
  callerAudio(rig, QUIET, 400);
  rig.model().callbacks.onSpeechStopped?.(700);
  rig.model().callbacks.onResponseDone({ id: 'resp-1', status: 'completed', toolCalls: [] });
  await heard(rig, 2_000);
  rig.socket.fromTwilio({ event: 'stop' });
  await rig.rest();

  return journalOf(rig);
}

/**
 * A short call on the real clock, as a live one is recorded: real timers,
 * which fire late, a backend that answers a few milliseconds on, and the
 * clock read wherever the gateway reads it.
 */
async function recordOnTheRealClock(): Promise<ParsedJournal> {
  const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  const rig = record({ wordsWaitMs: 150, fillers: true, recordedGreeting: true, backendMs: 3, realClock: true });
  const frames = async (frame: Buffer, count: number) => {
    for (let i = 0; i < count; i += 1) {
      rig.socket.fromTwilio({ event: 'media', streamSid: 'MZ4', media: { payload: frame.toString('base64') } });
      await wait(20);
    }
  };

  rig.socket.fromTwilio({ event: 'start', streamSid: 'MZ4', start: { callSid: 'CA4', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING } } });
  await wait(60);
  rig.socket.play();
  await wait(30);

  rig.model().callbacks.onSpeechStarted();
  await frames(LOUD, 8);
  await frames(QUIET, 5);
  rig.model().callbacks.onSpeechStopped?.(260);
  rig.model().callbacks.onCallerTurn('c1');
  // Past the wait for the caller's words: its timer fires, on its own time.
  await wait(210);
  rig.model().callbacks.onCallerTranscript('c1', 'My truck broke down on I-95 and I need a tow.');
  await wait(40);
  rig.model().callTools([
    { callId: 't1', name: 'update_call_information', arguments: { serviceType: 'tow', vehicleType: 'truck', vehicleCondition: 'broke down', location: 'I-95' } },
  ]);
  await wait(70);
  rig.model().say('a1', 'Where on I-95 are you, an exit number or a mile marker?', { chunks: 4, finish: false });
  await wait(45);
  rig.socket.play(2);

  // The caller talks over it and takes the floor.
  rig.model().callbacks.onSpeechStarted();
  await frames(LOUD, 40);
  rig.model().callbacks.onResponseDone({ id: 'resp-2', status: 'cancelled', toolCalls: [] });
  rig.socket.play();
  await frames(QUIET, 4);
  rig.model().callbacks.onSpeechStopped?.(880);
  rig.model().callbacks.onCallerTurn('c2');
  await wait(60);
  rig.model().callbacks.onCallerTranscript('c2', 'Exit 42, northbound.');
  await wait(50);
  rig.socket.fromTwilio({ event: 'stop' });
  await wait(40);
  rig.socket.close();
  await wait(40);

  return journalOf(rig);
}

describe.skipIf(ONE_FILE)('the stand-ins for Twilio, the model and the backend', () => {
  const header = (settings: Partial<JournalSettings> = {}): JournalHeader => ({
    journal: JOURNAL_VERSION,
    callId: 'call-1',
    businessId: 'biz-1',
    startedAt: STARTED_AT,
    settings: { ...SETTINGS, ...settings },
  });
  const at = (ms: number) => STARTED_AT + ms;
  const START = { streamSid: 'MZ1', callSid: 'CA1', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING, callerNumber: '+18174098408' } };

  /**
   * The opening of a call, written by hand as the gateway journals it: the
   * greeting from a recording, the business loaded 35 ms later, the greeting
   * heard, the caller's first words, and Twilio's stop. What the gateway does
   * after the stop is left out.
   */
  const opening: ParsedJournal = {
    header: header({ greetings: true }),
    entries: entries(
      ['in', 'twilio', 'start', START, at(0)],
      ['out', 'call', 'greetings.get', { args: { text: GREETING } }, at(0)],
      ['in', 'result', 'greetings.get', { of: 1, value: { text: GREETING, audio: { bytes: 480 } } }, at(0)],
      ['out', 'twilio', 'media', { item: 'greeting', bytes: 160 }, at(0)],
      ['out', 'twilio', 'media', { item: 'greeting', bytes: 160 }, at(0)],
      ['out', 'twilio', 'media', { item: 'greeting', bytes: 160 }, at(0)],
      ['out', 'twilio', 'mark', { name: 'p1' }, at(0)],
      ['out', 'call', 'businessConfig.load', { args: {} }, at(0)],
      ['in', 'result', 'businessConfig.load', { of: 7, value: { flow: { facts: FACTS } } }, at(35)],
      ['out', 'model', 'addAssistantMessage', { text: GREETING }, at(35)],
      ['in', 'twilio', 'mark', { name: 'p1' }, at(700)],
      [
        'out',
        'call',
        'callSession.logCallEvent',
        { args: { type: 'AI_RESPONSE', payload: { text: GREETING, stopped: null, heardMs: 60, audioMs: 60, inReplyTo: 'greeting', greeting: true, turn: 0 } } },
        at(700),
      ],
      ['in', 'result', 'callSession.logCallEvent', { of: 11 }, at(712)],
      ['in', 'model', 'onSpeechStarted', {}, at(1_500)],
      ['in', 'twilio', 'media', { bytes: 160, rms: 9_000 }, at(1_500)],
      ['in', 'twilio', 'media', { bytes: 160, rms: 120 }, at(1_520)],
      ['in', 'model', 'onSpeechStopped', { durationMs: 400 }, at(1_900)],
      ['in', 'model', 'onCallerTurn', { itemId: 'c1' }, at(1_900)],
      ['out', 'call', 'callSession.applyIntakeOperation', { args: { op: { kind: 'state' }, meta: { callerTurn: 1 } } }, at(1_900)],
      ['in', 'twilio', 'stop', {}, at(2_000)],
    ),
  };

  it('does everything a journal written by hand says the gateway did, and then what follows', async () => {
    const result = await replayJournal(opening);

    // Every output written above was made again, in place and on time; the replay then went on to end the call.
    expect(result.comparison.counts).toMatchObject({ recorded: 9, matched: 9 });
    expect(result.comparison.firstDifference).toMatchObject({ index: 9, replayed: { dir: 'out', source: 'model', name: 'close', t: at(2_000) } });
    expect(result.comparison.firstDifference?.recorded).toBeUndefined();
    expect(result.replayed.entries.slice(0, opening.entries.length)).toEqual(opening.entries);
    expect(result.replayed.header).toEqual(opening.header);
  });

  it('returns what a collaborator that answers at once returned, with its audio as long as it was', async () => {
    const { replayed } = await replayJournal(opening);

    expect(replayed.entries[2]).toEqual(opening.entries[2]);
    // 480 bytes of greeting: three frames to Twilio and one mark.
    expect(replayed.entries.filter((entry) => entry.dir === 'out' && entry.source === 'twilio').map((entry) => entry.name)).toEqual(['media', 'media', 'media', 'mark']);
  });

  it('answers a call to the backend at the moment the journal has its answer', async () => {
    const { replayed } = await replayJournal(opening);

    expect(replayed.entries[7]).toMatchObject({ name: 'businessConfig.load', dir: 'out', t: at(0) });
    expect(replayed.entries[8]).toMatchObject({ source: 'result', name: 'businessConfig.load', t: at(35) });
    // The gateway went on only then: the conversation was opened with the business that came back.
    expect(replayed.entries[9]).toMatchObject({ source: 'model', name: 'addAssistantMessage', t: at(35) });
  });

  it('never answers a call the journal has no answer for', async () => {
    const { replayed, notes } = await replayJournal(opening);

    // The state was asked for as the caller's turn ended, and was still out when Twilio stopped the stream.
    expect(replayed.entries.filter((entry) => entry.source === 'result' && entry.name === 'callSession.applyIntakeOperation')).toEqual([]);
    // So the backend's work queued behind it, the end of the call among it, was never started.
    expect(replayed.entries.filter((entry) => entry.name === 'callSession.handleEvent')).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("hands the model's callbacks and Twilio's messages to the gateway, each frame as loud as it was", async () => {
    const { replayed } = await replayJournal(opening);
    const inputs = replayed.entries.filter((entry) => entry.dir === 'in' && entry.source !== 'result');

    expect(inputs.map((entry) => `${entry.source} ${entry.name}`)).toEqual([
      'twilio start',
      'twilio mark',
      'model onSpeechStarted',
      'twilio media',
      'twilio media',
      'model onSpeechStopped',
      'model onCallerTurn',
      'twilio stop',
    ]);
    expect(inputs.filter((entry) => entry.name === 'media').map((entry) => entry.data)).toEqual([
      { bytes: 160, rms: 9_000 },
      { bytes: 160, rms: 120 },
    ]);
    // The caller's turn reached the gateway: it asked the backend where the call stands.
    expect(replayed.entries[18]).toEqual(opening.entries[18]);
  });

  it('says so when the gateway asks for something the journal never had asked', async () => {
    // The same opening from a gateway that, when it was recorded, did not load the business.
    const without = opening.entries.filter((entry) => entry.name !== 'businessConfig.load').slice(0, 7);
    const result = await replayJournal({ header: opening.header, entries: without.map((entry, seq) => ({ ...entry, seq })) });

    expect(result.comparison.same).toBe(false);
    expect(result.comparison.firstDifference).toMatchObject({ index: 5, replayed: { source: 'call', name: 'businessConfig.load' } });
    expect(result.notes).toContain('The replay made call 1 to businessConfig.load; the recording has 0. It was left unanswered.');
  });

  it('says so when the journal has an answer the gateway never asks for', async () => {
    // Recorded with a gate at the door, and replayed by a gateway built without one.
    const gated: ParsedJournal = {
      header: header(),
      entries: entries(
        ['in', 'twilio', 'start', START, at(0)],
        ['out', 'call', 'gate.admit', { args: { callSid: 'CA1' } }, at(0)],
        ['in', 'result', 'gate.admit', { of: 1, value: { ok: false, reason: 'no such call' } }, at(4)],
        ['out', 'twilio', 'close', {}, at(4)],
        ['in', 'twilio', 'close', {}, at(4)],
      ),
    };
    const result = await replayJournal(gated);

    expect(result.comparison.same).toBe(false);
    expect(result.comparison.firstDifference).toMatchObject({ index: 0, recorded: { name: 'gate.admit' }, replayed: { name: 'businessConfig.load' } });
    expect(result.notes).toContain('The recording has a result of gate.admit (#2) that the replay never asked for.');
  });

  it('fires a timer when the journal says it fired, late as a real one is', async () => {
    // A stream that never said which call it carried: closed after ten seconds, four milliseconds late.
    const silent: ParsedJournal = {
      header: { ...header(), callId: null, businessId: null },
      entries: entries(['in', 'timer', 'start', {}, at(10_004)], ['out', 'twilio', 'close', {}, at(10_004)], ['in', 'twilio', 'close', {}, at(10_004)]),
    };
    const result = await replayJournal(silent);

    expectSame(result);
    expect(result.replayed.entries).toEqual(silent.entries);
    expect(result.notes).toEqual([]);
  });

  it('fires a timer the journal never fired when it falls due, so that it shows', async () => {
    // The same stream in a journal that has Twilio closing it after twelve seconds, and no timer.
    const result = await replayJournal({
      header: { ...header(), callId: null, businessId: null },
      entries: entries(['in', 'twilio', 'close', {}, at(12_000)]),
    });

    expect(result.comparison.same).toBe(false);
    expect(result.comparison.firstDifference).toEqual({ index: 0, replayed: { seq: 0, t: at(10_000), dir: 'in', source: 'timer', name: 'start', data: {} } });
  });

  it('says so when the journal has a timer firing and none is due', async () => {
    const result = await replayJournal({
      header: { ...header(), callId: null, businessId: null },
      entries: entries(['in', 'timer', 'start', {}, at(3_000)], ['out', 'twilio', 'close', {}, at(3_000)], ['in', 'twilio', 'close', {}, at(3_000)]),
    });

    expect(result.comparison.same).toBe(false);
    expect(result.notes[0]).toBe(`The recording has the start timer firing at ${at(3_000)} (#0); the replay had none due before ${at(10_000)}.`);
  });

  it('reports dropped marks from inside the clear, as a fake player does', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const recorded = await recordAPause('inside the clear');
    expectSame(await replayJournal(recorded));
    // Reported later, the marks no longer count as heard, and the gateway sends that audio again.
    expect((await replayJournal(recorded, { marksInsideClear: false })).comparison.same).toBe(false);
  });

  it('can report them after the gateway has dealt with the pause, which the journal cannot tell apart', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const recorded = await recordAPause('after the gateway has dealt with the pause');
    expectSame(await replayJournal(recorded, { marksInsideClear: false }));
    expect((await replayJournal(recorded)).comparison.same).toBe(false);
  });
});

describe.skipIf(ONE_FILE)('a recorded call, replayed', () => {
  it('does again what it did on a call with a tool call, a filler, an interruption and a hang-up', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const recorded = await recordABreakdown();

    // The call was what it was meant to be, or the replay proves little.
    expect(recorded.header).toMatchObject({ callId: 'call-1', businessId: 'biz-1', startedAt: STARTED_AT });
    expect(recorded.header.settings).toEqual({ wordsWaitMs: 500, speakFirst: false, liveWords: false, fillers: true, gate: false, greetings: true, judge: true });
    expect(JSON.stringify(recorded.entries[0])).not.toContain('secret');
    expect(names(recorded, 'out', 'call')).toEqual(expect.arrayContaining(['greetings.get', 'fillers.next', 'businessConfig.load', 'callSession.handleEvent']));
    expect(names(recorded, 'out', 'model')).toEqual(expect.arrayContaining(['addAssistantMessage', 'submitToolResults', 'cancelResponse', 'truncate', 'close']));
    expect(names(recorded, 'out', 'twilio')).toContain('clear');
    expect(names(recorded, 'in', 'timer')).toEqual(expect.arrayContaining(['wordsWait', 'filler']));
    expect(names(recorded, 'in', 'twilio')).toEqual(expect.arrayContaining(['start', 'media', 'mark', 'stop', 'close']));

    const result = await replayJournal(recorded);

    expectSame(result);
    expect(result.notes).toEqual([]);
    expect(result.comparison.counts.matched).toBeGreaterThan(300);
    // Entry for entry, inputs and results too, and nothing after.
    expect(serializeJournal(result.replayed)).toBe(serializeJournal(recorded));
    expect(vi.isFakeTimers()).toBe(false);
  });

  it('does again what it did on a call whose turns the gateway ended itself (AI_REALTIME_ENDPOINT=own)', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    // Silero's windows, Smart Turn's answers and the live transcriber's health are inputs: handed back as recorded.
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, endpoint: 'own', liveWords: true, providerMeta: true });
    const recorded = parseJournal(serializeJournal(call.journal!));
    expect(recorded.header.settings.endpoint).toBe('own');
    expect(recorded.entries.some((entry) => entry.source === 'turns' && entry.name === 'smartTurn')).toBe(true);
    expectSame(await replayJournal(recorded));
  });

  it('does again what it did on such a call when the live transcriber stalled and was connected again', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 2, endpoint: 'own', providerMeta: true, liveWords: { stallAtMs: 12_000 } });
    const recorded = parseJournal(serializeJournal(call.journal!));
    expect(recorded.entries.filter((entry) => entry.source === 'stt' && entry.name === 'opened').length).toBeGreaterThanOrEqual(2);
    expectSame(await replayJournal(recorded));
  });

  it('does again what it did on a call with a gate, a live transcriber, a silence and its own hang-up', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const recorded = await recordAQuietCaller();

    expect(recorded.header.settings).toEqual({ wordsWaitMs: 0, speakFirst: true, liveWords: true, fillers: false, gate: true, greetings: false, judge: false });
    expect(names(recorded, 'out', 'call')).toEqual(expect.arrayContaining(['gate.admit', 'callSession.applyIntakeOperation']));
    expect(names(recorded, 'in', 'stt')).toEqual(expect.arrayContaining(['opened', 'onInterimTranscript', 'onSettledSegment']));
    expect(names(recorded, 'in', 'timer')).toContain('noInput');
    expect(names(recorded, 'out', 'twilio')).toEqual(expect.arrayContaining(['clear', 'close']));
    expect(names(recorded, 'in', 'twilio')).toContain('close');
    // The player reported dropped marks from inside the clear: nothing lies between them in the journal.
    const cleared = recorded.entries.findIndex((entry) => entry.dir === 'out' && entry.name === 'clear');
    expect(recorded.entries[cleared + 1]).toMatchObject({ dir: 'in', source: 'twilio', name: 'mark', t: recorded.entries[cleared]!.t });

    const result = await replayJournal(recorded);

    expectSame(result);
    expect(result.notes).toEqual([]);
    expect(serializeJournal(result.replayed)).toBe(serializeJournal(recorded));
  });

  describe('what the providers say beside what the call uses (`meta`)', () => {
    const metaOf = (recorded: ParsedJournal, source: string, name: string) =>
      recorded.entries.filter((entry) => entry.dir === 'in' && entry.source === source && entry.name === name).map((entry) => (entry.data as { meta?: unknown }).meta);
    /**
     * What the model and the live transcriber reported, in order, with when
     * each came. Not the whole journal to the letter: the two transcribers
     * disagree on this call, so the judge is asked about both readings at
     * once, and a backend that answers in no time at all has both answers
     * back before the next thing is done, which a replay hands over one at a
     * time. What the gateway did is compared by `expectSame`.
     */
    const said = (journal: Pick<ParsedJournal, 'entries'>) =>
      journal.entries
        .filter((entry) => entry.dir === 'in' && (entry.source === 'model' || entry.source === 'stt'))
        .map(({ source, name, t, data }) => ({ source, name, t, data: (data ?? {}) as Record<string, unknown> }));
    /** A journal's entries with no `meta` in any of them, and no `t`: what was done, whatever was written beside it. */
    const withoutMeta = (recorded: ParsedJournal) =>
      recorded.entries.map(({ t: _t, data, ...entry }) => {
        const { meta: _meta, ...rest } = (data ?? {}) as Record<string, unknown>;
        return { ...entry, data: rest };
      });

    it('is in the journal as each provider gave it, and a call with it replays to the letter', { timeout: REPLAY_TIMEOUT_MS }, async () => {
      const recorded = await recordAHeardCaller(true);

      expect(metaOf(recorded, 'model', 'onSpeechStarted')).toEqual([HEARD.onset]);
      expect(metaOf(recorded, 'model', 'onSpeechStopped')).toEqual([HEARD.end]);
      expect(metaOf(recorded, 'model', 'onCallerTranscript')).toEqual([HEARD.transcribed]);
      expect(metaOf(recorded, 'stt', 'onInterimTranscript')).toEqual([HEARD.interim]);
      expect(metaOf(recorded, 'stt', 'onSettledSegment')).toEqual([HEARD.settled]);
      expect(metaOf(recorded, 'stt', 'onFinalTranscript')).toEqual([HEARD.settled]);
      // The transcript fields the call reads are where they were.
      const transcript = recorded.entries.find((entry) => entry.name === 'onCallerTranscript')!;
      expect(transcript.data).toMatchObject({ itemId: 'c1', text: "He's not signing." });
      const final = recorded.entries.find((entry) => entry.name === 'onFinalTranscript')!;
      expect(final.data).toMatchObject({ text: "So it's not static.", confidence: 0.68 });

      const result = await replayJournal(recorded);
      expectSame(result);
      expect(result.notes).toEqual([]);
      // Every word of either provider is in the replay's own journal as it was recorded, `meta` and all, at the same time.
      expect(said(result.replayed)).toEqual(said(recorded));
      expect(said(recorded).filter((entry) => 'meta' in entry.data)).toHaveLength(6);
    });

    it('changes nothing the call does: the same call without it is the same journal but for `meta`', { timeout: REPLAY_TIMEOUT_MS }, async () => {
      const withIt = await recordAHeardCaller(true);
      const without = await recordAHeardCaller(false);

      // No entry of the plain call has one, as on every journal kept before.
      expect(without.entries.some((entry) => 'meta' in ((entry.data ?? {}) as object))).toBe(false);
      expect(withoutMeta(withIt)).toEqual(withoutMeta(without));
      // And such a journal replays as it always did.
      const result = await replayJournal(without);
      expectSame(result);
      expect(result.notes).toEqual([]);
      expect(said(result.replayed)).toEqual(said(without));
    });
  });

  it.each([7, 23, 60, 140])('does again what it did when the backend took about %i ms over each answer', { timeout: REPLAY_TIMEOUT_MS }, async (backendMs) => {
    // Answers now come back later than they were asked for, out of order, and in between the caller's frames.
    const recorded = await recordABreakdown(backendMs);
    const results = recorded.entries.filter((entry) => entry.source === 'result');
    expect(results.some((entry) => entry.t > recorded.entries[(entry.data as { of: number }).of]!.t)).toBe(true);

    const result = await replayJournal(recorded);

    expectSame(result);
    expect(result.notes).toEqual([]);
    expect(serializeJournal(result.replayed)).toBe(serializeJournal(recorded));
  });

  it('does the same things again on a call recorded on the real clock, give or take the clock', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const recorded = await recordOnTheRealClock();
    expect(names(recorded, 'in', 'timer')).toContain('wordsWait');
    expect(names(recorded, 'out', 'model')).toEqual(expect.arrayContaining(['submitToolResults', 'cancelResponse', 'truncate']));

    // A machine busy with other work fires a timer later than the default allows for.
    const result = await replayJournal(recorded, { timerLateMs: 2_000 });

    // Every output and every timer, in the same order with the same data. Not
    // to the millisecond: the gateway read the clock between two entries, a
    // millisecond on from the first on about half of such calls, and the
    // journal cannot say when. See `replay.ts`.
    const options = { clockSlackMs: 25, notes: result.notes };
    expect(compareJournals(recorded.entries, result.replayed.entries, options).same, describeDifference(recorded.entries, result.replayed.entries, options)).toBe(true);
    expect(result.notes).toEqual([]);
    expect(result.replayed.entries.map((entry) => `${entry.dir} ${entry.source} ${entry.name}`)).toEqual(recorded.entries.map((entry) => `${entry.dir} ${entry.source} ${entry.name}`));
  });

  it('finds the difference when the recording is not what the gateway does', { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const recorded = await recordABreakdown();
    // As if the gateway had since changed what it asks of the model on the caller's second turn.
    const request = recorded.entries.filter((entry) => entry.dir === 'out' && entry.source === 'model' && entry.name === 'requestResponse')[1]!;
    (request.data as { request: { reason: string } }).request.reason = 'something-else';

    const result = await replayJournal(recorded);

    expect(result.comparison.same).toBe(false);
    expect(result.comparison.firstDifference?.recorded).toEqual(request);
    expect(describeDifference(result.recorded.entries, result.replayed.entries)).toContain('the data differs at request.reason');
  });

  it('puts the real clock and timers back when the replay fails', async () => {
    const broken: ParsedJournal = {
      header: { journal: JOURNAL_VERSION, callId: null, businessId: null, startedAt: STARTED_AT, settings: SETTINGS },
      // An input no journal has: the gateway is never reached, and the stand-in for Twilio throws.
      entries: entries(['in', 'twilio', 'start', { customParameters: { get businessId(): string { throw new Error('unreadable'); } } }, STARTED_AT]),
    };
    const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

    await expect(replayJournal(broken)).rejects.toThrow('unreadable');

    expect(globalThis.setTimeout).toBe(realSetTimeout);
    expect(globalThis.clearTimeout).toBe(realClearTimeout);
    expect(vi.isFakeTimers()).toBe(false);
    expect(Math.abs(Date.now() - STARTED_AT)).toBeGreaterThan(1_000);
  });
});

/* -------------------------------------------------------------------------- */
/*  Journals kept as files                                                    */
/* -------------------------------------------------------------------------- */

const read = (path: string) => parseJournal(readFileSync(path, 'utf8'));
const kept = existsSync(JOURNALS) ? readdirSync(JOURNALS).filter((name) => name.endsWith('.jsonl')).sort() : [];

describe.skipIf(ONE_FILE || kept.length === 0)('the journals kept in test/journals', () => {
  it.each(kept)('%s replays as it was recorded', { timeout: REPLAY_TIMEOUT_MS }, async (name) => {
    expectSameAsRecorded(await replayJournal(read(join(JOURNALS, name))));
  });
});

describe.runIf(ONE_FILE)('the journal named by CALL_JOURNAL_FILE', () => {
  it(`${ONE_FILE} replays as it was recorded`, { timeout: REPLAY_TIMEOUT_MS }, async () => {
    const said = expectSameAsRecorded(await replayJournal(read(ONE_FILE!)));
    // For the person who asked for this one replay (`npm run call:replay`).
    console.log(`\n${said}\n`);
  });
});
