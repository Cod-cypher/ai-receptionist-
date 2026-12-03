import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallEventType, type SlotValues } from '@towai/shared';

import { linearToMulaw } from '../../audio/g711';
import { checkReply } from '../../../conversation/guardrails';
import { describeIntake, type IntakeSnapshot } from '../../../conversation/intake';
import { determineNextAction } from '../../../conversation/next-action';
import { initialContext } from '../../../conversation/types';
import { NEEDS_REPLY, classifyCallerWords } from '../../realtime/caller-words';
import type { Filler } from '../../realtime/filler-bank';
import { CallJournal, MemoryJournalSink, serializeJournal, type JournalEntry, type JournalSink } from '../../realtime/journal/call-journal';
import type { SttProvider, SttSession, SttSessionCallbacks } from '../../stt/stt-provider.interface';
import { alreadySaidNote } from '../../realtime/openai-realtime-conversation';
import {
  BARGE_IN_VOICED_MS,
  FILLER_AFTER_REQUEST_MS,
  GUARDRAIL_STOPS_PER_TURN,
  HOLD_RESUME_SILENCE_MS,
  PATIENT_NO_INPUT_MS,
  PLAY_THROUGH_VOICED_MS,
  REPLY_STALL_LIMIT,
  REPLY_STALL_MS,
  UNFINISHED_WAIT_MS,
  RealtimeVoiceGateway,
  WORDS_WAIT_MS,
  heardPortion,
  questionWithSave,
  readWordsWait,
  transcriptLine,
} from './realtime-voice.gateway';
import { ACK_COVERS_MS, FILLER_WHEN_HELD_MS, WORDS_LATE_MS } from '../../realtime/kernel/reply';
import {
  ENDING_NOTE,
  NO_SECOND_ACK_INSTRUCTIONS,
  SAFE_FALLBACK_LINE,
  SELF_TALK_RECOVERY_INSTRUCTIONS,
  SILENCE_CHECK_LINE,
  NOT_CAUGHT_LINE,
  SILENCE_GOODBYE_INSTRUCTIONS,
  UNCONFIRMED_GOODBYE_INSTRUCTIONS,
  buildActionNote,
  unheardLine,
  buildReceptionistInstructions,
  confirmedGoodbyeLine,
  exactLineInstructions,
  greetingInstructions,
  guardrailRecoveryInstructions,
  SPELL_YOUR_NAME,
  heardNameSpeakFirstInstructions,
  nameSpeakFirstInstructions,
  redirectNote,
  remarkInstructions,
  replyInstructions,
  renderReadBack,
  saveAfterInstructions,
  saveHeardNameInstructions,
  saveNameInstructions,
  speakFirstInstructions,
  speakThenSaveInstructions,
  spellNameInstructions,
  spelledNameInstructions,
} from '../../realtime/realtime-instructions';

// The real classifier, watched: a test can hold it to its contract ("a line
// that carries any detail is a detail") whatever version of it is in place.
vi.mock('../../realtime/caller-words', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../realtime/caller-words')>();
  return { ...actual, classifyCallerWords: vi.fn(actual.classifyCallerWords) };
});

/**
 * Drives the chatgpt pipeline the way Twilio and gpt-realtime do, with both
 * replaced by fakes: the model converses and calls tools, and the gateway must
 * pin the backend's required action before each reply, bind tools to the
 * right call and caller turn, track what was heard, and stop replies that
 * break the rules or the priority order.
 */

import { FakeConversation, FakeTwilioSocket, settle } from './testing/call-fakes';
import type { TurnModelsOfTurn, TurnModelsProvider, TurnModelsShadow } from '../../realtime/turn-models';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * The vehicle's make and model, and its year, are each asked for once. These
 * calls are past both: a call made of saved values alone would otherwise be
 * asked them first, whatever the test is about.
 */
const VEHICLE_ASKED = { ASK_VEHICLE_DETAIL: { count: 1, turn: 0 }, ASK_VEHICLE_YEAR: { count: 1, turn: 0 } };

/** What the backend would return for a call holding `values`. */
function backend(values: SlotValues, options: { phoneConfirmed?: boolean } = {}) {
  const ctx = { ...initialContext({ customerPhone: '+18174098408', ...values }), asked: VEHICLE_ASKED, phoneConfirmed: options.phoneConfirmed ?? false };
  const plan = determineNextAction(ctx, { emergencyNumber: '911' });
  return { output: { state: describeIntake(ctx, plan) }, ended: false, outcome: null, plan };
}

const MIKE: SlotValues = { serviceType: 'vehicle towing', customerName: 'Mike', vehicleType: 'semi truck', vehicleCondition: 'broke down', location: 'I-95' };

/** From now on every state request returns the backend's view of `values`; other operations behave as before. */
function stateIs(values: SlotValues) {
  const previous = callSession.applyIntakeOperation.getMockImplementation()!;
  callSession.applyIntakeOperation.mockImplementation(async (b: string, c: string, op: { kind: string }, meta?: unknown) =>
    op.kind === 'state' ? backend(values) : previous(b, c, op, meta),
  );
}

let socket: FakeTwilioSocket;
let model: FakeConversation;
let order: string[];
/** Filler lines in the receptionist's voice; records which kind of line was asked for. */
let fillers: { next: ReturnType<typeof vi.fn>; forCall: ReturnType<typeof vi.fn>; line?: ReturnType<typeof vi.fn> };
/** A recording of every whole line said word for word, as the recorded-lines cache has them once warmed up. */
const recordedLines = () => vi.fn((text: string) => ({ text, audio: Buffer.alloc(1600, 0xff) }));
let businessConfig: { load: ReturnType<typeof vi.fn> };
/** Judges words said over the receptionist. Says nothing by default, so the word lists decide. */
let judge: { judgeOverlap: ReturnType<typeof vi.fn> };
let callSession: {
  applyIntakeOperation: ReturnType<typeof vi.fn>;
  judgeCallerLine: ReturnType<typeof vi.fn>;
  judgeReply: ReturnType<typeof vi.fn>;
  appendAiTranscriptLine: ReturnType<typeof vi.fn>;
  logCallEvent: ReturnType<typeof vi.fn>;
  handleEvent: ReturnType<typeof vi.fn>;
};

const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
const FACTS = { name: 'Liberty Towing', tone: 'calm', serviceAreas: [], services: [], emergencyContact: null, businessInstructions: null };

/** The receptionist's instructions for a call from `callerNumber`, in whatever words they are written. */
const promptFor = (callerNumber: string) => buildReceptionistInstructions({ facts: FACTS as never, callerNumber });

/** The backend's state for a call holding `values`. */
const stateOf = (values: SlotValues, options: { phoneConfirmed?: boolean } = {}) => backend(values, options).output.state;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  order = [];

  callSession = {
    applyIntakeOperation: vi.fn(async (_b: string, _c: string, op: { kind: string; text?: string }) => {
      if (op.kind === 'caller_speech') order.push(`caller: ${op.text}`);
      else if (op.kind !== 'state') order.push(op.kind);
      return { output: { ok: true }, ended: false, outcome: null, plan: null };
    }),
    judgeCallerLine: vi.fn(async () => null),
    judgeReply: vi.fn(async () => null),
    appendAiTranscriptLine: vi.fn(async (_b: string, _c: string, text: string) => {
      order.push(`ai: ${text}`);
    }),
    logCallEvent: vi.fn().mockResolvedValue(undefined),
    handleEvent: vi.fn().mockResolvedValue({ reply: '', ended: true, state: 'ENDED', outcome: null }),
  };
  businessConfig = {
    load: vi.fn().mockResolvedValue({ flow: { facts: FACTS } }),
  };

  judge = { judgeOverlap: vi.fn(async () => null) };
  fillers = { next: vi.fn(() => ({ text: 'One moment.', audio: Buffer.alloc(1600, 0xff) })), forCall: vi.fn(() => fillers) };
  connect();
});

/**
 * A gateway and a stream for one call. `wordsWaitMs`: how long the first
 * reply to a turn waits for the caller's words. 0, asking at once, unless a
 * test is about the wait, so a test can say what a reply is asked for with
 * as soon as the turn ends.
 */
function connect(
  options: {
    wordsWaitMs?: number;
    liveWords?: SttProvider;
    speakFirst?: boolean;
    transcript?: 'openai' | 'deepgram';
    patienceMs?: number;
    spellNames?: boolean;
    predict?: 'off' | 'end' | 'speech';
    release?: 'commit' | 'guarded';
    turnModels?: TurnModelsProvider;
  } = {},
) {
  const gateway = new RealtimeVoiceGateway(
    callSession as never,
    businessConfig as never,
    ({ instructions, callbacks, transcriptionPrompt }) => {
      model = new FakeConversation(instructions, callbacks, transcriptionPrompt);
      return model;
    },
    fillers,
    judge,
    undefined,
    undefined,
    options.wordsWaitMs ?? 0,
    options.liveWords,
    options.speakFirst ?? false,
    undefined,
    // Never the environment's: a test reads the transcript it names.
    options.transcript ?? 'openai',
    // Never the environment's either: a reply is made ahead of time only where a test asks for that.
    { patienceMs: options.patienceMs ?? 0, spellNames: options.spellNames ?? false, predict: options.predict ?? 'off', release: options.release ?? 'commit' },
    options.turnModels,
  );
  socket = new FakeTwilioSocket();
  gateway.handleConnection(socket as never);
}

afterEach(async () => {
  vi.useRealTimers();
  const actual = await vi.importActual<typeof import('../../realtime/caller-words')>('../../realtime/caller-words');
  vi.mocked(classifyCallerWords).mockImplementation(actual.classifyCallerWords);
});

async function startCall() {
  socket.fromTwilio({
    event: 'start',
    streamSid: 'MZ1',
    start: {
      callSid: 'CA1',
      customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING, callerNumber: '+18174098408' },
    },
  });
  await settle();
}

/** Greeting spoken and fully heard. */
async function greeted() {
  await startCall();
  model.say('greet', GREETING);
  socket.play();
  await settle();
}

/** The caller finishes a turn, and the backend's state for it is `values`. */
async function callerTurn(itemId: string, values: SlotValues | null = null) {
  if (values) nextStateIs(values);
  model.callbacks.onCallerTurn(itemId);
  await settle();
}

/**
 * The next state request, and only that, returns the backend's view of
 * `values`. Not the next operation of any kind: an ask the caller never
 * heard is taken back just before the state is read.
 */
function nextStateIs(values: SlotValues, result: ReturnType<typeof backend> = backend(values)) {
  const previous = callSession.applyIntakeOperation.getMockImplementation()!;
  let used = false;
  callSession.applyIntakeOperation.mockImplementation(async (b: string, c: string, op: { kind: string }, meta?: unknown) => {
    if (!used && op.kind === 'state') {
      used = true;
      return result;
    }
    return previous(b, c, op, meta);
  });
}

/** μ-law frames from the caller: full-scale (speech) or digital silence. */
const LOUD = Buffer.alloc(160, 0x00);
const QUIET = Buffer.alloc(160, 0xff);
function callerAudio(frame: Buffer, ms: number) {
  for (let i = 0; i < ms / 20; i += 1) {
    socket.fromTwilio({ event: 'media', streamSid: 'MZ1', media: { payload: frame.toString('base64') } });
  }
}

/** The caller says a short word over the receptionist, then goes quiet: too short to pause for, the reply plays through it. */
function briefOverlap() {
  model.callbacks.onSpeechStarted();
  callerAudio(LOUD, 200);
  callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
}

/** The caller says a word or two over the receptionist, then goes quiet: long enough to pause for, and the reply resumes. */
function pausedOverlap() {
  model.callbacks.onSpeechStarted();
  callerAudio(LOUD, 400);
  callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
}

describe('the realtime receptionist', () => {
  it('runs one conversation, and opens it with the stored greeting', async () => {
    await startCall();

    expect(model.instructions).toBe(promptFor('+18174098408'));
    expect(model.lastRequest()?.instructions).toContain(greetingInstructions(GREETING));
    expect(model.lastRequest()?.toolChoice).toBe('none');

    socket.fromTwilio({ event: 'media', media: { payload: Buffer.alloc(160).toString('base64') } });
    expect(model.appendAudio).toHaveBeenCalledTimes(1);
  });

  it('does not record the greeting twice when it is spoken as stored', async () => {
    await greeted();
    await settle();
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalled();
  });

  it('does not record the greeting twice when the caller speaks over it', async () => {
    // The real call: the stored greeting, then the same line again, "[interrupted]".
    await startCall();
    model.say('greet', GREETING, { chunks: 4, finish: false });
    socket.play(2);
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();

    expect(model.cancelResponse).toHaveBeenCalled();
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalled();
    // The interruption is still on record.
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.AI_RESPONSE,
      expect.objectContaining({ greeting: true, stopped: 'interrupted', text: GREETING }),
    );
  });

  it('records a greeting the model put in its own words', async () => {
    await startCall();
    model.say('greet', 'Hi, Liberty Towing here. What can I do for you?');
    socket.play();
    await settle();
    expect(callSession.appendAiTranscriptLine).toHaveBeenCalledWith('biz-1', 'call-1', 'Hi, Liberty Towing here. What can I do for you?');
  });

  it('opens one session per call, even if the stream start repeats', async () => {
    await startCall();
    const first = model;
    await startCall();

    expect(model).toBe(first);
    expect(first.requestResponse).toHaveBeenCalledTimes(1);
  });

  it('opens no session for a call that hung up while it was starting', async () => {
    model = null as unknown as FakeConversation;
    socket.fromTwilio({
      event: 'start',
      streamSid: 'MZ1',
      start: { callSid: 'CA1', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING } },
    });
    socket.fromTwilio({ event: 'stop' });
    await settle();

    expect(model).toBeNull();
  });

  it('closes the call\'s own socket, and nothing else, when its business cannot be loaded', async () => {
    // On a real deployment this rejection was uncaught: the process, and every
    // live call on it, would have ended with this one stream.
    model = null as unknown as FakeConversation;
    businessConfig.load.mockRejectedValueOnce(new Error('Business nope not found'));
    socket.fromTwilio({
      event: 'start',
      streamSid: 'MZ1',
      start: { callSid: 'CA1', customParameters: { businessId: 'nope', callId: 'call-1', greeting: GREETING } },
    });
    await settle();

    expect(socket.closed).toBe(true);
    expect(model).toBeNull();
    expect(callSession.handleEvent).toHaveBeenCalledWith('nope', 'call-1', { kind: 'HANGUP' }, expect.objectContaining({ phrase: false }));
  });

  it('ignores a media frame that carries no audio', async () => {
    await greeted();
    socket.fromTwilio({ event: 'media', media: { payload: 12345 } });
    socket.fromTwilio({ event: 'media', media: {} });
    await settle();

    expect(socket.closed).toBe(false);
    expect(model.appendAudio).not.toHaveBeenCalled();
  });

  describe('with a stream gate', () => {
    function gated(admit: ReturnType<typeof vi.fn>) {
      model = null as unknown as FakeConversation;
      const gateway = new RealtimeVoiceGateway(
        callSession as never,
        businessConfig as never,
        ({ instructions, callbacks }) => (model = new FakeConversation(instructions, callbacks)),
        undefined,
        judge,
        { admit },
        undefined,
        0,
      );
      socket = new FakeTwilioSocket();
      gateway.handleConnection(socket as never);
    }

    it('opens no session for a stream it cannot admit', async () => {
      // The socket is open to anyone who can reach the API; a business id
      // alone used to be enough to open a paid session on the platform's key.
      gated(vi.fn(async () => ({ ok: false, reason: 'the stream token is missing or wrong' })));
      await startCall();

      expect(socket.closed).toBe(true);
      expect(model).toBeNull();
      expect(callSession.handleEvent).not.toHaveBeenCalled();
    });

    it('takes the greeting and the caller\'s number from the call record, not from the socket', async () => {
      const admit = vi.fn(async () => ({
        ok: true,
        call: { businessId: 'biz-1', callId: 'call-1', callerNumber: '+15550001111', greeting: 'Liberty Towing, go ahead.' },
      }));
      gated(admit);
      socket.fromTwilio({
        event: 'start',
        streamSid: 'MZ1',
        start: {
          callSid: 'CA1',
          customParameters: { businessId: 'biz-1', callId: 'call-1', token: 'abc', greeting: 'Say something else.', callerNumber: '+19990000000' },
        },
      });
      await settle();

      expect(admit).toHaveBeenCalledWith({ businessId: 'biz-1', callId: 'call-1', callSid: 'CA1', token: 'abc' });
      expect(model.lastRequest()?.instructions).toContain(greetingInstructions('Liberty Towing, go ahead.'));
      expect(model.instructions).toBe(promptFor('+15550001111'));
      expect(model.instructions).not.toContain('+19990000000');
    });

    it('closes a socket that never says which call it carries', async () => {
      gated(vi.fn());
      vi.advanceTimersByTime(10_100);
      await settle();
      expect(socket.closed).toBe(true);
    });
  });
});

describe('the backend decides what comes next', () => {
  it('pins the required action to the conversation before every reply', async () => {
    await greeted();
    model.requestResponse.mockClear();

    await callerTurn('c1', MIKE);

    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, { callerTurn: 1 });
    expect(model.lastNote()).toContain('REQUIRED ACTION: ASK_LOCATION_DETAIL');
    // The state predates the caller's latest words, which are not known yet: save them first.
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true }));
    // The reply is requested only after the note is in place.
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.addNote.mock.invocationCallOrder[0]!).toBeLessThan(model.requestResponse.mock.invocationCallOrder[0]!);
  });

  it('counts caller turns from the audio and hands them to the tools', async () => {
    await greeted();
    await callerTurn('c1');
    await callerTurn('c2');

    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { callerIdConfirmed: true, callId: 'someone-else' } }]);
    await settle();

    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'update', slots: {}, callerIdConfirmed: true },
      // The first turn's words have not come: a save the call's words do not bear out is kept as not clearly heard.
      { callerTurn: 2, callerWordsMissing: true },
    );
    expect(model.submitToolResults).toHaveBeenCalledWith([{ callId: 'fc1', output: { ok: true } }], undefined, expect.objectContaining({ reason: 'tool-results' }));
  });

  it('sends the fresh required action back with tool results', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(MIKE));

    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { customerName: 'Mike' } }]);
    await settle();

    const [, note] = model.submitToolResults.mock.calls.at(-1)!;
    expect(note).toContain('REQUIRED ACTION: ASK_LOCATION_DETAIL');
  });

  it('sends the state once, in the note that is replaced each turn, not again in every tool result', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce({ ...backend(MIKE), output: { saved: { customerName: 'Mike' }, rejected: [], ...backend(MIKE).output } });

    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { customerName: 'Mike' } }]);
    await settle();

    const [results, note] = model.submitToolResults.mock.calls.at(-1)!;
    expect(results).toEqual([{ callId: 'fc1', output: { saved: { customerName: 'Mike' }, rejected: [] } }]);
    expect(note).toContain('CALL STATE');
  });

  it('still answers a request for the state with the state', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(MIKE));

    model.callTools([{ callId: 'fc1', name: 'get_call_state', arguments: {} }]);
    await settle();

    const [results] = model.submitToolResults.mock.calls.at(-1)!;
    expect(results[0].output.state).toEqual(expect.objectContaining({ nextAction: 'ASK_LOCATION_DETAIL' }));
  });

  it('pins the state note, so the conversation holds one state at a time', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    expect(model.addNote).toHaveBeenLastCalledWith(expect.stringContaining('CALL STATE'), { pinned: true });
  });

  it('reads the details back word for word from the backend, the number digit by digit', async () => {
    await greeted();
    const values = { ...MIKE, location: 'I-95, exit 42', vehicleMovable: false };
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(values, { phoneConfirmed: true }));

    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { vehicleMovable: false } }]);
    await settle();

    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(note).toContain('REQUIRED ACTION: CONFIRM_DETAILS');
    expect(request).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    const readBack = renderReadBack(stateOf(values, { phoneConfirmed: true }).readBack!);
    expect(readBack).toContain('8 1 7');
    expect(request.instructions).toContain(exactLineInstructions(readBack));
  });

  it('speaks after a yes that was not taken: the reply to the refusal may not call a tool again (116f03e7)', async () => {
    // The caller said yes to the read-back; the completion was refused, and the model asked for it again, and again,
    // and said nothing. The caller hung up on four seconds of silence.
    await greeted();
    const reason = 'Two transcripts of what the caller just said disagree on whether it was a yes. Ask once more, in a few words: "Sorry, was that a yes?"';
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { success: false, needsConfirmation: true, reason }, ended: false, outcome: null, plan: null });

    model.callTools([{ callId: 'fc1', name: 'complete_request', arguments: { callerConfirmed: true } }]);
    await settle();

    const [, , request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(request).toEqual(expect.objectContaining({ reason: 'tool-results', toolChoice: 'none' }));
    expect(request.instructions).toContain('Do not call a tool in this reply');
    expect(request.instructions).toContain('"Sorry, was that a yes?"');
  });

  it('leaves the reply to any other tool result free to save again', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { success: false, reason: 'Not everything needed is saved yet.' }, ended: false, outcome: null, plan: null });

    model.callTools([{ callId: 'fc1', name: 'complete_request', arguments: { callerConfirmed: true } }]);
    await settle();

    const [, , request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(request).toEqual(expect.objectContaining({ reason: 'tool-results' }));
    expect(request.toolChoice).toBeUndefined();
  });

  it('tells the model what it already said alongside a tool call, so the reply carries on from it', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(MIKE));

    const id = model.say('a1', 'Got it, Mike.', { finish: false });
    model.callbacks.onResponseDone({
      id,
      status: 'completed',
      toolCalls: [{ callId: 'fc1', name: 'update_call_information', arguments: '{"customerName":"Mike"}' }],
    });
    await settle();

    const [, note] = model.submitToolResults.mock.calls.at(-1)!;
    expect(note).toContain('REQUIRED ACTION: ASK_LOCATION_DETAIL');
    expect(note).toBe(buildActionNote(stateOf(MIKE), { alreadySaid: 'Got it, Mike.' }));
  });

  /** The model asks `said` in the same breath as saving a detail; the backend's next step is `values`'s. Resolves to that state. */
  async function askedWhileSaving(said: string, values: SlotValues, hazard?: string, heardToTheEnd = true): Promise<IntakeSnapshot> {
    await greeted();
    const ctx = { ...initialContext({ customerPhone: '+18174098408', ...values }), asked: VEHICLE_ASKED, ...(hazard ? { safety: { hazard, issuedAtTurn: null } } : {}) };
    const plan = determineNextAction(ctx, { emergencyNumber: '911' });
    const state = describeIntake(ctx, plan);
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { state }, ended: false, outcome: null, plan });
    const id = model.say('a1', said, { finish: false });
    if (heardToTheEnd) socket.play();
    model.callbacks.onResponseDone({
      id,
      status: 'completed',
      toolCalls: [{ callId: 'fc1', name: 'update_call_information', arguments: '{"serviceType":"tow"}' }],
    });
    await settle();
    return state;
  }

  it('lets the caller answer a question asked while saving, rather than asking a second one', async () => {
    // The real call: "what exactly happened?" and straight after it "where is the vehicle right now?".
    const said = 'Got it. What exactly happened to the car?';
    const state = await askedWhileSaving(said, { serviceType: 'tow' });

    expect(model.submitToolResults).toHaveBeenLastCalledWith(expect.any(Array), expect.stringContaining('REQUIRED ACTION: ASK_LOCATION'), null);
    const [, note] = model.submitToolResults.mock.calls.at(-1)!;
    // The note for a question asked in the same breath as the save.
    expect(note).toBe(buildActionNote(state, { alreadySaid: said }));
  });

  it('asks nothing more when the question asked with the save is the one the save leads to', async () => {
    // One reply for a detail turn: the save, and the next question with it.
    // The caller is still hearing the question when the save comes back.
    const said = "A Civic, got it. What's wrong with it?";
    const state = await askedWhileSaving(said, { serviceType: 'tow', location: '3114 Holloway Street', vehicleMake: 'Honda', vehicleModel: 'Civic' }, undefined, false);

    expect(state.nextAction).toBe('ASK_VEHICLE_CONDITION');
    expect(model.submitToolResults).toHaveBeenLastCalledWith(expect.any(Array), buildActionNote(state, { alreadySaid: said }), null);
    expect(socket.count('clear')).toBe(0);
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.ACTION_DEVIATION, expect.anything());
  });

  it('asks for the reply to someone who is only talking with what to do about it, and leaves the tools allowed', async () => {
    // The real call 8b6ae0a9: this line, quoted in the note alone, was met with "Where are you right now?".
    connect({ wordsWaitMs: 500 });
    await greeted();
    const said = 'Okay, so you can only help me with my vehicle issues.';
    stateIs({});
    model.callbacks.onCallerTurn('c1');
    await settle();
    model.callbacks.onCallerTranscript('c1', said);
    await settle();

    const request = model.lastRequest()!;
    expect(request.reason).toBe('caller-turn');
    expect(request.toolChoice).toBeUndefined();
    expect(request.instructions).toContain(remarkInstructions(stateOf({}), { text: said, kind: 'unknown' })!);
    expect(request.instructions).toContain("reply to what they said, like a person would");
  });

  describe('an ask the caller never heard', () => {
    const unasked = () =>
      callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => (op as { kind: string }).kind === 'ask_unheard').map(([, , op, meta]) => [op, meta]);

    it('is taken back when the turn went by without the question being put', async () => {
      // The real call 09ba2f2a: the location, asked twice, was given up as
      // "asked three times" after "I have a truck" and "Um".
      await greeted();
      await callerTurn('c1', MIKE);
      model.say('a1', 'Okay, a semi truck.');
      socket.play();
      await settle();

      await callerTurn('c2', MIKE);
      expect(unasked()).toEqual([[{ kind: 'ask_unheard', action: 'ASK_LOCATION_DETAIL' }, { callerTurn: 1 }]]);
    });

    it('stays counted when the caller heard the question, in the samples\' words or in words of its own', async () => {
      await greeted();
      await callerTurn('c1', MIKE);
      model.say('a1', 'Where on I-95 are you, the nearest exit or a mile marker?');
      socket.play();
      await settle();
      await callerTurn('c2', MIKE);
      // A question the word lists cannot place may be the same one, differently put.
      model.say('a2', 'Whereabouts, roughly?');
      socket.play();
      await settle();
      await callerTurn('c3', MIKE);

      expect(unasked()).toEqual([]);
    });

    it('is left alone while the reply is still being said', async () => {
      await greeted();
      await callerTurn('c1', MIKE);
      model.say('a1', 'Where on I-95 are you, the nearest exit or a mile marker?', { chunks: 4 });
      socket.play(1);
      await callerTurn('c2', MIKE);

      expect(unasked()).toEqual([]);
    });

    it('is taken back for the question a turn began under, when a save on it led to another and that one is what they heard (116f03e7)', async () => {
      // The turn's state was read under one question; the caller gave another detail, the model saved it, and the
      // reply asked the question the save led to. Both were counted as asked on the turn. On the real call the
      // vehicle was "asked" on the turn they gave the street, asked aloud twice after that, and given up as asked
      // three times on the very turn they said "It's a car".
      const WHERE: SlotValues = { serviceType: 'tow', vehicleCondition: 'flat tire' };
      const SAVED: SlotValues = { ...WHERE, location: '3114 Holloway Street' };
      expect(stateOf(WHERE).nextAction).toBe('ASK_LOCATION');
      expect(stateOf(SAVED).nextAction).toBe('ASK_VEHICLE');
      await greeted();
      await callerTurn('c1', WHERE);
      callSession.applyIntakeOperation.mockResolvedValueOnce(backend(SAVED));
      model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { location: '3114 Holloway Street' } }]);
      await settle();
      model.say('a1', 'What kind of vehicle is it: a car, an SUV, a truck?');
      socket.play();
      await settle();

      await callerTurn('c2', SAVED);
      expect(unasked()).toEqual([[{ kind: 'ask_unheard', action: 'ASK_LOCATION' }, { callerTurn: 1 }]]);
    });
  });

  it('asks nothing of a caller who is still thinking', async () => {
    // The real call 09ba2f2a: "Um", a pause, then "5532" were two turns.
    connect({ wordsWaitMs: 500 });
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'Um...');
    await settle();

    expect(model.requestResponse).toHaveBeenCalledTimes(1); // the greeting, and no more
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.OVERLAP_DECIDED,
      expect.objectContaining({ said: 'Um...', decision: 'no reply', hesitation: true }),
    );
    // No filler for a wait that is the caller's own.
    vi.advanceTimersByTime(2_000);
    expect(fillers.next).not.toHaveBeenCalled();

    // What they go on to say is answered as usual.
    await callerTurn('c2', MIKE);
    model.callbacks.onCallerTranscript('c2', 'Exit 42.');
    await settle();
    expect(model.lastRequest()?.reason).toBe('caller-turn');
    expect(model.lastNote()).toContain('THE CALLER JUST SAID: "Exit 42."');
  });

  it('records the next question asked in a reply that saved nothing', async () => {
    // The live check lets the next question through, so a skipped save is not stopped: it has to show in the trail.
    await greeted();
    const values = { serviceType: 'tow', location: '3114 Holloway Street' };
    await callerTurn('c1', values);
    expect(backend(values).plan.ifAnswered?.topic).toBe('condition');

    model.say('a1', "A Civic, got it. What's wrong with it?");
    await settle();

    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.ACTION_DEVIATION,
      expect.objectContaining({ asked: 'condition', required: 'ASK_VEHICLE', redirected: false, unsaved: true }),
    );
  });

  it('lets a question asked with a save stand when it is about another detail still needed, though the save made something else the next step', async () => {
    // The answer was not good enough to move on from (here the street has no
    // number). The question about the car used to be stopped half said for
    // that; the vehicle is still needed, so the caller is left to answer it,
    // and where on Main Street is asked from the state as it stands on their next turn.
    const said = 'Main Street, got it. What are you driving?';
    const state = await askedWhileSaving(said, { serviceType: 'tow', location: 'Main Street' }, undefined, false);

    expect(state.nextAction).toBe('ASK_LOCATION_DETAIL');
    expect(state.needed?.map((need) => need.topic)).toContain('vehicle');
    expect(socket.count('clear')).toBe(0);
    expect(model.truncate).not.toHaveBeenCalled();
    expect(model.addNote).not.toHaveBeenCalledWith(expect.stringContaining('was stopped'));
    // Nothing more is asked: the results go back with the note that says the question was asked, and no reply is requested.
    expect(model.submitToolResults).toHaveBeenLastCalledWith(expect.any(Array), buildActionNote(state, { alreadySaid: said }), null);
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.ACTION_DEVIATION, expect.objectContaining({ redirected: true }));
  });

  it('still stops a question asked with a save when what comes next is not a question at all', async () => {
    // The safety advice is due: a question about the car, needed or not, is in its way.
    const said = 'Got it. What are you driving?';
    const state = await askedWhileSaving(said, { serviceType: 'tow', location: 'I-95 near exit 42' }, 'being stopped on a high-speed road', false);

    expect(state.nextAction).toBe('HANDLE_SAFETY');
    expect(socket.count('clear')).toBe(1);
    expect(model.truncate).toHaveBeenCalledWith('a1', 0);
    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(note).toBe(buildActionNote(state, {}));
    expect(request).toEqual(expect.objectContaining({ reason: 'tool-results' }));
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.ACTION_DEVIATION,
      expect.objectContaining({ asked: 'vehicle', required: 'HANDLE_SAFETY', redirected: true, afterSave: true }),
    );
  });

  it('still gives the safety advice after a question asked while saving', async () => {
    await askedWhileSaving('Got it. Is the car still running?', { serviceType: 'tow', location: 'I-95 near exit 42' }, 'being stopped on a high-speed road');

    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(note).toContain('REQUIRED ACTION: HANDLE_SAFETY');
    expect(request).toEqual(expect.objectContaining({ reason: 'tool-results' }));
  });

  it('lets a turn that ends while tools run be answered by the tool results\' reply', async () => {
    await greeted();
    const saving = deferred<unknown>();
    callSession.applyIntakeOperation.mockReturnValueOnce(saving.promise);
    model.requestResponse.mockClear();

    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { location: 'I-95' } }]);
    await settle();
    model.callbacks.onCallerTurn('c1');
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();

    saving.resolve(backend(MIKE));
    await settle();
    expect(model.submitToolResults).toHaveBeenCalledTimes(1);
    expect(model.requestResponse).not.toHaveBeenCalled();
  });

  it('stops a reply that asks about something already settled, and redirects once per turn', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.addNote.mockClear();

    // They have said what they need: asked again, the caller hears no one listening.
    model.say('a1', 'Got it, Mike. So what do you need, a tow or something else?', { finish: false });
    await settle();

    expect(model.cancelResponse).toHaveBeenCalled();
    expect(socket.count('clear')).toBe(1);
    expect(model.truncate).toHaveBeenCalledWith('a1', 0);
    expect(model.lastNote()).toBe(redirectNote('service', backend(MIKE).plan, ''));
    expect(model.lastNote()).toContain('what help they need is already settled, so do not ask about it again');
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.ACTION_DEVIATION,
      expect.objectContaining({ asked: 'service', required: 'ASK_LOCATION_DETAIL', redirected: true }),
    );

    // A second deviation in the same turn is logged, not redirected again.
    model.say('a2', 'What is your name?', { finish: false });
    await settle();
    expect(model.addNote).toHaveBeenCalledTimes(1);
  });

  it('lets a reply through that asks for another detail still missing, where it used to be stopped half said (real call d16a64b4)', async () => {
    // Once the live failure the check was written for: the number asked for while the location is "I-95".
    await greeted();
    await callerTurn('c1', MIKE);
    expect(stateOf(MIKE).needed?.map((need) => need.topic)).toContain('callback_number');
    model.addNote.mockClear();

    model.say('a1', 'Got it, Mike. Can you confirm if this is the best number to reach you?');
    await settle();

    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(socket.count('clear')).toBe(0);
    expect(model.addNote).not.toHaveBeenCalled();
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.ACTION_DEVIATION, expect.objectContaining({ redirected: true }));
  });

  it('lets the right question through', async () => {
    await greeted();
    await callerTurn('c1', MIKE);

    model.say('a1', "I'm sorry you're dealing with that, Mike. Where exactly on I-95 are you?");
    await settle();
    expect(model.cancelResponse).not.toHaveBeenCalled();
  });
});

describe('what the transcript records', () => {
  // A question about something settled (the name is saved), which is stopped: one about a detail still missing no longer is.
  const QUESTION = 'Got it, Mike. Can you tell me your name again for the driver, please?';

  /** The model speaks `chunks` × 0.2 s of audio, the caller hears `played` marks of it, then its words arrive. */
  function speakHeard(itemId: string, text: string, chunks: number, played: number) {
    model.callbacks.onResponseStarted('resp-x', true, 'caller-turn');
    for (let i = 0; i < chunks; i += 1) model.callbacks.onAudio(itemId, Buffer.alloc(1600, 0xff));
    socket.play(played);
    model.callbacks.onSpokenText(itemId, text);
  }

  it('keeps every word of a reply stopped before any playback was confirmed', async () => {
    // The real calls: audio reaches the caller ahead of the marks that
    // measure it, and a reply stopped with "nothing heard" left no line.
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'My semi broke down on I-95.');
    model.say('a1', QUESTION, { finish: false });
    await settle();

    expect(callSession.appendAiTranscriptLine).toHaveBeenCalledWith('biz-1', 'call-1', `${QUESTION} [stopped]`);
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.ACTION_DEVIATION,
      expect.objectContaining({ redirected: true, heard: '', heardMs: 0 }),
    );
    // Told that none of it was heard.
    expect(model.lastNote()).toBe(redirectNote('name', backend(MIKE).plan, ''));
  });

  it('tells the model what the caller heard of a stopped question, so it does not carry on as if nothing was said', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'My semi broke down on I-95.');
    model.addNote.mockClear();
    speakHeard('a1', QUESTION, 4, 4); // half of it
    await settle();

    expect(callSession.appendAiTranscriptLine).toHaveBeenCalledWith('biz-1', 'call-1', `${QUESTION} [stopped]`);
    expect(model.lastNote()).toBe(redirectNote('name', backend(MIKE).plan, 'Got it, Mike. Can you tell me'));
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.ACTION_DEVIATION,
      expect.objectContaining({ heard: 'Got it, Mike. Can you tell me', heardMs: 400 }),
    );
  });

  it('keeps a line still playing when the call ends, marked as cut off by the end of the call', async () => {
    await greeted();
    model.say('a1', 'Where exactly on I-95 are you?', { chunks: 2 });
    socket.play(1);
    socket.close();
    await settle();

    expect(callSession.appendAiTranscriptLine).toHaveBeenCalledWith('biz-1', 'call-1', 'Where exactly on I-95 are you? [call ended]');
  });

  it('judges a reply by the words the caller heard, not every word the model produced', async () => {
    await greeted();
    await callerTurn('c1');
    model.callbacks.onCallerTranscript('c1', 'Who will call me back?');
    model.say('a1', 'Okay, the towing team will call you about that.', { chunks: 4, finish: false });
    socket.play(4); // half of it
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();

    expect(callSession.judgeReply).toHaveBeenCalledWith('biz-1', 'call-1', 'Okay, the towing team', 1);
  });

  it('records why a caller line is missing from the transcript', async () => {
    await greeted();
    // The receptionist's own greeting, heard back through the caller's phone.
    model.callbacks.onCallerTranscript('c1', 'Thanks for calling Liberty Towing. How can I help?');
    model.callbacks.onCallerTranscript('c2', null);
    await callerTurn('c3');
    vi.advanceTimersByTime(8_000);
    await settle();

    const dropped = callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.TRANSCRIPT_DROPPED).map(([, , , p]) => p);
    expect(dropped).toEqual([
      expect.objectContaining({ speaker: 'customer', reason: 'echo', text: GREETING }),
      expect.objectContaining({ speaker: 'customer', reason: 'failed' }),
      expect.objectContaining({ speaker: 'customer', reason: 'timeout', turn: 1 }),
    ]);
  });

  it('never quotes to the model what the transcriber wrote in another script', async () => {
    // The real call 09ba2f2a: "5522 ہائی وے" was quoted in the note and saved as the location.
    connect({ wordsWaitMs: 500 });
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', '5522 ہائی وے');
    await settle();

    expect(model.lastNote()).toContain('THE CALLER JUST SAID: "5522"');
    expect(model.lastNote()).not.toContain('ہائی');
    expect(order).toEqual(['caller: 5522']);
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.TRANSCRIPT_DROPPED,
      expect.objectContaining({ reason: 'script', text: '5522 ہائی وے', kept: '5522' }),
    );

    // Nothing left of the line: the reply is asked for without their words, as when a transcript fails.
    await callerTurn('c2', MIKE);
    model.callbacks.onCallerTranscript('c2', 'السلام علیکم');
    await settle();
    expect(model.lastNote()).not.toContain('THE CALLER JUST SAID');
    expect(order.filter((entry) => entry.startsWith('caller:'))).toEqual(['caller: 5522']);
    const dropped = callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.TRANSCRIPT_DROPPED).map(([, , , p]) => p);
    expect(dropped).toEqual([expect.objectContaining({ reason: 'script', kept: '5522' }), expect.objectContaining({ reason: 'script', kept: '' })]);
  });

  it('does not record a line as written in another script when it was only tidied', async () => {
    // A simulated call: "- It's a  Honda Civic.", a dash in front and two
    // spaces in it, every letter Latin, went on the trail as another script.
    connect({ wordsWaitMs: 500 });
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', "- It's a  Honda Civic.");
    await settle();

    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.TRANSCRIPT_DROPPED, expect.anything());
    // Passed on tidied, as before: to the model and to the transcript.
    expect(model.lastNote()).toContain('THE CALLER JUST SAID: "It\'s a Honda Civic."');
    expect(order).toEqual(["caller: It's a Honda Civic."]);
  });
});

describe('tools', () => {
  it('hang up only after the goodbye that follows a completed request has played', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce({
      output: { callEnded: true, leadCreated: true },
      ended: true,
      outcome: 'lead_created',
      plan: null,
    });

    model.callTools([{ callId: 'fc1', name: 'complete_request', arguments: { callerConfirmed: true } }]);
    await settle();
    model.say('bye', 'Thanks Mike, the towing team will contact you. Goodbye.');
    await settle();
    expect(socket.closed).toBe(false);

    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
    expect(model.close).toHaveBeenCalled();
    expect(callSession.handleEvent).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'HANGUP' }, expect.objectContaining({ phrase: false }));
  });
});

describe('barge-in', () => {
  it('stops the reply, clears Twilio, and truncates the model\'s memory to what was heard', async () => {
    await greeted();
    model.say('a1', 'Can you tell me the nearest exit', { chunks: 2, finish: false });
    socket.play(2); // the caller heard the first 0.2 s of 0.4 s

    model.callbacks.onSpeechStarted();
    // Nothing stops at the onset, or for a short sound.
    callerAudio(LOUD, PLAY_THROUGH_VOICED_MS - 20);
    expect(socket.count('clear')).toBe(0);
    // Playback stops once the sound has gone on, but the reply is only given
    // up once the caller has clearly taken the floor.
    callerAudio(LOUD, 20);
    expect(socket.count('clear')).toBe(1);
    expect(model.cancelResponse).not.toHaveBeenCalled();
    callerAudio(LOUD, BARGE_IN_VOICED_MS - PLAY_THROUGH_VOICED_MS);
    await settle();

    expect(model.cancelResponse).toHaveBeenCalled();
    expect(model.truncate).toHaveBeenCalledWith('a1', 200);
    // The whole line, marked: how much was heard is in the event.
    expect(callSession.appendAiTranscriptLine).toHaveBeenCalledWith('biz-1', 'call-1', 'Can you tell me the nearest exit [interrupted]');
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.AI_INTERRUPTED, expect.objectContaining({
      heardMs: 200,
      text: 'Can you tell me the nearest exit',
      heard: 'Can you tell',
      voicedMs: expect.any(Number),
      via: 'gauge',
      turn: 0,
    }));

    const media = socket.count('media');
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    expect(socket.count('media')).toBe(media);

    // The interruption is a normal caller turn: the backend is asked what comes next.
    model.requestResponse.mockClear();
    await callerTurn('c1', MIKE);
    expect(model.requestResponse).toHaveBeenCalledWith(expect.objectContaining({ reason: 'caller-turn' }));
  });

  it('tells the backend how much of the read-back the caller heard when they speak over it', async () => {
    // The real call: "How long will it take?" came 8 s into the read-back.
    await greeted();
    const values = { ...MIKE, location: 'I-95, exit 42', vehicleMovable: false };
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(values, { phoneConfirmed: true }));
    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { vehicleMovable: false } }]);
    await settle();

    const readBack = renderReadBack(stateOf(values, { phoneConfirmed: true }).readBack!);
    model.say('rb', readBack, { chunks: 4, finish: false });
    socket.play(2); // a quarter of it heard
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();

    const heard = heardPortion(readBack, 1600, 6400);
    expect(heard).not.toBe('');
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'read_back_cut', heard });
  });

  describe('a caller who speaks softly', () => {
    // A real call: the caller's voice sat under the usual bar. Each time they
    // spoke over a reply the gauge heard 0 ms of voice, and the reply talked
    // over them while OpenAI heard them speak for two seconds.
    const SOFT = Buffer.alloc(160);
    for (let i = 0; i < SOFT.length; i += 1) SOFT[i] = linearToMulaw(280 * Math.sin((2 * Math.PI * 440 * i) / 8000));

    async function speaksOverReply() {
      model.say('a1', 'Where exactly on I-95 are you, the nearest exit or a mile marker?', { chunks: 6, finish: false });
      socket.play(2);
      model.callbacks.onSpeechStarted();
      callerAudio(SOFT, BARGE_IN_VOICED_MS + 200);
      await settle();
    }

    it('is talked over before their level is known, and the trail says so', async () => {
      await greeted();
      await speaksOverReply();
      expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.HOLD_RESUMED, expect.objectContaining({ voicedMs: 0, minVoicedRms: 250 }));

      model.callbacks.onSpeechStopped?.(1_500);
      await settle();
      expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.TALKED_OVER, expect.objectContaining({ spokenMs: 1_500 }));
    });

    it('is heard over a reply once they have spoken alone', async () => {
      await greeted();
      // The caller's first turn, with the receptionist silent: their level is learned.
      model.callbacks.onSpeechStarted();
      callerAudio(SOFT, 1_000);
      model.callbacks.onSpeechStopped?.(1_000);
      await callerTurn('c1', MIKE);

      await speaksOverReply();
      expect(model.cancelResponse).toHaveBeenCalled();
      expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.AI_INTERRUPTED, expect.objectContaining({ via: 'gauge', minVoicedRms: 120 }));
    });
  });

  it('tells the backend a question was not asked when the caller spoke before hearing it', async () => {
    // The real call: "Where is the vehicle right now?", cut with nothing heard, counted as an ask.
    await greeted();
    await callerTurn('c1', MIKE);
    model.say('a1', 'Where exactly on I-95 are you, the nearest exit or a mile marker?', { chunks: 4, finish: false });
    socket.play(2);
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();

    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'ask_unheard', action: 'ASK_LOCATION_DETAIL' }, { callerTurn: 1 });
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalledWith('biz-1', 'call-1', expect.objectContaining({ kind: 'read_back_cut' }));
  });

  it('says nothing to the backend about a question the caller heard before speaking', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.say('a1', 'Where on I-95? Take your time.', { chunks: 4, finish: false });
    socket.play(4); // the question heard, the rest not
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();

    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.AI_INTERRUPTED, expect.objectContaining({ heard: 'Where on I-95?' }));
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalledWith('biz-1', 'call-1', expect.objectContaining({ kind: 'ask_unheard' }), expect.anything());
  });

  describe('safety advice', () => {
    // The advice is due on one caller turn. Talked over, it was never due
    // again: the caller's talking began the next turn, the intake moved on,
    // and the lead said the advice had been given.
    const ADVICE = "First, is everyone okay and off the road? If anyone's hurt or in danger, call 911 right now.";
    const takenBack = () =>
      callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => (op as { kind: string }).kind === 'ask_unheard').map(([, , op, meta]) => [op, meta]);

    /** The backend's view of a call whose caller may be in danger: the advice is the required action. */
    function inDanger() {
      const ctx = { ...initialContext({ customerPhone: '+18174098408', ...MIKE }), safety: { hazard: 'an accident', issuedAtTurn: null } };
      const plan = determineNextAction(ctx, { emergencyNumber: '911', callerTurn: 1 });
      expect(plan.action).toBe('HANDLE_SAFETY');
      return { output: { state: describeIntake(ctx, plan) }, ended: false, outcome: null, plan };
    }

    async function adviceDue() {
      await greeted();
      nextStateIs(MIKE, inDanger());
      await callerTurn('c1');
    }

    it('is reported as not given when the caller spoke over it after its question, before the number to call', async () => {
      await adviceDue();
      model.say('a1', ADVICE, { chunks: 10, finish: false });
      socket.play(12); // the question heard, "call 911" not
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, BARGE_IN_VOICED_MS);
      await settle();

      const cut = callSession.logCallEvent.mock.calls.find(([, , type]) => type === CallEventType.AI_INTERRUPTED)![3] as { heard: string };
      expect(cut.heard).toContain('?');
      expect(cut.heard).not.toContain('911');
      expect(takenBack()).toEqual([[{ kind: 'ask_unheard', action: 'HANDLE_SAFETY' }, { callerTurn: 1 }]]);
    });

    it('is taken as given when the caller spoke over no more than its last moment', async () => {
      await adviceDue();
      model.say('a1', ADVICE, { chunks: 10, finish: false });
      socket.play(19); // all but the last 200 ms at most
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, BARGE_IN_VOICED_MS);
      await settle();

      expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.AI_INTERRUPTED, expect.anything());
      expect(takenBack()).toEqual([]);
    });

    it('is taken as given once the caller has heard it out', async () => {
      await adviceDue();
      model.say('a1', ADVICE, { chunks: 10 });
      socket.play();
      await callerTurn('c2', MIKE);
      expect(takenBack()).toEqual([]);
    });

    it('is reported as not given when the reply on its turn said something else', async () => {
      await adviceDue();
      model.say('a1', 'Okay.', { chunks: 2 });
      socket.play();
      await callerTurn('c2', MIKE);
      expect(takenBack()).toEqual([[{ kind: 'ask_unheard', action: 'HANDLE_SAFETY' }, { callerTurn: 1 }]]);
    });
  });

  it('talks straight through a short sound, and cuts no hole in its own sentence', async () => {
    // The real call (5176f4be): a 200 ms sound stopped playback at its onset,
    // and the safety line carried on 605 ms later with a hole in the middle.
    await greeted();
    const text = 'Please stay well away from the traffic, behind the barrier if there is one.';
    const id = model.say('a1', text, { chunks: 4, finish: false });
    socket.play(2);
    const sentBefore = socket.count('media');

    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 200);
    // The rest of the reply still reaches the caller while the sound is watched.
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    expect(socket.count('media')).toBe(sentBefore + 10);
    callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    model.callbacks.onResponseDone({ id, status: 'completed', toolCalls: [] });
    await settle();

    // Nothing was stopped, so nothing is sent a second time.
    expect(socket.count('clear')).toBe(0);
    expect(socket.count('media')).toBe(sentBefore + 10);
    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(model.truncate).not.toHaveBeenCalled();
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.HOLD_RESUMED, expect.objectContaining({
      playedThrough: true,
      holdMs: expect.any(Number),
      voicedMs: 200,
      resumedMs: 0,
      via: 'gauge',
      nothingHeard: false,
    }));

    // The sound is still a turn of the caller's, and still one that needs no reply.
    model.requestResponse.mockClear();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    model.callbacks.onCallerTranscript('c1', 'Okay.');
    await settle();

    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, expect.anything());
    expect(order).toEqual([`ai: ${text}`, 'caller: Okay.']);
  });

  it('plays through a sound that OpenAI ends before it has gone on long enough to pause for', async () => {
    await greeted();
    model.say('a1', 'Where exactly on I-95 are you?', { chunks: 3 });
    const sentBefore = socket.count('media');

    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 100);
    model.callbacks.onSpeechStopped?.(400);
    await settle();

    expect(socket.count('clear')).toBe(0);
    expect(socket.count('media')).toBe(sentBefore);
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.HOLD_RESUMED, expect.objectContaining({
      playedThrough: true,
      via: 'speech_stopped',
      spokenMs: 400,
      resumedMs: 0,
    }));
  });

  it('gives the floor to a caller who is still talking when the pause runs out, however little of it counted as voice', async () => {
    // The real call 8b6ae0a9: a sentence measured 540 ms voiced in 1.2 s; the
    // reply carried on and talked over the three seconds that followed.
    // (540 ms is an interruption by its voice alone since the bar came down to 450; this is a sentence under it.)
    await greeted();
    model.say('a1', "Sure, what's going on with the car?", { chunks: 6, finish: false });
    socket.play(2);

    model.callbacks.onSpeechStarted();
    // A sentence with gaps in it: paused for at 300 ms, 400 ms voiced in all, never 300 ms of quiet.
    callerAudio(LOUD, 300);
    callerAudio(QUIET, 200);
    callerAudio(LOUD, 100);
    callerAudio(QUIET, 100);
    expect(socket.count('clear')).toBe(1);
    vi.advanceTimersByTime(1_200);
    await settle();

    expect(model.cancelResponse).toHaveBeenCalled();
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.AI_INTERRUPTED, expect.objectContaining({ via: 'timer', voicedMs: 400 }));
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.HOLD_RESUMED, expect.anything());
  });

  it('plays through scattered sounds that never add up to a pause, for as long as they are judged', async () => {
    await greeted();
    model.say('a1', 'Where exactly on I-95 are you?', { chunks: 3 });
    const sentBefore = socket.count('media');

    model.callbacks.onSpeechStarted();
    // Clicks on the line: never 300 ms of sound, and never 300 ms of quiet.
    for (let i = 0; i < 2; i += 1) {
      callerAudio(LOUD, 100);
      callerAudio(QUIET, 200);
    }
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.HOLD_RESUMED, expect.anything());
    vi.advanceTimersByTime(1_200);
    await settle();

    expect(socket.count('clear')).toBe(0);
    expect(socket.count('media')).toBe(sentBefore);
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.HOLD_RESUMED, expect.objectContaining({
      playedThrough: true,
      via: 'timer',
      voicedMs: 200,
      resumedMs: 0,
    }));
  });

  it('pauses for a word or two of acknowledgement and carries on from where the caller stopped hearing', async () => {
    await greeted();
    const text = 'So that is a Honda Civic at exit 12 on I-95, and the best number is the one you are calling from.';
    model.say('a1', text, { chunks: 4 }); // 0.8 s of audio, 40 frames
    socket.play(2); // 0.2 s heard
    const sentBefore = socket.count('media');

    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, PLAY_THROUGH_VOICED_MS - 20);
    expect(socket.count('clear')).toBe(0); // still a short sound: nothing stopped yet
    callerAudio(LOUD, 120); // "okay, yeah": 400 ms in all, and playback stops for it
    expect(socket.count('clear')).toBe(1);
    expect(socket.count('media')).toBe(sentBefore);
    callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    await settle();

    expect(socket.count('clear')).toBe(1);
    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(model.truncate).not.toHaveBeenCalled();
    // The unheard 0.6 s (30 frames) is sent again.
    expect(socket.count('media')).toBe(sentBefore + 30);

    // The caller's "okay" is a turn, but not one that needs a reply.
    model.requestResponse.mockClear();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    model.callbacks.onCallerTranscript('c1', 'Okay.');
    await settle();

    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, expect.anything());
    expect(order).toEqual([`ai: ${text}`, 'caller: Okay.']);

    // Instead the receptionist waits for the caller, as after any finished reply.
    vi.advanceTimersByTime(7_100);
    await settle();
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'silence' });
  });

  it('answers a brief overlap that responds to its question, once the caller has heard the rest', async () => {
    await greeted();
    model.say('a1', 'Is that all correct?', { chunks: 2 });
    socket.play(1);

    briefOverlap();
    model.callbacks.onCallerTurn('c1');
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1); // still only the greeting

    socket.play();
    stateIs(MIKE);
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();

    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, { callerTurn: 1 });
    // The overlap's own note quotes the words, once.
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true, overlap: 'Yes.' }));
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
  });

  describe('words said over one reply, once another reply made after them has been heard', () => {
    // Fuzz seeds 89 and 740: "It's a Honda", then "Civic." said over a reply. The reply that followed was made
    // with "Civic." already in the conversation: it saved the Honda Civic and asked for the name. Then "Civic."
    // was answered by itself, and the make and model was asked for again.
    const decided = () => callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.OVERLAP_DECIDED).map(([, , , payload]) => payload);

    /** A word is said over `heard` of the three parts of a reply; the turn it becomes is put aside; a reply made after it is then heard in full. */
    async function overlapThenALaterReply(heard: number) {
      await greeted();
      model.say('a1', 'So that is a Honda at exit 12 on I-95.', { chunks: 3 });
      socket.play(heard);
      briefOverlap();
      // Their speech is over, by OpenAI's account, before the turn it becomes: as on every real call.
      model.callbacks.onSpeechStopped?.(900);
      model.callbacks.onCallerTurn('c1');
      await settle();
      // Made once their word was in the conversation, and heard to its end.
      model.say('a2', 'Where exactly on I-95 are you?', { chunks: 2 });
      socket.play();
      await settle();
      model.requestResponse.mockClear();
    }

    it.each([
      ['as it begins', 1],
      ['near its end', 2],
    ])('is not answered a second time, when the word was said over the reply %s', async (_when, heard) => {
      await overlapThenALaterReply(heard);
      stateIs(MIKE);
      model.callbacks.onCallerTranscript('c1', 'Civic.');
      await settle();

      expect(model.requestResponse).not.toHaveBeenCalled();
      expect(decided()).toContainEqual(expect.objectContaining({ said: 'Civic.', decision: 'no reply', by: 'what they have heard since' }));
      // Their word is in the transcript all the same.
      expect(order).toContain('caller: Civic.');
    });

    it('is still answered when it asks something: a question is not taken as answered by a reply that happened to follow', async () => {
      await overlapThenALaterReply(1);
      stateIs(MIKE);
      model.callbacks.onCallerTranscript('c1', 'How long will it take?');
      await settle();

      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      expect(decided()).not.toContainEqual(expect.objectContaining({ by: 'what they have heard since' }));
    });

    it('is answered as before when no reply has been made since: the word is not lost', async () => {
      await greeted();
      model.say('a1', 'So that is a Honda at exit 12 on I-95.', { chunks: 3 });
      socket.play(1);
      briefOverlap();
      model.callbacks.onCallerTurn('c1');
      await settle();
      socket.play();
      model.requestResponse.mockClear();
      stateIs(MIKE);
      model.callbacks.onCallerTranscript('c1', 'Civic.');
      await settle();

      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true, overlap: 'Civic.' }));
      expect(decided()).toContainEqual(expect.objectContaining({ said: 'Civic.', decision: 'answer' }));
    });
  });

  it('answers an overlap the judge reads as an answer, whatever the word lists say', async () => {
    await greeted();
    const text = 'So that is a Honda Civic at exit 12 on I-95.';
    model.say('a1', text, { chunks: 2 });
    socket.play(1);

    briefOverlap();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    // "Right" alone is a backchannel to the word lists, and "Right, fourteen." fits none of them; the judge hears a correction.
    // (A line the lists do place as a detail, "Right, exit 14.", is no longer the judge's to read: see below.)
    expect(classifyCallerWords('Right, fourteen.')).toBe('unknown');
    judge.judgeOverlap.mockResolvedValueOnce({ overlap: { text: 'Right, fourteen.', answers: 0.92 } });
    stateIs(MIKE);
    model.callbacks.onCallerTranscript('c1', 'Right, fourteen.');
    await settle();

    expect(judge.judgeOverlap).toHaveBeenCalledWith('Right, fourteen.', text);
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, { callerTurn: 1 });
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true, overlap: 'Right, fourteen.' }));
  });

  it.each([
    ['a question', "What exit did you say?", 'question'],
    ['small talk', "Yeah, how's it going?", 'small_talk'],
    ['a complaint', 'I asked you something else.', 'complaint'],
    ['a detail', 'Right, exit 14.', 'detail'],
  ] as const)('does not ask the judge about %s said over the receptionist: it is answered at once (real call 57e0a497)', async (_what, said, kind) => {
    // "Yeah, how's it going?" waited 0.39 s for the judge to say it was not an acknowledgement.
    expect(classifyCallerWords(said)).toBe(kind);
    await greeted();
    model.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 2 });
    socket.play(1);

    briefOverlap();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    model.requestResponse.mockClear();
    // Whatever the judge would say, it is not asked.
    judge.judgeOverlap.mockResolvedValue({ overlap: { text: said, answers: 0.01 } });
    stateIs(MIKE);
    model.callbacks.onCallerTranscript('c1', said);
    await settle();

    expect(judge.judgeOverlap).not.toHaveBeenCalled();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.OVERLAP_DECIDED, expect.objectContaining({ said, by: 'word lists', decision: 'answer' }));
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.OVERLAP_DECIDED, expect.objectContaining({ by: 'judge' }));
  });

  it('still asks the judge about an "okay" said over a question, which may be the answer to it', async () => {
    await greeted();
    const text = 'Is this the best number to reach you on?';
    model.say('a1', text, { chunks: 2 });
    socket.play(1);

    briefOverlap();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    judge.judgeOverlap.mockResolvedValueOnce({ overlap: { text: 'Okay.', answers: 0.5 } });
    stateIs(MIKE);
    model.callbacks.onCallerTranscript('c1', 'Okay.');
    await settle();

    expect(judge.judgeOverlap).toHaveBeenCalledWith('Okay.', text);
  });

  it('leaves an overlap the judge reads as an acknowledgement, in words the lists do not know', async () => {
    await greeted();
    model.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 2 });
    socket.play(1);

    briefOverlap();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    model.requestResponse.mockClear();
    judge.judgeOverlap.mockResolvedValueOnce({ overlap: { text: 'Got it, cheers.', answers: 0.06 } });
    model.callbacks.onCallerTranscript('c1', 'Got it, cheers.');
    await settle();

    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, expect.anything());
  });

  it('falls back to the word lists when the judge is unsure', async () => {
    await greeted();
    model.say('a1', 'Is that all correct?', { chunks: 2 });
    socket.play(1);

    briefOverlap();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    judge.judgeOverlap.mockResolvedValueOnce({ overlap: { text: 'Yes.', answers: 0.5 } });
    stateIs(MIKE);
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();

    // "Yes." after a question is answered, as before the judge existed.
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, { callerTurn: 1 });
  });

  it('passes each caller line to the backend with the turn it was spoken on', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'It is on I-95.');
    await callerTurn('c2', MIKE);
    model.callbacks.onCallerTranscript('c2', 'Yes.');
    await settle();

    // Applied at once, by the rules: the line is judged beside the call.
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'caller_speech', text: 'It is on I-95.' },
      { callerTurn: 1, judge: false },
    );
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'caller_speech', text: 'Yes.' }, { callerTurn: 2, judge: false });
  });

  it('has everything it said in reply to a turn judged against that turn, once the caller has heard it', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'How much will it cost me?');

    model.say('a1', "I don't have the current price on this line.");
    socket.play();
    await settle();
    expect(callSession.judgeReply).toHaveBeenLastCalledWith('biz-1', 'call-1', "I don't have the current price on this line.", 1);

    const judgment = { kind: 'judgment', text: 'How much will it cost me?', judgments: { reply: { answered: 0.97 } } };
    callSession.judgeReply.mockResolvedValueOnce(judgment);
    model.say('a2', "Where's the vehicle?");
    socket.play();
    await settle();

    expect(callSession.judgeReply).toHaveBeenLastCalledWith(
      'biz-1',
      'call-1',
      "I don't have the current price on this line. Where's the vehicle?",
      1,
    );
    expect(callSession.applyIntakeOperation).toHaveBeenLastCalledWith('biz-1', 'call-1', judgment, { callerTurn: 1 });
  });

  it('does not have the greeting or a filler judged as a reply', async () => {
    await greeted();
    expect(callSession.judgeReply).not.toHaveBeenCalled();

    await callerTurn('c1');
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS); // "One moment."
    socket.play();
    model.callbacks.onCallerTranscript('c1', 'I need a tow');
    await settle();
    expect(callSession.judgeReply).not.toHaveBeenCalled();
  });

  it('never makes the next reply wait for the judge: a line is judged beside the call and folded in when ready', async () => {
    await greeted();
    const judging = deferred<unknown>();
    callSession.judgeCallerLine.mockReturnValueOnce(judging.promise);

    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'Why do you keep cutting me off?');
    await settle();
    expect(callSession.judgeCallerLine).toHaveBeenCalledWith('biz-1', 'call-1', 'Why do you keep cutting me off?');

    // The judge is still thinking, and the caller's next turn is answered all the same.
    model.say('a1', 'Sorry about that. What has happened?');
    socket.play();
    model.requestResponse.mockClear();
    await callerTurn('c2', MIKE);
    expect(model.requestResponse).toHaveBeenCalledWith(expect.objectContaining({ reason: 'caller-turn' }));

    const judgment = { kind: 'judgment', text: 'Why do you keep cutting me off?', judgments: { move: { move: 'complaint' } } };
    judging.resolve(judgment);
    await settle();
    expect(callSession.applyIntakeOperation).toHaveBeenLastCalledWith('biz-1', 'call-1', judgment, { callerTurn: 1 });
  });

  it('lets a burst of noise pass, and gives up the reply if the caller then keeps talking', async () => {
    await greeted();
    model.say('a1', 'Where exactly on I-95 are you?', { chunks: 3, finish: false });
    const sentBefore = socket.count('media');

    model.callbacks.onSpeechStarted();
    callerAudio(QUIET, HOLD_RESUME_SILENCE_MS); // nothing voiced: the reply never stopped
    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(socket.count('clear')).toBe(0);
    expect(socket.count('media')).toBe(sentBefore); // nothing was stopped, so nothing is sent again

    callerAudio(LOUD, BARGE_IN_VOICED_MS); // the caller was only drawing breath
    await settle();
    expect(model.cancelResponse).toHaveBeenCalled();
    expect(model.truncate).toHaveBeenCalledWith('a1', 0);
    // Paused again once they had gone on for 300 ms, then stopped for good.
    expect(socket.count('clear')).toBe(2);
  });

  it('pauses again for a caller who carries on after the reply resumed, and resumes if that was brief too', async () => {
    // The real call 09ba2f2a: after a pause judged brief, the reply talked
    // over four sentences, each about two seconds long.
    await greeted();
    model.say('a1', 'Where exactly on I-95 are you?', { chunks: 8, finish: false });
    socket.play(2);

    pausedOverlap(); // paused for, judged brief, resumed
    expect(socket.count('clear')).toBe(1);
    const sentAfterResume = socket.count('media');

    callerAudio(LOUD, 300); // they carry on
    expect(socket.count('clear')).toBe(2);
    expect(model.cancelResponse).not.toHaveBeenCalled();
    callerAudio(QUIET, HOLD_RESUME_SILENCE_MS); // and stop again: the reply picks up where they stopped hearing it
    await settle();
    expect(socket.count('media')).toBeGreaterThan(sentAfterResume);
    expect(model.cancelResponse).not.toHaveBeenCalled();
  });

  it('answers a brief overlap after a moment even if its words have not arrived', async () => {
    await greeted();
    model.say('a1', 'What kind of vehicle is it?', { chunks: 2 });
    socket.play(1);

    briefOverlap();
    model.callbacks.onCallerTurn('c1');
    socket.play();
    await settle();
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, expect.anything());

    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(MIKE));
    vi.advanceTimersByTime(1_600);
    await settle();
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, { callerTurn: 1 });
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
  });

  it('keeps a reply the caller has not heard yet, however long they talk over its silence', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onResponseStarted('r1', true); // generating; nothing sent yet
    const sentBefore = socket.count('media');

    model.callbacks.onSpeechStarted();
    // Held back from their first sound, not only once it has gone on: a
    // reply must not start on top of the caller.
    callerAudio(LOUD, 100);
    model.callbacks.onSpokenText('a1', 'Where exactly on I-95 are you?');
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    expect(socket.count('media')).toBe(sentBefore);
    callerAudio(LOUD, BARGE_IN_VOICED_MS + 100);
    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(socket.count('media')).toBe(sentBefore); // held until the caller stops

    model.callbacks.onCallerTurn('c2');
    model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: [] });
    await settle();
    expect(socket.count('media')).toBe(sentBefore + 10); // now played in full
    expect(model.truncate).not.toHaveBeenCalled();
    const resumed = callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.HOLD_RESUMED).map(([, , , payload]) => payload);
    expect(resumed).toEqual([expect.objectContaining({ nothingHeard: true, via: 'turn_ended', resumedMs: 200 })]);
    expect(resumed[0]).not.toHaveProperty('playedThrough');

    // "Hello?" was the caller reacting to the silence; the reply answered it.
    model.requestResponse.mockClear();
    socket.play();
    model.callbacks.onCallerTranscript('c2', 'Hello? Hello?');
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();
  });

  it('gives up a reply the caller heard none of once they went on to say more, and answers what they said (40098d72)', async () => {
    // "I am in 70" was answered; the caller went on "Second Street on Broadway
    // Avenue" before any of the reply played. Kept, it asked for a cross street
    // once they stopped, and their answer was replied to 6.4 s later.
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
    const sentBefore = socket.count('media');

    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 100);
    model.callbacks.onSpokenText('a1', "Okay. What's the nearest exit, cross street, or a business you can see?");
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    callerAudio(LOUD, 1_400);
    // Held while they talk: nothing is given up or played over them.
    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(socket.count('media')).toBe(sentBefore);

    callerAudio(QUIET, 300);
    model.requestResponse.mockClear();
    model.callbacks.onSpeechStopped?.(2_300);
    await settle();
    expect(model.cancelResponse).toHaveBeenCalled();
    expect(socket.count('media')).toBe(sentBefore);
    const interrupted = callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.AI_INTERRUPTED).map(([, , , payload]) => payload);
    expect(interrupted).toEqual([expect.objectContaining({ via: 'speech_stopped', heardMs: 0 })]);

    // Their turn is an ordinary one: its state is read and its reply asked for, not held behind the one given up.
    model.callbacks.onResponseDone({ id: 'r1', status: 'cancelled', toolCalls: [] });
    await callerTurn('c2', MIKE);
    model.callbacks.onCallerTranscript('c2', 'Second Street on Broadway Avenue.');
    await settle();
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'state' }, { callerTurn: 2 });
    expect(model.requestResponse.mock.calls.map(([request]) => request?.reason)).toEqual(['caller-turn']);
  });

  it('takes a reply the caller heard none of out of the model\'s conversation, and tells the next note they never heard it (f2024525 turns 3 and 7)', async () => {
    // "It's going fine, thanks for asking. Is it a tow" was dropped unheard and
    // left in the model's history; asked "Why didn't you answer me the first
    // time?", it said "I did answer earlier."
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
    model.callbacks.onSpokenText('a1', "It's going fine, thanks for asking. Is it a tow");
    // Their words come before any of it has played, and want a reply of their own: it is given up.
    model.addNote.mockClear();
    model.callbacks.onCallerTranscript('c1', 'How is your day going?');
    await settle();
    expect(model.cancelResponse).toHaveBeenCalled();
    expect(model.forget).not.toHaveBeenCalled();
    const notes = model.addNote.mock.calls.map(([text]) => text);
    expect(notes.some((note) => note.includes(unheardLine("It's going fine, thanks for asking. Is it a tow")))).toBe(true);

    model.callbacks.onAudio('a1', Buffer.alloc(800, 0xff));
    model.callbacks.onResponseDone({ id: 'r1', status: 'cancelled', toolCalls: [] });
    await settle();
    // Deleted, not cut: none of it was heard.
    expect(model.forget).toHaveBeenCalledWith('a1');
    expect(model.truncate).not.toHaveBeenCalledWith('a1', expect.anything());

    // Told once: the note after that has no such line.
    model.addNote.mockClear();
    await callerTurn('c3', MIKE);
    await settle();
    expect(model.addNote.mock.calls.map(([text]) => text).some((note) => note.includes('did NOT hear'))).toBe(false);
  });

  describe('a turn finished over a reply that had not reached the caller, and had nothing to send them yet', () => {
    // A simulated call: "Hi, I need a tow. My car won't start." and, a second
    // later, "I'm at 3114 Holloway Street." The first line was still being
    // saved, in a reply that says nothing. The second was put aside as a brief
    // overlap of that reply: no state was read, no filler armed, no ack
    // played, and the caller heard nothing for five seconds after it, then
    // the next question twice.
    const resumes = () => callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.HOLD_RESUMED).map(([, , , payload]) => payload);
    const states = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'state').map(([, , , meta]) => meta);

    /** The reply to the first turn is being generated, with nothing of it heard, and the caller speaks through it. */
    async function spokenOverSilence(wordsWaitMs = 0) {
      connect({ wordsWaitMs });
      await greeted();
      await callerTurn('c1', MIKE);
      model.callbacks.onCallerTranscript('c1', 'My truck broke down on I-95.');
      await settle();
      model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, BARGE_IN_VOICED_MS + 200);
      // The save begins while they talk: no ack over them.
      model.callbacks.onToolCallStarted?.('r1', 'update_call_information');
      model.callbacks.onSpeechStopped?.(1_300);
      fillers.next.mockClear();
      model.requestResponse.mockClear();
      model.cancelResponse.mockClear();
    }

    it('is answered in the ordinary way: state read, the wait covered, and the save under way left to finish', async () => {
      await spokenOverSilence();
      await callerTurn('c2', MIKE);

      expect(resumes()).toEqual([expect.objectContaining({ nothingHeard: true, via: 'speech_stopped', resumedMs: 0 })]);
      expect(states()).toContainEqual({ callerTurn: 2 });
      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
      // The reply still being generated has begun a tool call: it is saving what they said first, and is not
      // given up because they have said more. Given up, what it was saving was lost.
      expect(model.cancelResponse).not.toHaveBeenCalled();

      // The turn's own filler covers the wait, as on any turn.
      vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
      await settle();
      expect(fillers.next).toHaveBeenCalledTimes(1);

      // Anything it says is not said: the turn's own reply has been asked for, and answers all they said.
      const sent = socket.count('media');
      model.callbacks.onSpokenText('a1', 'Got it. Where exactly on I-95 are you?');
      model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
      expect(socket.count('media')).toBe(sent);
      expect(model.cancelResponse).not.toHaveBeenCalled();
    });

    it('has the recorded ack for a save that ends just after it, where it was refused while the turn was put aside', async () => {
      await spokenOverSilence(WORDS_WAIT_MS);
      await callerTurn('c2', MIKE);
      // The save is done before the caller's words are: its results' reply covers the turn.
      callSession.applyIntakeOperation.mockResolvedValueOnce(backend({ ...MIKE, location: 'I-95, exit 42' }));
      model.callbacks.onResponseDone({
        id: 'r1',
        status: 'completed',
        toolCalls: [{ callId: 'fc1', name: 'update_call_information', arguments: JSON.stringify({ location: 'I-95, exit 42' }) }],
      });
      await settle();

      expect(fillers.next).toHaveBeenCalledTimes(1);
      expect(fillers.next).toHaveBeenLastCalledWith('detail');
      expect(model.submitToolResults.mock.calls.at(-1)![2]).toEqual(expect.objectContaining({ reason: 'tool-results' }));
      // Nothing was given up, and no second reply is asked for.
      expect(model.cancelResponse).not.toHaveBeenCalled();
      expect(model.requestResponse).not.toHaveBeenCalled();
    });

    it('keeps the reply on its way when the turn was only a sound of thinking: it is still the one to say', async () => {
      await spokenOverSilence(WORDS_WAIT_MS);
      await callerTurn('c2', MIKE);
      model.callbacks.onCallerTranscript('c2', 'Um...');
      await settle();

      expect(model.requestResponse).not.toHaveBeenCalled();
      expect(model.cancelResponse).not.toHaveBeenCalled();
      const sent = socket.count('media');
      model.callbacks.onSpokenText('a1', 'Got it. Where exactly on I-95 are you?');
      model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
      expect(socket.count('media')).toBe(sent + 10);
    });

    it('is still a brief overlap when the reply reaches them before their turn ends', async () => {
      await spokenOverSilence();
      // Its audio comes once they have stopped, before the turn detector ends their turn: they hear it.
      model.callbacks.onSpokenText('a1', 'Got it. Where exactly on I-95 are you?');
      model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
      model.callbacks.onCallerTurn('c2');
      model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: [] });
      socket.play();
      model.callbacks.onCallerTranscript('c2', 'Hello?');
      await settle();

      expect(states()).not.toContainEqual({ callerTurn: 2 });
      expect(model.requestResponse).not.toHaveBeenCalled();
      expect(model.cancelResponse).not.toHaveBeenCalled();
    });
  });

  describe('a reply asked for before the caller\'s latest turn, whose first audio comes while that turn waits for its own', () => {
    // Fuzz seeds 279, 566, 869: "My name", a pause, "is Jacob.". The reply to "My name" was still being made when
    // "is Jacob." became a turn. That turn was waiting for its words, so its own reply had not been asked for and
    // the old one had not been given up: it played, and then the reply to "is Jacob." played too.
    const OLD = 'Got it. Where exactly on I-95 are you?';
    const audio = (item: string, chunks = 1) => {
      for (let i = 0; i < chunks; i += 1) model.callbacks.onAudio(item, Buffer.alloc(1600, 0xff));
    };

    /** The reply to c1 (r1) is being made and has made no sound; the caller has gone on, and c2 is waiting for its words. */
    async function aNewerTurnWaits() {
      connect({ wordsWaitMs: WORDS_WAIT_MS });
      await greeted();
      await callerTurn('c1', MIKE);
      model.callbacks.onCallerTranscript('c1', 'My truck broke down on I-95.');
      await settle();
      model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 400);
      callerAudio(QUIET, 500);
      model.callbacks.onSpeechStopped?.(1_300);
      await callerTurn('c2', MIKE);
      model.requestResponse.mockClear();
      model.cancelResponse.mockClear();
    }

    it('is not played once the newer turn is answered: the caller hears one reply, to all they said', async () => {
      await aNewerTurnWaits();
      const sent = socket.count('media');
      model.callbacks.onSpokenText('a1', OLD);
      audio('a1');
      // Kept back: the turn waiting has not been answered, nor found to need no answer.
      expect(socket.count('media')).toBe(sent);
      expect(model.cancelResponse).not.toHaveBeenCalled();

      // Their words come: a turn that says something. Its reply is asked for, and the old one given up.
      model.callbacks.onCallerTranscript('c2', 'I am at exit 42, by the Shell station.');
      await settle();
      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
      expect(model.cancelResponse).toHaveBeenCalledTimes(1);
      expect(socket.count('media')).toBe(sent);
      // Whatever still comes of it goes nowhere.
      audio('a1', 2);
      expect(socket.count('media')).toBe(sent);

      // The turn's own reply is the one they hear.
      model.callbacks.onResponseDone({ id: 'r1', status: 'cancelled', toolCalls: [] });
      await settle();
      model.callbacks.onResponseStarted('r2', true, 'caller-turn', model.lastRequest()?.tag);
      model.callbacks.onSpokenText('a2', 'Where exactly on I-95 are you?');
      audio('a2');
      expect(socket.count('media')).toBe(sent + 10);
    });

    it('is said after all when the newer turn needs no answer: a sound of thinking does not cost them the reply', async () => {
      await aNewerTurnWaits();
      const sent = socket.count('media');
      model.callbacks.onSpokenText('a1', OLD);
      audio('a1');
      expect(socket.count('media')).toBe(sent);

      model.callbacks.onCallerTranscript('c2', 'Um,');
      await settle();
      // No reply to "Um,", and nothing given up: the reply kept back is still the one to say.
      expect(model.requestResponse).not.toHaveBeenCalled();
      expect(model.cancelResponse).not.toHaveBeenCalled();
      expect(socket.count('media')).toBe(sent + 10);
      // And the rest of it follows as it comes.
      audio('a1');
      expect(socket.count('media')).toBe(sent + 20);
    });

    it('is given up whole when all of it had come and was waiting: nothing of it is sent, and there is nothing left to cancel', async () => {
      await aNewerTurnWaits();
      const sent = socket.count('media');
      model.callbacks.onSpokenText('a1', OLD);
      audio('a1', 3);
      model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: [] });
      await settle();
      expect(socket.count('media')).toBe(sent);

      model.callbacks.onCallerTranscript('c2', 'I am at exit 42, by the Shell station.');
      await settle();
      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      expect(model.cancelResponse).not.toHaveBeenCalled();
      expect(socket.count('media')).toBe(sent);
      // Never said: it is on the trail as given up unheard, and not in the transcript.
      const settled = callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.AI_RESPONSE).map(([, , , payload]) => payload);
      expect(settled).toContainEqual(expect.objectContaining({ text: OLD, stopped: 'stale', heardMs: 0 }));
      expect(order).not.toContain(`ai: ${OLD}`);
    });

    it('is not cancelled when it is saving: what it saves is saved, and anything it says is not said', async () => {
      await aNewerTurnWaits();
      const sent = socket.count('media');
      // It has begun a tool call: it is saving what they said on the turn before.
      model.callbacks.onToolCallStarted?.('r1', 'update_call_information');
      model.callbacks.onCallerTranscript('c2', 'I am at exit 42, by the Shell station.');
      await settle();
      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      expect(model.cancelResponse).not.toHaveBeenCalled();

      callSession.applyIntakeOperation.mockClear();
      model.callbacks.onResponseDone({
        id: 'r1',
        status: 'completed',
        toolCalls: [{ callId: 'fc1', name: 'update_call_information', arguments: JSON.stringify({ vehicleCondition: 'broke down' }) }],
      });
      await settle();
      expect(callSession.applyIntakeOperation.mock.calls.map(([, , op]) => op)).toContainEqual(expect.objectContaining({ kind: 'update', slots: { vehicleCondition: 'broke down' } }));
      expect(model.cancelResponse).not.toHaveBeenCalled();
      expect(socket.count('media')).toBeGreaterThanOrEqual(sent);
    });

    it('is still kept back, and then given up, when a second newer turn comes before it has made a sound', async () => {
      await aNewerTurnWaits();
      // They go on again before the words of c2 are in: c3.
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 300);
      callerAudio(QUIET, 500);
      model.callbacks.onSpeechStopped?.(1_200);
      await callerTurn('c3', MIKE);
      model.requestResponse.mockClear();
      model.cancelResponse.mockClear();
      const sent = socket.count('media');
      model.callbacks.onSpokenText('a1', OLD);
      audio('a1', 2);
      expect(socket.count('media')).toBe(sent);

      model.callbacks.onCallerTranscript('c2', 'I am at exit 42,');
      model.callbacks.onCallerTranscript('c3', 'by the Shell station.');
      await settle();
      // One reply is asked for, for the latest turn, and the old one is not heard.
      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      expect(socket.count('media')).toBe(sent);
    });

    it('leaves a reply the caller is already hearing to the rules for speaking over one: it is stopped when they take the floor', async () => {
      connect({ wordsWaitMs: WORDS_WAIT_MS });
      await greeted();
      await callerTurn('c1', MIKE);
      model.callbacks.onCallerTranscript('c1', 'My truck broke down on I-95.');
      await settle();
      model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
      model.callbacks.onSpokenText('a1', OLD);
      audio('a1');
      socket.play(1);
      const sent = socket.count('media');
      // New speech begins while its audio is arriving and playing.
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, BARGE_IN_VOICED_MS);
      await settle();
      expect(model.cancelResponse).toHaveBeenCalledTimes(1);
      audio('a1', 2);
      expect(socket.count('media')).toBe(sent);
    });
  });

  describe('a reply that begins while the caller is already talking', () => {
    // A simulated call: the caller said "Uh-huh." over a question and went on
    // to answer it. The reply to the "uh-huh" had been asked for and had not
    // started, so nothing was playing or being generated when their speech
    // was reported and no hold was made. It started 650 ms into their
    // sentence and played to its end, five seconds, asking what they were
    // telling it.
    const trail = (type: CallEventType) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);
    const states = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'state').map(([, , , meta]) => meta);

    /** A reply has been asked for and has not started; the caller begins to speak. Nothing is playing or being generated: no hold. */
    async function talkingBeforeTheReply(ms = 200) {
      await greeted();
      await callerTurn('c1', MIKE);
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, ms);
      expect(socket.count('clear')).toBe(0);
    }

    it('is held back from its first instant, and given up when they go on talking: their turn is then answered', async () => {
      await talkingBeforeTheReply();
      const sent = socket.count('media');
      model.say('a1', 'Where exactly on I-95 are you?', { chunks: 3, finish: false });
      expect(socket.count('media')).toBe(sent);
      expect(socket.count('clear')).toBe(1);
      expect(model.cancelResponse).not.toHaveBeenCalled();

      // What they had said before it began counts too: 200 ms then, and the rest from its first instant.
      callerAudio(LOUD, BARGE_IN_VOICED_MS - 200 - 20);
      expect(model.cancelResponse).not.toHaveBeenCalled();
      callerAudio(LOUD, 20);
      await settle();
      expect(model.cancelResponse).toHaveBeenCalledTimes(1);
      expect(model.truncate).toHaveBeenCalledWith('a1', 0);
      expect(socket.count('media')).toBe(sent);
      expect(trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ heard: '', heardMs: 0, via: 'gauge', begunOver: true })]);

      model.callbacks.onSpeechStopped?.(1_600);
      model.requestResponse.mockClear();
      await callerTurn('c2', MIKE);
      expect(states()).toContainEqual({ callerTurn: 2 });
      expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
    });

    it('plays once they go quiet, when what they said over it was brief, and their turn is put aside as a brief overlap of it', async () => {
      await talkingBeforeTheReply();
      const sent = socket.count('media');
      model.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
      callerAudio(LOUD, 200);
      expect(socket.count('media')).toBe(sent);
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
      await settle();

      expect(socket.count('media')).toBe(sent + 20);
      expect(model.cancelResponse).not.toHaveBeenCalled();
      expect(trail(CallEventType.HOLD_RESUMED)).toEqual([expect.objectContaining({ begunOver: true, nothingHeard: false, via: 'gauge', voicedMs: 400, resumedMs: 400 })]);
      // Held back, not stopped mid-reply: no pause is counted for it.
      model.callbacks.onSpeechStopped?.(900);
      model.callbacks.onCallerTurn('c2');
      await settle();
      expect(states()).not.toContainEqual({ callerTurn: 2 });
    });

    it('is given up when they had said a second of something else before it began: what they said is answered, and it is never played', async () => {
      // Real call ada4611e: the caller had been giving their address for two seconds when the reply to the turn
      // before came in. Their speech was counted from that moment only (500 ms, "a brief sound"), and the reply
      // began 270 ms after their last word and ran four seconds over the rest of the address.
      await talkingBeforeTheReply(1_000);
      const sent = socket.count('media');
      model.say('a1', 'Sorry, where exactly, a street name or a business you can see?', { chunks: 2, finish: false });
      expect(socket.count('media')).toBe(sent);
      // That was their last word, for now.
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS + 200);
      await settle();
      expect(model.cancelResponse).toHaveBeenCalledTimes(1);
      expect(socket.count('media')).toBe(sent);
      expect(trail(CallEventType.HOLD_RESUMED)).toEqual([]);
      expect(trail(CallEventType.AI_INTERRUPTED)).toEqual([expect.objectContaining({ heard: '', heardMs: 0, via: 'gauge', begunOver: true, voicedMs: 1_000 })]);

      model.callbacks.onSpeechStopped?.(1_500);
      await settle();
      expect(trail(CallEventType.TALKED_OVER)).toEqual([]);
      // Their turn is an ordinary one, answered at once.
      model.requestResponse.mockClear();
      await callerTurn('c2', MIKE);
      expect(states()).toContainEqual({ callerTurn: 2 });
      expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
    });

    it('begins in a pause inside what they are saying, and is watched: stopped when they go on', async () => {
      // A simulated call: "I'm at", half a second, "3114 Holloway Street.". The reply to the turn before began in the
      // half second, with nothing watching, and played to its end over the address.
      await talkingBeforeTheReply(380);
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS + 40);
      const sent = socket.count('media');
      model.say('a1', 'Where exactly on I-95 are you?', { chunks: 3, finish: false });
      // Nobody is talking at this instant: it begins.
      expect(socket.count('media')).toBeGreaterThan(sent);
      expect(model.cancelResponse).not.toHaveBeenCalled();
      // They go on with what they were saying: it is stopped, as any reply spoken over is.
      callerAudio(LOUD, BARGE_IN_VOICED_MS);
      await settle();
      expect(model.cancelResponse).toHaveBeenCalledTimes(1);
      expect(trail(CallEventType.AI_INTERRUPTED)).toHaveLength(1);
    });

    it('begins in such a pause and plays to its end when they say no more: nothing was spoken over, and their turn is an ordinary one', async () => {
      await talkingBeforeTheReply(380);
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS + 40);
      model.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
      callerAudio(QUIET, 400);
      model.callbacks.onSpeechStopped?.(1_200);
      await settle();
      expect(model.cancelResponse).not.toHaveBeenCalled();
      expect(trail(CallEventType.AI_INTERRUPTED)).toEqual([]);
      expect(trail(CallEventType.TALKED_OVER)).toEqual([]);
      await callerTurn('c2', MIKE);
      expect(states()).toContainEqual({ callerTurn: 2 });
    });

    it('goes as soon as their last sound is 300 ms old, when it came in the quiet after it', async () => {
      await talkingBeforeTheReply();
      callerAudio(QUIET, 200);
      const sent = socket.count('media');
      model.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });
      // 200 ms after their last sound: they may only be drawing breath.
      expect(socket.count('media')).toBe(sent);
      callerAudio(QUIET, 80);
      expect(socket.count('media')).toBe(sent);
      callerAudio(QUIET, 20);
      expect(socket.count('media')).toBe(sent + 20);
    });

    it('is not held at all once they have in fact finished, though OpenAI still hears speech', async () => {
      await talkingBeforeTheReply(400);
      // The turn detector's silence: OpenAI goes on hearing speech for about half a second after their last sound.
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
      const sent = socket.count('media');
      model.say('a1', 'Where exactly on I-95 are you?', { chunks: 2, finish: false });

      expect(socket.count('media')).toBe(sent + 20);
      expect(socket.count('clear')).toBe(0);
      expect(trail(CallEventType.HOLD_RESUMED)).toEqual([]);
    });

    it('is held under the hold already watching them, when there is one', async () => {
      // The reply was being generated as they began: the hold made then keeps it, as before.
      await greeted();
      await callerTurn('c1', MIKE);
      model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 200);
      model.callbacks.onSpokenText('a1', 'Where exactly on I-95 are you?');
      model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
      callerAudio(LOUD, BARGE_IN_VOICED_MS);
      await settle();

      expect(socket.count('clear')).toBe(1);
      expect(model.cancelResponse).not.toHaveBeenCalled();
    });
  });

  describe('a filler that comes due while the caller is talking', () => {
    it('is not played over them, when nothing was playing as they began and so no hold is watching', async () => {
      await greeted();
      await callerTurn('c1', MIKE);
      fillers.next.mockClear();
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 400);
      const sent = socket.count('media');

      vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
      await settle();
      expect(fillers.next).not.toHaveBeenCalled();
      // Nor the line for a stalled reply, though the stall is still counted.
      vi.advanceTimersByTime(REPLY_STALL_MS);
      await settle();
      expect(fillers.next).not.toHaveBeenCalled();
      expect(socket.count('media')).toBe(sent);
      expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.PROVIDER_ERROR, expect.objectContaining({ stage: 'reply_stalled' }));
    });

    it('is not played into a breath of theirs while OpenAI still hears them speaking: it was due for the turn before the one they are in', async () => {
      // Real call ada4611e: "Mm-hm." and "Got it." were each played a third of a second after the caller's
      // last word, in the middle of what they were saying. Each was due for the turn BEFORE the speech under way.
      await greeted();
      await callerTurn('c1', MIKE);
      fillers.next.mockClear();
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 400);
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);

      vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
      await settle();
      expect(fillers.next).not.toHaveBeenCalled();
    });

    it('is not played while the line is loud with them, before OpenAI has said they are speaking', async () => {
      // The same call: a recorded "Alright." was played 160 ms into the caller's next sentence. OpenAI said they
      // were speaking 220 ms after that; the line had been loud since they began.
      await greeted();
      await callerTurn('c1', MIKE);
      fillers.next.mockClear();
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
      callerAudio(LOUD, 160);

      vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
      await settle();
      expect(fillers.next).not.toHaveBeenCalled();
    });
  });

  it('does not add up separate short bursts after a resume into an interruption', async () => {
    await greeted();
    model.say('a1', 'So that is a Honda Civic at exit 12, and the number is the one you are calling from.', { chunks: 6, finish: false });
    socket.play(1);

    briefOverlap(); // resumed
    callerAudio(LOUD, 400);
    callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    callerAudio(LOUD, 400);
    expect(model.cancelResponse).not.toHaveBeenCalled();

    callerAudio(LOUD, BARGE_IN_VOICED_MS); // one long burst: a real interruption
    await settle();
    expect(model.cancelResponse).toHaveBeenCalled();
  });

  it('takes OpenAI\'s word for how long the caller spoke when their turn ends first', async () => {
    await greeted();
    model.say('a1', 'Where exactly on I-95 are you?', { finish: false });

    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(1_500);
    await settle();
    expect(model.cancelResponse).toHaveBeenCalled();
  });

  it('does nothing when the caller speaks while the receptionist is silent', async () => {
    await greeted();
    model.callbacks.onSpeechStarted();
    expect(socket.count('clear')).toBe(0);
    expect(model.cancelResponse).not.toHaveBeenCalled();
  });
});

describe('guardrails on live speech', () => {
  it('stop a reply that promises an arrival time, and have the model continue without it', async () => {
    await greeted();
    const promise = 'No problem, a truck will be there in 20 minutes';
    model.say('a1', promise, { finish: false });
    await settle();

    expect(model.cancelResponse).toHaveBeenCalled();
    expect(socket.count('clear')).toBe(1);
    expect(model.truncate).toHaveBeenCalledWith('a1', 0);
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.GUARDRAIL_TRIPPED,
      expect.objectContaining({ violations: ['arrival_time_promise'], attempt: 1 }),
    );
    // Told that none of it was heard, and why it was stopped.
    const verdict = checkReply(promise);
    expect(verdict.ok).toBe(false);
    const why = verdict.ok ? '' : verdict.violations[0]!.detail;
    expect(model.lastNote()).toBe(guardrailRecoveryInstructions(why, ''));
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'guardrail-recovery' }));
  });

  it('fall back to a fixed line when the model breaks a rule twice', async () => {
    await greeted();
    model.say('a1', 'A tow is about $80', { finish: false });
    model.say('a2', 'We have a truck available near you', { finish: false });
    await settle();

    expect(model.lastRequest()).toEqual(
      expect.objectContaining({ toolChoice: 'none', instructions: expect.stringContaining(SAFE_FALLBACK_LINE) }),
    );
  });

  it('ask for the fixed line again when a third reply is stopped, and for every one after it', async () => {
    // A simulated call: the model named a price on three turns. The third
    // stop asked for nothing in its place, and the caller heard "That'll"
    // and then silence, until "Still there?" seven seconds on.
    await greeted();
    model.say('a1', 'A tow is about $80', { finish: false });
    await callerTurn('c1', MIKE);
    model.say('a2', 'We have a truck available near you', { finish: false });
    await callerTurn('c2', MIKE);
    model.requestResponse.mockClear();

    model.say('a3', 'A driver will be there in 20 minutes', { finish: false });
    await settle();
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.GUARDRAIL_TRIPPED, expect.objectContaining({ attempt: 3 }));
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastRequest()).toEqual(
      expect.objectContaining({ reason: 'guardrail-fallback', toolChoice: 'none', instructions: expect.stringContaining(SAFE_FALLBACK_LINE) }),
    );

    await callerTurn('c3', MIKE);
    model.requestResponse.mockClear();
    model.say('a4', 'That will be $95 for the tow', { finish: false });
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'guardrail-fallback', instructions: expect.stringContaining(SAFE_FALLBACK_LINE) }));
    expect(socket.closed).toBe(false);
  });

  it('end the call as a technical failure when the model is stopped more than three times on one caller turn', async () => {
    // A model that cannot say even the fixed line would otherwise be stopped
    // and asked again for as long as the caller stayed on the line.
    await greeted();
    await callerTurn('c1', MIKE);
    for (let i = 1; i <= GUARDRAIL_STOPS_PER_TURN; i += 1) model.say(`a${i}`, 'A tow is about $80', { finish: false });
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'guardrail-fallback' }));
    expect(socket.closed).toBe(false);
    model.requestResponse.mockClear();

    model.say('a4', 'A tow is about $80', { finish: false });
    await settle();

    // Stopped like the others, and nothing more is asked of the model.
    expect(model.truncate).toHaveBeenCalledWith('a4', 0);
    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.PROVIDER_ERROR, expect.objectContaining({ stage: 'fatal' }));
    expect(socket.closed).toBe(true);
    expect(callSession.handleEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'PROVIDER_ERROR', message: expect.stringContaining('stopped for breaking a rule') },
      expect.objectContaining({ phrase: false, trace: expect.objectContaining({ endedBy: 'failure' }) }),
    );
  });

  it('send the rest of a question again when stopping the reply behind it cleared the line, and count none of what was cleared as heard', async () => {
    // A simulated call: a question was still playing when the model started
    // another reply by itself, which named a price. Stopping that reply
    // cleared everything Twilio held, the rest of the question too; Twilio
    // sent the question's marks back, each was counted as audio played, and
    // the question was recorded and written to the transcript as said in full.
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'I need a tow');
    model.say('a1', 'Where exactly on I-95 are you?', { chunks: 3 });
    socket.play(2); // the caller has heard 200 ms of its 600
    await settle();
    const framesBefore = socket.count('media');
    const said = () => callSession.logCallEvent.mock.calls.filter(([, , type, p]) => type === CallEventType.AI_RESPONSE && p.text === 'Where exactly on I-95 are you?').map(([, , , p]) => p);

    model.say('a2', 'A tow is about $80', { finish: false });
    await settle();
    expect(model.truncate).toHaveBeenCalledWith('a2', 0);
    expect(socket.count('clear')).toBe(1);
    // The other 400 ms of the question, twenty frames of it, sent again behind the clear; nothing of the stopped reply.
    expect(socket.count('media')).toBe(framesBefore + 20);
    const sinceClear = socket.sent.slice(socket.sent.findIndex((message) => message.event === 'clear') + 1);
    expect(sinceClear.filter((message) => message.event === 'media')).toHaveLength(20);

    // Twilio echoes the four marks of the audio it threw away. That audio was not heard.
    socket.play(4);
    await settle();
    expect(said()).toEqual([]);
    expect(order).toEqual(['caller: I need a tow']);

    // Then the marks of what was sent again: now the caller has heard the question to its end.
    socket.play();
    await settle();
    expect(said()).toEqual([expect.objectContaining({ stopped: null, heardMs: 600, audioMs: 600 })]);
    // In speaking order: the question, and behind it the reply that was stopped.
    expect(order).toEqual(['caller: I need a tow', 'ai: Where exactly on I-95 are you?', 'ai: A tow is about $80 [stopped]']);
  });

  it('stop the model thinking aloud, and tell it again rather than play the fixed line', async () => {
    await greeted();
    // Location settled, movability known: before, this was stopped as a movability question.
    model.say('a1', "Okay. What's my next move?", { finish: false });
    model.say('a2', 'The required action is to ask for your name.', { finish: false });
    await settle();

    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.GUARDRAIL_TRIPPED,
      expect.objectContaining({ violations: ['self_talk'], suppressed: "Okay. What's my next move?", attempt: 1 }),
    );
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.ACTION_DEVIATION, expect.anything());
    expect(model.lastNote()).toBe(SELF_TALK_RECOVERY_INSTRUCTIONS);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'self-talk-recovery' }));
    expect(model.lastRequest()?.instructions ?? '').not.toContain(SAFE_FALLBACK_LINE);
  });

  it('let the model repeat pricing the business configured, once it has looked it up', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce({
      output: { answered: true, fact: 'Pricing information: Local tows start at $75.' },
      ended: false,
      outcome: null,
      plan: null,
    });
    model.callTools([{ callId: 'fc1', name: 'get_business_information', arguments: { topic: 'pricing', question: 'How much?' } }]);
    await settle();

    model.say('a1', 'Local tows start at $75.');
    await settle();
    expect(model.cancelResponse).not.toHaveBeenCalled();
  });
});

describe('a reply made ahead of time (AI_REALTIME_PREDICT=end)', () => {
  // The reply that asks the next question first is the same reply whether it is asked for when the turn has ended
  // or a second before. Asked for before, outside the conversation, and kept back, it is ready when the turn ends.
  const ASKING: SlotValues = { serviceType: 'tow', location: '3114 Holloway Street' };
  const ANSWER = "It's a Honda Civic.";
  const SPOKEN = "Okay, a Civic. What's wrong with it?";
  const reasons = () => model.requestResponse.mock.calls.map(([request]) => request?.reason);
  const events = (type: CallEventType) => callSession.logCallEvent.mock.calls.filter(([, , logged]) => logged === type).map(([, , , payload]) => payload as Record<string, unknown>);
  const requested = (reason: string) => events(CallEventType.REPLY_REQUESTED).filter((payload) => payload.reason === reason);
  let heard: SttSessionCallbacks;

  /** A call on which the vehicle has just been asked about, and heard: the caller is about to answer. */
  async function asked(values: SlotValues = ASKING, predict: 'off' | 'end' | 'speech' = 'end', release: 'commit' | 'guarded' = 'commit', question = "What's the make and model?") {
    const liveWords: SttProvider = {
      name: 'fake',
      open: async (opened) => {
        heard = opened.callbacks;
        return { write() {}, finish: async () => undefined, close() {} };
      },
    };
    connect({ wordsWaitMs: WORDS_WAIT_MS, liveWords, speakFirst: true, predict, release });
    await greeted();
    await callerTurn('c0', values);
    model.callbacks.onCallerTranscript('c0', 'I need a tow.');
    await settle();
    model.say('a0', question);
    socket.play();
    await settle();
    // That turn was spoken to first, like every turn a question waits on: its save follows, and is done before they answer.
    expect(model.lastRequest()?.reason).toBe('save-after');
    model.callbacks.onResponseStarted('resp-save0', true, 'save-after', model.lastRequest()?.tag);
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(values));
    model.callbacks.onResponseDone({ id: 'resp-save0', status: 'completed', toolCalls: [{ callId: 'fc0', name: 'update_call_information', arguments: JSON.stringify({ serviceType: 'tow' }) }] });
    await settle();
    model.requestResponse.mockClear();
    callSession.logCallEvent.mockClear();
  }

  /** They say `text` in a second of speech, the live transcriber settles it where it was said, and they go quiet. */
  function says(text: string, quietMs = 400) {
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 1_000);
    heard.onSettledSegment?.(text, { startMs: 0, endMs: 1_000, isFinal: true, confidence: 0.99 });
    callerAudio(QUIET, quietMs);
  }

  /** OpenAI ends the turn. */
  async function turnEnds(values: SlotValues = ASKING) {
    model.callbacks.onSpeechStopped?.(1_400, { audioStartMs: 0, audioEndMs: 1_000 });
    await callerTurn('c1', values);
  }

  it('is asked for as they finish, kept back, and said the moment the turn has ended: no reply is asked of the model then', async () => {
    await asked();
    says(ANSWER);
    expect(model.predict).toHaveBeenCalledTimes(1);
    const made = model.predict.mock.calls[0]![0];
    expect(made.instructions).toContain(`RIGHT NOW\n${speakFirstInstructions(ANSWER, "What's wrong with it?")}`);
    expect(made.input).toEqual([expect.objectContaining({ role: 'system', text: expect.stringContaining('REQUIRED ACTION: ASK_VEHICLE') }), { role: 'user', text: ANSWER }]);

    // All of it comes, and none of it is heard: the turn has not ended.
    const sent = socket.count('media');
    model.predicted('pred-1', SPOKEN);
    expect(socket.count('media')).toBe(sent);

    await turnEnds();
    // The reply itself is not asked of the model: it is here. Only the save that follows any such reply is.
    expect(reasons()).toEqual(['save-after']);
    expect(socket.count('media')).toBe(sent + 10);
    expect(requested('speak-first')).toEqual([expect.objectContaining({ predicted: true, said: ANSWER, aheadMs: expect.any(Number) })]);

    // Said and heard: it is the receptionist's own line in the conversation.
    socket.play();
    await settle();
    expect(model.addAssistantMessage).toHaveBeenLastCalledWith(SPOKEN);
    expect(reasons()).toEqual(['save-after']);
    expect(model.cancelPrediction).not.toHaveBeenCalled();
    expect(events(CallEventType.AI_RESPONSE)).toContainEqual(expect.objectContaining({ text: SPOKEN, inReplyTo: 'speak-first' }));
  });

  it('is said as it comes when the turn ends while it is still being made', async () => {
    await asked();
    says(ANSWER);
    model.predicted('pred-1', 'Okay, a Civic.', { finish: false });
    const sent = socket.count('media');
    await turnEnds();
    expect(reasons()).toEqual([]);
    expect(socket.count('media')).toBe(sent + 10);
    // The rest goes straight through.
    model.predicted('pred-1', SPOKEN);
    expect(socket.count('media')).toBe(sent + 20);
  });

  it('is thrown away when the caller goes on, and another is made from all they said: their correction is what is answered', async () => {
    await asked();
    says(ANSWER);
    model.predicted('pred-1', SPOKEN);
    const sent = socket.count('media');
    // "It's a Honda Civic." ... "Actually, it's a Corolla."
    callerAudio(LOUD, 600);
    expect(model.cancelPrediction).toHaveBeenCalledWith('pred-1');
    heard.onSettledSegment?.("Actually, it's a Corolla.", { startMs: 1_400, endMs: 2_000, isFinal: true, confidence: 0.99 });
    callerAudio(QUIET, 600);
    model.callbacks.onSpeechStopped?.(2_400, { audioStartMs: 0, audioEndMs: 2_000 });
    await callerTurn('c1', ASKING);
    model.callbacks.onCallerTranscript('c1', "It's a Honda Civic. Actually, it's a Corolla.");
    vi.advanceTimersByTime(WORDS_WAIT_MS * 3);
    await settle();

    // Nothing of the first was said. A second was made for the whole of what they said, the correction in it:
    // that is the one this turn gets, and the caller's last word is the one it was made from.
    void sent;
    expect(model.predict).toHaveBeenCalledTimes(2);
    expect(model.predict.mock.calls[1]![0].input.at(-1)).toEqual({ role: 'user', text: "It's a Honda Civic. Actually, it's a Corolla." });
    model.predicted('pred-2', "Okay, a Corolla. What's wrong with it?");
    socket.play();
    await settle();
    const said = events(CallEventType.AI_RESPONSE).map((line) => line.text);
    expect(said).not.toContain(SPOKEN);
    expect(said).toContain("Okay, a Corolla. What's wrong with it?");
    expect(model.addAssistantMessage).not.toHaveBeenCalledWith(SPOKEN);
  });

  it('is thrown away when their finished line says more than it was made for', async () => {
    await asked();
    says('Honda.');
    expect(model.predict).toHaveBeenCalledTimes(1);
    model.predicted('pred-1', SPOKEN);
    const sent = socket.count('media');
    // The turn's own words turn out to say more, and of something else: where the car is.
    model.callbacks.onSpeechStopped?.(1_400, { audioStartMs: 0, audioEndMs: 1_000 });
    heard.onSettledSegment?.('Civic, and it is at the Shell on Fifth.', { startMs: 600, endMs: 1_000, isFinal: true, confidence: 0.99 });
    await callerTurn('c1', ASKING);
    await settle();

    expect(model.cancelPrediction).toHaveBeenCalledWith('pred-1');
    expect(socket.count('media')).toBe(sent);
    expect(requested('speak-first').every((made) => made.predicted !== true)).toBe(true);
  });

  it('is still said when they only finished off the answer it was made for (real call 073065aa)', async () => {
    // "It's a Honda" was what the live transcriber had when the reply was made; "Civic." came after. On the call
    // the reply was thrown away for it, and the same reply was made again from scratch.
    await asked();
    says("It's a Honda");
    expect(model.predict).toHaveBeenCalledTimes(1);
    model.predicted('pred-1', SPOKEN);
    const sent = socket.count('media');
    model.callbacks.onSpeechStopped?.(1_400, { audioStartMs: 0, audioEndMs: 1_000 });
    heard.onSettledSegment?.('Civic.', { startMs: 800, endMs: 1_000, isFinal: true, confidence: 0.99 });
    await callerTurn('c1', ASKING);
    await settle();

    expect(model.cancelPrediction).not.toHaveBeenCalled();
    expect(socket.count('media')).toBe(sent + 10);
    expect(requested('speak-first')).toEqual([expect.objectContaining({ predicted: true })]);
  });

  describe('said early (AI_REALTIME_RELEASE=guarded)', () => {
    it('is said once our own detector is sure they have finished, before OpenAI has ended the turn, and is that turn\'s reply', async () => {
      await asked(ASKING, 'end', 'guarded');
      says(ANSWER);
      expect(model.predict).toHaveBeenCalledTimes(1);
      const sent = socket.count('media');
      // Its sound arrives 400 ms into their quiet, the detector sure of the end: it goes out now. OpenAI has not ended the turn.
      model.predicted('pred-1', SPOKEN);
      expect(socket.count('media')).toBe(sent + 10);
      expect(requested('speak-first')).toEqual([]);

      await turnEnds();
      await settle();
      // Checked against the turn like any other, and taken as its reply: nothing more is sent, and no reply is asked of the model.
      expect(socket.count('media')).toBe(sent + 10);
      expect(requested('speak-first')).toEqual([expect.objectContaining({ predicted: true, early: true, said: ANSWER })]);
      expect(reasons()).toEqual(['save-after']);
      expect(model.cancelPrediction).not.toHaveBeenCalled();

      socket.play();
      await settle();
      expect(model.addAssistantMessage.mock.calls.filter(([text]) => text === SPOKEN)).toHaveLength(1);
      expect(events(CallEventType.AI_RESPONSE).filter((line) => line.text === SPOKEN)).toEqual([expect.objectContaining({ inReplyTo: 'speak-first' })]);
    });

    it('is not said early while they have been quiet for less than the guard', async () => {
      await asked(ASKING, 'end', 'guarded');
      // 300 ms of quiet: what they say next would still be put in the same turn by OpenAI.
      says(ANSWER, 300);
      const sent = socket.count('media');
      model.predicted('pred-1', SPOKEN);
      expect(socket.count('media')).toBe(sent);
      // 60 ms more, and it goes.
      callerAudio(QUIET, 60);
      expect(socket.count('media')).toBe(sent + 10);
    });

    it('is stopped at once when they go on speaking before their turn has ended, and the turn gets a reply made from all they said', async () => {
      await asked(ASKING, 'end', 'guarded');
      says(ANSWER);
      model.predicted('pred-1', SPOKEN, { finish: false });
      const sent = socket.count('media');
      const cleared = socket.count('clear');
      expect(sent).toBeGreaterThan(0);
      // "It's a Honda Civic." ... "Actually, it's a Corolla."
      callerAudio(LOUD, 600);
      expect(socket.count('clear')).toBeGreaterThan(cleared);
      expect(model.cancelPrediction).toHaveBeenCalledWith('pred-1');
      // What still comes of it goes nowhere.
      const after = socket.count('media');
      model.predicted('pred-1', SPOKEN);
      expect(socket.count('media')).toBe(after);

      heard.onSettledSegment?.("Actually, it's a Corolla.", { startMs: 1_400, endMs: 2_000, isFinal: true, confidence: 0.99 });
      callerAudio(QUIET, 600);
      model.callbacks.onSpeechStopped?.(2_400, { audioStartMs: 0, audioEndMs: 2_000 });
      await callerTurn('c1', ASKING);
      model.callbacks.onCallerTranscript('c1', "It's a Honda Civic. Actually, it's a Corolla.");
      vi.advanceTimersByTime(WORDS_WAIT_MS * 3);
      await settle();
      // Never taken as the turn's reply.
      expect(requested('speak-first').every((made) => made.early !== true)).toBe(true);
      expect(events(CallEventType.AI_RESPONSE).filter((line) => line.text === SPOKEN && line.inReplyTo === 'speak-first' && !line.stopped)).toEqual([]);
    });
  });

  it('is not made for a name or an address, which are not taken on one transcriber\'s word', async () => {
    const NAMING: SlotValues = { serviceType: 'tow', location: '3114 Holloway Street', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: "won't start", vehicleMovable: false };
    expect(stateOf(NAMING).nextAction).toBe('ASK_CUSTOMER_NAME');
    // The question put is the one that is next: a question about the vehicle, which is saved, would be stopped.
    await asked(NAMING, 'end', 'commit', 'And who am I speaking with?');
    says('Mike.');
    expect(model.predict).not.toHaveBeenCalled();
  });

  it('is asked for while they are still speaking, once their words so far have read as a whole answer for a moment (speech)', async () => {
    await asked(ASKING, 'speech');
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 800);
    // The live transcriber's running text already has the answer; they are still talking ("... the blue one").
    heard.onInterimTranscript?.(ANSWER, { startMs: 0, endMs: 800, isFinal: false, confidence: 0.9 });
    callerAudio(LOUD, 100);
    expect(model.predict).not.toHaveBeenCalled();
    callerAudio(LOUD, 200);
    expect(model.predict).toHaveBeenCalledTimes(1);
    expect(model.predict.mock.calls[0]![0].input.at(-1)).toEqual({ role: 'user', text: ANSWER });
    // Nothing of it is heard while they speak.
    const sent = socket.count('media');
    model.predicted('pred-1', SPOKEN);
    expect(socket.count('media')).toBe(sent);
  });

  it('is not asked for while they speak when only the end of the turn is switched on', async () => {
    await asked(ASKING, 'end');
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 800);
    heard.onInterimTranscript?.(ANSWER, { startMs: 0, endMs: 800, isFinal: false, confidence: 0.9 });
    callerAudio(LOUD, 400);
    expect(model.predict).not.toHaveBeenCalled();
  });

  it('is not made at all unless it is switched on', async () => {
    await asked(ASKING, 'off');
    says(ANSWER);
    expect(model.predict).not.toHaveBeenCalled();
    await turnEnds();
    expect(reasons()).toEqual(['speak-first']);
  });
});

describe('the next question asked before the answer is saved', () => {
  // A reply of the model either speaks or saves. Saved first, the caller
  // waits through a silent reply for the question: about 0.8 s longer on a
  // real call (61fb40a9). Where the question that follows an answer is
  // already known, it is asked first and the answer saved straight after.
  /** The vehicle is asked for, and what is wrong with it is known to come next. */
  const ASKING: SlotValues = { serviceType: 'tow', location: '3114 Holloway Street' };
  const SAVED: SlotValues = { ...ASKING, vehicleMake: 'Honda', vehicleModel: 'Civic' };
  const ANSWER = "It's a Honda Civic.";
  const SPOKEN = "Okay, a Civic. What's wrong with it?";
  const SAVE = [{ callId: 'fc1', name: 'update_call_information', arguments: JSON.stringify({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) }];
  const reasons = () => model.requestResponse.mock.calls.map(([request]) => request?.reason);

  /** The caller's turn ends on `said`, known before the reply is asked for. */
  async function answers(said: string, speakFirst = true) {
    connect({ wordsWaitMs: WORDS_WAIT_MS, speakFirst });
    await greeted();
    model.requestResponse.mockClear();
    fillers.next.mockClear();
    await callerTurn('c1', ASKING);
    model.callbacks.onCallerTranscript('c1', said);
    await settle();
  }

  /** The model's reply that saves, as asked for after the question. */
  async function saves(state: ReturnType<typeof backend>, toolCalls = SAVE) {
    model.callbacks.onResponseStarted('resp-save', true, 'save-after', model.lastRequest()?.tag);
    callSession.applyIntakeOperation.mockResolvedValueOnce(state);
    model.callbacks.onResponseDone({ id: 'resp-save', status: 'completed', toolCalls });
    await settle();
  }

  it('is built on a plan that names the question after this one', () => {
    expect(stateOf(ASKING).nextAction).toBe('ASK_VEHICLE');
    expect(stateOf(ASKING).ifAnswered).toEqual({ topic: 'condition', sample: "What's wrong with it?" });
    expect(stateOf(SAVED).nextAction).toBe('ASK_VEHICLE_CONDITION');
  });

  it('asks the question first, without tools, then asks for the save on its own, and asks nothing more', async () => {
    await answers(ANSWER);
    expect(reasons()).toEqual(['speak-first']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    // A recorded acknowledgement was played as their turn ended: the reply is told not to open with another.
    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(fillers.next).toHaveBeenLastCalledWith('detail');
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${speakFirstInstructions(ANSWER, "What's wrong with it?", true)}`);

    model.say('a1', SPOKEN);
    socket.play();
    await settle();
    expect(reasons()).toEqual(['speak-first', 'save-after']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'required' }));
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${saveAfterInstructions(ANSWER)}`);

    await saves(backend(SAVED));
    // The caller is answering the question they heard: the results go back with no reply asked for.
    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(request).toBeNull();
    expect(note).toContain(`You ALREADY SAID: "${SPOKEN}"`);
    expect(note).toContain('REQUIRED ACTION: ASK_VEHICLE_CONDITION');
    expect(reasons()).toEqual(['speak-first', 'save-after']);
    // No second acknowledgement: not when the save began, and not with its results.
    expect(fillers.next).toHaveBeenCalledTimes(1);
  });

  it('leaves the question standing when the save changed what comes next, since what it asks for is still needed', async () => {
    // It used to be stopped and asked again under the fresh plan. The caller is answering a question about
    // something still missing: the vehicle is asked for again on their next turn, from the state as it then stands.
    await answers(ANSWER);
    model.say('a1', SPOKEN, { chunks: 4 });
    await settle();
    // The value was refused: the vehicle is still what is needed.
    await saves(backend(ASKING));

    expect(stateOf(ASKING).needed?.map((need) => need.topic)).toEqual(expect.arrayContaining(['vehicle', 'condition']));
    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(request).toBeNull();
    expect(note).toContain('REQUIRED ACTION: ASK_VEHICLE');
    expect(note).toContain(`You ALREADY SAID: "${SPOKEN}"`);
    expect(model.addNote.mock.calls.map(([text]) => text)).not.toContainEqual(expect.stringContaining('has to wait'));
    expect(socket.count('clear')).toBe(0);
  });

  it('speaks first for a line that is not the answer to the question too: the model is given what is still needed, and the save follows', async () => {
    // It used to go the ordinary way, saved first, and the caller waited through a silent reply for the words.
    const said = "I'm on the shoulder now.";
    await answers(said);
    expect(reasons()).toEqual(['speak-first']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    const state = stateOf(ASKING);
    // No line is known to follow this one: the model asks for what comes next itself.
    const kind = classifyCallerWords(said);
    const acked = fillers.next.mock.calls.length === 1;
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${speakThenSaveInstructions(state, { text: said, kind }, acked)}`);
    expect(model.lastRequest()!.instructions).not.toContain('ask exactly:');

    model.say('a1', "Okay, you're on the shoulder. What's the make and model?");
    socket.play();
    await settle();
    expect(reasons()).toEqual(['speak-first', 'save-after']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'required' }));
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${saveAfterInstructions(said)}`);
  });

  it('goes the ordinary way for a question, and when it is switched off', async () => {
    await answers('How long will it take?');
    expect(reasons()).toEqual(['caller-turn']);

    await answers(ANSWER, false);
    expect(reasons()).toEqual(['caller-turn']);
    expect(model.lastRequest()).not.toHaveProperty('toolChoice');
  });

  it('has a turn that ends while the save is on its way wait for it, and answers it with the results', async () => {
    await answers(ANSWER);
    model.say('a1', SPOKEN);
    socket.play();
    await settle();
    const stateReads = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'state').length;
    const before = stateReads();

    // They answer the question before the save has come back.
    model.callbacks.onCallerTurn('c2');
    await settle();
    expect(stateReads()).toBe(before);
    expect(reasons()).toEqual(['speak-first', 'save-after']);

    await saves(backend(SAVED));
    const [, , request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(request).toEqual(expect.objectContaining({ reason: 'tool-results' }));
  });

  it('lets go of a save that never comes, and replies to a turn that ended meanwhile', async () => {
    await answers(ANSWER);
    model.say('a1', SPOKEN);
    socket.play();
    await settle();
    model.callbacks.onCallerTurn('c2');
    await settle();

    // The reply asked to save made no tool call.
    model.callbacks.onResponseStarted('resp-save', true, 'save-after', model.lastRequest()?.tag);
    model.callbacks.onResponseDone({ id: 'resp-save', status: 'completed', toolCalls: [] });
    model.callbacks.onCallerTranscript('c2', "It won't start.");
    await settle();

    expect(reasons()).toEqual(['speak-first', 'save-after', 'caller-turn']);
  });

  it('leaves the save to the ordinary path when the caller speaks again before the question is out', async () => {
    await answers(ANSWER);
    const id = model.say('a1', SPOKEN, { finish: false });
    // A new turn ends while the reply is still being generated.
    model.callbacks.onCallerTurn('c2');
    model.callbacks.onResponseDone({ id, status: 'cancelled', toolCalls: [] });
    model.callbacks.onCallerTranscript('c2', 'Actually it is a Toyota Corolla.');
    await settle();

    expect(reasons()).not.toContain('save-after');
    expect(reasons().at(-1)).toBe('caller-turn');
  });
});

describe("the caller's name", () => {
  // On a real call (579edadd) "It's Trevor" was transcribed "It's travel.",
  // then "It's terrible." and "It's Tavern.": the receptionist said "Travel,
  // got it" and "Okay, Tavern", "It's travel." went on the lead as a note,
  // and the caller said "Jesus Christ" before the name was saved.
  /** Everything before the name is saved: the name is asked for, and the question after it is known. */
  const BEFORE_NAME: SlotValues = {
    serviceType: 'tow',
    location: '3114 Holloway Street',
    vehicleMake: 'Toyota',
    vehicleModel: 'Corolla',
    vehicleCondition: "won't start",
    vehicleMovable: false,
  };
  /** The backend at the name, with the year not yet asked: as on the real call, the year is the question after it. */
  function atTheName() {
    const ctx = { ...initialContext({ customerPhone: '+18174098408', ...BEFORE_NAME }), asked: { ASK_VEHICLE_DETAIL: { count: 1, turn: 0 } }, phoneConfirmed: false };
    const plan = determineNextAction(ctx, { emergencyNumber: '911' });
    return { output: { state: describeIntake(ctx, plan) }, ended: false, outcome: null, plan };
  }
  const NEXT = () => atTheName().output.state.ifAnswered!.sample;
  const reasons = () => model.requestResponse.mock.calls.map(([request]) => request?.reason);

  /** The caller's turn ends on `said`, known before the reply is asked for. */
  async function answers(itemId: string, said: string) {
    nextStateIs(BEFORE_NAME, atTheName());
    await callerTurn(itemId);
    model.callbacks.onCallerTranscript(itemId, said);
    await settle();
  }

  /** AI_REALTIME_SPELL_NAME: off unless a test turns it on. */
  async function asked(speakFirst = true, spellNames = true) {
    connect({ wordsWaitMs: WORDS_WAIT_MS, speakFirst, spellNames });
    await greeted();
    model.requestResponse.mockClear();
  }

  it('is built on a plan that asks the name, with the question after it known', () => {
    expect(atTheName().output.state.nextAction).toBe('ASK_CUSTOMER_NAME');
    expect(NEXT()).toBe('What year is the Corolla?');
  });

  it('is said back when it is a name, by itself, and saved as that name', async () => {
    for (const spellNames of [true, false]) {
      await asked(true, spellNames);
      await answers('c1', "It's Trevor.");
      expect(reasons()).toEqual(['speak-first']);
      expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${nameSpeakFirstInstructions('Trevor', NEXT())}`);

      model.say('a1', `Thanks, Trevor. ${NEXT()}`);
      socket.play();
      await settle();
      expect(reasons()).toEqual(['speak-first', 'save-after']);
      expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${saveNameInstructions('Trevor')}`);
    }
  });

  describe('with no spelling asked for (AI_REALTIME_SPELL_NAME off, as by default)', () => {
    it('thanks the caller for a name that did not come through, says none of it back, and saves it as heard', async () => {
      await asked(true, false);
      await answers('c1', "It's travel.");
      expect(reasons()).toEqual(['speak-first']);
      expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${heardNameSpeakFirstInstructions("It's travel.", NEXT())}`);
      expect(model.lastRequest()!.instructions).not.toContain(SPELL_YOUR_NAME);

      model.say('a1', `Thanks. ${NEXT()}`);
      socket.play();
      await settle();
      expect(reasons()).toEqual(['speak-first', 'save-after']);
      expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${saveHeardNameInstructions("It's travel.")}`);
    });

    it('saves it the ordinary way where the next question is not asked first, with nothing asked of the caller', async () => {
      await asked(false, false);
      await answers('c1', "It's travel.");
      expect(reasons()).toEqual(['caller-turn']);
      expect(model.lastRequest()).not.toHaveProperty('toolChoice');
      expect(model.lastRequest()!.instructions ?? '').not.toContain(SPELL_YOUR_NAME);
    });
  });

  it('is asked to be spelled when it did not come through as a name, with nothing of it said back or saved', async () => {
    await asked();
    await answers('c1', "It's travel.");
    expect(reasons()).toEqual(['caller-turn']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${spellNameInstructions("It's travel.")}`);
    expect(model.lastRequest()!.instructions).toContain(SPELL_YOUR_NAME);
    // The note does not quote the words: it would say to save what is in the transcript.
    expect(model.lastNote()).not.toContain('travel');
  });

  it('is asked to be spelled once a call: a second that does not come through is the model\'s to save as it heard it', async () => {
    await asked();
    await answers('c1', "It's travel.");
    model.say('a1', SPELL_YOUR_NAME);
    socket.play();
    await settle();

    await answers('c2', "It's Tavern.");
    // Spoken to first like any other answer: thanked for, with none of it said back, and saved as heard straight after.
    expect(reasons()).toEqual(['caller-turn', 'speak-first']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${heardNameSpeakFirstInstructions("It's Tavern.", NEXT())}`);
    expect(model.lastRequest()!.instructions ?? '').not.toContain(SPELL_YOUR_NAME);

    model.say('a2', `Thanks. ${NEXT()}`);
    socket.play();
    await settle();
    expect(reasons()).toEqual(['caller-turn', 'speak-first', 'save-after']);
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${saveHeardNameInstructions("It's Tavern.")}`);
  });

  it('is given a moment to go on as it is spelled, and the letters that follow are read with it', async () => {
    await asked();
    await answers('c1', "It's travel.");
    model.say('a1', SPELL_YOUR_NAME);
    socket.play();
    await settle();

    // They stop after three letters, and the turn detector ends the turn.
    await answers('c2', 'T-R-E.');
    vi.advanceTimersByTime(UNFINISHED_WAIT_MS - 100);
    await settle();
    expect(reasons()).toEqual(['caller-turn']);

    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(900);
    await answers('c3', 'V-O-R.');
    vi.advanceTimersByTime(UNFINISHED_WAIT_MS);
    await settle();
    expect(reasons()).toEqual(['caller-turn', 'speak-first']);
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${nameSpeakFirstInstructions('Trevor', NEXT())}`);
  });

  it('is saved first as the name it spells where the next question is not asked first', async () => {
    await asked(false);
    await answers('c1', "It's travel.");
    model.say('a1', SPELL_YOUR_NAME);
    socket.play();
    await settle();

    await answers('c2', 'T-R-E-V-O-R.');
    vi.advanceTimersByTime(UNFINISHED_WAIT_MS);
    await settle();
    expect(reasons()).toEqual(['caller-turn', 'caller-turn']);
    expect(model.lastRequest()).not.toHaveProperty('toolChoice');
    expect(model.lastRequest()!.instructions).toContain(`RIGHT NOW\n${spelledNameInstructions('Trevor')}`);
  });
});

describe('an answer to a question people think over (AI_REALTIME_PATIENCE_MS)', () => {
  // On a real call (40098d72) the caller said "I am in 70", stopped for 1.3 s,
  // and went on "Second Street on Broadway Avenue". The turn ended at 1.2 s,
  // and the receptionist asked for a cross street over the rest of it.
  const PATIENCE_MS = 600;
  const ASKING_WHERE: SlotValues = { serviceType: 'tow', vehicleCondition: 'flat tire' };
  const reasons = () => model.requestResponse.mock.calls.map(([request]) => request?.reason);
  const events = (type: string) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);
  const requested = (reason: string) => events(CallEventType.REPLY_REQUESTED).filter((payload) => payload.reason === reason);

  async function says(itemId: string, said: string, values: SlotValues = ASKING_WHERE) {
    await callerTurn(itemId, values);
    model.callbacks.onCallerTranscript(itemId, said);
    await settle();
  }

  async function ready(patienceMs = PATIENCE_MS) {
    connect({ wordsWaitMs: WORDS_WAIT_MS, patienceMs });
    await greeted();
    model.requestResponse.mockClear();
  }

  it('asks the location question here', () => {
    expect(stateOf(ASKING_WHERE).nextAction).toBe('ASK_LOCATION');
  });

  it('waits that long before the reply, and no longer', async () => {
    await ready();
    await says('c1', 'I am in 70');
    vi.advanceTimersByTime(PATIENCE_MS - 1);
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(fillers.next).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    await settle();
    expect(reasons()).toEqual(['caller-turn']);
    // Answered as it stands: not asked to finish it.
    expect(model.lastRequest()!.instructions ?? '').not.toContain('what?"');
  });

  it('answers once, and whole, when they go on in that time', async () => {
    await ready();
    await says('c1', 'I am in 70');
    vi.advanceTimersByTime(PATIENCE_MS / 2);
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(1_500);
    await says('c2', 'Second Street on Broadway Avenue.');
    vi.advanceTimersByTime(PATIENCE_MS * 3);
    await settle();

    expect(reasons()).toEqual(['caller-turn']);
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: 'I am in 70 Second Street on Broadway Avenue.', turn: 2 })]);
  });

  it('does not wait after a yes or no, after a question of theirs, or with no patience set', async () => {
    // Is this the best number? Yes.
    const AT_THE_NUMBER: SlotValues = { ...ASKING_WHERE, location: '3114 Holloway Street', vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehicleMovable: false, customerName: 'Trevor' };
    expect(stateOf(AT_THE_NUMBER).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    await ready();
    await says('c1', 'Yeah.', AT_THE_NUMBER);
    expect(reasons()).toEqual(['caller-turn']);

    await ready();
    await says('c1', 'How long will it take?');
    expect(reasons()).toEqual(['caller-turn']);

    await ready(0);
    await says('c1', 'I am in 70');
    expect(reasons()).toEqual(['caller-turn']);
  });

  it('is written in the journal of the call, so a replay waits the same', async () => {
    const sink = new MemoryJournalSink();
    const gateway = new RealtimeVoiceGateway(
      callSession as never,
      businessConfig as never,
      ({ instructions, callbacks, transcriptionPrompt }) => (model = new FakeConversation(instructions, callbacks, transcriptionPrompt)),
      fillers,
      judge,
      undefined,
      undefined,
      0,
      undefined,
      false,
      sink,
      'openai',
      { patienceMs: PATIENCE_MS, spellNames: true },
    );
    gateway.handleConnection(new FakeTwilioSocket() as never);
    expect((gateway as unknown as { journalSettings(): Record<string, unknown> }).journalSettings()).toEqual(
      expect.objectContaining({ patienceMs: PATIENCE_MS, spellNames: true }),
    );
  });
});

describe("the caller's audio (CALL_JOURNAL_AUDIO)", () => {
  // Kept so that a line the transcribers got wrong can be listened to and transcribed again: on a
  // real call (4dbce454) what the caller had said was guessed from two transcripts that disagreed.
  function connectWith(sink: JournalSink) {
    const gateway = new RealtimeVoiceGateway(
      callSession as never,
      businessConfig as never,
      ({ instructions, callbacks, transcriptionPrompt }) => (model = new FakeConversation(instructions, callbacks, transcriptionPrompt)),
      fillers,
      judge,
      undefined,
      undefined,
      0,
      undefined,
      false,
      sink,
      'openai',
      { patienceMs: 0, spellNames: false },
    );
    socket = new FakeTwilioSocket();
    gateway.handleConnection(socket as never);
  }
  const FRAMES = [Buffer.alloc(160, 0x11), Buffer.alloc(160, 0x22), Buffer.alloc(160, 0x33)];
  const hear = () => FRAMES.forEach((frame) => socket.fromTwilio({ event: 'media', media: { payload: frame.toString('base64') } }));

  it('is handed over with the journal when the sink keeps audio: every frame, in step with the journal', async () => {
    const written: Array<{ journal: CallJournal; audio?: Buffer }> = [];
    connectWith({ keepsAudio: true, write: (journal, audio) => void written.push({ journal, audio }) });
    await startCall();
    hear();
    socket.fromTwilio({ event: 'stop' });
    await settle();

    expect(written).toHaveLength(1);
    const { journal, audio } = written[0]!;
    expect(audio!.subarray(audio!.length - 480)).toEqual(Buffer.concat(FRAMES));
    // A position in the audio is the sum of the journal's media entries before it.
    const journalled = journal.entries.filter((entry) => entry.dir === 'in' && entry.name === 'media').reduce((sum, entry) => sum + (entry.data as { bytes: number }).bytes, 0);
    expect(audio!.length).toBe(journalled);
  });

  it('is not gathered for a sink that does not ask for it', async () => {
    const write = vi.fn();
    connectWith({ write });
    await startCall();
    hear();
    model.callbacks.onResponseStarted('resp-1', true, 'caller-turn');
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0x44));
    socket.fromTwilio({ event: 'stop' });
    await settle();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![1]).toBeUndefined();
    expect(write.mock.calls[0]![2]).toBeUndefined();
  });

  it('is handed over with what was sent to the caller as well: every frame sent to Twilio, in step with the journal', async () => {
    // So the call can be heard whole afterwards, the receptionist with the caller: the journal says when each
    // frame was sent and what a clear dropped, and with the frames themselves that is what the caller heard.
    const written: Array<{ journal: CallJournal; sent?: Buffer }> = [];
    connectWith({ keepsAudio: true, write: (journal, _audio, sent) => void written.push({ journal, sent }) });
    await startCall();
    hear();
    model.callbacks.onResponseStarted('resp-1', true, 'caller-turn');
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0x44));
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0x55));
    socket.fromTwilio({ event: 'stop' });
    await settle();

    expect(written).toHaveLength(1);
    const { journal, sent } = written[0]!;
    const journalled = journal.entries.filter((entry) => entry.dir === 'out' && entry.source === 'twilio' && entry.name === 'media').reduce((sum, entry) => sum + (entry.data as { bytes: number }).bytes, 0);
    expect(journalled).toBeGreaterThanOrEqual(3200);
    expect(sent!.length).toBe(journalled);
    // The reply's own frames are the last sent, byte for byte and in order.
    expect(sent!.subarray(sent!.length - 3200)).toEqual(Buffer.concat([Buffer.alloc(1600, 0x44), Buffer.alloc(1600, 0x55)]));
  });
});

describe('a save made in silence', () => {
  // A reply of the model either speaks or saves. On a turn that saves, the
  // words the caller waits for are a second reply away, so a recorded ack is
  // played in the gap, and the note with the results says it was said.
  const SAVE = [{ callId: 'fc1', name: 'update_call_information', arguments: { location: 'I-95, exit 42' } }];
  const ACK_HEARD = "The caller has just heard a short ack from you. Don't say another: start with what comes next.";
  const media = () => socket.count('media');

  /** The caller's turn has ended and the reply to it has been asked for. */
  async function waiting() {
    await greeted();
    await callerTurn('c1', MIKE);
    fillers.next.mockClear();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend({ ...MIKE, location: 'I-95, exit 42' }));
  }

  it('is covered by a recorded ack, at once, and the reply to the results is told it was said', async () => {
    await waiting();
    const before = media();
    model.callTools(SAVE);
    await settle();

    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(fillers.next).toHaveBeenCalledWith('detail');
    expect(media()).toBe(before + 10);
    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    // Told an ack was heard, never its words: quoted, the model said it again on a live run.
    expect(note).toContain(ACK_HEARD);
    expect(note).not.toContain('One moment.');
    expect(note).not.toContain('ALREADY SAID');
    // The rule goes with the reply itself as well: in the note alone, 3 save
    // turns in 11 opened with a second ack on a live run. Tools stay allowed.
    expect(request.instructions).toContain(`RIGHT NOW\n${NO_SECOND_ACK_INSTRUCTIONS}`);
    expect(request.instructions).not.toContain('One moment.');
    expect(request).not.toHaveProperty('toolChoice');
    const logged = callSession.logCallEvent.mock.calls.filter(([, , t]) => t === CallEventType.REPLY_REQUESTED).map(([, , , payload]) => payload);
    expect(logged).toContainEqual(expect.objectContaining({ reason: 'tool-results', instructions: NO_SECOND_ACK_INSTRUCTIONS }));
    expect(request).toEqual(expect.objectContaining({ reason: 'tool-results' }));
  });

  it('is covered as soon as the model begins the save, and not again when it is done', async () => {
    // The call is not finished until some 600 ms after it begins: the ack fills that wait too.
    await waiting();
    const before = media();
    model.callbacks.onResponseStarted('resp-save', true, 'caller-turn', model.lastRequest()?.tag);
    model.callbacks.onToolCallStarted?.('resp-save', 'update_call_information');
    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(fillers.next).toHaveBeenCalledWith('detail');
    expect(media()).toBe(before + 10);

    model.callbacks.onResponseDone({ id: 'resp-save', status: 'completed', toolCalls: SAVE.map((call) => ({ ...call, arguments: JSON.stringify(call.arguments) })) });
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(model.submitToolResults.mock.calls.at(-1)![1]).toContain(ACK_HEARD);
    expect(model.submitToolResults.mock.calls.at(-1)![1]).not.toContain('One moment.');

    // In the trail it is an ack, part of the reply, and not a filler covering a late one.
    socket.play();
    await settle();
    await callerTurn('c2', MIKE);
    const logged = (type: string) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);
    expect(logged(CallEventType.AI_RESPONSE)).toContainEqual(expect.objectContaining({ text: 'One moment.', filler: true, ack: true, turn: 1 }));
    expect(logged(CallEventType.TURN_TIMING)).toEqual([expect.objectContaining({ turn: 1, ackMs: expect.any(Number), voiceMs: expect.any(Number), fillers: 0 })]);
  });

  it('is not covered as it begins when the tool is not the save, or is not named yet', async () => {
    await waiting();
    model.callbacks.onResponseStarted('resp-1', true, 'caller-turn', model.lastRequest()?.tag);
    model.callbacks.onToolCallStarted?.('resp-1', 'get_business_information');
    model.callbacks.onToolCallStarted?.('resp-1', null);

    expect(fillers.next).not.toHaveBeenCalled();
  });

  it('is not covered as it begins when the model spoke first in the same reply', async () => {
    await waiting();
    const id = model.say('a1', 'Exit 42, got it.', { finish: false });
    model.callbacks.onToolCallStarted?.(id, 'update_call_information');

    expect(fillers.next).not.toHaveBeenCalled();
  });

  it('plays no second filler while the reply to the results is on its way', async () => {
    await waiting();
    model.callTools(SAVE);
    await settle();
    socket.play();
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS * 2);
    await settle();

    expect(fillers.next).toHaveBeenCalledTimes(1);
  });

  it('is left alone when the model spoke with the save', async () => {
    await waiting();
    const id = model.say('a1', 'Exit 42, got it.', { finish: false });
    socket.play();
    model.callbacks.onResponseDone({ id, status: 'completed', toolCalls: SAVE.map((call) => ({ ...call, arguments: JSON.stringify(call.arguments) })) });
    await settle();

    expect(fillers.next).not.toHaveBeenCalled();
    // What the model said itself is still quoted back to it, as before.
    expect(model.submitToolResults.mock.calls.at(-1)![1]).toContain('You ALREADY SAID: "Exit 42, got it."');
    expect(model.submitToolResults.mock.calls.at(-1)![1]).not.toContain(ACK_HEARD);
    expect(model.submitToolResults.mock.calls.at(-1)![2]).toEqual({ reason: 'tool-results', tag: expect.any(String) });
  });

  it('still has the read-back said word for word after the ack', async () => {
    const ALL: SlotValues = { ...MIKE, location: 'I-95 near exit 42', vehicleMovable: false, vehicleCondition: 'broke down' };
    await greeted();
    await callerTurn('c1', MIKE);
    fillers.next.mockClear();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(ALL, { phoneConfirmed: true }));
    model.callTools(SAVE);
    await settle();

    const state = stateOf(ALL, { phoneConfirmed: true });
    expect(state.nextAction).toBe('CONFIRM_DETAILS');
    expect(fillers.next).toHaveBeenCalledTimes(1);
    const request = model.submitToolResults.mock.calls.at(-1)![2];
    expect(request).toEqual(expect.objectContaining({ reason: 'read-back', toolChoice: 'none' }));
    expect(request.instructions).toContain(exactLineInstructions(renderReadBack(state.readBack!)));
    expect(request.instructions).not.toContain(NO_SECOND_ACK_INSTRUCTIONS);
  });

  it('is left alone for a lookup, which saves nothing', async () => {
    await waiting();
    model.callTools([{ callId: 'fc1', name: 'get_business_information', arguments: { topic: 'hours' } }]);
    await settle();

    expect(fillers.next).not.toHaveBeenCalled();
  });

  it('is left alone when no caller is waiting on a reply', async () => {
    await greeted();
    fillers.next.mockClear();
    model.callTools(SAVE);
    await settle();

    expect(fillers.next).not.toHaveBeenCalled();
  });

  it('is left alone while the caller is talking again', async () => {
    await waiting();
    model.callbacks.onSpeechStarted();
    model.callTools(SAVE);
    await settle();

    expect(fillers.next).not.toHaveBeenCalled();
  });

  it('is left alone when the save ends the call: the goodbye is next', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    fillers.next.mockClear();
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { callEnded: true }, ended: true, outcome: 'lead_created', plan: null });
    model.callTools(SAVE);
    await settle();

    expect(fillers.next).not.toHaveBeenCalled();
  });

  it('begins no ending on a call that is already over, when a save reported after the hang-up ends it', async () => {
    // Found by the fuzzer: the closing note was pinned on a closed session and
    // the 20-second end timer armed, to go off after the call.
    await greeted();
    await callerTurn('c1', MIKE);
    socket.fromTwilio({ event: 'stop', streamSid: 'MZ1' });
    const notes = model.addNote.mock.calls.length;
    const requests = model.requestResponse.mock.calls.length;
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { callEnded: true }, ended: true, outcome: 'lead_created', plan: null });
    model.callTools(SAVE);
    await settle();

    // The save still went to the backend behind the hang-up: this is the path.
    expect(callSession.applyIntakeOperation.mock.calls.some(([, , op]) => (op as { kind: string }).kind === 'update')).toBe(true);
    expect(model.addNote.mock.calls.length).toBe(notes);
    expect(model.requestResponse.mock.calls.length).toBe(requests);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a reply that was only an ack', () => {
  // The model is told to say a short ack with every save, so the caller is
  // not left in silence while it saves. Said without the save, and with no
  // question, the caller would hear nothing more until the silence check.
  const asked = (reason: string) => model.requestResponse.mock.calls.filter(([request]) => request?.reason === reason).map(([request]) => request!);
  const ALL: SlotValues = { ...MIKE, location: 'I-95 near exit 42', vehicleMovable: false };

  /** The caller answers, and the model says `reply` with no tool call. */
  async function answered(said: string | null, reply: string, values: SlotValues = MIKE) {
    await greeted();
    await callerTurn('c1', values);
    if (said) model.callbacks.onCallerTranscript('c1', said);
    await settle();
    model.say('a1', reply);
    socket.play();
    await settle();
  }

  it('is followed up, with the ack quoted as already said and the tools still allowed', async () => {
    await answered('Exit 12.', 'Exit 12, got it.');

    expect(asked('after-ack')).toHaveLength(1);
    expect(asked('after-ack')[0]).not.toHaveProperty('toolChoice');
    expect(asked('after-ack')[0]).not.toHaveProperty('instructions');
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true, alreadySaid: 'Exit 12, got it.' }));
    expect(model.lastNote()).toContain('You ALREADY SAID: "Exit 12, got it."');
  });

  it('is followed up once per caller turn', async () => {
    await answered('Exit 12.', 'Exit 12, got it.');
    model.say('a2', 'Okay.');
    socket.play();
    await settle();

    expect(asked('after-ack')).toHaveLength(1);
  });

  it('is left alone when the reply asked something', async () => {
    await answered('Exit 12.', 'Exit 12, got it. Which side of the road are you on?');
    expect(asked('after-ack')).toEqual([]);
  });

  it('is left alone when the caller asked for a moment: an ack and a wait is the reply', async () => {
    await answered('Hold on, one sec.', 'Sure, take your time.');
    expect(asked('after-ack')).toEqual([]);
  });

  it('is left alone while the caller\'s words are not known', async () => {
    await answered(null, 'Okay.');
    expect(asked('after-ack')).toEqual([]);
  });

  it('is left to the judge for a yes to the callback number, which the backend can take itself', async () => {
    expect(stateOf(ALL).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    await answered('Yes.', 'Got it.', ALL);
    expect(asked('after-ack')).toEqual([]);
  });

  it('is followed up when what they said to the number question was a detail: only the model can save that', async () => {
    // On a simulated call "No, wait, it's a Honda Accord, not a Civic." was
    // answered "Alright.", nothing was saved, and the caller's next yes
    // confirmed a lead for a Civic.
    expect(stateOf(ALL).nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    await answered("No, wait, it's a Honda Accord, not a Civic.", 'Alright.', ALL);
    expect(asked('after-ack')).toHaveLength(1);
    expect(model.lastNote()).toContain('You ALREADY SAID: "Alright."');
  });

  describe('to a turn whose words never came', () => {
    // On a simulated call the caller answered the read-back "Yes, that's
    // right.", the transcription of it failed, and the model said "Got it."
    // and saved nothing. Nobody else had heard the answer: they heard nothing
    // more until "Still there?", and the lead went out unconfirmed.
    it('is followed up once the transcriber has failed, when the ack came first', async () => {
      await answered(null, 'Okay.');
      expect(asked('after-ack')).toEqual([]);

      model.callbacks.onCallerTranscript('c1', null);
      await settle();
      expect(asked('after-ack')).toHaveLength(1);
      expect(asked('after-ack')[0]).not.toHaveProperty('toolChoice');
      expect(model.lastNote()).toContain('You ALREADY SAID: "Okay."');
    });

    it('is followed up at once, when the transcriber had failed already', async () => {
      await greeted();
      await callerTurn('c1', MIKE);
      model.callbacks.onCallerTranscript('c1', null);
      await settle();
      model.say('a1', 'Okay.');
      socket.play();
      await settle();

      expect(asked('after-ack')).toHaveLength(1);
    });

    it('is followed up for a yes to the callback number too: there are no words for the judge to take it from', async () => {
      await answered(null, 'Got it.', ALL);
      model.callbacks.onCallerTranscript('c1', null);
      await settle();
      expect(asked('after-ack')).toHaveLength(1);
    });

    it('is followed up once, and not when the reply asked something', async () => {
      await answered(null, 'Okay.');
      model.callbacks.onCallerTranscript('c1', null);
      await settle();
      model.say('a2', 'Alright.');
      socket.play();
      await settle();
      expect(asked('after-ack')).toHaveLength(1);
    });

    it('is left alone when the reply to it asked something', async () => {
      await answered(null, 'Okay. Where on I-95 are you?');
      model.callbacks.onCallerTranscript('c1', null);
      await settle();
      expect(asked('after-ack')).toEqual([]);
    });
  });
});

describe('a slow reply', () => {
  it('is covered by a filler line in the receptionist\'s voice, which is not needed once the reply has begun', async () => {
    await greeted();
    await callerTurn('c1');
    const before = socket.count('media');

    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    socket.play();
    await settle();
    expect(socket.count('media')).toBe(before + 10);

    model.say('a1', 'Where is the vehicle?');
    socket.play();
    model.callbacks.onCallerTranscript('c1', 'I need a tow');
    await settle();
    expect(order).toEqual(['caller: I need a tow', 'ai: One moment.', 'ai: Where is the vehicle?']);

    // The next reply arrives quickly: no filler.
    await callerTurn('c2');
    model.say('a2', 'What kind of vehicle is it?');
    const sent = socket.count('media');
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    await settle();
    expect(socket.count('media')).toBe(sent);
  });

  it('does not play a filler over the model\'s reply, and does not truncate a filler in the model\'s memory', async () => {
    await greeted();
    await callerTurn('c1');
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    socket.play(1);

    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();
    expect(model.truncate).not.toHaveBeenCalled();
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalledWith('biz-1', 'call-1', expect.stringContaining('One moment'));
  });

  it('is still covered when the reply before was still arriving as the turn ended: that audio is no reply to the turn', async () => {
    // A simulated call: the caller's turn ended while a question was still
    // arriving from the model. The next piece of it was taken for the reply
    // to the turn and cancelled the turn's filler, and once the question had
    // played out the caller heard nothing for five seconds.
    await greeted();
    await callerTurn('c1', MIKE);
    const question = model.say('a1', 'Where exactly on I-95 are you?', { finish: false });
    socket.play();
    await callerTurn('c2', MIKE);
    fillers.next.mockClear();

    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    socket.play();
    model.callbacks.onResponseDone({ id: question, status: 'completed', toolCalls: [] });
    await settle();
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);

    // The reply asked for after the turn is the one that ends its wait.
    socket.play();
    model.say('a2', 'Which exit are you nearest to?');
    const sent = socket.count('media');
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS * 2);
    await settle();
    expect(socket.count('media')).toBe(sent);
    expect(fillers.next).toHaveBeenCalledTimes(1);
  });

  it('is not covered for a turn put aside as a brief overlap of a reply that then plays: the caller is hearing it', async () => {
    // The reply to the turn before was held back while they spoke and is
    // sent as their turn ends. It is no reply to this turn, and it used to be
    // what cancelled the filler armed for the turn before.
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpokenText('a1', 'Where exactly on I-95 are you?');
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    fillers.next.mockClear();
    model.callbacks.onCallerTurn('c2');
    model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: [] });
    socket.play();
    await settle();

    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    await settle();
    expect(fillers.next).not.toHaveBeenCalled();
  });
});

describe('a reply that is owed', () => {
  const silences = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'silence').length;

  it('is never counted as the caller going silent, however long it takes to start', async () => {
    // The real call: the caller gave their name and waited 22 s for the next
    // question. They were counted silent twice and the call was closed.
    await greeted();
    await callerTurn('c1', MIKE);

    vi.advanceTimersByTime(7_100);
    await settle();
    vi.advanceTimersByTime(7_100);
    await settle();
    expect(silences()).toBe(0);
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.PROVIDER_ERROR,
      expect.objectContaining({ stage: 'reply_stalled' }),
    );

    // Once the reply has been said and heard, quiet is the caller's again.
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();
    await settle();
    vi.advanceTimersByTime(7_100);
    await settle();
    expect(silences()).toBe(1);
  });

  it('is covered by a filler each time it stalls, and after a long time the call ends as a failure', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS); // the usual filler for a slow reply
    socket.play();
    const afterFirst = socket.count('media');

    vi.advanceTimersByTime(REPLY_STALL_MS);
    socket.play();
    expect(socket.count('media')).toBe(afterFirst + 10);

    for (let i = 0; i < REPLY_STALL_LIMIT; i += 1) {
      vi.advanceTimersByTime(REPLY_STALL_MS);
      socket.play();
      await settle();
    }
    // Nothing came. A receptionist that cannot speak hands the caller to a
    // person: the failure is recorded, the stream closed, and the call
    // finalised as a technical problem, which always raises a callback.
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.PROVIDER_ERROR, expect.objectContaining({ stage: 'fatal' }));
    expect(socket.closed).toBe(true);
    expect(callSession.handleEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'PROVIDER_ERROR', message: expect.stringContaining('No reply from the model') },
      expect.objectContaining({ phrase: false, trace: expect.objectContaining({ endedBy: 'failure' }) }),
    );
    expect(silences()).toBe(0);
  });

  it('ends the call as a failure, with a callback, when the model is lost mid-call', async () => {
    await greeted();
    await callerTurn('c1', MIKE);

    model.callbacks.onClose?.();
    await settle();

    expect(socket.closed).toBe(true);
    expect(callSession.handleEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'PROVIDER_ERROR', message: 'OpenAI realtime session closed mid-call' },
      expect.objectContaining({ phrase: false, trace: expect.objectContaining({ endedBy: 'failure' }) }),
    );
    expect(callSession.handleEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'HANGUP' }, expect.objectContaining({ phrase: false }));
  });

  it('treats the model going away during the goodbye as an ordinary end', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callTools([{ callId: 't1', name: 'complete_request', arguments: { callerConfirmed: true } }]);
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { callEnded: true }, ended: true, outcome: 'lead_created', plan: null });
    await settle();

    model.callbacks.onClose?.();
    await settle();

    expect(socket.closed).toBe(true);
    expect(callSession.handleEvent).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'HANGUP' }, expect.objectContaining({ phrase: false }));
  });

  it('is asked for again when OpenAI fails it', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.requestResponse.mockClear();

    model.callbacks.onResponseStarted('r1', true, 'caller-turn');
    model.callbacks.onResponseDone({ id: 'r1', status: 'failed', toolCalls: [], failure: 'rate_limit_exceeded: slow down' });
    vi.advanceTimersByTime(7_100); // owed again: still not the caller's silence
    await settle();

    expect(model.requestResponse).toHaveBeenCalledWith(expect.objectContaining({ reason: 'retry' }));
    expect(silences()).toBe(0);
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.PROVIDER_ERROR,
      expect.objectContaining({ stage: 'response_failed', message: 'rate_limit_exceeded: slow down' }),
    );
  });

  it('is asked for again with the greeting\'s own words when it is the greeting that failed', async () => {
    // A simulated call: the greeting failed and was asked for again as a
    // bare `retry`. Nothing had told the model what the greeting was but the
    // instructions of the request that failed, so it made one up.
    await startCall();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'greeting' }));
    model.callbacks.onResponseStarted('g1', true, 'greeting');
    model.callbacks.onResponseDone({ id: 'g1', status: 'failed', toolCalls: [], failure: 'server_error: try again' });
    vi.advanceTimersByTime(1_600);
    await settle();

    expect(model.requestResponse).toHaveBeenCalledTimes(2);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'retry', toolChoice: 'none' }));
    expect(model.lastRequest()?.instructions).toContain(greetingInstructions(GREETING));

    // Said this time, it is the greeting: the voice webhook recorded it, and it is not written again.
    model.say('greet', GREETING);
    socket.play();
    await settle();
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalled();
  });

  it('is asked for again as any other reply when the caller has spoken since the greeting failed', async () => {
    await startCall();
    model.callbacks.onResponseStarted('g1', true, 'greeting');
    model.callbacks.onResponseDone({ id: 'g1', status: 'failed', toolCalls: [], failure: 'server_error: try again' });
    // They speak before the retry is due, and the backend is slow with the state for their turn.
    callSession.applyIntakeOperation.mockReturnValueOnce(deferred<unknown>().promise);
    model.callbacks.onCallerTurn('c1');
    vi.advanceTimersByTime(1_600);
    await settle();

    expect(model.lastRequest()).toEqual({ reason: 'retry', tag: expect.any(String) });
  });

  it('is dropped unheard if it only arrives once the call is ending, and the goodbye is what closes the line', async () => {
    await greeted();
    await callerTurn('c1', MIKE); // the reply to this is asked for, and stalls
    callSession.applyIntakeOperation.mockImplementationOnce(async (_b: string, _c: string, op: { text?: string }) => {
      order.push(`caller: ${op.text}`);
      return { output: {}, ended: true, outcome: 'lead_created', plan: null };
    });
    model.callbacks.onCallerTranscript('c1', 'My name is Ali'); // the backend ends the call on this line
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'turn-limit-goodbye' }));
    const sent = socket.count('media');

    // The stalled reply starts at last: a question, to a caller about to be hung up on.
    model.say('late', 'Is this the best number to reach you?', { reason: 'caller-turn' });
    socket.play();
    await settle();
    expect(model.cancelResponse).toHaveBeenCalledWith({ keepQueued: true });
    expect(socket.count('media')).toBe(sent);
    expect(socket.closed).toBe(false);

    model.say('bye', 'The towing team will contact you. Goodbye.');
    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
    expect(order).toEqual(['caller: My name is Ali', 'ai: The towing team will contact you. Goodbye.']);
  });
});

describe('a reply that has started and says nothing', () => {
  // The stall clock used to stop when a reply started. On a simulated call the
  // model took four seconds over a save: the recorded ack played as the save
  // began, and the caller then heard nothing for over five seconds.
  const SAVE = [{ callId: 'fc1', name: 'update_call_information', arguments: JSON.stringify({ location: 'I-95, exit 42' }) }];
  const stalled = () => callSession.logCallEvent.mock.calls.filter(([, , type, payload]) => type === CallEventType.PROVIDER_ERROR && payload.stage === 'reply_stalled');
  const silences = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'silence').length;

  /** The caller's turn has ended, the reply to it has started, and it has begun a save: the recorded ack has played. */
  async function saving() {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
    model.callbacks.onToolCallStarted?.('r1', 'update_call_information');
    socket.play();
    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(fillers.next).toHaveBeenLastCalledWith('detail');
    fillers.next.mockClear();
  }

  it('is covered by a filler once the caller has heard nothing for the stall interval, and is not recorded as a stalled reply', async () => {
    await saving();
    // The ack covers the wait for a reply that comes as replies do. This one does not: a sound of listening is due
    // ACK_COVERS_MS after the ack, where the caller used to hear nothing until the stall interval was up.
    vi.advanceTimersByTime(ACK_COVERS_MS - 1);
    await settle();
    expect(fillers.next).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    socket.play();
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(fillers.next).toHaveBeenLastCalledWith('turn');

    // Something has been said: the stall interval is counted from that sound.
    vi.advanceTimersByTime(REPLY_STALL_MS - 1);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    socket.play();
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(2);
    expect(fillers.next).toHaveBeenLastCalledWith('stall');
    // The model is at work: nothing has stalled, and the quiet is not the caller's.
    expect(stalled()).toEqual([]);
    expect(silences()).toBe(0);
  });

  it('is given up on after as long as a reply that never starts: the call ends with the apology and a callback', async () => {
    // It used to be covered with "One moment." every five seconds for as long as it ran.
    await saving();
    const failed = () => callSession.logCallEvent.mock.calls.filter(([, , type, payload]) => type === CallEventType.PROVIDER_ERROR && payload.stage === 'fatal');
    // The sound of listening that follows the ack, from which the stall intervals are counted.
    vi.advanceTimersByTime(ACK_COVERS_MS);
    socket.play();
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);
    for (let i = 1; i < REPLY_STALL_LIMIT; i += 1) {
      vi.advanceTimersByTime(REPLY_STALL_MS);
      socket.play();
      await settle();
    }
    expect(fillers.next).toHaveBeenCalledTimes(REPLY_STALL_LIMIT);
    expect(fillers.next.mock.calls.slice(1).every(([kind]) => kind === 'stall')).toBe(true);
    expect(failed()).toEqual([]);

    vi.advanceTimersByTime(REPLY_STALL_MS);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(REPLY_STALL_LIMIT);
    expect(failed()).toHaveLength(1);
    // Nothing had stalled in the old sense: the reply had started.
    expect(stalled()).toEqual([]);
  });

  it('goes on being covered through the reply to the save\'s results, until the caller hears it', async () => {
    await saving();
    vi.advanceTimersByTime(3_000);
    socket.play();
    // The sound of listening that follows the ack has been played, ACK_COVERS_MS after it.
    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(fillers.next).toHaveBeenLastCalledWith('turn');
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend({ ...MIKE, location: 'I-95, exit 42' }));
    model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: SAVE });
    await settle();
    expect(model.submitToolResults.mock.calls.at(-1)![2]).toEqual(expect.objectContaining({ reason: 'tool-results' }));

    // Asked for 3 s into the silence, and it starts at once: the clock is the caller's, not this reply's.
    // It runs from the last thing they heard, the sound of listening, and not from this reply's start.
    model.callbacks.onResponseStarted('r2', true, 'tool-results', model.submitToolResults.mock.calls.at(-1)![2].tag);
    vi.advanceTimersByTime(ACK_COVERS_MS + REPLY_STALL_MS - 3_000 - 1);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    socket.play();
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(2);
    expect(fillers.next).toHaveBeenLastCalledWith('stall');

    // They hear the reply: nothing more covers it, however long it goes on being generated.
    model.callbacks.onSpokenText('a1', 'Thanks for bearing with me.');
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    socket.play();
    vi.advanceTimersByTime(REPLY_STALL_MS * 2);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(2);
    expect(stalled()).toEqual([]);
  });

  it('is covered from the caller\'s last sound when it fails and is asked for again, not from the retry', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS); // the usual filler for a slow reply
    socket.play();
    expect(fillers.next).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    model.callbacks.onResponseDone({ id: 'r1', status: 'failed', toolCalls: [], failure: 'server_error: try again' });
    await settle();
    // 5 s after the filler, 3 s after the failure: the retry has been asked for and has not started.
    vi.advanceTimersByTime(3_000);
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'retry' }));
    expect(fillers.next).toHaveBeenCalledTimes(2);
    expect(fillers.next).toHaveBeenLastCalledWith('stall');
    // The retry had been owed for 3 s, not for the whole interval: it has not stalled.
    expect(stalled()).toEqual([]);

    // Still not started a whole interval later: now it has.
    socket.play();
    vi.advanceTimersByTime(REPLY_STALL_MS);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(3);
    expect(stalled()).toHaveLength(1);
  });

  it('is left alone once it has come to nothing: the quiet is the caller\'s again', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    fillers.next.mockClear();
    // A reply with no words and no tool call.
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', model.lastRequest()?.tag);
    model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: [] });
    await settle();

    vi.advanceTimersByTime(REPLY_STALL_MS + 100);
    await settle();
    expect(fillers.next.mock.calls.filter(([kind]) => kind === 'stall')).toEqual([]);
    vi.advanceTimersByTime(2_100);
    await settle();
    expect(silences()).toBe(1);
  });

  it('starts the clock again with the caller\'s next turn: what covered the wait before is not counted against it', async () => {
    await saving();
    vi.advanceTimersByTime(4_000);
    // They speak again while the save is still under way.
    await callerTurn('c2', MIKE);
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    socket.play();
    await settle();
    // The turn's own filler, 1.2 s after it; no stall filler 1 s after it.
    expect(fillers.next.mock.calls.map(([kind]) => kind)).not.toContain('stall');
  });

  it('is not covered when it is the save that follows a question the caller has already heard', async () => {
    const ASKING: SlotValues = { serviceType: 'tow', location: '3114 Holloway Street' };
    connect({ wordsWaitMs: WORDS_WAIT_MS, speakFirst: true });
    await greeted();
    await callerTurn('c1', ASKING);
    model.callbacks.onCallerTranscript('c1', "It's a Honda Civic.");
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'speak-first' }));
    model.say('a1', "Okay, a Civic. What's wrong with it?");
    socket.play();
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'save-after' }));
    fillers.next.mockClear();

    // The save starts, and the model is slow over it. The caller has their question.
    model.callbacks.onResponseStarted('resp-save', true, 'save-after', model.lastRequest()?.tag);
    vi.advanceTimersByTime(REPLY_STALL_MS * 2);
    await settle();
    expect(fillers.next).not.toHaveBeenCalled();
  });

  describe('when the caller speaks again while a save is being made', () => {
    // Their turn waits on the save's results, and nothing was said to them
    // meanwhile: on a simulated call the save that follows a question took
    // four seconds, and the caller, who had answered the question, heard
    // nothing for five.
    const ASKING: SlotValues = { serviceType: 'tow', location: '3114 Holloway Street' };

    /** The question has been asked and heard, and the save of the answer before it has been asked for. */
    async function savingAfterTheQuestion() {
      connect({ wordsWaitMs: WORDS_WAIT_MS, speakFirst: true });
      await greeted();
      await callerTurn('c1', ASKING);
      model.callbacks.onCallerTranscript('c1', "It's a Honda Civic.");
      await settle();
      model.say('a1', "Okay, a Civic. What's wrong with it?");
      socket.play();
      await settle();
      expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'save-after' }));
      fillers.next.mockClear();
    }

    it('covers the wait for a turn that ends once the save has started', async () => {
      await savingAfterTheQuestion();
      model.callbacks.onResponseStarted('resp-save', true, 'save-after', model.lastRequest()?.tag);
      vi.advanceTimersByTime(1_000);
      await callerTurn('c2', ASKING);

      vi.advanceTimersByTime(REPLY_STALL_MS - 1);
      await settle();
      expect(fillers.next).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      await settle();
      expect(fillers.next).toHaveBeenCalledTimes(1);
      expect(fillers.next).toHaveBeenLastCalledWith('stall');
      expect(stalled()).toEqual([]);
    });

    it('goes on covering it when the save starts only after their turn', async () => {
      await savingAfterTheQuestion();
      await callerTurn('c2', ASKING);
      vi.advanceTimersByTime(2_000);
      // The save starts: no longer owed, and the caller is waiting on it.
      model.callbacks.onResponseStarted('resp-save', true, 'save-after', model.lastRequest()?.tag);
      vi.advanceTimersByTime(3_000);
      await settle();

      expect(fillers.next).toHaveBeenCalledTimes(1);
      expect(fillers.next).toHaveBeenLastCalledWith('stall');
      expect(stalled()).toEqual([]);
    });
  });
});

describe('silence', () => {
  it('is counted by the backend after the reply has played, and phrased by the model', async () => {
    await startCall();
    model.say('greet', GREETING);
    await settle();

    vi.advanceTimersByTime(7_500); // still playing: no check-in yet
    await settle();
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalled();

    socket.play();
    await settle();
    vi.advanceTimersByTime(7_100);
    await settle();

    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'silence' });
    expect(model.lastRequest()?.instructions).toContain(exactLineInstructions(SILENCE_CHECK_LINE));
    expect(model.lastRequest()?.toolChoice).toBe('none');
  });

  describe('the check on a silent caller, said from its recording', () => {
    // Real call ada4611e: told to say "Still there?" and nothing else, the model said "Sure. What's the make and model?".
    const silent = async () => {
      vi.advanceTimersByTime(7_100);
      await settle();
    };

    it('is "Still there?", word for word, with nothing asked of the model', async () => {
      fillers.line = recordedLines();
      await greeted();
      model.requestResponse.mockClear();
      const sent = socket.count('media');
      await silent();

      expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'silence' });
      expect(fillers.line).toHaveBeenCalledWith(SILENCE_CHECK_LINE);
      expect(SILENCE_CHECK_LINE).toBe('Still there?');
      expect(socket.count('media')).toBe(sent + 10);
      expect(model.requestResponse).not.toHaveBeenCalled();
      // The model is told it was said, so it carries on from it.
      expect(model.addAssistantMessage).toHaveBeenCalledWith(SILENCE_CHECK_LINE);

      // Written as a line of the receptionist's, said for the silence check: not a filler.
      socket.play();
      await settle();
      const said = callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.AI_RESPONSE).map(([, , , payload]) => payload);
      expect(said).toContainEqual(expect.objectContaining({ text: 'Still there?', inReplyTo: 'silence-check', recorded: true, stopped: null }));
      expect(said.find((line) => line.text === 'Still there?')).not.toHaveProperty('filler');
      expect(order).toContain('ai: Still there?');
    });

    it('is said again after another silence, and nothing else is said in its place', async () => {
      fillers.line = recordedLines();
      await greeted();
      model.requestResponse.mockClear();
      await silent();
      socket.play();
      await settle();
      const sent = socket.count('media');
      await silent();

      expect(fillers.line).toHaveBeenCalledTimes(2);
      expect(socket.count('media')).toBe(sent + 10);
      expect(model.requestResponse).not.toHaveBeenCalled();
      expect(fillers.next).not.toHaveBeenCalled();
    });

    it('is not said over a reply being made or played, nor over the caller', async () => {
      fillers.line = recordedLines();
      await greeted();
      // The caller is speaking when the silence would have been called.
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 400);
      await silent();
      expect(fillers.line).not.toHaveBeenCalled();
    });

    it('is asked of the model, in the exact words, where no recording is ready', async () => {
      await greeted();
      model.requestResponse.mockClear();
      await silent();
      expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'silence-check', toolChoice: 'none' }));
      expect(model.lastRequest()?.instructions).toContain(exactLineInstructions(SILENCE_CHECK_LINE));
    });
  });

  it('does not check in on a caller who spoke up while the silence was being counted', async () => {
    await greeted();
    const counting = deferred<unknown>();
    callSession.applyIntakeOperation.mockReturnValueOnce(counting.promise);

    vi.advanceTimersByTime(7_100);
    await settle();
    model.callbacks.onCallerTurn('c1');
    counting.resolve({ output: { silenceStreak: 1 }, ended: false, outcome: null, plan: null });
    await settle();

    const reasons = model.requestResponse.mock.calls.map(([r]) => r?.reason);
    expect(reasons).not.toContain('silence-check');
    expect(reasons).not.toContain('silence-goodbye');
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
  });

  it('ends the call with a goodbye when the backend says silence has gone on too long', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: {}, ended: true, outcome: 'callback_created', plan: null });

    vi.advanceTimersByTime(7_100);
    await settle();
    expect(model.lastRequest()?.instructions).toContain(SILENCE_GOODBYE_INSTRUCTIONS);

    model.say('bye', 'The towing team will contact you. Goodbye.');
    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
  });

  it('still checks on a quiet caller when the backend fails to count the silence, and ends the call if they stay silent', async () => {
    // A simulated call: counting the silence failed, the check returned with
    // its timer fired and nothing to arm it again, and the line stayed open
    // with nothing said until the caller gave up, half a minute later.
    await greeted();
    callSession.applyIntakeOperation.mockRejectedValue(new Error('the database did not answer'));

    vi.advanceTimersByTime(7_100);
    await settle();
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'silence' });
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'silence-check', toolChoice: 'none' }));
    expect(model.lastRequest()?.instructions).toContain(exactLineInstructions(SILENCE_CHECK_LINE));

    // Still nothing from them, and still no count from the backend: the
    // tenant's limit of two silences in a row is kept all the same.
    model.say('check', SILENCE_CHECK_LINE);
    socket.play();
    await settle();
    vi.advanceTimersByTime(7_100);
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'silence-goodbye', toolChoice: 'none' }));
    expect(model.lastRequest()?.instructions).toContain(SILENCE_GOODBYE_INSTRUCTIONS);

    model.say('bye', 'The towing team will contact you. Goodbye.');
    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
  });

  it('leaves the count to the backend again once it answers, and starts its own afresh when the caller speaks', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockRejectedValueOnce(new Error('the database did not answer'));

    vi.advanceTimersByTime(7_100);
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'silence-check' }));
    model.say('check1', SILENCE_CHECK_LINE);
    socket.play();
    await settle();

    // The second silence is counted, as the backend's first: it says to check again, and that is what is done.
    vi.advanceTimersByTime(7_100);
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'silence-check' }));
    model.say('check2', SILENCE_CHECK_LINE);
    socket.play();
    await settle();

    // They speak, and go quiet again: a silence the backend cannot count is then the first, not the third.
    await callerTurn('c1', MIKE);
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();
    await settle();
    callSession.applyIntakeOperation.mockRejectedValueOnce(new Error('the database did not answer'));
    vi.advanceTimersByTime(7_100);
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'silence-check' }));
  });

  it('gives a caller who asked for a moment longer before checking in', async () => {
    // "Hold on, let me find the exit number": a stranded caller walking to a
    // sign, checked on after seven seconds and hung up on after fourteen.
    await greeted();
    await callerTurn('c1', MIKE);
    model.say('a1', 'Sure, take your time.');
    socket.play();
    await settle();
    model.callbacks.onCallerTranscript('c1', 'Hold on, let me go and find the exit number.');
    await settle();

    vi.advanceTimersByTime(7_100);
    await settle();
    expect(callSession.applyIntakeOperation).not.toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'silence' });

    vi.advanceTimersByTime(PATIENT_NO_INPUT_MS - 7_100 + 100);
    await settle();
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'silence' });
  });
});

describe('limits on a call', () => {
  /** The backend ends the call on operations of `kind`, and carries on for any other. */
  function endsOn(kind: string) {
    callSession.applyIntakeOperation.mockImplementation(async (_b: string, _c: string, op: { kind: string }) =>
      op.kind === kind
        ? { output: { callEnded: true }, ended: true, outcome: 'callback_created', plan: null }
        : { output: { ok: true }, ended: false, outcome: null, plan: null },
    );
  }

  it('ends a call that has run past the tenant\'s limit, with a goodbye', async () => {
    businessConfig.load.mockResolvedValueOnce({
      flow: { facts: FACTS },
      maxCallSeconds: 5,
    });
    await greeted();
    endsOn('end');

    vi.advanceTimersByTime(5_100);
    await settle();

    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'end', reason: expect.stringContaining('maximum length') });
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'time-limit-goodbye' }));

    model.say('bye', 'The towing team will contact you. Goodbye.');
    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
  });

  /** The backend fails every operation of `kind`, and carries on for any other. */
  function failsOn(kind: string) {
    callSession.applyIntakeOperation.mockImplementation(async (_b: string, _c: string, op: { kind: string }) => {
      if (op.kind === kind) throw new Error('the database did not answer');
      return { output: { ok: true }, ended: false, outcome: null, plan: null };
    });
  }

  it('keeps the tenant\'s limit when the backend fails to end the call: the goodbye is said and the line closes', async () => {
    // A simulated call with a 20-second limit: ending it failed at the
    // backend, nothing more was done about the limit, and the call ran on
    // for as long as the caller stayed.
    businessConfig.load.mockResolvedValueOnce({
      flow: { facts: FACTS },
      maxCallSeconds: 5,
    });
    await greeted();
    failsOn('end');

    vi.advanceTimersByTime(5_100);
    await settle();
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'end', reason: expect.stringContaining('maximum length') });
    expect(model.lastNote()).toBe(ENDING_NOTE);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'time-limit-goodbye', toolChoice: 'none' }));

    model.say('bye', 'The towing team will contact you. Goodbye.');
    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
    // What was saved reaches the towing team as the stream's close finalises the call.
    expect(callSession.handleEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'HANGUP' },
      expect.objectContaining({ phrase: false, trace: expect.objectContaining({ endedBy: 'receptionist', goodbyeHeard: true }) }),
    );
  });

  it('closes the line at the limit when the backend fails to end the call and no goodbye comes either', async () => {
    businessConfig.load.mockResolvedValueOnce({
      flow: { facts: FACTS },
      maxCallSeconds: 5,
    });
    await greeted();
    failsOn('end');

    vi.advanceTimersByTime(5_100);
    await settle();
    expect(socket.closed).toBe(false);

    vi.advanceTimersByTime(20_100); // the model never says the goodbye
    await settle();
    expect(socket.closed).toBe(true);
  });

  it('says one goodbye when a failed reply was waiting to be asked for again as the limit ended the call', async () => {
    // A simulated call: a reply failed, and its retry was set for 1.5 s
    // later. Inside that 1.5 s the time limit asked for the goodbye, which
    // had not started when the retry came due: the retry asked for a second
    // goodbye, and the caller heard both.
    businessConfig.load.mockResolvedValueOnce({
      flow: { facts: FACTS },
      maxCallSeconds: 5,
    });
    await greeted();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(4_000);
    model.callbacks.onResponseStarted('r1', true, 'caller-turn');
    model.callbacks.onResponseDone({ id: 'r1', status: 'failed', toolCalls: [], failure: 'server_error: try again' });
    await settle();
    endsOn('end');

    vi.advanceTimersByTime(1_100); // the limit, 400 ms before the retry is due
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'time-limit-goodbye' }));

    vi.advanceTimersByTime(1_000); // the retry's time has come, and the goodbye has not started
    await settle();
    const asked = model.requestResponse.mock.calls.map(([request]) => request?.reason).filter((reason) => reason?.endsWith('goodbye') || reason?.startsWith('retry'));
    expect(asked).toEqual(['time-limit-goodbye']);
  });

  it('hangs up even when the turn-limit goodbye never plays', async () => {
    await greeted();
    endsOn('caller_speech');
    await callerTurn('c1');
    model.callbacks.onCallerTranscript('c1', 'And another thing.');
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'turn-limit-goodbye' }));

    vi.advanceTimersByTime(20_100); // no goodbye ever came
    await settle();
    expect(socket.closed).toBe(true);
  });

  it.each([
    ['whose arguments cannot be read', '{"customerName":"Ali'],
    ['that the backend fails to save', '{"customerName":"Ali"}'],
  ])('asks for nothing but the goodbye after a save %s, once the call is ending', async (_what, args) => {
    // A simulated call: the turn limit ended the call while the reply under
    // way was a save that could not be used. Its result was an error and not
    // "the call has ended", so an ordinary reply to the results was asked
    // for: dropped when it started, and then counted as owed, which held the
    // line open after the goodbye had played.
    await greeted();
    callSession.applyIntakeOperation.mockImplementation(async (_b: string, _c: string, op: { kind: string }) => {
      if (op.kind === 'update') throw new Error('the database did not answer');
      return op.kind === 'caller_speech'
        ? { output: { callEnded: true }, ended: true, outcome: 'callback_created', plan: null }
        : { output: { ok: true }, ended: false, outcome: null, plan: null };
    });
    await callerTurn('c1');
    model.callbacks.onResponseStarted('r1', true, 'caller-turn');
    model.callbacks.onCallerTranscript('c1', 'My name is Ali.'); // the backend ends the call on this line
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'turn-limit-goodbye' }));
    const askedSoFar = model.requestResponse.mock.calls.length;

    model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: [{ callId: 't1', name: 'update_call_information', arguments: args }] });
    await settle();
    // The results go back, as they must, and no reply is asked for with them: the goodbye has been.
    expect(model.submitToolResults).toHaveBeenCalledTimes(1);
    const [results, note, request] = model.submitToolResults.mock.calls[0]!;
    expect(results).toEqual([{ callId: 't1', output: { error: expect.any(String) } }]);
    expect(note).toBeUndefined();
    expect(request).toBeNull();
    expect(model.requestResponse).toHaveBeenCalledTimes(askedSoFar);

    // Nothing is owed but the goodbye: once it has played, the line closes.
    model.say('bye', 'The towing team will contact you. Goodbye.');
    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
  });

  it('says goodbye with the details unconfirmed when the backend stops waiting for a yes', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { callEnded: true }, ended: true, outcome: 'lead_created', plan: null });
    await callerTurn('c1');

    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'unconfirmed-goodbye' }));
    expect(model.lastRequest()?.instructions).toContain(UNCONFIRMED_GOODBYE_INSTRUCTIONS);
  });
});

describe('transcript and usage', () => {
  it('ignores the receptionist\'s own words heard back as caller speech', async () => {
    await greeted();
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();

    await callerTurn('c1');
    model.callbacks.onCallerTranscript('c1', 'Thanks for calling Liberty Towing, how can I help?');
    await callerTurn('c2');
    model.callbacks.onCallerTranscript('c2', 'exactly on I-95 are you');
    await callerTurn('c3');
    model.callbacks.onCallerTranscript('c3', 'Exit 12');
    await settle();

    expect(order).toEqual(['ai: Where exactly on I-95 are you?', 'caller: Exit 12']);
  });

  it('writes lines in speaking order even when the caller\'s words are transcribed late', async () => {
    await greeted();

    await callerTurn('c1');
    model.say('a1', 'Sure, where is the vehicle?');
    socket.play();
    await settle();
    expect(order).toEqual([]); // the reply waits for the caller line before it

    model.callbacks.onCallerTranscript('c1', 'I need a tow');
    await settle();

    expect(order).toEqual(['caller: I need a tow', 'ai: Sure, where is the vehicle?']);
  });

  it('records what was said and the token usage, then finalises the call', async () => {
    await greeted();
    await callerTurn('c1');
    model.callbacks.onCallerTranscript('c1', 'My name is Mike');
    model.say('a1', 'Thanks Mike. Where is the vehicle?');
    socket.play();
    model.callbacks.onUsage?.({
      kind: 'response',
      usage: {
        input_token_details: { text_tokens: 900, audio_tokens: 40, cached_tokens_details: { text_tokens: 600, audio_tokens: 0 } },
        output_token_details: { text_tokens: 20, audio_tokens: 120 },
      },
    });
    await settle();

    socket.fromTwilio({ event: 'stop', streamSid: 'MZ1' });
    await settle();

    expect(order).toEqual(['caller: My name is Mike', 'ai: Thanks Mike. Where is the vehicle?']);
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.AI_USAGE,
      expect.objectContaining({
        textIn: 900,
        cachedTextIn: 600,
        audioOut: 120,
        // How long the caller waited for that reply is recorded with the usage.
        replyLatencyMs: expect.objectContaining({ count: 1 }),
      }),
    );
    expect(callSession.handleEvent).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'HANGUP' }, expect.objectContaining({ phrase: false }));
  });

  it("measures the caller's wait from their last sound, not only from the end of their turn", async () => {
    // The turn's end is OpenAI's, and comes some time after the caller stops.
    // Counted from there alone, that time was in no figure.
    await greeted();
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 400);
      now += 700; // the turn detector deciding they have finished
      callerAudio(QUIET, 100);
      model.callbacks.onSpeechStopped?.(1_200);
      await callerTurn('c1');
      now += 900; // the model
      model.say('a1', 'Where are you right now?');
      socket.play();
      model.callbacks.onUsage?.({ kind: 'response', usage: { output_token_details: { text_tokens: 8, audio_tokens: 40 } } });
      await settle();
    } finally {
      clock.mockRestore();
    }
    socket.fromTwilio({ event: 'stop', streamSid: 'MZ1' });
    await settle();

    const logged = (type: CallEventType) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);
    expect(logged(CallEventType.REPLY_REQUESTED)).toContainEqual(expect.objectContaining({ reason: 'caller-turn', endpointMs: 700 }));
    expect(logged(CallEventType.AI_RESPONSE)).toContainEqual(
      expect.objectContaining({ text: 'Where are you right now?', afterTurnMs: 900, afterLastSoundMs: 1_600 }),
    );
    expect(logged(CallEventType.AI_USAGE)).toContainEqual(
      expect.objectContaining({
        endpointMs: expect.objectContaining({ count: 1, medianMs: 700 }),
        lastSoundToReplyMs: expect.objectContaining({ count: 1, medianMs: 1_600 }),
        callerTurns: 1,
        fillers: 0,
        pauses: 0,
      }),
    );
  });

  it('counts a filler still playing in the wait for the reply behind it', async () => {
    await greeted();
    let now = 2_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 400);
      model.callbacks.onSpeechStopped?.(500);
      await callerTurn('c1');
      // The filler: 200 ms of audio, none of it played yet when the reply arrives.
      now += FILLER_AFTER_REQUEST_MS;
      await vi.advanceTimersByTimeAsync(FILLER_AFTER_REQUEST_MS);
      now += 100;
      model.say('a1', 'Where are you right now?');
      await settle();
    } finally {
      clock.mockRestore();
    }
    socket.play();
    await settle();

    const replies = callSession.logCallEvent.mock.calls.filter(([, , t]) => t === CallEventType.AI_RESPONSE).map(([, , , payload]) => payload);
    // 1,300 ms until it was sent, and the filler's 200 ms to be heard out first.
    expect(replies).toContainEqual(expect.objectContaining({ text: 'Where are you right now?', afterTurnMs: 1_300, afterLastSoundMs: 1_500 }));
  });

  it("measures a reply's wait from the turn it answers, and not from a turn that ended while it was still arriving", async () => {
    // A simulated call: the caller said "Okay." a few seconds into the
    // read-back, which played on. The next piece of it was taken for the
    // reply to that turn, and the read-back's wait was recorded as 10 ms.
    await greeted();
    let now = 3_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await callerTurn('c1', MIKE);
      now += 500;
      const first = model.say('a1', 'Where exactly on I-95 are you?', { finish: false });
      now += 2_000;
      await callerTurn('c2', MIKE);
      now += 10;
      model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
      model.callbacks.onResponseDone({ id: first, status: 'completed', toolCalls: [] });
      now += 890;
      model.say('a2', 'Which exit are you nearest to?');
      await settle();
    } finally {
      clock.mockRestore();
    }
    socket.play();
    await settle();

    const replies = callSession.logCallEvent.mock.calls.filter(([, , t]) => t === CallEventType.AI_RESPONSE).map(([, , , payload]) => payload);
    expect(replies).toContainEqual(expect.objectContaining({ text: 'Where exactly on I-95 are you?', afterTurnMs: 500 }));
    expect(replies).toContainEqual(expect.objectContaining({ text: 'Which exit are you nearest to?', afterTurnMs: 900 }));
  });
});

describe('questionWithSave', () => {
  const asking = { nextAction: 'ASK_VEHICLE_CONDITION' } as const;
  const plan = { topic: 'condition', settled: ['service', 'location', 'vehicle'] } as const;

  it('is nothing when no question was asked with the save', () => {
    expect(questionWithSave('', asking, plan as never)).toBeNull();
    expect(questionWithSave('A Civic, got it.', asking, plan as never)).toBeNull();
  });

  it("fits when it is the fresh plan's question, or about something the save settled", () => {
    expect(questionWithSave("A Civic, got it. What's wrong with it?", asking, plan as never)).toEqual({ verdict: 'fits' });
    // Topics a caller hears as one question.
    expect(questionWithSave("What's going on with the car?", { nextAction: 'ASK_SERVICE_TYPE' }, { topic: 'service', settled: [] })).toEqual({ verdict: 'fits' });
    expect(questionWithSave('What are you driving?', asking, plan as never)).toEqual({ verdict: 'fits' });
    // A question about nothing the intake tracks is the caller's to answer.
    expect(questionWithSave('Sorry, try to what?', asking, plan as never)).toEqual({ verdict: 'fits' });
  });

  it('is stray when it is about something that has to wait, or the next step is not a question', () => {
    expect(questionWithSave("What's your name?", asking, plan as never)).toEqual({ verdict: 'stray', asked: 'name' });
    expect(questionWithSave("What's wrong with it?", { nextAction: 'HANDLE_SAFETY' }, { topic: 'safety', settled: [] })).toEqual({ verdict: 'stray', asked: 'condition' });
  });

  it('fits when it is about anything still needed, whichever the backend would have put first', () => {
    const needed = [
      { topic: 'condition', asked: 0 },
      { topic: 'movable', asked: 0 },
      { topic: 'name', asked: 1 },
    ] as const;
    expect(questionWithSave("What's your name?", { ...asking, needed: [...needed] }, plan as never)).toEqual({ verdict: 'fits' });
    expect(questionWithSave('Does it roll and steer, or is it stuck where it is?', { ...asking, needed: [...needed] }, plan as never)).toEqual({ verdict: 'fits' });
    // Not something that is neither needed nor the plan's own, and never before a step that is not a question.
    expect(questionWithSave('Is this the best number to reach you on?', { ...asking, needed: [...needed] }, plan as never)).toEqual({ verdict: 'stray', asked: 'callback_number' });
    expect(questionWithSave("What's your name?", { nextAction: 'HANDLE_SAFETY', needed: [...needed] }, { topic: 'safety', settled: [] })).toEqual({ verdict: 'stray', asked: 'name' });
  });

  it('takes the number confirmation for a question put to the caller', () => {
    expect(
      questionWithSave('Thanks, Mike. Is this the best number to reach you on?', { nextAction: 'CONFIRM_CALLBACK_NUMBER' }, { topic: 'callback_number', settled: ['name'] }),
    ).toEqual({ verdict: 'fits' });
  });
});

describe('heardPortion', () => {
  it('keeps the share of words matching the share of audio played', () => {
    expect(heardPortion('one two three four', 800, 1600)).toBe('one two');
    expect(heardPortion('one two three four', 0, 1600)).toBe('');
    expect(heardPortion('one two', 5000, 1600)).toBe('one two');
  });
});

describe('transcriptLine', () => {
  const item = (stopped: Parameters<typeof transcriptLine>[0]['stopped'], played = 800) => ({
    text: ' one two three four ',
    stopped,
    bytesPlayed: played,
    bytesReceived: 1600,
  });

  it('records a reply played in full as said, and heard in full', () => {
    expect(transcriptLine(item(null, 1600))).toEqual({ text: 'one two three four', heard: 'one two three four' });
  });

  it('records every word of a stopped reply, marked, and how much was heard separately', () => {
    expect(transcriptLine(item('interrupted'))).toEqual({ text: 'one two three four [interrupted]', heard: 'one two' });
    expect(transcriptLine(item('redirected', 0))).toEqual({ text: 'one two three four [stopped]', heard: '' });
    expect(transcriptLine(item('guardrail')).text).toBe('one two three four [stopped]');
    expect(transcriptLine(item('hangup')).text).toBe('one two three four [call ended]');
  });

  it('records nothing for a reply never played, or with no words', () => {
    expect(transcriptLine(item('stale')).text).toBeNull();
    expect(transcriptLine({ ...item(null), text: '  ' }).text).toBeNull();
  });
});

describe('the call trail', () => {
  /** Every payload logged as `type`, in order. */
  const events = (type: string) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);

  it('stamps every event with the caller turn it happened on', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();
    await settle();

    expect(callSession.logCallEvent.mock.calls.length).toBeGreaterThan(0);
    for (const [, , type, payload] of callSession.logCallEvent.mock.calls) {
      expect(payload, type).toHaveProperty('turn');
    }
  });

  it("records where a turn's wait went: the state, each reply asked of the model, and its tools", async () => {
    // A clock the test moves, so each stage has a known length.
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await greeted();
      await callerTurn('c1', MIKE);

      // Reply 1: a word of acknowledgement and a save, 900 ms after it was asked for.
      now += 900;
      const first = model.say('a1', 'Okay.', { finish: false });
      socket.play();
      now += 100;
      callSession.applyIntakeOperation.mockResolvedValueOnce(backend(MIKE));
      model.callbacks.onResponseDone({
        id: first,
        status: 'completed',
        toolCalls: [{ callId: 'fc1', name: 'update_call_information', arguments: JSON.stringify({ customerName: 'Mike' }) }],
      });
      await settle();

      // Reply 2: the question, 950 ms after the tool results went back.
      now += 950;
      model.say('a2', 'Where exactly on I-95 are you?');
      socket.play();
      await settle();
      expect(events(CallEventType.TURN_TIMING)).toEqual([]);

      // Recorded as the next turn begins.
      await callerTurn('c2', MIKE);
      expect(events(CallEventType.TURN_TIMING)).toEqual([
        {
          turn: 1,
          stateMs: 0,
          replies: [
            { reason: 'caller-turn', askedMs: 0, audioMs: 900, toolsMs: 0 },
            { reason: 'tool-results', askedMs: 1000, audioMs: 950 },
          ],
          voiceMs: 900,
          lastReplyMs: 1950,
          sinceLastSound: false,
          fillers: 0,
        },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('records the timing of the last turn when the call ends', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();
    await settle();
    socket.close();
    await settle();

    const timings = events(CallEventType.TURN_TIMING);
    expect(timings).toHaveLength(1);
    expect(timings[0]).toEqual(expect.objectContaining({ turn: 1, replies: [expect.objectContaining({ reason: 'caller-turn', audioMs: expect.any(Number) })] }));
  });

  it('records no timing for a turn nothing was asked of the model for', async () => {
    connect({ wordsWaitMs: 1_500 });
    await greeted();
    // "Um" on a turn of its own: the caller has not finished, and no reply is asked for.
    await callerTurn('c1', {});
    model.callbacks.onCallerTranscript('c1', 'Um');
    await settle();
    expect(model.requestResponse.mock.calls.filter(([request]) => request?.reason === 'caller-turn')).toHaveLength(0);
    await callerTurn('c2', MIKE);
    model.callbacks.onCallerTranscript('c2', 'My semi truck broke down on I-95.');
    await settle();

    expect(model.requestResponse.mock.calls.filter(([request]) => request?.reason === 'caller-turn')).toHaveLength(1);
    expect(events(CallEventType.TURN_TIMING)).toEqual([]);
  });

  it('records the note pinned before a reply, and the reply asked for', async () => {
    await greeted();
    await callerTurn('c1', MIKE);

    expect(events(CallEventType.MODEL_NOTE)).toEqual([
      expect.objectContaining({ kind: 'state', pinned: true, action: 'ASK_LOCATION_DETAIL', text: expect.stringContaining('REQUIRED ACTION: ASK_LOCATION_DETAIL'), turn: 1 }),
    ]);
    expect(events(CallEventType.REPLY_REQUESTED)).toContainEqual(expect.objectContaining({ reason: 'caller-turn', turn: 1 }));
  });

  it('records one-off instructions for a reply, but never the receptionist\'s whole prompt', async () => {
    await startCall();
    const [greeting] = events(CallEventType.REPLY_REQUESTED);

    expect(greeting).toEqual(expect.objectContaining({ reason: 'greeting', toolChoice: 'none', instructions: expect.stringContaining(GREETING) }));
    // The one-off line alone: the receptionist's whole prompt is never in the trail.
    expect(greeting!.instructions).toBe(greetingInstructions(GREETING));
  });

  it('records each reply: what was said, how much was heard, and what it answered', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'My semi broke down on I-95.');
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();
    await settle();

    expect(events(CallEventType.AI_RESPONSE)).toContainEqual(
      expect.objectContaining({ text: 'Where exactly on I-95 are you?', stopped: null, heardMs: 200, audioMs: 200, inReplyTo: 'caller-turn', turn: 1 }),
    );
    expect(events(CallEventType.AI_RESPONSE)).toContainEqual(expect.objectContaining({ greeting: true, inReplyTo: 'greeting' }));
  });

  it('records a filler as a reply the gateway played', async () => {
    await greeted();
    await callerTurn('c1');
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    socket.play();
    await settle();

    expect(events(CallEventType.AI_RESPONSE)).toContainEqual(expect.objectContaining({ text: 'One moment.', filler: true, inReplyTo: 'filler' }));
  });

  it('records a tool call the backend could not use', async () => {
    await greeted();
    model.callTools([{ callId: 'fc1', name: 'nope', arguments: {} }]);
    await settle();

    expect(events(CallEventType.TOOL_CALL)).toEqual([
      expect.objectContaining({ kind: 'nope', understood: false, output: { error: expect.stringContaining('Could not use nope') } }),
    ]);
  });

  it('records a pause for the caller\'s acknowledgement, and what decided it', async () => {
    await greeted();
    model.say('a1', 'So that is a Honda Civic at exit 12 on I-95.', { chunks: 4 });
    socket.play(2);
    let now = 3_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, PLAY_THROUGH_VOICED_MS - 20);
      now += 300; // played through so far
      callerAudio(LOUD, 120); // playback stops here
      now += 400;
      callerAudio(QUIET, HOLD_RESUME_SILENCE_MS);
    } finally {
      clock.mockRestore();
    }
    await settle();

    // The gap the caller heard is the 400 ms playback was stopped for, not the 700 ms since the sound began.
    expect(events(CallEventType.HOLD_RESUMED)).toEqual([
      expect.objectContaining({ via: 'gauge', voicedMs: 400, holdMs: 700, pausedMs: 400, resumedMs: 600, nothingHeard: false }),
    ]);
    expect(events(CallEventType.HOLD_RESUMED)[0]).not.toHaveProperty('playedThrough');
  });

  it('records a sound the reply played through as one, and counts only a real pause as a pause', async () => {
    await greeted();
    model.say('a1', 'So that is a Honda Civic at exit 12 on I-95, and the best number is the one you are calling from.', { chunks: 6 });
    socket.play(2);
    briefOverlap(); // 200 ms: played through
    pausedOverlap(); // 400 ms: paused, and the unheard second sent again
    model.callbacks.onUsage?.({ kind: 'response', usage: { output_token_details: { text_tokens: 8, audio_tokens: 40 } } });
    socket.fromTwilio({ event: 'stop', streamSid: 'MZ1' });
    await settle();

    expect(events(CallEventType.HOLD_RESUMED)).toEqual([
      expect.objectContaining({ via: 'gauge', voicedMs: 200, resumedMs: 0, playedThrough: true, nothingHeard: false }),
      expect.objectContaining({ via: 'gauge', voicedMs: 400, resumedMs: 1_000, nothingHeard: false }),
    ]);
    expect(events(CallEventType.AI_USAGE)).toEqual([expect.objectContaining({ pauses: 1 })]);
  });

  it('records how the stream ended', async () => {
    await greeted();
    socket.close();
    await settle();

    expect(callSession.handleEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      { kind: 'HANGUP' },
      { phrase: false, trace: { endedBy: 'caller hung up' } },
    );
  });
});

describe('a yes the model did not save', () => {
  /** Everything saved; the number is the question. */
  const ALL: SlotValues = { ...MIKE, location: 'I-95 near exit 42', vehicleMovable: false };
  const QUESTION = "Is the number you're calling from the best one to reach you?";

  /** From now on the judge reads the caller's line as a yes, and the backend confirms the number on it. */
  function judgeTakesYes() {
    callSession.judgeCallerLine.mockResolvedValueOnce({ kind: 'judgment', text: 'Yes.', judgments: {} });
    callSession.applyIntakeOperation.mockImplementation(async () => backend(ALL, { phoneConfirmed: true }));
  }
  const tagOf = (reason: string) =>
    model.requestResponse.mock.calls.filter(([request]) => request?.reason === reason).at(-1)?.[0]?.tag;

  it('drops the reply asked for under the old plan, and asks for the read-back instead', async () => {
    await greeted();
    await callerTurn('c1', ALL);
    expect(model.lastNote()).toContain('REQUIRED ACTION: CONFIRM_CALLBACK_NUMBER');
    const old = tagOf('caller-turn');

    judgeTakesYes();
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();

    expect(model.lastNote()).toContain('REQUIRED ACTION: CONFIRM_DETAILS');
    // The yes is saved, and the read-back is in the note word for word.
    const fresh = stateOf(ALL, { phoneConfirmed: true });
    expect(model.lastNote()).toBe(buildActionNote(fresh, { answered: 'Yes.' }));
    expect(model.lastNote()).toContain(renderReadBack(fresh.readBack!));
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'judged-yes' }));

    // The reply asked for before the yes was taken starts: it is dropped unheard.
    const media = socket.count('media');
    model.say('a1', QUESTION, { reason: 'caller-turn', tag: old });
    await settle();
    expect(model.cancelResponse).toHaveBeenCalledWith({ keepQueued: true });
    expect(socket.count('media')).toBe(media);
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalledWith('biz-1', 'call-1', expect.stringContaining(QUESTION));

    // The read-back asked for under the fresh plan plays.
    model.say('rb', renderReadBack(fresh.readBack!));
    await settle();
    expect(socket.count('media')).toBeGreaterThan(media);
  });

  it('stops the number question already under way, and redirects it as settled', async () => {
    await greeted();
    await callerTurn('c1', ALL);
    model.say('a1', 'Okay.', { finish: false });

    judgeTakesYes();
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();
    // Under way: left to run, under the fresh plan's checks.
    expect(model.cancelResponse).not.toHaveBeenCalled();

    model.callbacks.onSpokenText('a1', `Okay. ${QUESTION}`);
    await settle();

    expect(model.cancelResponse).toHaveBeenCalled();
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.ACTION_DEVIATION,
      expect.objectContaining({ asked: 'callback_number', required: 'CONFIRM_DETAILS', redirected: true }),
    );
    // Redirected as settled, not as waiting, with the read-back word for word.
    const { plan } = backend(ALL, { phoneConfirmed: true });
    expect(model.lastNote()).toBe(redirectNote('callback_number', plan, ''));
    expect(model.lastNote()).toContain(renderReadBack(plan.summary!));
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'redirect' }));
  });

  it('delivers the fresh plan once a reply under way has finished without asking again', async () => {
    await greeted();
    await callerTurn('c1', ALL);
    model.say('a1', 'Okay.', { finish: false });

    judgeTakesYes();
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();
    model.callbacks.onResponseDone({ id: 'resp-2', status: 'completed', toolCalls: [] });
    await settle();

    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'judged-yes' }));
    expect(model.lastNote()).toContain('REQUIRED ACTION: CONFIRM_DETAILS');
  });

  it('leaves a question already asked for the caller to answer', async () => {
    await greeted();
    await callerTurn('c1', ALL);
    model.say('a1', QUESTION);
    socket.play();
    await settle();
    const asked = model.requestResponse.mock.calls.length;

    judgeTakesYes();
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();
    expect(model.requestResponse.mock.calls.length).toBe(asked);
  });

  it('ends the call on a yes to the read-back with one goodbye, and returns a late complete_request with none', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(ALL, { phoneConfirmed: true }));
    model.callbacks.onCallerTurn('c1');
    await settle();
    expect(model.lastNote()).toContain('REQUIRED ACTION: CONFIRM_DETAILS');

    const judging = deferred<unknown>();
    const done = { output: { callEnded: true, note: 'This call has already been completed.' }, ended: true, outcome: 'lead_created', plan: null };
    callSession.judgeCallerLine.mockResolvedValueOnce({ kind: 'judgment', text: "Yes, that's right.", judgments: {} });
    callSession.applyIntakeOperation.mockImplementation(async (_b: string, _c: string, op: { kind: string }) =>
      op.kind === 'judgment' ? judging.promise : op.kind === 'complete' ? done : { output: { ok: true }, ended: false, outcome: null, plan: null },
    );
    model.callbacks.onCallerTranscript('c1', "Yes, that's right.");
    await settle();
    // The model calls complete_request itself while the backend is completing the request.
    model.callTools([{ callId: 'fc1', name: 'complete_request', arguments: { callerConfirmed: true } }]);
    await settle();
    const { state } = backend(ALL, { phoneConfirmed: true }).output;
    judging.resolve({ output: { callEnded: true, leadCreated: true, state }, ended: true, outcome: 'lead_created', plan: null });
    await settle();

    expect(model.submitToolResults).toHaveBeenLastCalledWith(expect.any(Array), undefined, null);
    const goodbyes = model.requestResponse.mock.calls.filter(([request]) => request?.reason?.endsWith('goodbye'));
    expect(goodbyes).toEqual([
      [
        expect.objectContaining({
          reason: 'confirmed-goodbye',
          toolChoice: 'none',
          instructions: expect.stringContaining(exactLineInstructions(confirmedGoodbyeLine(state))),
        }),
      ],
    ]);
    expect(confirmedGoodbyeLine(state)).toContain('Mike');

    model.say('bye', confirmedGoodbyeLine(state));
    socket.play();
    await settle();
    expect(socket.closed).toBe(true);
  });

  /** The judge reads the caller's line as a yes to the read-back, and the backend ends the call on it. */
  function judgeEndsCall(output: Record<string, unknown>) {
    callSession.judgeCallerLine.mockResolvedValueOnce({ kind: 'judgment', text: 'Yes.', judgments: {} });
    callSession.applyIntakeOperation.mockImplementation(async (_b: string, _c: string, op: { kind: string }) =>
      op.kind === 'judgment' ? { output, ended: true, outcome: 'lead_created', plan: null } : { output: { ok: true }, ended: false, outcome: null, plan: null },
    );
  }

  /** Whether the ending note was pinned before the goodbye asked for with `reason`. */
  function endingNoteBefore(reason: string): boolean {
    const notes = model.addNote.mock.calls.map(([text], i) => ({ text, order: model.addNote.mock.invocationCallOrder[i]! }));
    const ending = notes.find((note) => note.text === ENDING_NOTE);
    const requests = model.requestResponse.mock.calls.map(([request], i) => ({ request, order: model.requestResponse.mock.invocationCallOrder[i]! }));
    const goodbye = requests.find(({ request }) => request?.reason === reason);
    return Boolean(ending && goodbye && ending.order < goodbye.order);
  }

  it('replaces the note that asks for a yes before asking for the goodbye', async () => {
    // A real call: the note still said "ask whether the details were right",
    // and "Were those details right?" was the goodbye.
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(ALL, { phoneConfirmed: true }));
    model.callbacks.onCallerTurn('c1');
    await settle();

    const { state } = backend(ALL, { phoneConfirmed: true }).output;
    judgeEndsCall({ callEnded: true, state });
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();

    expect(model.addNote).toHaveBeenCalledWith(ENDING_NOTE, { pinned: true });
    expect(endingNoteBefore('confirmed-goodbye')).toBe(true);
  });

  it('says the goodbye word for word when the model completes the request itself', async () => {
    await greeted();
    await callerTurn('c1', ALL);
    const { state } = backend({ ...ALL, location: undefined }, { phoneConfirmed: true }).output;
    callSession.applyIntakeOperation.mockResolvedValueOnce({ output: { callEnded: true, state }, ended: true, outcome: 'callback_created', plan: null });
    model.callTools([{ callId: 'fc1', name: 'complete_request', arguments: { callerConfirmed: true } }]);
    await settle();

    const [, , request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(request).toEqual(
      expect.objectContaining({
        reason: 'tool-results-goodbye',
        toolChoice: 'none',
        instructions: expect.stringContaining(exactLineInstructions(confirmedGoodbyeLine(state))),
      }),
    );
    // What the team will still call about is in it: the location was never given.
    expect(confirmedGoodbyeLine(state)).not.toBe(confirmedGoodbyeLine(stateOf(ALL, { phoneConfirmed: true })));
    expect(model.addNote).toHaveBeenCalledWith(ENDING_NOTE, { pinned: true });
  });

  it('owes no reply to a caller who speaks during the goodbye, so the line closes once it has played', async () => {
    await greeted();
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(ALL, { phoneConfirmed: true }));
    model.callbacks.onCallerTurn('c1');
    await settle();
    judgeEndsCall({ callEnded: true });
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();

    const bye = model.say('bye', confirmedGoodbyeLine(undefined), { finish: false });
    model.callbacks.onCallerTurn('c2'); // "Thanks, bye!" over the goodbye
    await settle();
    model.callbacks.onResponseDone({ id: bye, status: 'completed', toolCalls: [] });
    socket.play();
    await settle();

    expect(socket.closed).toBe(true);
  });
});

describe('the caller\'s words, known before the reply', () => {
  // The real call of 12 October: on every turn the transcript arrived about
  // 400 ms before the model's first audio, and the reply had been planned
  // without it. "I asked you something else." was met with "Could you
  // describe the location?", and the caller hung up.

  /** Needs a reply whatever the classifier makes of it: a question to some versions, a complaint to others. */
  const COMPLAINT = 'Why do you keep cutting me off?';
  const events = (type: string) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);
  const asked = (reason: string) => model.requestResponse.mock.calls.filter(([request]) => request?.reason === reason).map(([request]) => request!);
  const tagOf = (reason: string) => asked(reason).at(-1)?.tag;
  const asksUnheard = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'ask_unheard');

  it('asks again with words the reply was planned without, and drops the first reply when it starts', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    const old = tagOf('caller-turn');

    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();

    // No tools: a line that needs a reply carries no detail to save.
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-words', toolChoice: 'none' }));
    expect(model.addNote).toHaveBeenLastCalledWith(expect.stringContaining(`THE CALLER JUST SAID: "${COMPLAINT}"`), { pinned: true });
    // The backend's required action is still the note's.
    expect(model.lastNote()).toContain('REQUIRED ACTION: ASK_LOCATION_DETAIL');
    expect(events(CallEventType.REPLY_REQUESTED)).toContainEqual(
      expect.objectContaining({ reason: 'caller-words', toolChoice: 'none', said: COMPLAINT, superseded: 'asked', turn: 1 }),
    );

    // The reply asked for without the words starts: it is dropped unheard.
    const media = socket.count('media');
    model.say('a1', 'Where exactly on I-95 are you?', { reason: 'caller-turn', tag: old });
    await settle();
    expect(model.cancelResponse).toHaveBeenCalledWith({ keepQueued: true });
    expect(socket.count('media')).toBe(media);

    // The reply asked for with them plays, and is the only one on the record.
    const reply = "Sorry about that, I'm listening. Where exactly on I-95 are you?";
    model.say('a2', reply);
    socket.play();
    await settle();
    expect(socket.count('media')).toBeGreaterThan(media);
    expect(order).toEqual([`caller: ${COMPLAINT}`, `ai: ${reply}`]);
  });

  it('cancels a reply under way that the caller has heard none of, and keeps it out of the transcript', async () => {
    // Turn 5 of the real call, met with "Could you describe the location?".
    const complaint = 'I asked you something else.';
    await greeted();
    await callerTurn('c1', MIKE);
    // Started: its first words are known, none of its audio has arrived.
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', tagOf('caller-turn'));
    model.callbacks.onSpokenText('a1', 'Could you describe');
    const media = socket.count('media');

    model.callbacks.onCallerTranscript('c1', complaint);
    await settle();

    expect(model.cancelResponse).toHaveBeenCalledWith({ keepQueued: true });
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-words', toolChoice: 'none' }));
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${complaint}"`);
    expect(events(CallEventType.REPLY_REQUESTED)).toContainEqual(expect.objectContaining({ reason: 'caller-words', superseded: 'started' }));

    // Its audio still arriving, before the cancel lands, goes nowhere.
    model.callbacks.onAudio('a1', Buffer.alloc(1600, 0xff));
    model.callbacks.onSpokenText('a1', 'Could you describe the location?');
    model.callbacks.onResponseDone({ id: 'r1', status: 'cancelled', toolCalls: [] });
    await settle();
    expect(socket.count('media')).toBe(media);

    const reply = "Sorry, I'm listening. Where exactly on I-95 are you?";
    model.say('a2', reply);
    socket.play();
    await settle();
    expect(order).toEqual([`caller: ${complaint}`, `ai: ${reply}`]);
  });

  it('leaves a reply the caller has begun to hear', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.say('a1', 'Where exactly on I-95 are you?', { finish: false });

    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();

    expect(asked('caller-words')).toEqual([]);
    expect(model.cancelResponse).not.toHaveBeenCalled();
  });

  it.each([
    ['a detail', 'My Honda Civic broke down at exit 42.'],
    ['an acknowledgement', 'Okay.'],
    ['a request for a moment', 'Hold on, let me find the exit.'],
  ])('leaves the reply as it was after %s', async (_, said) => {
    await greeted();
    await callerTurn('c1', MIKE);
    const notes = model.addNote.mock.calls.length;

    model.callbacks.onCallerTranscript('c1', said);
    await settle();

    expect(asked('caller-words')).toEqual([]);
    expect(model.addNote.mock.calls.length).toBe(notes);
    expect(model.cancelResponse).not.toHaveBeenCalled();
  });

  it('leaves the words to the tool results while tools run, and quotes them in that note', async () => {
    // The real call, turn 6: a tool call on a line with no detail in it, and
    // the reply after it never answered "What kind of information have I
    // already given you?".
    await greeted();
    await callerTurn('c1', MIKE);
    const saving = deferred<unknown>();
    callSession.applyIntakeOperation.mockReturnValueOnce(saving.promise);
    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { callerIdConfirmed: true } }]);
    await settle();

    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();
    expect(asked('caller-words')).toEqual([]);

    saving.resolve(backend(MIKE));
    await settle();
    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(note).toContain(`THE CALLER JUST SAID: "${COMPLAINT}"`);
    expect(note).toContain('REQUIRED ACTION: ASK_LOCATION_DETAIL');
    expect(request).toEqual(expect.objectContaining({ reason: 'tool-results' }));
    expect(asked('caller-words')).toEqual([]);
  });

  it('leaves a line that gives a detail and asks something to the save, and quotes it after', async () => {
    // The classifier's contract, whatever version of it is in place: a line
    // that carries any detail is a detail, even if it also asks something.
    vi.mocked(classifyCallerWords).mockImplementation((text) => (/\bexit \d+/i.test(text) ? 'detail' : 'unknown'));
    const mixed = "I'm at exit 42, how long will it take?";
    await greeted();
    await callerTurn('c1', MIKE);

    model.callbacks.onCallerTranscript('c1', mixed);
    await settle();
    expect(asked('caller-words')).toEqual([]);
    expect(model.cancelResponse).not.toHaveBeenCalled();

    // The model saves the exit; the question reaches it with the results.
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend({ ...MIKE, location: 'I-95, exit 42' }));
    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { location: 'I-95, exit 42' } }]);
    await settle();
    const [, note] = model.submitToolResults.mock.calls.at(-1)!;
    expect(note).toContain(`THE CALLER JUST SAID: "${mixed}"`);
    expect(note).toContain('REQUIRED ACTION:');
  });

  it('quotes words transcribed before the state came back in the first note, and asks once', async () => {
    await greeted();
    const state = deferred<unknown>();
    callSession.applyIntakeOperation.mockReturnValueOnce(state.promise);
    model.requestResponse.mockClear();

    model.callbacks.onCallerTurn('c1');
    await settle();
    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();

    state.resolve(backend(MIKE));
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn', toolChoice: 'none' }));
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${COMPLAINT}"`);
    expect(model.lastNote()).toContain('REQUIRED ACTION: ASK_LOCATION_DETAIL');
    expect(events(CallEventType.REPLY_REQUESTED)).toContainEqual(expect.objectContaining({ reason: 'caller-turn', said: COMPLAINT, turn: 1 }));
  });

  it('counts the question in the reply that replaced another once, when the caller cuts it off unheard', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    // The first reply, an ask, has started and is dropped with nothing of it heard.
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', tagOf('caller-turn'));
    model.callbacks.onSpokenText('a1', 'Where exactly');
    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();
    model.callbacks.onResponseDone({ id: 'r1', status: 'cancelled', toolCalls: [] });
    await settle();

    const reply = 'Sorry about that. Where exactly on I-95 are you, the nearest exit or a mile marker?';
    model.say('a2', reply, { chunks: 4, finish: false });
    socket.play(2); // "Sorry about that. Where": the question not heard
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();

    expect(asksUnheard()).toEqual([['biz-1', 'call-1', { kind: 'ask_unheard', action: 'ASK_LOCATION_DETAIL' }, { callerTurn: 1 }]]);
    // The dropped reply left no line of its own.
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalledWith('biz-1', 'call-1', 'Where exactly');
  });

  it('answers in place of a reply that finished without a word, instead of waiting to ask if they are there', async () => {
    const silences = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'silence').length;
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onResponseStarted('r1', true, 'caller-turn', tagOf('caller-turn'));
    model.callbacks.onResponseDone({ id: 'r1', status: 'completed', toolCalls: [] });
    await settle();

    model.callbacks.onCallerTranscript('c1', 'Can you hear me?');
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-words', toolChoice: 'none' }));
    expect(events(CallEventType.REPLY_REQUESTED)).toContainEqual(expect.objectContaining({ reason: 'caller-words', superseded: 'empty' }));

    vi.advanceTimersByTime(7_100);
    await settle();
    expect(silences()).toBe(0);
  });

  it('never replaces a line said word for word', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    // The model saves the last detail; the read-back is asked for, word for word.
    const values = { ...MIKE, location: 'I-95, exit 42', vehicleMovable: false };
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend(values, { phoneConfirmed: true }));
    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { vehicleMovable: false } }]);
    await settle();
    expect(model.submitToolResults.mock.calls.at(-1)![2]).toEqual(expect.objectContaining({ reason: 'read-back' }));

    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();
    expect(asked('caller-words')).toEqual([]);
  });

  it('chooses a filler that fits what the caller just said', async () => {
    await greeted();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'How long will it take?');
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    await settle();
    expect(fillers.next).toHaveBeenLastCalledWith('question');

    // Not known yet: the usual sound of listening.
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();
    await callerTurn('c2', MIKE);
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS);
    await settle();
    expect(fillers.next).toHaveBeenLastCalledWith('turn');
  });
});

/** The wait these tests run with: longer than the 300 ms at which their transcripts arrive. */
const HELD_MS = 500;

describe('the first reply waits for the caller\'s words', () => {
  // The real call of 12 October (6d1304af): the transcript came 400 to 560 ms
  // after the reply was asked for, on every turn. Held that long, the first
  // request quotes the caller, and a question needs no second one.

  const COMPLAINT = 'Why do you keep cutting me off?';
  const QUESTION = 'How long will it take?';
  const DETAIL = 'My Honda Civic broke down at exit 42.';
  const events = (type: string) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);
  const asked = (reason: string) => model.requestResponse.mock.calls.filter(([request]) => request?.reason === reason).map(([request]) => request!);
  const requested = (reason: string) => events(CallEventType.REPLY_REQUESTED).filter((payload) => payload.reason === reason);

  beforeEach(() => {
    // The wait is counted from the end of the turn on the clock: faked with the timers.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    connect({ wordsWaitMs: HELD_MS });
  });

  /** The greeting has been heard; requests from here on are the turn's. */
  async function ready() {
    await greeted();
    model.requestResponse.mockClear();
    fillers.next.mockClear();
  }

  it.each([
    ['a question, without tools', QUESTION, 'none'],
    ['a detail, with tools', DETAIL, undefined],
  ])('asks once, when the words arrive, quoting %s', async (_, said, toolChoice) => {
    await ready();
    await callerTurn('c1', MIKE);
    expect(model.requestResponse).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    model.callbacks.onCallerTranscript('c1', said);
    await settle();

    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastRequest()?.reason).toBe('caller-turn');
    expect(model.lastRequest()?.toolChoice).toBe(toolChoice);
    // A line that needs a reply is also told what to do in the reply's own instructions; a detail is not.
    if (toolChoice === 'none') expect(model.lastRequest()?.instructions).toContain(`RIGHT NOW
The caller just said: "${said}"`);
    else expect(model.lastRequest()?.instructions).toBeUndefined();
    const kind = classifyCallerWords(said);
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true, callerJustSaid: { text: said, kind } }));
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said, kind, waitedMs: 300, turn: 1 })]);

    // The rest of the wait, and the filler: nothing is asked for again.
    vi.advanceTimersByTime(2_000);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(asked('caller-words')).toEqual([]);
    expect(fillers.next).toHaveBeenCalledTimes(1);
  });

  it('does not wait when no filler is recorded to cover the wait', async () => {
    // The real call (fe228d39): the recordings had failed at start-up, and every reply came later into silence.
    (fillers as { size?: number }).size = 0;
    await ready();
    await callerTurn('c1', MIKE);
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(requested('caller-turn')[0]).not.toHaveProperty('waitedMs');
  });

  it('waits a little longer for a transcript that is only late, and asks once, with the words, when it comes', async () => {
    // Real call 18120637: the first two transcripts came 0.8 s and 1.3 s after the turn. The replies had been asked
    // for at 0.5 s without them, were given up when the words showed small talk and "What?", and the ones asked for
    // in their place started 1.6 s and 2.0 s after the cancel.
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(HELD_MS);
    await settle();
    // The wait is up, and neither transcriber has answered for the turn: nothing is asked for yet.
    expect(model.requestResponse).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();
    // One reply, asked for with the words: none given up, none asked for twice.
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.cancelResponse).not.toHaveBeenCalled();
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${COMPLAINT}"`);
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: COMPLAINT, waitedMs: HELD_MS + 300 })]);
    expect(requested('caller-words')).toEqual([]);
  });

  it('asks without the words once they are later than that, with the note from before them, and still answers words that come after', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(HELD_MS + WORDS_LATE_MS - 1);
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn' }));
    expect(model.lastRequest()?.toolChoice).toBeUndefined();
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true }));
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ waitedMs: HELD_MS + WORDS_LATE_MS })]);
    expect(requested('caller-turn')[0]).not.toHaveProperty('said');

    // Late words that need a reply: the reply is asked for again, as before.
    vi.advanceTimersByTime(200);
    model.callbacks.onCallerTranscript('c1', COMPLAINT);
    await settle();
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-words', toolChoice: 'none' }));
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${COMPLAINT}"`);
    expect(requested('caller-words')).toEqual([expect.objectContaining({ said: COMPLAINT, superseded: 'asked' })]);
    expect(model.requestResponse).toHaveBeenCalledTimes(2);
  });

  it('asks at once, without words, when the transcription fails', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(100);
    model.callbacks.onCallerTranscript('c1', null);
    await settle();

    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true }));
    vi.advanceTimersByTime(HELD_MS);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
  });

  it('asks nothing for a turn the caller follows with another during the wait: the new turn\'s reply answers both', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(200);
    await callerTurn('c2', MIKE);

    model.callbacks.onCallerTranscript('c1', 'I need a tow.');
    await settle();
    vi.advanceTimersByTime(300); // where the first turn's wait would have ended
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();

    model.callbacks.onCallerTranscript('c2', DETAIL);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    // Both: the first turn's words were never answered, and one reply cannot answer what it is not told of. On a
    // real call (116f03e7) the turn that followed was a click, the reply was for the click, and "Ah, where am I?
    // In a bad place?" was never answered.
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "I need a tow. ${DETAIL}"`);
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: `I need a tow. ${DETAIL}`, turn: 2 })]);
  });

  it('does not count as an ask of the question a reply that only asked them to finish their sentence (116f03e7)', async () => {
    // "Sorry, the I what?" was counted as the location asked a second time: one more, and it was given up.
    const unasked = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => (op as { kind: string }).kind === 'ask_unheard').map(([, , op, meta]) => [op, meta]);
    await ready();
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', "I think it's");
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();
    vi.advanceTimersByTime(UNFINISHED_WAIT_MS + 100);
    await settle();
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: "I think it's", kind: 'unfinished' })]);
    expect(model.lastRequest()!.instructions).toContain('cut off mid-sentence');
    model.say('a1', "Sorry, you think it's what?");
    socket.play();
    await settle();

    await callerTurn('c2', MIKE);
    expect(unasked()).toEqual([[{ kind: 'ask_unheard', action: 'ASK_LOCATION_DETAIL' }, { callerTurn: 1 }]]);
  });

  it('answers the turn before, when the turn that followed it was only a noise', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(200);
    await callerTurn('c2', MIKE);

    model.callbacks.onCallerTranscript('c1', QUESTION);
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();

    // Nothing was made of the second: the reply is to the first, which had none.
    model.callbacks.onCallerTranscript('c2', '');
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${QUESTION}"`);
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: QUESTION, turn: 2 })]);
  });

  it('asks nothing once the caller hangs up during the wait', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(200);
    socket.close();
    await settle();
    vi.advanceTimersByTime(HELD_MS);
    await settle();

    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(requested('caller-turn')).toEqual([]);
  });

  it('asks only for the goodbye when the call ends during the wait', async () => {
    businessConfig.load.mockResolvedValueOnce({ flow: { facts: FACTS }, maxCallSeconds: 1 });
    await ready();
    vi.advanceTimersByTime(800);
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(300); // the call's time runs out
    await settle();
    model.callbacks.onCallerTranscript('c1', QUESTION);
    vi.advanceTimersByTime(HELD_MS);
    await settle();

    expect(model.requestResponse.mock.calls.map(([request]) => request?.reason)).toEqual(['time-limit-goodbye']);
  });

  it('gives a reply just asked for time to start before a filler covers the wait', async () => {
    // A live run: replies were asked for about 430 ms after the turn ended and
    // began about 660 ms later, right at the filler's 1.1 s. The clip played
    // just ahead of 16 replies in 19, and each then waited for it to end.
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(430);
    model.callbacks.onCallerTranscript('c1', DETAIL);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);

    // 1.1 s after the turn ended: the reply was asked for 670 ms ago.
    vi.advanceTimersByTime(670);
    await settle();
    expect(fillers.next).not.toHaveBeenCalled();
    // Still not started 1.2 s after it was asked for: now the wait is covered.
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS - 670 - 1);
    await settle();
    expect(fillers.next).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);
  });

  it('plays no filler for a reply that starts in its usual time', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(430);
    model.callbacks.onCallerTranscript('c1', DETAIL);
    await settle();
    vi.advanceTimersByTime(700);
    model.say('a1', 'Where exactly on I-95 are you?');
    socket.play();
    vi.advanceTimersByTime(3_000);
    await settle();

    expect(fillers.next).not.toHaveBeenCalled();
  });

  describe('the sound of listening, on a turn whose reply is held for its words', () => {
    // Real call 18120637: the gateway learned of a turn's end 1.2 s after the caller's last sound, held the reply
    // for the words, and the first thing the caller heard came 1.9 to 2.9 s after they had stopped.
    const holds = () => callSession.logCallEvent.mock.calls.filter(([, , type]) => type === CallEventType.HOLD_RESUMED || type === CallEventType.AI_INTERRUPTED);
    const states = () => callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'state').map(([, , , meta]) => meta);

    /** The caller says something that takes `voicedMs`, and their turn ends with no words for it yet. */
    async function said(voicedMs: number) {
      connect({ wordsWaitMs: 1_500 });
      await ready();
      // A while after the greeting was asked for: a sound of listening is not played hard on the heels of a request.
      vi.advanceTimersByTime(2_000);
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, voicedMs);
      callerAudio(QUIET, 600);
      model.callbacks.onSpeechStopped?.(voicedMs + 900);
      await callerTurn('c1', MIKE);
    }

    it('is played a fifth of a second into the hold, not a second later, and once', async () => {
      await said(600);
      const before = socket.count('media');
      vi.advanceTimersByTime(FILLER_WHEN_HELD_MS - 1);
      await settle();
      expect(socket.count('media')).toBe(before);
      vi.advanceTimersByTime(1);
      await settle();
      expect(socket.count('media')).toBe(before + 10);
      expect(fillers.next).toHaveBeenCalledTimes(1);
      expect(fillers.next).toHaveBeenCalledWith('turn');
      // The reply itself is still held for the words.
      expect(model.requestResponse).not.toHaveBeenCalled();
      socket.play();
      vi.advanceTimersByTime(1_100);
      await settle();
      expect(fillers.next).toHaveBeenCalledTimes(1);
    });

    it('is not played early for a click the turn detector took for speech', async () => {
      await said(60);
      const before = socket.count('media');
      vi.advanceTimersByTime(FILLER_WHEN_HELD_MS + 200);
      await settle();
      expect(socket.count('media')).toBe(before);
      expect(fillers.next).not.toHaveBeenCalled();
    });

    it('is not played early when the words come at once: the reply is asked for, and the filler waits its turn', async () => {
      await said(600);
      vi.advanceTimersByTime(FILLER_WHEN_HELD_MS - 100);
      model.callbacks.onCallerTranscript('c1', 'I am at exit 42, by the Shell station.');
      await settle();
      expect(model.requestResponse).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(300);
      await settle();
      expect(fillers.next).not.toHaveBeenCalled();
    });

    it('is nothing a caller can interrupt: one who goes on as it plays is simply talking, and their turn is an ordinary one', async () => {
      await said(600);
      vi.advanceTimersByTime(FILLER_WHEN_HELD_MS);
      await settle();
      expect(fillers.next).toHaveBeenCalledTimes(1);
      // They go on with their sentence while the "Mm-hm." is still playing: 400 ms of voice, under the bar for an interruption.
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 400);
      callerAudio(QUIET, 600);
      model.callbacks.onSpeechStopped?.(1_400);
      await callerTurn('c2', MIKE);
      // Nothing of a reply was stopped for it: there was none.
      expect(holds().filter(([, , type]) => type === CallEventType.AI_INTERRUPTED)).toEqual([]);
      // The turn is read and answered as any turn: not put aside until the sound had finished.
      expect(states()).toContainEqual({ callerTurn: 2 });
    });
  });

  it('covers the wait with a filler timed from the end of the turn, once', async () => {
    connect({ wordsWaitMs: 1_500 });
    await ready();
    await callerTurn('c1', MIKE);
    const before = socket.count('media');

    vi.advanceTimersByTime(1_099);
    await settle();
    expect(socket.count('media')).toBe(before);
    vi.advanceTimersByTime(1);
    await settle();
    expect(socket.count('media')).toBe(before + 10);
    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(model.requestResponse).not.toHaveBeenCalled();
    socket.play();

    // The wait is 1.5 s here, and a transcript that has still not come is given WORDS_LATE_MS more.
    vi.advanceTimersByTime(400 + WORDS_LATE_MS);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    await settle();
    expect(fillers.next).toHaveBeenCalledTimes(1);
  });

  it('asks at once, as before, with the wait set to 0', async () => {
    connect({ wordsWaitMs: 0 });
    await ready();
    await callerTurn('c1', MIKE);

    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastNote()).toBe(buildActionNote(stateOf(MIKE), { beforeSave: true }));
    expect(requested('caller-turn')).toHaveLength(1);
    expect(requested('caller-turn')[0]).not.toHaveProperty('waitedMs');
  });

  it('keeps holding the reply while the caller talks again, and answers their next turn once', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(200);
    model.callbacks.onSpeechStarted();
    model.callbacks.onCallerTranscript('c1', 'I need a tow.');
    await settle();
    // Long enough for a stalled reply: the quiet is theirs, not the receptionist's.
    vi.advanceTimersByTime(REPLY_STALL_MS + 1_000);
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(callSession.logCallEvent).not.toHaveBeenCalledWith('biz-1', 'call-1', CallEventType.PROVIDER_ERROR, expect.objectContaining({ stage: 'reply_stalled' }));

    model.callbacks.onSpeechStopped?.(6_000);
    await callerTurn('c2', MIKE);
    model.callbacks.onCallerTranscript('c2', DETAIL);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    // Once, and for all of it: what they said first had no reply.
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: `I need a tow. ${DETAIL}`, turn: 2 })]);
  });

  it('asks for the held reply once the caller stops, if no turn of theirs follows', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(200);
    model.callbacks.onSpeechStarted();
    model.callbacks.onCallerTranscript('c1', QUESTION);
    await settle();
    expect(model.requestResponse).not.toHaveBeenCalled();

    model.callbacks.onSpeechStopped?.(300);
    vi.advanceTimersByTime(200);
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn', toolChoice: 'none' }));
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: QUESTION, turn: 1 })]);
  });

  it('leaves the turn to the tool results when tools start during the wait', async () => {
    await ready();
    await callerTurn('c1', MIKE);
    vi.advanceTimersByTime(200);
    callSession.applyIntakeOperation.mockResolvedValueOnce(backend({ ...MIKE, location: 'I-95, exit 42' }));
    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { location: 'I-95, exit 42' } }]);
    await settle();
    model.callbacks.onCallerTranscript('c1', DETAIL);
    vi.advanceTimersByTime(HELD_MS);
    await settle();

    expect(asked('caller-turn')).toEqual([]);
    // The caller spoke and is waiting: the results' reply is asked for.
    expect(model.submitToolResults).toHaveBeenCalledTimes(1);
    expect(model.submitToolResults.mock.calls[0]![2]).toEqual(expect.objectContaining({ reason: 'tool-results' }));
  });

  it('leaves the turn to a yes the backend took during the wait', async () => {
    const ALL: SlotValues = { ...MIKE, location: 'I-95 near exit 42', vehicleMovable: false };
    await ready();
    // The first turn: "Yes." to the number, whose judgment is slow.
    const judging = deferred<unknown>();
    callSession.judgeCallerLine.mockReturnValueOnce(judging.promise);
    await callerTurn('c1', ALL);
    model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();
    model.say('a1', 'Got it.');
    socket.play();
    await settle();

    // The next turn's reply is held when the judgment lands: the backend takes the yes.
    await callerTurn('c2', ALL);
    vi.advanceTimersByTime(100);
    callSession.applyIntakeOperation.mockImplementation(async () => backend(ALL, { phoneConfirmed: true }));
    judging.resolve({ kind: 'judgment', text: 'Yes.', judgments: {} });
    await settle();
    model.callbacks.onCallerTranscript('c2', 'Okay.');
    vi.advanceTimersByTime(HELD_MS);
    await settle();

    expect(model.requestResponse.mock.calls.map(([request]) => request?.reason)).toEqual(['caller-turn', 'judged-yes']);
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: 'Yes.', turn: 1 })]);
    expect(model.lastNote()).toBe(buildActionNote(stateOf(ALL, { phoneConfirmed: true }), { answered: 'Yes.' }));
  });

  describe('a caller who broke off mid-sentence', () => {
    // The turn detector ends a turn on a pause, and a pause in the middle of
    // a sentence is not the end of one: asked "try to what?" at once, a
    // caller who speaks slowly is talked over as they go on.
    const BROKEN = 'Okay, so what happens if we try to';

    /** The caller's turn ends on `said`, and their words are known. */
    async function brokeOff(itemId = 'c1', said = BROKEN) {
      await callerTurn(itemId, MIKE);
      model.callbacks.onCallerTranscript(itemId, said);
      await settle();
    }

    it('is given a moment to go on, with no reply and no filler, and then asked to finish', async () => {
      await ready();
      await brokeOff();

      vi.advanceTimersByTime(UNFINISHED_WAIT_MS - 1);
      await settle();
      expect(model.requestResponse).not.toHaveBeenCalled();
      expect(fillers.next).not.toHaveBeenCalled();
      expect(events(CallEventType.OVERLAP_DECIDED)).toEqual([expect.objectContaining({ said: BROKEN, unfinished: true, waitMs: UNFINISHED_WAIT_MS, turn: 1 })]);

      vi.advanceTimersByTime(1);
      await settle();
      expect(asked('caller-turn')).toHaveLength(1);
      expect(asked('caller-turn')[0]).toEqual(expect.objectContaining({ toolChoice: 'none' }));
      expect(asked('caller-turn')[0]!.instructions).toContain('like: "Try to what?"');
    });

    it('is answered once, and whole, when they go on: the turn that finishes the sentence quotes its start', async () => {
      await ready();
      await brokeOff();
      vi.advanceTimersByTime(600);
      model.callbacks.onSpeechStarted();
      model.callbacks.onSpeechStopped?.(1_500);
      await callerTurn('c2', MIKE);
      model.callbacks.onCallerTranscript('c2', 'wait until morning?');
      await settle();
      // Long past the moment they were given: the line broken off is not asked about.
      vi.advanceTimersByTime(UNFINISHED_WAIT_MS * 2);
      await settle();

      expect(asked('caller-turn')).toHaveLength(1);
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: `${BROKEN} wait until morning?`, kind: 'question', turn: 2 })]);
      expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${BROKEN} wait until morning?"`);
    });

    it('is not asked about while they are talking again', async () => {
      await ready();
      await brokeOff();
      vi.advanceTimersByTime(UNFINISHED_WAIT_MS - 100);
      model.callbacks.onSpeechStarted();
      vi.advanceTimersByTime(3_000);
      await settle();

      expect(model.requestResponse).not.toHaveBeenCalled();
    });

    it('is asked to finish once they stop, if nothing they said became a turn', async () => {
      await ready();
      await brokeOff();
      vi.advanceTimersByTime(UNFINISHED_WAIT_MS - 100);
      // A cough: speech to the turn detector, and no turn of it.
      model.callbacks.onSpeechStarted();
      vi.advanceTimersByTime(500);
      model.callbacks.onSpeechStopped?.(500);
      vi.advanceTimersByTime(400);
      await settle();

      expect(asked('caller-turn')).toHaveLength(1);
      expect(asked('caller-turn')[0]!.instructions).toContain('like: "Try to what?"');
    });

    it('only quotes the start of a sentence on the turn that finishes it', async () => {
      await ready();
      await brokeOff();
      model.callbacks.onSpeechStarted();
      model.callbacks.onSpeechStopped?.(1_500);
      await callerTurn('c2', MIKE);
      model.callbacks.onCallerTranscript('c2', 'wait until morning?');
      await settle();
      model.say('a1', "The team will go through that with you. Where exactly on I-95 are you?");
      socket.play();
      await settle();
      await callerTurn('c3', MIKE);
      model.callbacks.onCallerTranscript('c3', DETAIL);
      await settle();

      expect(requested('caller-turn').map((reply) => reply.said)).toEqual([`${BROKEN} wait until morning?`, DETAIL]);
    });
  });

  it('reads the setting as a wait from 0 to 2 s, the default when unset or unreadable', () => {
    expect(readWordsWait(undefined)).toBe(WORDS_WAIT_MS);
    expect(readWordsWait('')).toBe(WORDS_WAIT_MS);
    expect(readWordsWait('abc')).toBe(WORDS_WAIT_MS);
    expect(readWordsWait('-5')).toBe(WORDS_WAIT_MS);
    expect(readWordsWait('0')).toBe(0);
    expect(readWordsWait('800')).toBe(800);
    expect(readWordsWait(99_999)).toBe(2_000);
  });
});

describe('the caller\'s words from a live transcriber', () => {
  // The session's own transcript comes 400 to 560 ms after a turn ends, and
  // the first reply waited for it. A streaming transcriber beside the call
  // has the words as they are said.
  const QUESTION = 'How long will it take?';
  const DETAIL = 'My Honda Civic broke down at exit 42.';
  const events = (type: string) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload);
  const requested = (reason: string) => events(CallEventType.REPLY_REQUESTED).filter((payload) => payload.reason === reason);
  const reasons = () => model.requestResponse.mock.calls.map(([request]) => request?.reason);

  /** A transcriber the test speaks for. */
  let heard: SttSessionCallbacks;
  let stream: SttSession & { written: Buffer[]; closed: boolean };

  async function ready(wordsWaitMs = WORDS_WAIT_MS, transcript: 'openai' | 'deepgram' = 'openai', spellNames = false, patienceMs = 0) {
    stream = {
      written: [],
      closed: false,
      write(chunk) {
        this.written.push(chunk);
      },
      finish: async () => undefined,
      close() {
        this.closed = true;
      },
    };
    const liveWords: SttProvider = {
      name: 'fake',
      open: async (opened) => {
        heard = opened.callbacks;
        return stream;
      },
    };
    connect({ wordsWaitMs, liveWords, transcript, spellNames, patienceMs });
    await greeted();
    model.requestResponse.mockClear();
    callSession.logCallEvent.mockClear();
  }

  /** The caller says `text`, heard live as they say it, and their turn ends. */
  async function says(itemId: string, text: string, values: SlotValues = MIKE) {
    model.callbacks.onSpeechStarted();
    heard.onInterimTranscript?.(text);
    model.callbacks.onSpeechStopped?.(900);
    await callerTurn(itemId, values);
  }

  it('asks for the reply as the turn ends, quoting them, with no wait for the transcript', async () => {
    await ready();
    await says('c1', QUESTION);

    expect(reasons()).toEqual(['caller-turn']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${QUESTION}"`);
    const [asked] = requested('caller-turn');
    expect(asked).toEqual(expect.objectContaining({ said: QUESTION, kind: 'question', live: true }));
    expect(asked).not.toHaveProperty('waitedMs');
  });

  it("writes beside a turn's timing what the gateway's own end-of-turn detector had said of it, and does nothing else with it (shadow)", async () => {
    await ready();
    // A second of speech, which the live transcriber settles where it was said; then quiet, and OpenAI ends the turn.
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 1_000);
    heard.onSettledSegment?.('Exit 42, by the Shell station.', { startMs: 0, endMs: 1_000, isFinal: true, confidence: 0.99 });
    callerAudio(QUIET, 900);
    model.callbacks.onSpeechStopped?.(1_500, { audioStartMs: 0, audioEndMs: 1_000 });
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'Exit 42, by the Shell station.');
    await settle();
    // Asked for once, as on any turn: the detector changed nothing a caller hears.
    expect(reasons()).toEqual(['caller-turn']);
    model.say('a1', 'Got it.');
    socket.play();
    await settle();

    // The turn's timing is written as the next one begins.
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 400);
    callerAudio(QUIET, 600);
    model.callbacks.onSpeechStopped?.(900);
    await callerTurn('c2', MIKE);
    await settle();
    const timings = events(CallEventType.TURN_TIMING);
    expect(timings[0]).toEqual(expect.objectContaining({ turn: 1, endpoint: expect.objectContaining({ band: expect.stringMatching(/^(?:likely|sure)$/), quietMs: expect.any(Number), beforeMs: expect.any(Number) }) }));
  });

  it('asks for no reply to a turn whose transcript came with it and has no words: the reply was not waiting for them (c2f3acef)', async () => {
    // OpenAI reported a turn and its transcript in one batch, a second late. Its words were dropped as written
    // for a blip; the reply, which had no words to wait for, was asked for all the same, and "Sorry about that,
    // let's slow down. What kind of car is it" was said to a caller who had said nothing.
    await ready();
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(300);
    nextStateIs(MIKE);
    model.callbacks.onCallerTurn('c1');
    model.callbacks.onCallerTranscript('c1', 'です。');
    await settle();
    vi.advanceTimersByTime(WORDS_WAIT_MS * 4);
    await settle();

    expect(reasons()).toEqual([]);
    expect(events(CallEventType.OVERLAP_DECIDED)).toEqual([expect.objectContaining({ noise: true, decision: 'no reply', turn: 1 })]);

    // A turn whose words came with it is answered at once, as before.
    nextStateIs(MIKE);
    model.callbacks.onCallerTurn('c2');
    model.callbacks.onCallerTranscript('c2', QUESTION);
    await settle();
    expect(reasons()).toEqual(['caller-turn']);
    expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: QUESTION })]);
  });

  it('quotes both transcripts of words said over the receptionist, when the two disagree (c2f3acef)', async () => {
    // "It's an SUV. I don't know the make and model.", said over the question. The one transcript quoted to the
    // model was "I can actually bearded on the make and model."; it asked for the make and model again.
    await ready();
    model.say('a1', "Sure, what's the make and model of your vehicle?", { chunks: 2 });
    socket.play(1);
    briefOverlap();
    heard.onSettledSegment?.("It's an SUV. I don't know the make and model.");
    model.callbacks.onCallerTurn('c1');
    socket.play();
    judge.judgeOverlap.mockResolvedValueOnce({ overlap: { text: '', answers: 0.9 } });
    stateIs(MIKE);
    model.callbacks.onCallerTranscript('c1', 'I can actually bearded on the make and model.');
    await settle();

    expect(model.lastNote()).toContain('The caller said "I can actually bearded on the make and model." (a second transcript has: "It\'s an SUV. I don\'t know the make and model."');
    expect(model.lastNote()).toContain('save any detail of the job that was in it');
  });

  describe('a click the session wrote a word for (116f03e7)', () => {
    // The caller asked "Ah, where am I? In a bad place?". Two sounds of 80 ms followed, a second apart; the turn
    // detector made a turn of each and the session's transcriber wrote "The" and "I" for them. The live transcriber
    // heard nothing in either. They were taken for a sentence broken off: the question was never answered, and
    // eight seconds later the caller was asked "Sorry, the I what?".
    const dropped = () => events(CallEventType.TRANSCRIPT_DROPPED);

    /** A real line of a second, quiet, and its turn: both transcribers are still to say what it was. */
    function asksAQuestion() {
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 1_000);
      callerAudio(QUIET, 600);
      model.callbacks.onSpeechStopped?.(1_500, { audioStartMs: 0, audioEndMs: 1_000 });
    }
    /** Then sounds of `ms` each with quiet between them, at 1.6 s of the call's audio, and the turn the detector makes of them. */
    function thenSounds(...ms: number[]) {
      model.callbacks.onSpeechStarted();
      let at = 1_600;
      for (const sound of ms) {
        callerAudio(LOUD, sound);
        callerAudio(QUIET, 400);
        at += sound + 400;
      }
      callerAudio(QUIET, 400);
      model.callbacks.onSpeechStopped?.(940, { audioStartMs: 1_500, audioEndMs: at - 300 });
    }
    /** The live transcriber settles the first line where it was said, and has nothing after it. */
    const liveHeardTheQuestion = () => heard.onSettledSegment?.(QUESTION, { startMs: 0, endMs: 1_000, isFinal: true, confidence: 0.99 });

    it('is not a line of the caller\'s: the question before it is the one answered', async () => {
      await ready();
      asksAQuestion();
      await callerTurn('c1', MIKE);
      thenSounds(80);
      await callerTurn('c2', MIKE);
      liveHeardTheQuestion();
      model.callbacks.onCallerTranscript('c1', QUESTION);
      await settle();
      expect(reasons()).toEqual([]);

      model.callbacks.onCallerTranscript('c2', 'The');
      await settle();
      expect(dropped()).toEqual([expect.objectContaining({ reason: 'noise', text: 'The' })]);
      expect(reasons()).toEqual(['caller-turn']);
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: QUESTION, kind: 'question' })]);
      expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${QUESTION}"`);
      // And they are not asked to finish a sentence they never began.
      expect(model.lastRequest()!.instructions ?? '').not.toContain('cut off mid-sentence');
    });

    it('nor are two of them a second apart, though together they measure as much as a word', async () => {
      await ready();
      asksAQuestion();
      await callerTurn('c1', MIKE);
      thenSounds(80, 80);
      await callerTurn('c2', MIKE);
      liveHeardTheQuestion();
      model.callbacks.onCallerTranscript('c1', QUESTION);
      model.callbacks.onCallerTranscript('c2', 'I');
      await settle();

      expect(dropped()).toEqual([expect.objectContaining({ reason: 'noise', text: 'I' })]);
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: QUESTION })]);
    });

    it('is kept when the sound was long enough to be a word', async () => {
      await ready();
      asksAQuestion();
      await callerTurn('c1', MIKE);
      thenSounds(200);
      await callerTurn('c2', MIKE);
      liveHeardTheQuestion();
      model.callbacks.onCallerTranscript('c1', QUESTION);
      model.callbacks.onCallerTranscript('c2', 'Tow.');
      await settle();

      expect(dropped()).toEqual([]);
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: `${QUESTION} Tow.` })]);
    });

    it('is kept when it reads as a yes or a no, however short it measured', async () => {
      await ready();
      asksAQuestion();
      await callerTurn('c1', MIKE);
      thenSounds(80);
      await callerTurn('c2', MIKE);
      liveHeardTheQuestion();
      model.callbacks.onCallerTranscript('c1', QUESTION);
      model.callbacks.onCallerTranscript('c2', 'No.');
      await settle();

      expect(dropped()).toEqual([]);
    });

    it('is kept when the live transcriber heard a word there too', async () => {
      await ready();
      asksAQuestion();
      await callerTurn('c1', MIKE);
      thenSounds(80);
      await callerTurn('c2', MIKE);
      liveHeardTheQuestion();
      heard.onSettledSegment?.('Tow.', { startMs: 1_600, endMs: 1_700, isFinal: true, confidence: 0.9 });
      model.callbacks.onCallerTranscript('c1', QUESTION);
      model.callbacks.onCallerTranscript('c2', 'Tow.');
      await settle();

      expect(dropped()).toEqual([]);
    });

    it('is kept when nobody else was listening: one transcriber alone is the only reading there is', async () => {
      await ready();
      asksAQuestion();
      await callerTurn('c1', MIKE);
      thenSounds(80);
      await callerTurn('c2', MIKE);
      // The live transcriber has placed nothing in the call's audio: what it did not hear cannot be told from what it was not sent.
      model.callbacks.onCallerTranscript('c1', QUESTION);
      model.callbacks.onCallerTranscript('c2', 'The');
      await settle();

      expect(dropped()).toEqual([]);
    });
  });

  describe('with a wait after answers to questions people think over (AI_REALTIME_PATIENCE_MS)', () => {
    const ASKING_CAR: SlotValues = { serviceType: 'tow', vehicleCondition: "won't start", location: '3114 Holloway Street' };
    const ASKING_WHERE: SlotValues = { serviceType: 'tow', vehicleCondition: 'flat tire' };

    it('answers the whole sentence once the transcript has it, when the live words broke off, and asks nothing about the half (bdb29285)', async () => {
      // The live words at the end of the turn were "Yeah. It's a"; the transcript,
      // half a second later, "Yeah, it's a corona." The reply waited on, and asked "Sorry, it's a what?".
      expect(stateOf(ASKING_CAR).nextAction).toBe('ASK_VEHICLE');
      await ready(WORDS_WAIT_MS, 'openai', false, 600);
      await says('c1', "Yeah. It's a", ASKING_CAR);
      expect(reasons()).toEqual([]);

      vi.advanceTimersByTime(500);
      model.callbacks.onCallerTranscript('c1', "Yeah, it's a corona.");
      await settle();
      expect(reasons()).toEqual(['caller-turn']);
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: "Yeah, it's a corona." })]);
      expect(model.lastRequest()!.instructions ?? '').not.toContain('what?"');
    });

    it('keeps waiting when the transcript comes while the caller is already going on, and answers it all as one (bdb29285)', async () => {
      // "Yeah. So", written "Inyaso." by the transcriber, and the caller going on at once: "it's not moving."
      await ready(WORDS_WAIT_MS, 'openai', false, 600);
      await says('c1', 'Yeah. So', ASKING_CAR);
      vi.advanceTimersByTime(100);
      model.callbacks.onSpeechStarted();
      model.callbacks.onCallerTranscript('c1', 'Inyaso.');
      await settle();
      expect(reasons()).toEqual([]);

      heard.onInterimTranscript?.("it's not moving.");
      model.callbacks.onSpeechStopped?.(900);
      await callerTurn('c2', ASKING_CAR);
      model.callbacks.onCallerTranscript('c2', "it's not moving.");
      vi.advanceTimersByTime(UNFINISHED_WAIT_MS * 2);
      await settle();
      expect(reasons()).toEqual(['caller-turn']);
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: "Inyaso. it's not moving.", turn: 2 })]);
    });

    it('quotes the transcript that came during the wait when it is over, not the live words it began with', async () => {
      expect(stateOf(ASKING_WHERE).nextAction).toBe('ASK_LOCATION');
      await ready(WORDS_WAIT_MS, 'openai', false, 600);
      await says('c1', "I'm in seventy", ASKING_WHERE);
      vi.advanceTimersByTime(300);
      model.callbacks.onCallerTranscript('c1', 'I am in 70th Street.');
      await settle();
      // Still within the moment given to go on.
      expect(reasons()).toEqual([]);

      vi.advanceTimersByTime(300);
      await settle();
      expect(reasons()).toEqual(['caller-turn']);
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: 'I am in 70th Street.' })]);
    });
  });

  it('asks a caller to spell their name when the two transcribers make different names of it', async () => {
    // On a real call (579edadd) one wrote "It's Tavern." and the other "It's terrible.".
    const BEFORE_NAME: SlotValues = { serviceType: 'tow', location: '3114 Holloway Street', vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehicleCondition: "won't start", vehicleMovable: false };
    await ready(WORDS_WAIT_MS, 'openai', true);
    nextStateIs(BEFORE_NAME);
    model.callbacks.onSpeechStarted();
    heard.onInterimTranscript?.("It's Kevin.");
    model.callbacks.onSpeechStopped?.(900);
    model.callbacks.onCallerTurn('c1');
    // The session's own transcript is in before the backend's state.
    model.callbacks.onCallerTranscript('c1', "It's Trevor.");
    await settle();

    expect(reasons()).toEqual(['caller-turn']);
    expect(model.lastRequest()!.instructions).toContain(SPELL_YOUR_NAME);
  });

  describe('when the live words are behind the caller', () => {
    // Real call ca8243f5: Deepgram's first guess at "Yeah, how's it going?" was "Thank you for
    // calling", sent 330 ms before the caller's last sound. The reply was asked with it at once,
    // answered something never said, and the caller said "What?".
    beforeEach(() => {
      // How far behind is read off the clock: faked with the timers.
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });

    async function saysPastTheLiveWords(itemId: string, behindMs: number) {
      model.callbacks.onSpeechStarted();
      heard.onInterimTranscript?.('Thank you for calling');
      vi.advanceTimersByTime(behindMs);
      callerAudio(LOUD, 100);
      model.callbacks.onSpeechStopped?.(900);
      await callerTurn(itemId, MIKE);
    }

    it('waits for the session\'s transcript and quotes it', async () => {
      await ready();
      await saysPastTheLiveWords('c1', 400);
      expect(reasons()).toEqual([]);
      model.callbacks.onCallerTranscript('c1', "Yeah, how's it going?");
      await settle();
      expect(reasons()).toEqual(['caller-turn']);
      expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "Yeah, how's it going?"`);
    });

    it('takes the live words after all when the transcript has none', async () => {
      await ready();
      await saysPastTheLiveWords('c1', 400);
      model.callbacks.onCallerTranscript('c1', null);
      await settle();
      expect(reasons()).toEqual(['caller-turn']);
      expect(model.lastNote()).toContain('THE CALLER JUST SAID: "Thank you for calling"');
    });

    it('quotes them at once when they are only a little behind', async () => {
      await ready();
      await saysPastTheLiveWords('c1', 100);
      expect(reasons()).toEqual(['caller-turn']);
      expect(model.lastNote()).toContain('THE CALLER JUST SAID: "Thank you for calling"');
    });
  });

  it('leaves the reply alone when the session\'s transcript reads the line the same way', async () => {
    await ready();
    await says('c1', QUESTION);
    model.callbacks.onCallerTranscript('c1', 'How long is it going to take?');
    await settle();

    expect(reasons()).toEqual(['caller-turn']);
  });

  it('has the judge read the live words when they open with a yes the transcript dropped', async () => {
    // The real call 61fb40a9: after the read-back the caller said "Yep. Yep. And how long do you
    // think it will take for them to come?". The session's transcriber wrote only the question,
    // the judge found no yes in it, and the caller was asked to confirm again.
    const LIVE = 'Yep. Yep. And how long do you think it will take for them to come?';
    const WRITTEN = 'How long do you think it will take for them to come?';
    await ready();
    await says('c1', LIVE);
    model.callbacks.onCallerTranscript('c1', WRITTEN);
    await settle();

    expect(callSession.judgeCallerLine).toHaveBeenCalledWith('biz-1', 'call-1', LIVE);
    // The call's transcript is still the session's.
    expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', expect.objectContaining({ kind: 'caller_speech', text: WRITTEN }), expect.objectContaining({ judge: false }));
  });

  describe('with AI_REALTIME_TRANSCRIPT=deepgram', () => {
    // The real call be577e89: the session's transcriber wrote "Schaut zu" for "South Street" and
    // "Die Kunst" for "Yeah"; the live one had both right.
    const kept = () =>
      callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'caller_speech').map(([, , op]) => (op as { text: string }).text);

    it("keeps the live transcriber's words for the line, and has the judge read them", async () => {
      await ready(WORDS_WAIT_MS, 'deepgram');
      model.callbacks.onSpeechStarted();
      heard.onInterimTranscript?.("said I'm, like, 91st");
      model.callbacks.onSpeechStopped?.(900);
      await callerTurn('c1', MIKE);
      // By the time the session's transcript comes, the live one has caught up with the end of the turn.
      heard.onInterimTranscript?.("said I'm, like, 91st South Street.");
      model.callbacks.onCallerTranscript('c1', 'Schaut zu.');
      await settle();

      expect(kept()).toEqual(["said I'm, like, 91st South Street."]);
      expect(callSession.judgeCallerLine).toHaveBeenLastCalledWith('biz-1', 'call-1', "said I'm, like, 91st South Street.");
    });

    describe.each([
      ['deepgram', 'the live transcriber\'s', "I'm at 5530 Big River Drive."],
      ['openai', 'the session\'s', "I'm at 5532 Big River Drive."],
    ] as const)('two readings of one turn, with AI_REALTIME_TRANSCRIPT=%s (the line kept is %s)', (mode, _whose, keptLine) => {
      const SESSION = "I'm at 5532 Big River Drive.";
      const LIVE = "I'm at 5530 Big River Drive.";
      const lines = () => callSession.applyIntakeOperation.mock.calls.map(([, , op]) => op).filter((op) => op.kind === 'caller_speech');

      /** The caller says a line; the live transcriber has `live` (settled or not) as the turn ends, and the session's transcript is `session`. */
      async function said(live: { text: string; settled: boolean } | null, session: string | null) {
        await ready(WORDS_WAIT_MS, mode);
        model.callbacks.onSpeechStarted();
        if (live) heard.onInterimTranscript?.(live.text.split(' ').slice(0, 2).join(' '));
        if (live?.settled) heard.onSettledSegment?.(live.text);
        else if (live) heard.onInterimTranscript?.(live.text);
        model.callbacks.onSpeechStopped?.(1_900);
        await callerTurn('c1', MIKE);
        model.callbacks.onCallerTranscript('c1', session as string);
        await settle();
      }

      it('keeps both readings as they came, and marks the turn disputed when both are settled and differ', async () => {
        await said({ text: LIVE, settled: true }, SESSION);
        expect(lines()).toHaveLength(1);
        const line = lines()[0]!;
        expect(line.text).toBe(keptLine);
        expect(line.disputed).toBe(true);
        expect(line.heard).toMatchObject({ live: LIVE, liveFinal: true, disputed: true, source: mode === 'deepgram' ? 'live' : 'openai' });
        // The reading that is not the line kept is beside it, whichever that is.
        if (mode === 'deepgram') expect(line.heard.openai).toBe(SESSION);
        else expect(line.heard).not.toHaveProperty('openai');
      });

      it('marks nothing when the two say the same', async () => {
        await said({ text: "I'm at 5532 Big River Drive", settled: true }, SESSION);
        expect(lines()[0]).not.toHaveProperty('disputed');
        expect(lines()[0]!.heard?.disputed ?? false).toBe(false);
      });

      it('marks nothing while the live reading is only a running text: it is not settled, and no dispute yet', async () => {
        await said({ text: LIVE, settled: false }, SESSION);
        expect(lines()[0]).not.toHaveProperty('disputed');
      });

      it('marks nothing when one of them has no words for the turn', async () => {
        await said(null, SESSION);
        expect(lines()[0]!.text).toBe(SESSION);
        expect(lines()[0]).not.toHaveProperty('disputed');
      });
    });

    it('has no dispute with a session transcript that never had words: the live line is kept, and is the only reading', async () => {
      await ready(WORDS_WAIT_MS, 'deepgram');
      model.callbacks.onSpeechStarted();
      heard.onInterimTranscript?.("I'm at");
      heard.onSettledSegment?.("I'm at 5530 Big River Drive.");
      model.callbacks.onSpeechStopped?.(1_900);
      await callerTurn('c1', MIKE);
      model.callbacks.onCallerTranscript('c1', null as unknown as string);
      await settle();
      expect(kept()).toEqual(["I'm at 5530 Big River Drive."]);
      const line = callSession.applyIntakeOperation.mock.calls.map(([, , op]) => op).find((op) => op.kind === 'caller_speech')!;
      expect(line).not.toHaveProperty('disputed');
    });

    it("keeps the session's words where the live transcriber heard nothing, or is down", async () => {
      await ready(WORDS_WAIT_MS, 'deepgram');
      model.callbacks.onSpeechStarted();
      model.callbacks.onSpeechStopped?.(400);
      await callerTurn('c1', MIKE);
      model.callbacks.onCallerTranscript('c1', 'Ah.');
      await settle();
      expect(kept()).toEqual(['Ah.']);

      heard.onError(new Error('socket hang up'));
      await says('c2', 'Yeah.');
      model.callbacks.onCallerTranscript('c2', 'Die Kunst');
      await settle();
      expect(kept()).toEqual(['Ah.', 'Die Kunst']);
    });

    it("keeps the session's words, as before, with AI_REALTIME_TRANSCRIPT=openai", async () => {
      await ready(WORDS_WAIT_MS, 'openai');
      await says('c1', 'Yeah.');
      model.callbacks.onCallerTranscript('c1', 'Die Kunst');
      await settle();
      expect(kept()).toEqual(['Die Kunst']);
    });
  });

  it('has the judge read the transcript as before when the live words add no yes or no to it', async () => {
    await ready();
    await says('c1', "It's Michael. Big Michael Michael.");
    model.callbacks.onCallerTranscript('c1', 'Is Michael Big Michael Michael');
    await settle();
    // The two transcribers read the line differently: the judge reads both, the transcript first,
    // and the transcript's reading is the one folded in unless only the other says what they need.
    expect(callSession.judgeCallerLine).toHaveBeenCalledWith('biz-1', 'call-1', 'Is Michael Big Michael Michael');
    expect(callSession.judgeCallerLine).toHaveBeenLastCalledWith('biz-1', 'call-1', "It's Michael. Big Michael Michael.");

    // Both have the yes: the transcript's own words are read.
    await says('c2', 'Yeah. That is right.');
    model.callbacks.onCallerTranscript('c2', 'Yeah, that is right.');
    await settle();
    expect(callSession.judgeCallerLine).toHaveBeenLastCalledWith('biz-1', 'call-1', 'Yeah, that is right.');
  });

  it('leaves a reply that may save alone when the transcript reads the line as a question: it never takes the tools away', async () => {
    // The real call a0b7d66e: the live words were "It's Michael. Big Michael Michael." and the
    // session's transcript "Is Michael Big Michael Michael". The reply was replaced by one that
    // answers a question and saves nothing, and the caller was asked their name three more times.
    await ready();
    await says('c1', "It's Michael. Big Michael Michael.");
    expect(model.lastRequest()).not.toHaveProperty('toolChoice');
    model.callbacks.onCallerTranscript('c1', 'Is Michael Big Michael Michael');
    await settle();

    expect(reasons()).toEqual(['caller-turn']);
    expect(model.lastNote()).toContain('THE CALLER JUST SAID: "It\'s Michael. Big Michael Michael."');
  });

  describe('where the two transcribers disagree (real call 4dbce454)', () => {
    it('tells the reply of both readings, and leaves it its tools, though one reads as a question', async () => {
      // "A tow.": the live transcriber wrote "At Coke.", the session's "Artó?". Taken for a question, it was
      // answered without tools ("I can't check that from here"), and what they needed was asked for 50 seconds.
      await ready(WORDS_WAIT_MS, 'openai', false, 600);
      await says('c1', 'At Coke.', {});
      expect(reasons()).toEqual([]);
      vi.advanceTimersByTime(300);
      model.callbacks.onCallerTranscript('c1', 'Artó?');
      await settle();
      vi.advanceTimersByTime(600);
      await settle();

      expect(reasons()).toEqual(['caller-turn']);
      expect(model.lastRequest()).not.toHaveProperty('toolChoice');
      expect(model.lastNote()).toContain('THE CALLER JUST SAID: "Artó?" (a second transcript has: "At Coke.")');
      expect(model.lastNote()).toContain('save what you heard them say');
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: 'Artó?', other: 'At Coke.' })]);
      expect(NEEDS_REPLY).not.toContain(requested('caller-turn')[0]!.kind);
    });

    it('tells it with the reply itself to go by what it heard, where neither reading holds a detail', async () => {
      await ready(WORDS_WAIT_MS, 'openai', false, 600);
      await says('c1', 'My son is right.', {});
      vi.advanceTimersByTime(300);
      model.callbacks.onCallerTranscript('c1', 'The sun is bright.');
      await settle();
      vi.advanceTimersByTime(600);
      await settle();

      expect(reasons()).toEqual(['caller-turn']);
      expect(model.lastRequest()).not.toHaveProperty('toolChoice');
      expect(model.lastRequest()!.instructions).toContain('Two rough transcripts of what the caller just said: "The sun is bright." and "My son is right."');
      expect(model.lastRequest()!.instructions).toContain('go by what you heard them say');
      expect(requested('caller-turn')).toEqual([expect.objectContaining({ said: 'The sun is bright.', kind: 'unknown', other: 'My son is right.' })]);
    });

    it('has the judge read both, and folds in the one that says what the caller needs', async () => {
      // The judge was given "I don't know, it's frustrating." and found nothing; nobody read the other.
      const WRITTEN = "I don't know, it's frustrating.";
      const LIVE = "I don't know. It's not starting.";
      callSession.judgeCallerLine.mockImplementation(async (_b: string, _c: string, text: string) => ({
        kind: 'judgment',
        text,
        judgments: { service: { text, service: 'unclear', confidence: 0.6, alternatives: text === LIVE ? ['tow', 'jump_start'] : [] } },
        asked: [],
      }));
      await ready();
      await says('c1', LIVE, {});
      model.callbacks.onCallerTranscript('c1', WRITTEN);
      await settle();

      expect(callSession.judgeCallerLine).toHaveBeenCalledWith('biz-1', 'call-1', WRITTEN);
      expect(callSession.judgeCallerLine).toHaveBeenCalledWith('biz-1', 'call-1', LIVE);
      const folded = callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'judgment').map(([, , op]) => (op as { text: string }).text);
      expect(folded).toEqual([LIVE]);
      // The call's transcript is still the session's.
      expect(callSession.applyIntakeOperation).toHaveBeenCalledWith('biz-1', 'call-1', expect.objectContaining({ kind: 'caller_speech', text: WRITTEN }), expect.objectContaining({ judge: false }));
    });

    it('folds in the transcript\'s own reading when the other says no more', async () => {
      callSession.judgeCallerLine.mockImplementation(async (_b: string, _c: string, text: string) => ({ kind: 'judgment', text, judgments: {}, asked: [{ about: 'speech', text, ms: 1, found: [] }] }));
      await ready();
      await says('c1', 'My son is right.', {});
      model.callbacks.onCallerTranscript('c1', 'The sun is bright.');
      await settle();

      const folded = callSession.applyIntakeOperation.mock.calls.filter(([, , op]) => op.kind === 'judgment').map(([, , op]) => (op as { text: string }).text);
      expect(folded).toEqual(['The sun is bright.']);
    });
  });

  describe('a turn neither transcriber made a word of, that was speech', () => {
    // Real call ada4611e: a second and a half of the caller speaking, written by one transcriber in another
    // script and by the other not at all. It was taken for a noise, and they heard nothing for eight seconds.
    const saved = () => callSession.applyIntakeOperation.mock.calls.map(([, , op]) => op).filter((op) => op.kind === 'update' || op.kind === 'complete');

    /** The caller speaks for `voicedMs`, and their turn ends. */
    async function spoke(voicedMs: number) {
      await ready();
      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, voicedMs);
      callerAudio(QUIET, 600);
      model.callbacks.onSpeechStopped?.(voicedMs + 900);
      await callerTurn('c1', MIKE);
    }

    it.each([
      ['in another script', 'です。'],
      ['as nothing', ''],
      ['as failed', null],
    ])('asks them to say it again, once, from the recording, when the transcript came %s', async (_how, transcript) => {
      fillers.line = recordedLines();
      await spoke(1_000);
      const sent = socket.count('media');
      model.callbacks.onCallerTranscript('c1', transcript as string);
      await settle();

      // The fixed line, word for word, and no reply asked of the model.
      expect(fillers.line).toHaveBeenCalledWith(NOT_CAUGHT_LINE);
      expect(NOT_CAUGHT_LINE).toBe("I didn't catch that. Could you say it again?");
      expect(socket.count('media')).toBe(sent + 10);
      expect(reasons()).toEqual([]);
      expect(fillers.next).not.toHaveBeenCalled();
      expect(events(CallEventType.OVERLAP_DECIDED)).toEqual([expect.objectContaining({ unintelligible: true, decision: 'ask again', voicedMs: 1_000, turn: 1 })]);
      // Nothing is taken from it: no detail saved, nothing confirmed.
      expect(saved()).toEqual([]);

      // Once: nothing more is said for it while they find their words.
      socket.play();
      vi.advanceTimersByTime(WORDS_WAIT_MS * 4);
      await settle();
      expect(socket.count('media')).toBe(sent + 10);
      expect(reasons()).toEqual([]);
    });

    it('says it through the model, told the exact words, where no recording is ready', async () => {
      await spoke(1_000);
      model.callbacks.onCallerTranscript('c1', 'です。');
      await settle();

      expect(reasons()).toEqual(['not-caught']);
      expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'not-caught', toolChoice: 'none' }));
      expect(model.lastRequest()?.instructions).toContain(exactLineInstructions(NOT_CAUGHT_LINE));
    });

    it('lets them say it again: their next turn is answered in the ordinary way', async () => {
      fillers.line = recordedLines();
      await spoke(1_000);
      model.callbacks.onCallerTranscript('c1', 'です。');
      await settle();
      socket.play();

      model.callbacks.onSpeechStarted();
      callerAudio(LOUD, 800);
      callerAudio(QUIET, 600);
      model.callbacks.onSpeechStopped?.(1_700);
      await callerTurn('c2', MIKE);
      model.callbacks.onCallerTranscript('c2', 'I am at exit 42, by the Shell station.');
      await settle();
      expect(reasons()).toEqual(['caller-turn']);
      expect(events(CallEventType.OVERLAP_DECIDED).filter((decided) => decided.unintelligible)).toHaveLength(1);
    });

    it.each([
      ['a click', 60],
      ['a cough', 300],
    ])('still takes %s for a noise: no reply, and nobody is asked to repeat anything', async (_what, voicedMs) => {
      fillers.line = recordedLines();
      await spoke(voicedMs);
      model.callbacks.onCallerTranscript('c1', 'です。');
      await settle();
      vi.advanceTimersByTime(WORDS_WAIT_MS * 4);
      await settle();

      expect(fillers.line).not.toHaveBeenCalled();
      expect(reasons()).toEqual([]);
      expect(events(CallEventType.OVERLAP_DECIDED)).toEqual([expect.objectContaining({ noise: true, decision: 'no reply', turn: 1 })]);
    });

    it('waits for words that are only late: speech whose transcript comes within the wait is answered as speech', async () => {
      fillers.line = recordedLines();
      await spoke(1_000);
      vi.advanceTimersByTime(WORDS_WAIT_MS - 100);
      await settle();
      expect(fillers.line).not.toHaveBeenCalled();
      model.callbacks.onCallerTranscript('c1', 'I am at exit 42, by the Shell station.');
      await settle();
      expect(reasons()).toEqual(['caller-turn']);
      expect(fillers.line).not.toHaveBeenCalled();
    });
  });

  it('asks for no reply to a turn neither transcriber made a word of: a noise, not speech', async () => {
    // The same call: a sound the session's transcriber wrote as "です。" and the live one not at all.
    // The reply to it began as the caller started to speak.
    await ready();
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(300);
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'です。');
    await settle();
    vi.advanceTimersByTime(WORDS_WAIT_MS * 4);
    await settle();

    expect(reasons()).toEqual([]);
    expect(fillers.next).not.toHaveBeenCalled();
    expect(events(CallEventType.OVERLAP_DECIDED)).toEqual([expect.objectContaining({ noise: true, decision: 'no reply', turn: 1 })]);

    // What they then say is answered as usual.
    await says('c2', DETAIL);
    expect(reasons()).toEqual(['caller-turn']);
  });

  it('still replies to a turn with no words while the live transcriber is not there to have heard it', async () => {
    await ready();
    heard.onError(new Error('socket hang up'));
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(300);
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', null);
    await settle();

    expect(reasons()).toEqual(['caller-turn']);
  });

  it('asks again, with tools, when the live words took a detail for a question: the detail must still be saved', async () => {
    await ready();
    await says('c1', QUESTION);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    model.callbacks.onCallerTranscript('c1', DETAIL);
    await settle();

    expect(reasons()).toEqual(['caller-turn', 'caller-words']);
    expect(model.lastRequest()).not.toHaveProperty('toolChoice');
    expect(model.lastRequest()).not.toHaveProperty('instructions');
    expect(model.lastNote()).toContain(`THE CALLER JUST SAID: "${DETAIL}"`);
  });

  it('lets a held reply go as soon as the words come, when they come after the turn ended', async () => {
    await ready();
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(900);
    await callerTurn('c1', MIKE);
    expect(reasons()).toEqual([]);

    vi.advanceTimersByTime(100);
    heard.onInterimTranscript?.(DETAIL);
    await settle();

    expect(reasons()).toEqual(['caller-turn']);
    expect(requested('caller-turn')[0]).toEqual(expect.objectContaining({ said: DETAIL, kind: 'detail', live: true, waitedMs: expect.any(Number) }));
  });

  it('does not take words said while the caller is talking again: they are the next turn\'s', async () => {
    await ready();
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(900);
    await callerTurn('c1', MIKE);
    model.callbacks.onSpeechStarted();
    heard.onInterimTranscript?.('And another thing');
    await settle();
    expect(reasons()).toEqual([]);

    heard.onInterimTranscript?.(`And another thing. ${DETAIL}`);
    model.callbacks.onSpeechStopped?.(2_000);
    await callerTurn('c2', MIKE);
    expect(reasons()).toEqual(['caller-turn']);
    expect(requested('caller-turn')[0]).toEqual(expect.objectContaining({ said: `And another thing. ${DETAIL}`, turn: 2 }));
  });

  it('starts each turn from nothing: one turn\'s words are not quoted on the next', async () => {
    await ready();
    await says('c1', QUESTION);
    model.say('a1', 'About that, the team will call you. Where exactly on I-95 are you?');
    socket.play();
    await settle();
    await says('c2', 'Exit 42.');

    expect(requested('caller-turn').map((asked) => asked.said)).toEqual([QUESTION, 'Exit 42.']);
  });

  it('does not take the receptionist\'s own words, heard back down the line, for the caller\'s', async () => {
    await ready(0);
    await says('c1', GREETING);

    expect(requested('caller-turn')[0]).not.toHaveProperty('said');
  });

  it('gives the transcriber the caller\'s audio, and closes it with the call', async () => {
    await ready();
    callerAudio(LOUD, 100);
    expect(stream.written).toHaveLength(5);

    socket.close();
    await settle();
    expect(stream.closed).toBe(true);
  });

  it('waits for the transcript as before when the transcriber has made nothing out', async () => {
    await ready();
    model.callbacks.onSpeechStarted();
    model.callbacks.onSpeechStopped?.(900);
    await callerTurn('c1', MIKE);
    expect(reasons()).toEqual([]);

    model.callbacks.onCallerTranscript('c1', DETAIL);
    await settle();
    expect(reasons()).toEqual(['caller-turn']);
    expect(requested('caller-turn')[0]).not.toHaveProperty('live');
  });
});

describe('a greeting recorded in the call voice', () => {
  const CLIP: Filler = { text: GREETING, audio: Buffer.alloc(3_200, 0xff) };
  let greetings: { get: ReturnType<typeof vi.fn>; record: ReturnType<typeof vi.fn> };

  /** A gateway with a greeting bank holding `clip` for the greeting; `adjust` can change the fake conversation it opens. */
  function withGreetings(clip: Filler | null, adjust: (fake: FakeConversation) => FakeConversation = (fake) => fake) {
    greetings = { get: vi.fn(() => clip), record: vi.fn(async () => clip) };
    const gateway = new RealtimeVoiceGateway(
      callSession as never,
      businessConfig as never,
      ({ instructions, callbacks, transcriptionPrompt }) => (model = adjust(new FakeConversation(instructions, callbacks, transcriptionPrompt))),
      fillers,
      judge,
      undefined,
      greetings,
      0,
    );
    socket = new FakeTwilioSocket();
    gateway.handleConnection(socket as never);
  }

  it('gives each call its own rotation through the filler lines', () => {
    expect(fillers.forCall).toHaveBeenCalledTimes(1);
  });

  it('plays the recording the instant the stream starts, and puts it in the conversation as already said', async () => {
    withGreetings(CLIP);
    await startCall();

    expect(greetings.get).toHaveBeenCalledWith(GREETING);
    expect(socket.sent.filter((m) => m.event === 'media')).toHaveLength(CLIP.audio.length / 160);
    expect(model.requestResponse).not.toHaveBeenCalled();
    expect(model.addAssistantMessage).toHaveBeenCalledWith(GREETING);
    expect(greetings.record).not.toHaveBeenCalled();

    socket.play();
    await settle();
    // The voice webhook recorded the greeting, so it is not written again; its playing is still on record.
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalled();
    expect(callSession.logCallEvent).toHaveBeenCalledWith(
      'biz-1',
      'call-1',
      CallEventType.AI_RESPONSE,
      expect.objectContaining({ greeting: true, text: GREETING, inReplyTo: 'greeting' }),
    );
  });

  it('tells the model in a note when the conversation cannot carry a line as its own', async () => {
    withGreetings(CLIP, (fake) => {
      (fake as { addAssistantMessage?: unknown }).addAssistantMessage = undefined;
      return fake;
    });
    await startCall();

    expect(model.addNote).toHaveBeenCalledWith(alreadySaidNote(GREETING));
    expect(model.requestResponse).not.toHaveBeenCalled();
  });

  it('has the model speak a greeting with no recording, and has it recorded for the next call', async () => {
    withGreetings(null);
    await startCall();

    expect(model.lastRequest()?.instructions).toContain(greetingInstructions(GREETING));
    expect(greetings.record).not.toHaveBeenCalled();
    model.say('greet', GREETING);
    socket.play();
    await settle();

    expect(greetings.record).toHaveBeenCalledWith(GREETING);
    expect(callSession.appendAiTranscriptLine).not.toHaveBeenCalled();
  });
});

describe('the journal of a call', () => {
  // The call's event trail says what the gateway decided, not what it was
  // given. With a sink, everything a call received and did is kept in order,
  // with no audio in it, so the call can be run again from it.
  const TOKEN = 'stream-token-9f3a';
  const CLOCK = 1_800_000_000_000;
  const SAVED: SlotValues = { ...MIKE, location: 'I-95, exit 42' };
  const SAID = 'My semi broke down on I-95 at exit 42.';
  const REPLY = 'Okay, exit 42, thank you.';

  let sink: MemoryJournalSink;
  let gate: { admit: ReturnType<typeof vi.fn> };
  let greetings: { get: ReturnType<typeof vi.fn>; record: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    sink = new MemoryJournalSink();
    gate = {
      admit: vi.fn(async (start: { businessId?: string; callId?: string }) => ({
        ok: true,
        call: { businessId: start.businessId, callId: start.callId, callerNumber: '+18174098408', greeting: GREETING },
      })),
    };
    greetings = { get: vi.fn(() => null), record: vi.fn(async () => null) };
    // The backend's view of the call: MIKE's details, and the exit once the model has saved it.
    const previous = callSession.applyIntakeOperation.getMockImplementation()!;
    callSession.applyIntakeOperation.mockImplementation(async (b: string, c: string, op: { kind: string }, meta?: unknown) =>
      op.kind === 'state' ? backend(MIKE) : op.kind === 'update' ? backend(SAVED) : previous(b, c, op, meta),
    );
  });

  /** A gateway with everything the running API gives it, and a stream on it. `sink: null` keeps no journal. */
  function journalling(options: { sink?: JournalSink | null; liveWords?: SttProvider; Gateway?: typeof RealtimeVoiceGateway } = {}) {
    const gateway = new (options.Gateway ?? RealtimeVoiceGateway)(
      callSession as never,
      businessConfig as never,
      ({ instructions, callbacks }) => (model = new FakeConversation(instructions, callbacks)),
      fillers,
      judge,
      gate,
      greetings,
      0,
      options.liveWords,
      false,
      options.sink === undefined ? sink : options.sink,
    );
    socket = new FakeTwilioSocket();
    gateway.handleConnection(socket as never);
    return gateway;
  }

  /** The stream starts, with its token, and the greeting is spoken and heard. */
  async function begin() {
    socket.fromTwilio({
      event: 'start',
      streamSid: 'MZ1',
      start: {
        callSid: 'CA1',
        customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING, callerNumber: '+18174098408', token: TOKEN },
      },
    });
    await settle();
    model.say('greet', GREETING);
    socket.play();
    await settle();
  }

  /** The caller says where they are; the reply is slow, so a filler covers the wait; the model saves the exit with a tool. */
  async function turnWithSave() {
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 100);
    callerAudio(QUIET, 40);
    model.callbacks.onSpeechStopped?.(700);
    model.callbacks.onCallerTurn('c1');
    await settle();
    model.callbacks.onCallerTranscript('c1', SAID);
    await settle();
    vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS + 50);
    socket.play();
    await settle();
    model.callTools([{ callId: 'fc1', name: 'update_call_information', arguments: { location: 'I-95, exit 42' } }]);
    await settle();
  }

  /** A short call: the greeting, one caller turn whose answer is saved with a tool, the reply, and the caller hanging up. */
  async function shortCall() {
    await begin();
    await turnWithSave();
    model.say('a1', REPLY);
    socket.play();
    await settle();
    socket.fromTwilio({ event: 'stop' });
    await settle();
  }

  /** A call with more in it: a reply the caller cuts short, a question, a silence that is checked, and the line closing. */
  async function busyCall() {
    await begin();
    await turnWithSave();
    model.say('a1', 'Okay, exit 42. The towing team will need to know a little more about the truck.', { chunks: 4, finish: false });
    // The recorded ack for the save, then the first 0.2 s of the reply.
    socket.play(4);
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    callerAudio(QUIET, 100);
    model.callbacks.onSpeechStopped?.(900);
    model.callbacks.onCallerTurn('c2');
    await settle();
    model.callbacks.onCallerTranscript('c2', 'How long will it take?');
    await settle();
    model.say('a2', 'The towing team will call you about that.');
    socket.play();
    await settle();
    vi.advanceTimersByTime(7_100);
    await settle();
    model.say('s1', SILENCE_CHECK_LINE);
    socket.play();
    await settle();
    socket.close();
    await settle();
  }

  const label = (entry: JournalEntry) => `${entry.dir} ${entry.source} ${entry.name}`;
  const entriesOf = (journal: CallJournal, wanted: string) => journal.entries.filter((entry) => label(entry) === wanted);
  const dataOf = (journal: CallJournal, wanted: string) => entriesOf(journal, wanted).map((entry) => entry.data);

  /** Whether `value` holds audio anywhere inside it. */
  function holdsAudio(value: unknown): boolean {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return true;
    if (Array.isArray(value)) return value.some(holdsAudio);
    if (value && typeof value === 'object') return Object.values(value).some(holdsAudio);
    return false;
  }

  it('hands over, once, everything the call received and did, in order and by the names of the contract', async () => {
    journalling();
    await shortCall();

    expect(sink.journals).toHaveLength(1);
    const journal = sink.last!;
    expect(journal.header).toEqual({
      journal: 1,
      callId: 'call-1',
      businessId: 'biz-1',
      startedAt: expect.any(Number),
      settings: { wordsWaitMs: 0, speakFirst: false, liveWords: false, fillers: true, gate: true, greetings: true, judge: true },
    });
    expect(journal.entries.map((entry) => entry.seq)).toEqual(journal.entries.map((_, i) => i));
    for (let i = 1; i < journal.entries.length; i += 1) expect(journal.entries[i]!.t).toBeGreaterThanOrEqual(journal.entries[i - 1]!.t);

    // In the order it happened.
    const labels = journal.entries.map(label);
    let at = -1;
    for (const wanted of [
      'in twilio start',
      'out call gate.admit',
      'in result gate.admit',
      'out call greetings.get',
      'in result greetings.get',
      'out call businessConfig.load',
      'in result businessConfig.load',
      'out model requestResponse',
      'in model onResponseStarted',
      'in model onSpokenText',
      'in model onAudio',
      'out twilio media',
      'out twilio mark',
      'in model onResponseDone',
      'out call greetings.record',
      'in twilio mark',
      'in model onSpeechStarted',
      'in twilio media',
      'in model onSpeechStopped',
      'in model onCallerTurn',
      'out call callSession.applyIntakeOperation',
      'in result callSession.applyIntakeOperation',
      'out model addNote',
      'out model requestResponse',
      'in model onCallerTranscript',
      'in timer filler',
      'out call fillers.next',
      'in result fillers.next',
      'out twilio media',
      'in model onResponseStarted',
      'in model onResponseDone',
      'out call callSession.applyIntakeOperation',
      'in result callSession.applyIntakeOperation',
      'out model submitToolResults',
      'in model onResponseStarted',
      'in model onAudio',
      'out twilio media',
      'in model onResponseDone',
      'in twilio stop',
      'out model close',
      'out call callSession.handleEvent',
      'in result callSession.handleEvent',
    ]) {
      const found = labels.indexOf(wanted, at + 1);
      expect(found, `"${wanted}" after entry ${at}`).toBeGreaterThan(at);
      at = found;
    }

    // What came from Twilio. The stream's token is nowhere in it.
    expect(journal.entries[0]).toMatchObject({ seq: 0, dir: 'in', source: 'twilio', name: 'start' });
    expect(journal.entries[0]!.data).toEqual({
      streamSid: 'MZ1',
      callSid: 'CA1',
      customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING, callerNumber: '+18174098408' },
    });
    expect(dataOf(journal, 'out call gate.admit')).toEqual([{ args: { callSid: 'CA1' } }]);
    expect(gate.admit).toHaveBeenCalledWith(expect.objectContaining({ token: TOKEN }));
    const frames = dataOf(journal, 'in twilio media') as Array<{ bytes: number; rms: number }>;
    expect(frames).toHaveLength(7);
    for (const frame of frames) expect(frame).toEqual({ bytes: 160, rms: expect.any(Number) });
    expect(frames.map((frame) => frame.rms > 10_000)).toEqual([true, true, true, true, true, false, false]);
    expect(dataOf(journal, 'in twilio mark')[0]).toEqual({ name: 'p1' });
    expect(dataOf(journal, 'in twilio stop')).toEqual([{}]);

    // What the model reported, each under the name of its callback.
    expect(dataOf(journal, 'in model onResponseStarted')[0]).toEqual({ responseId: 'resp-1', requested: true, reason: 'greeting', tag: '1' });
    expect(dataOf(journal, 'in model onSpokenText')[0]).toEqual({ itemId: 'greet', text: GREETING });
    expect(dataOf(journal, 'in model onAudio')[0]).toEqual({ itemId: 'greet', bytes: 1600 });
    expect(dataOf(journal, 'in model onResponseDone')[0]).toEqual({ response: { id: 'resp-1', status: 'completed', toolCalls: [] } });
    expect(dataOf(journal, 'in model onResponseDone')[1]).toEqual({
      response: { id: 'resp-2', status: 'completed', toolCalls: [{ callId: 'fc1', name: 'update_call_information', arguments: JSON.stringify({ location: 'I-95, exit 42' }) }] },
    });
    expect(dataOf(journal, 'in model onSpeechStarted')).toEqual([{}]);
    expect(dataOf(journal, 'in model onSpeechStopped')).toEqual([{ durationMs: 700 }]);
    expect(dataOf(journal, 'in model onCallerTurn')).toEqual([{ itemId: 'c1' }]);
    expect(dataOf(journal, 'in model onCallerTranscript')).toEqual([{ itemId: 'c1', text: SAID }]);

    // What went to Twilio: the size of each piece of a reply, and the marks that follow it.
    const sent = dataOf(journal, 'out twilio media') as Array<{ item: string; bytes: number }>;
    expect(sent).toHaveLength(socket.count('media'));
    expect(sent.filter((piece) => piece.item === 'greet')).toEqual(Array.from({ length: 10 }, () => ({ item: 'greet', bytes: 160 })));
    // The filler that covered the wait, and the recorded ack for the save the model made in silence.
    expect(new Set(sent.map((piece) => piece.item))).toEqual(new Set(['greet', 'filler-1', 'filler-2', 'a1']));
    expect(dataOf(journal, 'out twilio mark')).toEqual(socket.sent.filter((m) => m.event === 'mark').map((m) => ({ name: m.mark!.name })));

    // What was asked of the model.
    const requests = dataOf(journal, 'out model requestResponse') as Array<{ request: Record<string, unknown> }>;
    expect(requests.map(({ request }) => request.reason)).toEqual(['greeting', 'caller-turn']);
    expect(requests[0]!.request).toEqual({ reason: 'greeting', toolChoice: 'none', tag: '1', instructions: model.requestResponse.mock.calls[0]![0]!.instructions });
    expect(requests[1]!.request).toEqual({ reason: 'caller-turn', tag: '2' });
    expect(dataOf(journal, 'out model addNote')).toEqual([{ text: buildActionNote(stateOf(MIKE), { beforeSave: true }), pinned: true }]);
    const [results] = dataOf(journal, 'out model submitToolResults') as Array<{ results: unknown[]; note?: string; request?: Record<string, unknown> | null }>;
    expect(results).toEqual({
      results: [{ callId: 'fc1', output: expect.any(Object) }],
      note: expect.stringContaining('THE CALLER JUST SAID'),
      request: expect.objectContaining({ reason: 'tool-results', tag: '3' }),
    });
    expect(dataOf(journal, 'out model close')).toEqual([{}]);

    // Every call to a collaborator, and what came back, linked by `of`. The ids are in the header, not in the arguments.
    const calls = journal.entries.filter((entry) => entry.dir === 'out' && entry.source === 'call');
    const answers = journal.entries.filter((entry) => entry.source === 'result');
    expect(calls.length).toBeGreaterThan(10);
    expect(answers).toHaveLength(calls.length);
    for (const call of calls) {
      const answer = answers.filter((entry) => (entry.data as { of: number }).of === call.seq);
      expect(answer, `one result for ${call.name} (${call.seq})`).toHaveLength(1);
      expect(answer[0]).toMatchObject({ dir: 'in', name: call.name });
      expect(answer[0]!.seq).toBeGreaterThan(call.seq);
      // An answer of nothing (a write that returns nothing) is kept as no value at all.
      expect(['of', 'of,value']).toContain(Object.keys(answer[0]!.data as object).sort().join());
      const { args } = call.data as { args: Record<string, unknown> };
      expect(Object.keys(call.data as object)).toEqual(['args']);
      expect(args).not.toHaveProperty('businessId');
      expect(args).not.toHaveProperty('callId');
      expect(JSON.stringify(args)).not.toContain('biz-1');
    }
    expect(new Set(calls.map((call) => call.name))).toEqual(
      new Set([
        'gate.admit',
        'greetings.get',
        'greetings.record',
        'businessConfig.load',
        'fillers.next',
        'callSession.applyIntakeOperation',
        'callSession.logCallEvent',
        'callSession.appendAiTranscriptLine',
        'callSession.judgeCallerLine',
        'callSession.judgeReply',
        'callSession.handleEvent',
      ]),
    );
    expect(dataOf(journal, 'out call callSession.judgeReply')).toEqual([{ args: { reply: REPLY, callerTurn: 1 } }]);
    const operations = dataOf(journal, 'out call callSession.applyIntakeOperation') as Array<{ args: { op: { kind: string }; meta?: unknown } }>;
    expect(operations.map(({ args }) => args.op.kind)).toEqual(['state', 'caller_speech', 'update']);
    expect(operations[0]).toEqual({ args: { op: { kind: 'state' }, meta: { callerTurn: 1 } } });
    expect(operations[1]).toEqual({ args: { op: { kind: 'caller_speech', text: SAID }, meta: { callerTurn: 1, judge: false } } });
    expect(dataOf(journal, 'out call callSession.logCallEvent')[0]).toEqual({ args: { type: expect.any(String), payload: expect.any(Object) } });
    expect(dataOf(journal, 'out call businessConfig.load')).toEqual([{ args: {} }]);
    expect(dataOf(journal, 'out call greetings.get')).toEqual([{ args: { text: GREETING } }]);
    expect(dataOf(journal, 'out call greetings.record')).toEqual([{ args: { text: GREETING } }]);
    expect(dataOf(journal, 'out call callSession.judgeCallerLine')).toEqual([{ args: { text: SAID } }]);
    expect(dataOf(journal, 'out call callSession.handleEvent')).toEqual([
      { args: { input: { kind: 'HANGUP' }, options: { phrase: false, trace: { endedBy: 'caller hung up' } } } },
    ]);
    // A collaborator that answers at once has its answer straight after the call. A recording is kept as its size.
    const asked = entriesOf(journal, 'out call fillers.next')[0]!;
    expect(asked.data).toEqual({ args: { kind: 'detail' } });
    expect(journal.entries[asked.seq + 1]).toMatchObject({ dir: 'in', source: 'result', name: 'fillers.next' });
    expect(journal.entries[asked.seq + 1]!.data).toEqual({ of: asked.seq, value: { text: 'One moment.', audio: { bytes: 1600 } } });

    // The timers that fired, by name.
    const fired = journal.entries.filter((entry) => entry.source === 'timer');
    expect(fired.map((entry) => [entry.dir, entry.name, entry.data])).toEqual([['in', 'filler', {}]]);

    // No audio anywhere: not a buffer, and not the text Twilio carries it as.
    expect(journal.entries.some((entry) => holdsAudio(entry.data))).toBe(false);
    const text = serializeJournal(journal);
    for (const audio of [LOUD, QUIET, Buffer.alloc(1600, 0xff)]) expect(text).not.toContain(audio.toString('base64').slice(0, 64));
    expect(text).not.toContain(TOKEN);
    expect(JSON.parse(JSON.stringify(journal.entries))).toEqual(journal.entries);

    // What happens after the handover is still written in the same journal, and it is not handed over again.
    const before = journal.entries.length;
    socket.close();
    await settle();
    expect(sink.journals).toEqual([journal]);
    expect(journal.entries.slice(before).map(label)).toEqual(['in twilio close']);
  });

  it('handles a call the same with a journal as without one', async () => {
    // The journal only watches. What Twilio is sent, what the model is asked
    // and what the backend is asked, in the order they happen, must not
    // depend on it: a call recorded and run again would otherwise differ
    // from the call that was taken.
    const mocks = (): Array<[string, ReturnType<typeof vi.fn>]> => [
      ['callSession.applyIntakeOperation', callSession.applyIntakeOperation],
      ['callSession.logCallEvent', callSession.logCallEvent],
      ['callSession.appendAiTranscriptLine', callSession.appendAiTranscriptLine],
      ['callSession.handleEvent', callSession.handleEvent],
      ['callSession.judgeReply', callSession.judgeReply],
      ['callSession.judgeCallerLine', callSession.judgeCallerLine],
      ['businessConfig.load', businessConfig.load],
      ['judge.judgeOverlap', judge.judgeOverlap],
      ['gate.admit', gate.admit],
      ['greetings.get', greetings.get],
      ['greetings.record', greetings.record],
      ['fillers.next', fillers.next],
      ['model.requestResponse', model.requestResponse],
      ['model.submitToolResults', model.submitToolResults],
      ['model.addNote', model.addNote],
      ['model.addAssistantMessage', model.addAssistantMessage],
      ['model.cancelResponse', model.cancelResponse],
      ['model.truncate', model.truncate],
      ['model.close', model.close],
      ['model.appendAudio', model.appendAudio],
    ];
    async function run(call: () => Promise<void>, journalSink: JournalSink | null) {
      vi.clearAllMocks();
      // The same clock for both, so the times in the trail are the same too.
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: CLOCK });
      journalling({ sink: journalSink });
      await call();
      const calls = mocks().flatMap(([name, mock]) => mock.mock.calls.map((args, i) => ({ order: mock.mock.invocationCallOrder[i]!, name, args })));
      return { sent: [...socket.sent], closed: socket.closed, did: calls.sort((a, b) => a.order - b.order).map(({ name, args }) => ({ name, args })) };
    }

    for (const call of [shortCall, busyCall]) {
      const without = await run(call, null);
      const kept = await run(call, sink);
      expect(without.did.length).toBeGreaterThan(30);
      expect(kept.did.map((done) => done.name)).toEqual(without.did.map((done) => done.name));
      expect(kept.did).toEqual(without.did);
      expect(kept.sent).toEqual(without.sent);
      expect(kept.closed).toBe(without.closed);
    }
    expect(sink.journals).toHaveLength(2);
    // The busier call stopped a reply and checked a silence: both are in its journal.
    const labels = sink.last!.entries.map(label);
    for (const wanted of ['out twilio clear', 'out model cancelResponse', 'out model truncate', 'in timer noInput', 'in twilio close']) expect(labels).toContain(wanted);
    expect(dataOf(sink.last!, 'out model truncate')).toEqual([{ itemId: 'a1', audioEndMs: 200 }]);
    expect(dataOf(sink.last!, 'out model cancelResponse')[0]).toEqual({ keepQueued: false });
    expect(dataOf(sink.last!, 'out twilio clear')[0]).toEqual({});
  });

  it('keeps no journal without a sink', async () => {
    const input = vi.spyOn(CallJournal.prototype, 'input');
    const output = vi.spyOn(CallJournal.prototype, 'output');
    try {
      journalling({ sink: null });
      await shortCall();
      expect(callSession.handleEvent).toHaveBeenCalledTimes(1);
      expect(input).not.toHaveBeenCalled();
      expect(output).not.toHaveBeenCalled();
      expect(sink.journals).toHaveLength(0);
    } finally {
      input.mockRestore();
      output.mockRestore();
    }
  });

  it('measures each frame of the caller once, and tells its gauges what it was told', async () => {
    // A replay has the loudness of each frame and no audio: it answers in
    // place of the measurement, so the gauges must hear of a frame only this way.
    const measured: number[] = [];
    class Deaf extends RealtimeVoiceGateway {
      protected override loudness(frame: Buffer): number {
        measured.push(frame.length);
        return 12;
      }
    }
    journalling({ Gateway: Deaf });
    await begin();
    model.say('a1', 'Can you tell me the nearest exit', { chunks: 4, finish: false });
    socket.play(2);
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS + 150);
    // Not audio: nothing to measure.
    socket.fromTwilio({ event: 'media', media: { payload: 12345 } });
    socket.fromTwilio({ event: 'media', media: {} });
    socket.fromTwilio({ event: 'media', media: { payload: '' } });
    await settle();

    const frames = (BARGE_IN_VOICED_MS + 150) / 20;
    expect(measured).toEqual(Array.from({ length: frames }, () => 160));
    // Full-scale audio, taken for the quiet it was said to be: the reply is not stopped.
    expect(socket.count('clear')).toBe(0);
    expect(model.cancelResponse).not.toHaveBeenCalled();

    socket.close();
    await settle();
    expect(dataOf(sink.last!, 'in twilio media')).toEqual(Array.from({ length: frames }, () => ({ bytes: 160, rms: 12 })));
  });

  describe('with a live transcriber', () => {
    let heard: SttSessionCallbacks;
    const stream: SttSession = { write: () => undefined, finish: async () => undefined, close: () => undefined };
    const reported = () => sink.last!.entries.filter((entry) => entry.source === 'stt').map((entry) => [entry.dir, entry.name, entry.data]);

    it('writes down what it reported, under the name of each callback', async () => {
      journalling({ liveWords: { name: 'fake', open: async (opened) => ((heard = opened.callbacks), stream) } });
      await begin();
      heard.onSpeechStarted?.();
      heard.onInterimTranscript?.('My semi');
      heard.onSettledSegment?.('My semi broke down.');
      heard.onFinalTranscript('My semi broke down.', 0.92);
      heard.onFinalTranscript('On I-95.');
      heard.onUtteranceEnd?.();
      heard.onError(new Error('socket hang up'));
      heard.onClose?.();
      socket.close();
      await settle();

      expect(sink.last!.header.settings.liveWords).toBe(true);
      expect(reported()).toEqual([
        ['in', 'opened', {}],
        ['in', 'onSpeechStarted', {}],
        ['in', 'onInterimTranscript', { text: 'My semi' }],
        ['in', 'onSettledSegment', { text: 'My semi broke down.' }],
        ['in', 'onFinalTranscript', { text: 'My semi broke down.', confidence: 0.92 }],
        ['in', 'onFinalTranscript', { text: 'On I-95.' }],
        ['in', 'onUtteranceEnd', {}],
        ['in', 'onError', { message: 'socket hang up' }],
        ['in', 'onClose', {}],
      ]);
    });

    it('writes down that it could not be reached, and the call goes on without it', async () => {
      journalling({ liveWords: { name: 'fake', open: async () => Promise.reject(new Error('401 from the transcriber')) } });
      await shortCall();

      expect(reported()).toEqual([['in', 'openFailed', { message: '401 from the transcriber' }]]);
      expect(sink.last!.entries.map(label)).toContain('out model submitToolResults');
    });
  });

  it('keeps the journal of a stream it refused, under no call', async () => {
    gate.admit.mockResolvedValueOnce({ ok: false, reason: 'the stream token is missing or wrong' });
    journalling();
    socket.fromTwilio({ event: 'start', streamSid: 'MZ1', start: { callSid: 'CA1', customParameters: { businessId: 'biz-1', callId: 'call-1', token: 'tok-bad-123' } } });
    await settle();

    expect(socket.closed).toBe(true);
    expect(sink.journals).toHaveLength(1);
    expect(sink.last!.header).toMatchObject({ callId: null, businessId: null });
    expect(sink.last!.entries.map(label)).toEqual(['in twilio start', 'out call gate.admit', 'in result gate.admit', 'out twilio close', 'in twilio close']);
    expect(serializeJournal(sink.last!)).not.toContain('tok-bad-123');
  });

  it('writes down a collaborator that failed, and treats the failure as it always did', async () => {
    businessConfig.load.mockRejectedValueOnce(new Error('Business biz-1 not found'));
    journalling();
    socket.fromTwilio({ event: 'start', streamSid: 'MZ1', start: { callSid: 'CA1', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING } } });
    await settle();

    expect(socket.closed).toBe(true);
    const asked = entriesOf(sink.last!, 'out call businessConfig.load')[0]!;
    expect(dataOf(sink.last!, 'in result businessConfig.load')).toEqual([{ of: asked.seq, error: 'Business biz-1 not found' }]);
    expect(callSession.handleEvent).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'HANGUP' }, expect.objectContaining({ phrase: false }));
  });

  it('does not let a sink that fails touch the call', async () => {
    const throws = { write: vi.fn(() => { throw new Error('the disk is full'); }) };
    const rejects = { write: vi.fn(async () => { throw new Error('the disk is full'); }) };
    for (const failing of [throws, rejects]) {
      callSession.handleEvent.mockClear();
      journalling({ sink: failing });
      await shortCall();
      socket.close();
      await settle();

      expect(failing.write).toHaveBeenCalledTimes(1);
      expect(callSession.handleEvent).toHaveBeenCalledWith('biz-1', 'call-1', { kind: 'HANGUP' }, expect.objectContaining({ phrase: false }));
    }
  });
});

describe('every answer is spoken to first and saved after (real calls 18120637, 57e0a497)', () => {
  // A reply of the model either speaks or saves. Saved first, the caller
  // waited about three seconds for the words. With the setting on, every
  // plain turn a question is waiting on gets the words first, whether or not
  // a line is known beforehand to follow the answer, and the save straight after.
  const ASKING: SlotValues = { serviceType: 'tow', location: '3114 Holloway Street' };
  const reasons = () => model.requestResponse.mock.calls.map(([request]) => request?.reason);
  const rightNow = () => (model.lastRequest()?.instructions ?? '').split('RIGHT NOW\n')[1];

  async function begin(speakFirst = true) {
    connect({ wordsWaitMs: WORDS_WAIT_MS, speakFirst });
    await greeted();
    model.requestResponse.mockClear();
    fillers.next.mockClear();
  }

  /** The caller's turn ends on `said`, known before the reply is asked for; the backend's state for it is `state`. */
  async function says(itemId: string, said: string, state: ReturnType<typeof backend>) {
    nextStateIs({}, state);
    await callerTurn(itemId);
    model.callbacks.onCallerTranscript(itemId, said);
    await settle();
  }

  /** The model's reply that saves, as asked for after the spoken one. */
  async function saves(args: Record<string, unknown>, state: ReturnType<typeof backend>) {
    const id = `resp-save-${model.requestResponse.mock.calls.length}`;
    model.callbacks.onResponseStarted(id, true, 'save-after', model.lastRequest()?.tag);
    callSession.applyIntakeOperation.mockResolvedValueOnce(state);
    model.callbacks.onResponseDone({ id, status: 'completed', toolCalls: [{ callId: `fc-${id}`, name: 'update_call_information', arguments: JSON.stringify(args) }] });
    await settle();
  }

  it('asks for a reply with no tool for a plain answer with no line known to follow it, and for the save on its own once that reply is done', async () => {
    await begin();
    // Where they are is asked: what follows depends on judging the answer, so the plan names no question after it.
    const state = backend({ serviceType: 'tow' });
    expect(state.output.state.nextAction).toBe('ASK_LOCATION');
    expect(state.output.state.ifAnswered).toBeUndefined();
    await says('c1', "I'm at 3114 Holloway Street.", state);

    expect(reasons()).toEqual(['speak-first']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'speak-first', toolChoice: 'none' }));
    // The model is given what is still needed, and chooses what to ask next itself. A recorded ack was played as the turn ended.
    expect(rightNow()).toBe(speakThenSaveInstructions(state.output.state, { text: "I'm at 3114 Holloway Street.", kind: 'detail' }, true));
    expect(rightNow()).toContain('Still needed, in order: the location; the vehicle;');
    // Nothing is saved yet, and nothing is sent to the backend but their words.
    expect(model.submitToolResults).not.toHaveBeenCalled();

    model.say('a1', "What's the make and model?");
    socket.play();
    await settle();
    expect(reasons()).toEqual(['speak-first', 'save-after']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'save-after', toolChoice: 'required' }));
    expect(rightNow()).toBe(saveAfterInstructions("I'm at 3114 Holloway Street."));

    // The save comes back with the vehicle next, which is what was asked: nothing more is said.
    await saves({ location: '3114 Holloway Street' }, backend(ASKING));
    const [, note, request] = model.submitToolResults.mock.calls.at(-1)!;
    expect(request).toBeNull();
    expect(note).toContain('You ALREADY SAID: "What\'s the make and model?"');
    expect(reasons()).toEqual(['speak-first', 'save-after']);
  });

  it('does the same before the caller\'s words are here, and saves the words that came while it spoke', async () => {
    connect({ wordsWaitMs: 0, speakFirst: true });
    await greeted();
    model.requestResponse.mockClear();
    const state = backend({ serviceType: 'tow' });
    nextStateIs({}, state);
    await callerTurn('c1');

    expect(reasons()).toEqual(['speak-first']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    expect(rightNow()).toBe(speakThenSaveInstructions(state.output.state, undefined, false));
    model.callbacks.onCallerTranscript('c1', "I'm at 3114 Holloway Street.");
    model.say('a1', "Okay. What's the make and model?");
    socket.play();
    await settle();
    expect(reasons()).toEqual(['speak-first', 'save-after']);
    expect(rightNow()).toBe(saveAfterInstructions("I'm at 3114 Holloway Street."));
  });

  describe('asks for no save after a turn with nothing in it to save (real calls 151e1a32, 6cbdb924, f2024525)', () => {
    it('not when the turn was heard and had no words (f2024525 turn 4: its only transcript was the prompt, which is dropped)', async () => {
      connect({ wordsWaitMs: 0, speakFirst: true });
      await greeted();
      model.requestResponse.mockClear();
      nextStateIs({}, backend({}));
      await callerTurn('c1');
      expect(reasons()).toEqual(['speak-first']);
      model.callbacks.onCallerTranscript('c1', 'The speaker is talking in English.');
      model.say('a1', 'Is it a tow you need, or something else?');
      socket.play();
      await settle();
      // Asked to save with nothing to save, the model saved a tow.
      expect(reasons()).toEqual(['speak-first']);
    });

    it('not when the words that came while it spoke are thanks (6cbdb924 turn 1: "Thank you")', async () => {
      connect({ wordsWaitMs: 0, speakFirst: true });
      await greeted();
      model.requestResponse.mockClear();
      nextStateIs({}, backend({}));
      await callerTurn('c1');
      expect(reasons()).toEqual(['speak-first']);
      model.callbacks.onCallerTranscript('c1', 'Thank you');
      model.say('a1', 'Sure. What can I help you with?');
      socket.play();
      await settle();
      expect(reasons()).toEqual(['speak-first']);
    });

    it.each([
      ['a noise (151e1a32 turn 6)', 'Oh'],
      ['small talk (f2024525 turn 3)', 'How is your day going?'],
      ['a complaint (f2024525 turn 7)', "Don't need to be so rushy rushy."],
      ['a complaint (f2024525 turn 8)', 'Goddamn, straight to the business.'],
      ['a question turned back (f2024525 turn 12)', 'You tell me'],
    ])('not for %s, known before the reply', async (_what, said) => {
      await begin();
      await says('c1', said, backend({ serviceType: 'tow' }));
      vi.advanceTimersByTime(UNFINISHED_WAIT_MS);
      await settle();
      expect(reasons()).not.toContain('speak-first');
      model.say('a1', 'Where are you right now?');
      socket.play();
      await settle();
      expect(reasons()).not.toContain('save-after');
    });
  });

  it.each([
    ['a question', 'How long will it take?'],
    ['a sound of needing time', 'Hold on, let me find the exit.'],
    ['a bare "okay" to a question that is not a yes or no', 'Okay.'],
  ])('goes the ordinary way for %s, which has nothing to save', async (_what, said) => {
    await begin();
    await says('c1', said, backend({ serviceType: 'tow' }));
    vi.advanceTimersByTime(UNFINISHED_WAIT_MS);
    await settle();
    expect(reasons()).not.toContain('speak-first');
    expect(reasons()).not.toContain('save-after');
  });

  it('goes the ordinary way before the read-back and the safety advice, which are said as given', async () => {
    const DONE: SlotValues = { ...ASKING, vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'flat tire', vehicleMovable: false, customerName: 'Ali' };
    const readBack = backend(DONE, { phoneConfirmed: true });
    expect(readBack.output.state.nextAction).toBe('CONFIRM_DETAILS');
    await begin();
    await says('c1', 'Yes, that is the one.', readBack);
    expect(reasons()).toEqual(['caller-turn']);

    const ctx = { ...initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: 'I-95 near exit 42' }), asked: VEHICLE_ASKED, safety: { hazard: 'being stopped on a high-speed road', issuedAtTurn: null } };
    const plan = determineNextAction(ctx, { emergencyNumber: '911' });
    const safety = { output: { state: describeIntake(ctx, plan) }, ended: false, outcome: null, plan };
    expect(safety.output.state.nextAction).toBe('HANDLE_SAFETY');
    await begin();
    await says('c1', "I'm on the shoulder now.", safety as never);
    expect(reasons()).toEqual(['caller-turn']);
  });

  it('saves what a caller says they have told already from the whole call, after answering them', async () => {
    await begin();
    const state = backend(ASKING);
    await says('c1', 'I already told you that.', state);
    expect(classifyCallerWords('I already told you that.')).toBe('complaint');
    expect(reasons()).toEqual(['speak-first']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ toolChoice: 'none' }));
    // Answered as any such line is, with no ack played over it.
    expect(rightNow()).toBe(replyInstructions(state.output.state, { text: 'I already told you that.', kind: 'complaint' }));
    expect(fillers.next).not.toHaveBeenCalled();

    model.say('a1', "Okay, I've got that you need a tow at 3114 Holloway Street. What's the make and model?");
    socket.play();
    await settle();
    expect(reasons()).toEqual(['speak-first', 'save-after']);
    expect(rightNow()).toBe(saveAfterInstructions('I already told you that.', true));
  });

  describe('the recorded acknowledgement, played as the turn ends', () => {
    it('is played for a line that gave a detail, and the reply is told not to open with another', async () => {
      await begin();
      const state = backend({ serviceType: 'tow' });
      await says('c1', "I'm at 3114 Holloway Street.", state);
      expect(fillers.next).toHaveBeenCalledTimes(1);
      expect(fillers.next).toHaveBeenLastCalledWith('detail');
      expect(rightNow()).toContain('They have just heard a short acknowledgement from you: do not say another, start with the question itself.');
      expect(rightNow()).not.toContain('Open with a short ack');
    });

    it('is not played on two turns running: the second answer is acknowledged by the model itself', async () => {
      await begin();
      await says('c1', "I'm at 3114 Holloway Street.", backend({ serviceType: 'tow' }));
      expect(fillers.next).toHaveBeenCalledTimes(1);
      model.say('a1', "What's the make and model?");
      socket.play();
      await settle();
      await saves({ location: '3114 Holloway Street' }, backend(ASKING));

      const SAVED: SlotValues = { ...ASKING, vehicleMake: 'Honda', vehicleModel: 'Civic' };
      await says('c2', "It's a Honda Civic.", backend(ASKING));
      expect(reasons().at(-1)).toBe('speak-first');
      expect(fillers.next).toHaveBeenCalledTimes(1);
      expect(rightNow()).toBe(speakFirstInstructions("It's a Honda Civic.", "What's wrong with it?"));
      model.say('a2', "Okay, a Civic. What's wrong with it?");
      socket.play();
      await settle();
      await saves({ vehicleMake: 'Honda', vehicleModel: 'Civic' }, backend(SAVED));

      // And on the turn after that it is played again.
      await says('c3', 'It has a flat tire.', backend(SAVED));
      expect(fillers.next).toHaveBeenCalledTimes(2);
      expect(fillers.next).toHaveBeenLastCalledWith('detail');
      expect(rightNow()).toBe(speakThenSaveInstructions(backend(SAVED).output.state, { text: 'It has a flat tire.', kind: 'detail' }, true));
    });

    it.each(['No.', 'Nope, it is stuck.', "I don't know."])('is not played for "%s": a no, or not knowing, is not met with "Got it."', async (said) => {
      const MOVES: SlotValues = { ...ASKING, vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'flat tire' };
      expect(stateOf(MOVES).nextAction).toBe('ASK_VEHICLE_MOVABLE');
      await begin();
      await says('c1', said, backend(MOVES));
      expect(reasons()).toEqual(['speak-first']);
      expect(fillers.next).not.toHaveBeenCalled();
      expect(rightNow()).not.toContain('They have just heard a short acknowledgement');
    });

    it('is not played when the save begins, or with its results: the caller has had their words by then', async () => {
      await begin();
      await says('c1', 'No.', backend({ ...ASKING, vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'flat tire' }));
      model.say('a1', 'Okay, no. And who am I speaking with?');
      socket.play();
      await settle();
      expect(reasons()).toEqual(['speak-first', 'save-after']);
      const id = 'resp-save';
      model.callbacks.onResponseStarted(id, true, 'save-after', model.lastRequest()?.tag);
      model.callbacks.onToolCallStarted?.(id, 'update_call_information');
      await saves({ vehicleMovable: false }, backend({ ...ASKING, vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'flat tire', vehicleMovable: false }));
      expect(fillers.next).not.toHaveBeenCalled();
    });
  });
});

describe('a sound over the greeting that nobody could make sense of (real call 57e0a497)', () => {
  // A sound over the greeting was written "meaningful", and answered "Sure,
  // what's going on with the car?" as if it had been a request.
  const reasons = () => model.requestResponse.mock.calls.map(([request]) => request?.reason);
  const rightNow = () => (model.lastRequest()?.instructions ?? '').split('RIGHT NOW\n')[1];

  /** The caller speaks over the greeting, which is cut short, and their first turn ends on `said`. */
  async function overTheGreeting(said: string, speakFirst = true) {
    connect({ wordsWaitMs: WORDS_WAIT_MS, speakFirst });
    await startCall();
    model.say('greet', GREETING, { chunks: 4, finish: false });
    socket.play(2);
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, BARGE_IN_VOICED_MS);
    await settle();
    expect(model.cancelResponse).toHaveBeenCalled();
    callerAudio(QUIET, 600);
    model.callbacks.onSpeechStopped?.(1_000);
    model.requestResponse.mockClear();
    fillers.next.mockClear();
    stateIs({});
    await callerTurn('c1');
    model.callbacks.onCallerTranscript('c1', said);
    await settle();
  }

  it.each([true, false])('is treated as not heard: the end of the greeting is said again, word for word, and nothing is saved (speak first: %s)', async (speakFirst) => {
    await overTheGreeting('Meaningful.', speakFirst);
    expect(classifyCallerWords('Meaningful.')).toBe('unknown');
    expect(reasons()).toEqual(['caller-turn']);
    expect(model.lastRequest()).toEqual(expect.objectContaining({ reason: 'caller-turn', toolChoice: 'none' }));
    expect(rightNow()).toBe(exactLineInstructions('How can I help?'));
    expect(fillers.next).not.toHaveBeenCalled();

    // No save is asked for after it.
    model.say('a1', 'How can I help?');
    socket.play();
    await settle();
    expect(reasons()).toEqual(['caller-turn']);
    expect(model.submitToolResults).not.toHaveBeenCalled();
  });

  it.each([
    ['a request', 'Tow truck please', 'detail'],
    ['a line of more than three words', 'The sun rises over there.', 'unknown'],
    ['a check of the line', 'Hello?', 'line_check'],
    ['a question', 'Can you help me?', 'question'],
  ] as const)('is not %s: that is answered as on any turn', async (_what, said, kind) => {
    expect(classifyCallerWords(said)).toBe(kind);
    await overTheGreeting(said);
    expect(rightNow() ?? '').not.toContain('How can I help?');
  });

  it('is only the first turn, and only after a greeting they cut short', async () => {
    // Heard out: the same word is a turn like any other.
    connect({ wordsWaitMs: WORDS_WAIT_MS, speakFirst: true });
    await greeted();
    model.requestResponse.mockClear();
    stateIs({});
    await callerTurn('c1');
    model.callbacks.onCallerTranscript('c1', 'Meaningful.');
    await settle();
    expect(rightNow() ?? '').not.toContain('How can I help?');

    // Cut short, and then their second turn.
    await overTheGreeting('Meaningful.');
    model.say('a1', 'How can I help?');
    socket.play();
    await settle();
    model.requestResponse.mockClear();
    await callerTurn('c2');
    model.callbacks.onCallerTranscript('c2', 'Meaningful.');
    await settle();
    expect(model.requestResponse).toHaveBeenCalledTimes(1);
    expect(rightNow() ?? '').not.toContain('Say exactly this and nothing else: "How can I help?"');
  });
});

describe('a failure inside one call', () => {
  // A throw inside a callback of the model's socket, or inside a timer, is an
  // uncaught exception: the end of the process and of every live call on it.
  // Each way into the gateway now ends the call it belongs to, and only that.

  /** One gateway, and a way to open any number of calls on it. */
  function gateway() {
    const models: FakeConversation[] = [];
    const shared = new RealtimeVoiceGateway(
      callSession as never,
      businessConfig as never,
      ({ instructions, callbacks }) => {
        models.push(new FakeConversation(instructions, callbacks));
        return models.at(-1)!;
      },
      fillers,
      judge,
      undefined,
      undefined,
      0,
    );
    return async (callId: string) => {
      const stream = new FakeTwilioSocket();
      shared.handleConnection(stream as never);
      stream.fromTwilio({ event: 'start', streamSid: `MZ-${callId}`, start: { callSid: `CA-${callId}`, customParameters: { businessId: 'biz-1', callId, greeting: GREETING } } });
      await settle();
      return { socket: stream, model: models.at(-1)! };
    };
  }

  /** The call hears its greeting, and its caller's turn is answered: it works. */
  async function works(call: { socket: FakeTwilioSocket; model: FakeConversation }) {
    call.model.say('greet', GREETING);
    call.socket.play();
    await settle();
    expect(call.socket.count('media')).toBe(10);
    call.model.requestResponse.mockClear();
    call.model.callbacks.onCallerTurn('c1');
    await settle();
    expect(call.model.requestResponse).toHaveBeenCalledWith(expect.objectContaining({ reason: 'caller-turn' }));
    expect(call.socket.closed).toBe(false);
  }

  const ended = (callId: string) => callSession.handleEvent.mock.calls.filter(([, id]) => id === callId).length;

  it('ends that call alone when a callback of the model throws', async () => {
    const open = gateway();
    const first = await open('call-a');
    const second = await open('call-b');
    first.socket.send = () => {
      throw new Error('the socket would not take the audio');
    };

    expect(() => first.model.say('greet', GREETING)).not.toThrow();
    await settle();

    expect(first.socket.closed).toBe(true);
    expect(first.model.close).toHaveBeenCalled();
    expect(ended('call-a')).toBe(1);
    // Not simply cut off: the call ends as a technical failure, which has the
    // caller apologised to and leaves the towing team a callback with their number.
    expect(callSession.logCallEvent).toHaveBeenCalledWith('biz-1', 'call-a', CallEventType.PROVIDER_ERROR, expect.objectContaining({ stage: 'fatal' }));
    expect(callSession.handleEvent).toHaveBeenCalledWith('biz-1', 'call-a', expect.objectContaining({ kind: 'PROVIDER_ERROR' }), expect.anything());
    expect(second.socket.closed).toBe(false);
    expect(ended('call-b')).toBe(0);
    // The call beside it carries on, and the gateway takes the next one.
    await works(second);
    await works(await open('call-c'));
  });

  it('ends that call alone when a timer throws', async () => {
    const open = gateway();
    const first = await open('call-a');
    const second = await open('call-b');
    first.model.say('greet', GREETING);
    first.socket.play();
    await settle();
    first.model.callbacks.onCallerTurn('c1');
    await settle();
    // The reply is slow, and the filler that should cover the wait cannot be had.
    fillers.next.mockImplementationOnce(() => {
      throw new Error('the recordings are gone');
    });

    expect(() => vi.advanceTimersByTime(FILLER_AFTER_REQUEST_MS + 50)).not.toThrow();
    await settle();

    expect(fillers.next).toHaveBeenCalledTimes(1);
    expect(first.socket.closed).toBe(true);
    expect(ended('call-a')).toBe(1);
    expect(second.socket.closed).toBe(false);
    await works(second);
    await works(await open('call-c'));
  });

  it('ends that call alone when work nobody waits for fails', async () => {
    // The judge reads a caller line beside the call. What it finds can end
    // the call (a yes to the read-back), and a failure on that path was a
    // rejection nobody handled.
    const open = gateway();
    const first = await open('call-a');
    const second = await open('call-b');
    first.model.say('greet', GREETING);
    first.socket.play();
    await settle();
    first.model.addNote.mockImplementation((text: string) => {
      if (text === ENDING_NOTE) throw new Error('the model is gone');
    });
    callSession.judgeCallerLine.mockResolvedValueOnce({ kind: 'judgment', text: 'Yes.', judgments: {}, asked: [] });
    const previous = callSession.applyIntakeOperation.getMockImplementation()!;
    callSession.applyIntakeOperation.mockImplementation(async (b: string, c: string, op: { kind: string }, meta?: unknown) =>
      op.kind === 'judgment' ? { output: { callEnded: true }, ended: true, outcome: 'lead_created', plan: null } : previous(b, c, op, meta),
    );

    first.model.callbacks.onCallerTurn('c1');
    first.model.callbacks.onCallerTranscript('c1', 'Yes.');
    await settle();

    expect(first.socket.closed).toBe(true);
    expect(ended('call-a')).toBe(1);
    expect(second.socket.closed).toBe(false);
    callSession.applyIntakeOperation.mockImplementation(previous);
    await works(second);
  });

  it('ends that call alone when its own stream cannot be read', async () => {
    const open = gateway();
    const first = await open('call-a');
    const second = await open('call-b');
    first.model.appendAudio.mockImplementation(() => {
      throw new Error('the session is closed');
    });

    expect(() => first.socket.fromTwilio({ event: 'media', media: { payload: LOUD.toString('base64') } })).not.toThrow();
    await settle();

    expect(first.socket.closed).toBe(true);
    expect(second.socket.closed).toBe(false);
    await works(second);
  });
});

describe('Silero VAD and Smart Turn, in shadow', () => {
  const events = (type: string) => callSession.logCallEvent.mock.calls.filter(([, , t]) => t === type).map(([, , , payload]) => payload as Record<string, unknown>);

  /** A shadow the test speaks for: it counts the frames it is given, and says of each turn what the test says. */
  function shadow() {
    const seen = { frames: 0, bytes: 0, ends: [] as number[], closed: false };
    const provider: TurnModelsProvider = {
      forCall: () =>
        ({
          frame: (mulaw: Uint8Array) => {
            seen.frames += 1;
            seen.bytes += mulaw.length;
          },
          turnEnded: (atMs: number): TurnModelsOfTurn => {
            seen.ends.push(atMs);
            return {
              speechMs: 960,
              lastSpeechAtMs: atMs - 900,
              endedAtMs: atMs,
              asked: [{ atMs: atMs - 676, quietMs: 224, turnMs: 1_800, result: { probability: 0.91, complete: true, featuresMs: 70, inferenceMs: 140 } }],
            };
          },
          close: () => {
            seen.closed = true;
          },
        }) as unknown as TurnModelsShadow,
    };
    return { provider, seen };
  }

  /** A call of two caller turns; what went to Twilio and to the model, and the trail. */
  async function aCall(turnModels?: TurnModelsProvider) {
    connect({ turnModels });
    await greeted();
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 1_000);
    callerAudio(QUIET, 900);
    model.callbacks.onSpeechStopped?.(1_500);
    await callerTurn('c1', MIKE);
    model.callbacks.onCallerTranscript('c1', 'Exit 42, by the Shell station.');
    await settle();
    model.say('a1', 'Got it. What kind of vehicle?');
    socket.play();
    await settle();
    model.callbacks.onSpeechStarted();
    callerAudio(LOUD, 400);
    callerAudio(QUIET, 600);
    model.callbacks.onSpeechStopped?.(900);
    await callerTurn('c2', MIKE);
    await settle();
    return {
      twilio: socket.sent,
      requests: model.requestResponse.mock.calls.map(([request]) => request),
      notes: model.addNote.mock.calls.map(([text]) => text),
      timings: events(CallEventType.TURN_TIMING),
    };
  }

  it("hears every caller frame, is told where each turn ended, and its word goes into that turn's timing", async () => {
    const { provider, seen } = shadow();
    const call = await aCall(provider);
    expect(seen.bytes).toBe((1_000 + 900 + 400 + 600) * 8);
    expect(seen.ends).toEqual([1_900, 2_900]);
    expect(call.timings[0]).toEqual(
      expect.objectContaining({
        turn: 1,
        turnModels: {
          speechMs: 960,
          lastSpeechBeforeEndMs: 900,
          asked: [{ beforeEndMs: 676, quietMs: 224, turnMs: 1_800, probability: 0.91, complete: true, featuresMs: 70, inferenceMs: 140 }],
        },
      }),
    );
  });

  it('changes nothing sent to Twilio or to the model', async () => {
    const without = await aCall();
    callSession.logCallEvent.mockClear();
    const { provider } = shadow();
    const withShadow = await aCall(provider);
    expect(withShadow.twilio).toEqual(without.twilio);
    expect(withShadow.requests).toEqual(without.requests);
    expect(withShadow.notes).toEqual(without.notes);
    expect(without.timings[0]).not.toHaveProperty('turnModels');
  });

  it('lets the shadow go when the call ends', async () => {
    const { provider, seen } = shadow();
    await aCall(provider);
    socket.fromTwilio({ event: 'stop', streamSid: 'MZ1' });
    await settle();
    expect(seen.closed).toBe(true);
  });
});
