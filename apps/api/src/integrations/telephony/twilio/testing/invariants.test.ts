import { describe, expect, it } from 'vitest';

import type { JournalEntry, JournalInputSource, JournalOutputTarget } from '../../../realtime/journal/call-journal';
import {
  DEFAULT_DEAD_AIR_MS,
  RULE_NAMES,
  callerLinesAccountedFor,
  checkInvariants,
  describeViolation,
  everyCallAnswered,
  fillerNotAheadOfReply,
  heardInFullWasPlayed,
  limitIsKept,
  lineClosesAfterGoodbye,
  marksEchoedOnce,
  noDeadAir,
  nothingAfterAStop,
  nothingAfterTeardown,
  nothingSaidTwice,
  nothingStartsOverTheCaller,
  oneGoodbye,
  oneVoiceAtATime,
  onlyAGoodbyeAskedAfterEnding,
  onlyAGoodbyeHeardAfterEnding,
  quietLineNotLeftAlone,
  supersededNeverHeard,
  transcriptInSpeakingOrder,
} from './invariants';

const GREETING = 'Thanks for calling Liberty Towing. How can I help?';
const ENDING_NOTE = 'REQUIRED ACTION: CLOSE\nThe call is ending; nothing more is needed from the caller. Say only the goodbye.';

/**
 * A journal written by hand, entry by entry, the way the gateway writes one:
 * each input, then what the gateway did about it. Audio is 8 bytes a
 * millisecond, so 4,000 bytes is half a second.
 */
class Journal {
  readonly entries: JournalEntry[] = [];
  private t = 1_700_000_000_000;
  private marks = 0;
  private fillers = 0;
  private callerTurns = 0;

  private add(dir: 'in' | 'out', source: JournalEntry['source'], name: string, data: unknown): JournalEntry {
    const entry: JournalEntry = { seq: this.entries.length, t: this.t, dir, source, name, data };
    this.entries.push(entry);
    return entry;
  }

  wait(ms: number): this {
    this.t += ms;
    return this;
  }

  in(source: JournalInputSource, name: string, data: unknown = {}): JournalEntry {
    return this.add('in', source, name, data);
  }

  out(target: JournalOutputTarget, name: string, data: unknown = {}): JournalEntry {
    return this.add('out', target, name, data);
  }

  /* Twilio */

  start(): this {
    this.in('twilio', 'start', { streamSid: 'MZ1', callSid: 'CA1', customParameters: { businessId: 'biz-1', callId: 'call-1', greeting: GREETING } });
    return this;
  }

  /** Audio of `item` sent to Twilio, with the mark that follows it. Returns the mark's name. */
  send(item: string, bytes = 4_000): string {
    this.out('twilio', 'media', { item, bytes });
    const name = `p${(this.marks += 1)}`;
    this.out('twilio', 'mark', { name });
    return name;
  }

  /** Twilio reporting that playback reached these marks. */
  played(...names: string[]): this {
    for (const name of names) this.in('twilio', 'mark', { name });
    return this;
  }

  clear(): this {
    this.out('twilio', 'clear', {});
    return this;
  }

  timer(name: string): this {
    this.in('timer', name, {});
    return this;
  }

  /* The model */

  speechStarted(): this {
    this.in('model', 'onSpeechStarted', {});
    return this;
  }

  speechStopped(durationMs: number): this {
    this.in('model', 'onSpeechStopped', { durationMs });
    return this;
  }

  /** The caller's turn ended. Returns its number. */
  turn(itemId: string): number {
    this.in('model', 'onCallerTurn', { itemId });
    return (this.callerTurns += 1);
  }

  heardAs(itemId: string, text: string | null): this {
    this.in('model', 'onCallerTranscript', { itemId, text });
    return this;
  }

  ask(reason: string, tag: string): this {
    this.out('model', 'requestResponse', { request: { reason, tag } });
    return this;
  }

  started(responseId: string, reason: string | undefined, tag?: string): this {
    this.in('model', 'onResponseStarted', { responseId, requested: reason !== undefined, ...(reason ? { reason } : {}), ...(tag ? { tag } : {}) });
    return this;
  }

  says(itemId: string, text: string): this {
    this.in('model', 'onSpokenText', { itemId, text });
    return this;
  }

  /** Audio from the model that is not sent on: held back, or dropped. */
  audio(itemId: string, bytes = 4_000): this {
    this.in('model', 'onAudio', { itemId, bytes });
    return this;
  }

  /** The model says `text` and its audio goes straight to Twilio. Returns the mark's name. */
  speak(itemId: string, text: string, bytes = 4_000): string {
    this.says(itemId, text).audio(itemId, bytes);
    return this.send(itemId, bytes);
  }

  done(responseId: string, status = 'completed', toolCalls: unknown[] = []): this {
    this.in('model', 'onResponseDone', { response: { id: responseId, status, toolCalls } });
    return this;
  }

  /* Collaborators */

  call(name: string, args: unknown = {}): JournalEntry {
    return this.out('call', name, { args });
  }

  answer(call: JournalEntry, value: unknown = null): this {
    this.in('result', call.name, { of: call.seq, value });
    return this;
  }

  /** A call answered at once. */
  did(name: string, args: unknown = {}, value: unknown = null): this {
    return this.answer(this.call(name, args), value);
  }

  event(type: string, payload: Record<string, unknown> = {}): this {
    return this.did('callSession.logCallEvent', { type, payload });
  }

  callerLine(text: string, turn: number | undefined): this {
    return this.did('callSession.applyIntakeOperation', { op: { kind: 'caller_speech', text }, meta: { ...(turn !== undefined ? { callerTurn: turn } : {}), judge: false } }, { ended: false });
  }

  aiLine(text: string): this {
    return this.did('callSession.appendAiTranscriptLine', { text });
  }

  /** A recorded line played by the gateway. Returns its item and its mark. */
  filler(text = 'Mm-hm.', bytes = 4_000, kind = 'turn'): { id: string; mark: string } {
    this.did('fillers.next', { kind }, { text, audio: { bytes } });
    const id = `filler-${(this.fillers += 1)}`;
    return { id, mark: this.send(id, bytes) };
  }

  /* Ending */

  ending(): this {
    this.out('model', 'addNote', { text: ENDING_NOTE, pinned: true });
    return this;
  }

  /** The gateway closes the stream, the socket closes, and the call is torn down. */
  hangUp(): this {
    this.out('twilio', 'close', {});
    return this.torn();
  }

  /** The socket closed: the caller hung up, or the gateway did. */
  torn(): this {
    this.in('twilio', 'close', {});
    this.out('model', 'close', {});
    return this;
  }

  recordEnd(): this {
    return this.did('callSession.handleEvent', { input: { kind: 'HANGUP' }, options: { phrase: false } });
  }
}

/** A stream that has started and played the recorded greeting to the end. */
function greeted(): Journal {
  const j = new Journal().start();
  j.did('greetings.get', { text: GREETING }, { text: GREETING, audio: { bytes: 16_000 } });
  const mark = j.send('greeting', 16_000);
  const config = j.call('businessConfig.load');
  j.wait(20).answer(config, { flow: {} });
  j.out('model', 'addAssistantMessage', { text: GREETING });
  j.wait(2_000).played(mark);
  j.event('AI_RESPONSE', { text: GREETING, stopped: null, greeting: true, inReplyTo: 'greeting' });
  return j;
}

/**
 * The caller says a line and the receptionist answers it, the ordinary way:
 * the state is read, the words arrive, the reply is asked for and plays out.
 */
function plainTurn(j: Journal, n: number, said: string, reply: string, bytes = 16_000): void {
  j.wait(400).speechStarted();
  j.wait(900).speechStopped(900);
  const turn = j.wait(20).turn(`c${n}`);
  const state = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' }, meta: { callerTurn: turn } });
  j.wait(30).answer(state, { ended: false });
  j.wait(400).heardAs(`c${n}`, said);
  j.out('model', 'addNote', { text: 'CALL STATE', pinned: true });
  j.ask('caller-turn', String(n));
  j.event('REPLY_REQUESTED', { reason: 'caller-turn', said });
  j.callerLine(said, turn);
  j.wait(600).started(`r${n}`, 'caller-turn', String(n));
  const mark = j.wait(100).speak(`a${n}`, reply, bytes);
  j.done(`r${n}`);
  j.wait(bytes / 8).played(mark);
  j.event('AI_RESPONSE', { text: reply, stopped: null, inReplyTo: 'caller-turn', turn });
  j.aiLine(reply);
}

/**
 * A whole call: the greeting, an ordinary turn, a turn whose reply is late
 * enough for a filler, a silent save covered by the recorded ack, and a yes
 * that ends the call with one goodbye.
 */
function normalCall(): Journal {
  const j = greeted();
  plainTurn(j, 1, 'My car broke down.', 'Sorry to hear that. Where is the vehicle right now?');

  // Turn 2: the backend is slow, a filler covers the wait, and the reply saves in silence.
  j.wait(500).speechStarted();
  j.wait(1_500).speechStopped(1_500);
  const second = j.wait(20).turn('c2');
  const state = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' }, meta: { callerTurn: second } });
  j.wait(450).heardAs('c2', 'I am at exit 12 on I-95.');
  j.wait(650).timer('filler');
  const filler = j.filler('Mm-hm.');
  j.wait(200).answer(state, { ended: false });
  j.out('model', 'addNote', { text: 'CALL STATE', pinned: true });
  j.ask('caller-turn', '2');
  j.callerLine('I am at exit 12 on I-95.', second);
  j.wait(300).played(filler.mark);
  j.event('AI_RESPONSE', { text: 'Mm-hm.', stopped: null, filler: true, inReplyTo: 'filler', turn: second });
  j.aiLine('Mm-hm.');
  j.wait(300).started('r2', 'caller-turn', '2');
  j.in('model', 'onToolCallStarted', { responseId: 'r2', name: 'update_intake' });
  const ack = j.filler('Got it.', 3_200, 'detail');
  j.wait(100).done('r2', 'completed', [{ callId: 't1', name: 'update_intake', arguments: '{}' }]);
  const save = j.call('callSession.applyIntakeOperation', { op: { kind: 'update' }, meta: { callerTurn: second } });
  j.wait(40).answer(save, { ended: false });
  j.out('model', 'submitToolResults', { results: [{ callId: 't1', output: {} }], note: 'CALL STATE', request: { reason: 'tool-results', tag: '3' } });
  j.wait(300).played(ack.mark);
  j.event('AI_RESPONSE', { text: 'Got it.', stopped: null, filler: true, ack: true, inReplyTo: 'filler', turn: second });
  j.aiLine('Got it.');
  j.wait(200).started('r3', 'tool-results', '3');
  const question = j.wait(100).speak('a3', 'Can I get your first name?', 12_000);
  j.done('r3');
  j.wait(1_500).played(question);
  j.event('AI_RESPONSE', { text: 'Can I get your first name?', stopped: null, inReplyTo: 'tool-results', turn: second });
  j.aiLine('Can I get your first name?');

  // Turn 3: a yes that completes the request. The call ends with the goodbye.
  j.wait(600).speechStarted();
  j.wait(700).speechStopped(700);
  const third = j.wait(20).turn('c3');
  const state3 = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' }, meta: { callerTurn: third } });
  j.wait(30).answer(state3, { ended: false });
  j.wait(420).heardAs('c3', 'Yes, that is right.');
  j.ask('caller-turn', '4');
  j.callerLine('Yes, that is right.', third);
  j.wait(500).started('r4', 'caller-turn', '4');
  j.in('model', 'onToolCallStarted', { responseId: 'r4', name: 'complete_request' });
  j.wait(100).done('r4', 'completed', [{ callId: 't2', name: 'complete_request', arguments: '{}' }]);
  const complete = j.call('callSession.applyIntakeOperation', { op: { kind: 'complete' }, meta: { callerTurn: third } });
  j.wait(40).answer(complete, { ended: true });
  j.ending();
  j.out('model', 'submitToolResults', { results: [{ callId: 't2', output: {} }], request: { reason: 'tool-results-goodbye', tag: '5' } });
  j.event('MODEL_NOTE', { kind: 'state', pinned: true, action: 'CLOSE', text: ENDING_NOTE });
  j.wait(500).started('r5', 'tool-results-goodbye', '5');
  const goodbye = j.wait(100).speak('a5', 'Thanks, Michael. The team will call you shortly. Goodbye.', 24_000);
  j.done('r5');
  j.wait(3_000).played(goodbye);
  j.hangUp();
  j.event('AI_RESPONSE', { text: 'Thanks, Michael. The team will call you shortly. Goodbye.', stopped: null, inReplyTo: 'tool-results-goodbye', turn: third });
  j.aiLine('Thanks, Michael. The team will call you shortly. Goodbye.');
  j.recordEnd();
  return j;
}

/**
 * A reply two seconds long, sent at once in four half-second pieces, under
 * way on turn 1. Returns the marks of the four pieces.
 */
function replyUnderWay(j: Journal, text = 'Sorry to hear that. Where is the vehicle right now?'): string[] {
  j.wait(400).speechStarted();
  j.wait(900).speechStopped(900);
  const turn = j.wait(20).turn('c1');
  const state = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' }, meta: { callerTurn: turn } });
  j.wait(30).answer(state, { ended: false });
  j.wait(400).heardAs('c1', 'My car broke down.');
  j.ask('caller-turn', '1');
  j.callerLine('My car broke down.', turn);
  j.wait(600).started('r1', 'caller-turn', '1');
  j.wait(100).says('a1', text);
  const marks = [0, 1, 2, 3].map(() => {
    j.audio('a1', 4_000);
    return j.send('a1', 4_000);
  });
  j.done('r1');
  return marks;
}

/**
 * The caller says "okay" over the reply for long enough to pause it. Twilio's
 * buffer is cleared at the half-way point, and the rest is sent again once
 * they are quiet.
 */
function pausedAndResumed(resend = 8_000): Journal {
  const j = greeted();
  const [m1, m2, m3, m4] = replyUnderWay(j) as [string, string, string, string];
  j.wait(500).played(m1);
  j.wait(100).speechStarted();
  j.wait(400).played(m2);
  // 300 ms of the caller's voice: playback stops where it has been heard to.
  j.wait(10).in('twilio', 'media', { bytes: 160, rms: 2_000 });
  j.clear();
  // Twilio echoes the marks of the audio it discarded.
  j.played(m3, m4);
  // 300 ms of quiet: the reply carries on with what was not heard.
  j.wait(300).in('twilio', 'media', { bytes: 160, rms: 10 });
  const rest = j.send('a1', resend);
  j.event('HOLD_RESUMED', { via: 'gauge', pausedMs: 300, resumedMs: resend / 8, nothingHeard: false });
  j.wait(100).speechStopped(600);
  const turn = j.wait(20).turn('c2');
  j.wait(400).heardAs('c2', 'Okay.');
  j.wait(resend / 8 - 520).played(rest);
  j.event('AI_RESPONSE', { text: 'Sorry to hear that. Where is the vehicle right now?', stopped: null, inReplyTo: 'caller-turn', turn: 1 });
  j.aiLine('Sorry to hear that. Where is the vehicle right now?');
  j.callerLine('Okay.', turn);
  j.event('OVERLAP_DECIDED', { said: 'Okay.', by: 'word lists', decision: 'no reply', why: 'an acknowledgement' });
  return j;
}

/** A brief "uh-huh" under the reply: too short to pause for, so the reply plays straight through it. */
function talkedThrough(): Journal {
  const j = greeted();
  const [m1, m2, m3, m4] = replyUnderWay(j) as [string, string, string, string];
  j.wait(500).played(m1);
  j.wait(100).speechStarted();
  j.wait(200).speechStopped(200);
  j.event('HOLD_RESUMED', { via: 'speech_stopped', playedThrough: true, resumedMs: 0, nothingHeard: false });
  const turn = j.wait(20).turn('c2');
  j.wait(180).played(m2);
  j.wait(400).heardAs('c2', 'Uh-huh.');
  j.wait(100).played(m3);
  j.wait(500).played(m4);
  j.event('AI_RESPONSE', { text: 'Sorry to hear that. Where is the vehicle right now?', stopped: null, inReplyTo: 'caller-turn', turn: 1 });
  j.aiLine('Sorry to hear that. Where is the vehicle right now?');
  j.callerLine('Uh-huh.', turn);
  j.event('OVERLAP_DECIDED', { said: 'Uh-huh.', by: 'word lists', decision: 'no reply', why: 'an acknowledgement' });
  return j;
}

/** The caller takes the floor mid-reply: the reply is stopped, and their turn is answered. */
function interrupted(): Journal {
  const j = greeted();
  const [m1, m2, m3, m4] = replyUnderWay(j) as [string, string, string, string];
  j.wait(500).played(m1);
  j.wait(100).speechStarted();
  j.wait(400).in('twilio', 'media', { bytes: 160, rms: 2_000 });
  j.clear();
  j.played(m2, m3, m4);
  j.wait(350).in('twilio', 'media', { bytes: 160, rms: 2_000 });
  j.out('model', 'truncate', { itemId: 'a1', audioEndMs: 500 });
  j.clear();
  j.event('AI_RESPONSE', { text: 'Sorry to hear that. Where is the vehicle right now?', stopped: 'interrupted', heard: 'Sorry to', inReplyTo: 'caller-turn', turn: 1 });
  j.event('AI_INTERRUPTED', { heardMs: 500, text: 'Sorry to hear that. Where is the vehicle right now?', heard: 'Sorry to' });
  j.aiLine('Sorry to hear that. Where is the vehicle right now? [interrupted]');
  j.wait(1_200).speechStopped(1_950);
  const turn = j.wait(20).turn('c2');
  const state = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' }, meta: { callerTurn: turn } });
  j.wait(30).answer(state, { ended: false });
  j.wait(400).heardAs('c2', 'Wait, how much does this cost?');
  j.ask('caller-turn', '2');
  j.callerLine('Wait, how much does this cost?', turn);
  j.wait(600).started('r2', 'caller-turn', '2');
  const mark = j.wait(100).speak('a2', 'The team will go over pricing when they call you back.', 16_000);
  j.done('r2');
  j.wait(2_000).played(mark);
  j.event('AI_RESPONSE', { text: 'The team will go over pricing when they call you back.', stopped: null, inReplyTo: 'caller-turn', turn });
  j.aiLine('The team will go over pricing when they call you back.');
  return j;
}

/**
 * The caller's words arrive after the reply was asked for, and need a reply
 * of their own: the first reply is dropped unheard when it starts, and the
 * one asked for with their words is the one they hear. `leak`: how much of
 * the dropped reply's audio reaches Twilio all the same.
 */
function staleAndReplaced(options: { leak?: number; dropped?: boolean } = {}): Journal {
  const j = greeted();
  j.wait(400).speechStarted();
  j.wait(900).speechStopped(900);
  const turn = j.wait(20).turn('c1');
  const state = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' }, meta: { callerTurn: turn } });
  j.wait(30).answer(state, { ended: false });
  // The wait for the caller's words runs out: the reply is asked for without them.
  j.wait(470).timer('wordsWait');
  j.ask('caller-turn', '1');
  j.wait(150).heardAs('c1', 'Can you hear me?');
  j.out('model', 'addNote', { text: 'CALL STATE', pinned: true });
  j.ask('caller-words', '2');
  j.event('REPLY_REQUESTED', { reason: 'caller-words', said: 'Can you hear me?', superseded: 'asked' });
  j.callerLine('Can you hear me?', turn);
  j.wait(300).started('r1', 'caller-turn', '1');
  if (options.dropped !== false) j.out('model', 'cancelResponse', { keepQueued: true });
  j.wait(80).says('a1', 'What is wrong with the car?').audio('a1', 4_000);
  if (options.leak) j.send('a1', options.leak);
  j.done('r1', 'cancelled');
  j.wait(300).started('r2', 'caller-words', '2');
  const mark = j.wait(100).speak('a2', 'Yes, I can hear you. What is wrong with the car?', 16_000);
  j.done('r2');
  j.wait(2_000).played(mark);
  j.event('AI_RESPONSE', { text: 'Yes, I can hear you. What is wrong with the car?', stopped: null, inReplyTo: 'caller-words', turn });
  j.aiLine('Yes, I can hear you. What is wrong with the car?');
  return j;
}

/** The caller hangs up half-way through a reply. */
function hungUpMidReply(): Journal {
  const j = greeted();
  const [m1] = replyUnderWay(j) as [string, string, string, string];
  j.wait(500).played(m1);
  j.wait(300).torn();
  j.event('AI_RESPONSE', { text: 'Sorry to hear that. Where is the vehicle right now?', stopped: 'hangup', heard: 'Sorry to', inReplyTo: 'caller-turn', turn: 1 });
  j.aiLine('Sorry to hear that. Where is the vehicle right now? [call ended]');
  j.recordEnd();
  return j;
}

const rulesBroken = (entries: readonly JournalEntry[]) => [...new Set(checkInvariants(entries).map((v) => v.rule))];

describe('journals of calls that went as they should', () => {
  it.each([
    ['a whole call, with a filler, a recorded ack and a goodbye', normalCall],
    ['a reply paused for the caller and carried on', () => pausedAndResumed()],
    ['a brief "uh-huh" talked through', talkedThrough],
    ['a reply the caller interrupted', interrupted],
    ['a reply dropped as out of date and replaced', () => staleAndReplaced()],
    ['a hang-up in the middle of a reply', hungUpMidReply],
  ])('%s breaks no rule', (_name, build) => {
    const violations = checkInvariants(build().entries);
    expect(violations.map(describeViolation)).toEqual([]);
  });

  it('checks every rule by default, and only those asked for', () => {
    const j = normalCall();
    j.played('p999');
    expect(rulesBroken(j.entries)).toEqual(['marks']);
    expect(checkInvariants(j.entries, { skip: ['marks'] })).toEqual([]);
    expect(checkInvariants(j.entries, { only: ['dead-air', 'one-voice'] })).toEqual([]);
    expect(RULE_NAMES).toHaveLength(19);
  });

  it('reads a journal again once it has grown', () => {
    const j = normalCall();
    expect(checkInvariants(j.entries)).toEqual([]);
    j.wait(50).timer('filler');
    expect(rulesBroken(j.entries)).toEqual(['after-teardown']);
  });
});

describe('one voice at a time', () => {
  it('lets a reply start behind a filler that is still playing', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(1_100).timer('filler');
    j.filler('Mm-hm.');
    j.wait(50).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the vehicle?', 8_000);
    j.audio('a1', 4_000);
    j.send('a1', 4_000);
    expect(oneVoiceAtATime(j.entries)).toEqual([]);
  });

  it('lets two items of one reply follow each other', () => {
    const j = greeted();
    j.wait(1_000).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Got it.');
    j.speak('a2', 'Where is the vehicle?');
    expect(oneVoiceAtATime(j.entries)).toEqual([]);
  });

  it('takes a paused reply carried on after a clear, behind a filler carried on too, as the same voices continuing', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(1_100).timer('filler');
    const filler = j.filler('Mm-hm.');
    j.wait(100).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the vehicle?', 8_000);
    j.wait(100).speechStarted().clear();
    j.wait(300).send(filler.id, 2_400);
    j.send('a1', 8_000);
    j.event('HOLD_RESUMED', { pausedMs: 300, resumedMs: 1_300 });
    j.audio('a1', 4_000);
    j.send('a1', 4_000);
    expect(oneVoiceAtATime(j.entries)).toEqual([]);
  });

  it('catches a filler played in the middle of a reply', () => {
    const j = greeted();
    j.wait(1_000).started('r1', 'caller-turn', '1');
    const first = j.speak('a1', 'Where is', 4_000);
    j.wait(500).played(first);
    // The model is slow with the rest, the line is quiet, and a filler goes out; then the rest arrives.
    j.wait(700).timer('filler');
    j.filler('Mm-hm.');
    j.wait(30).says('a1', 'Where is the vehicle?').audio('a1', 4_000);
    j.send('a1', 4_000);
    const [found] = oneVoiceAtATime(j.entries);
    expect(found?.message).toContain('more of reply item a1 was sent after filler filler-1 had begun behind it');
    expect(found?.entries.map((e) => fields(e).item)).toEqual(['a1', 'filler-1', 'a1']);
  });

  it('catches the audio of an old reply arriving in the middle of a new one', () => {
    const j = greeted();
    j.wait(1_000).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the');
    j.done('r1', 'cancelled');
    j.started('r2', 'caller-words', '2');
    j.speak('a2', 'Yes, I can hear you.');
    j.audio('a1', 4_000);
    j.send('a1', 4_000);
    expect(oneVoiceAtATime(j.entries).map((v) => v.rule)).toEqual(['one-voice']);
  });

  it('catches a filler that begins while a reply is still playing', () => {
    const j = greeted();
    j.wait(1_000).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the vehicle right now?', 16_000);
    j.done('r1');
    j.wait(400).timer('stall');
    j.filler('One moment.');
    const [found] = oneVoiceAtATime(j.entries);
    expect(found?.message).toContain('filler filler-1 began while reply item a1 was still playing');
  });

  it('does not count audio the line was cleared of as still playing', () => {
    const j = greeted();
    j.wait(1_000).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the vehicle right now?', 16_000);
    j.out('model', 'truncate', { itemId: 'a1', audioEndMs: 0 });
    j.clear();
    j.wait(1_500).turn('c1');
    j.wait(1_100).timer('filler');
    j.filler('Mm-hm.');
    expect(oneVoiceAtATime(j.entries)).toEqual([]);
  });
});

describe('no dead air', () => {
  /** A turn, and then the next sign of life `ms` later. */
  function turnThen(ms: number, next: (j: Journal) => void): Journal {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(ms);
    next(j);
    // The caller's own audio keeps arriving: time passes in the journal.
    j.wait(DEFAULT_DEAD_AIR_MS + 1_000).in('twilio', 'media', { bytes: 160, rms: 10 });
    return j;
  }

  it('is satisfied by a reply within the bound, with or without a filler ahead of it', () => {
    const reply = (j: Journal) => j.started('r1', 'caller-turn', '1').speak('a1', 'Where is the vehicle?');
    expect(noDeadAir(turnThen(1_500, reply).entries)).toEqual([]);
    expect(noDeadAir(turnThen(1_100, (j) => reply(j.timer('filler').filler('Mm-hm.') && j.wait(900))).entries)).toEqual([]);
    // A reply that stalls is covered by a filler every five seconds, for as long as it takes.
    const stalled = turnThen(DEFAULT_DEAD_AIR_MS, (j) => {
      j.timer('stall').filler('One moment.');
      j.wait(DEFAULT_DEAD_AIR_MS).timer('stall').filler('Still with you.');
      reply(j.wait(3_000));
    });
    expect(noDeadAir(stalled.entries)).toEqual([]);
  });

  it('does not take a filler for an answer: the silence is counted again from it', () => {
    // "Mm-hm.", and then nothing: the reply it covered was stopped unheard, and none was asked for in its place.
    const j = turnThen(1_100, (journal) => journal.timer('filler').filler('Mm-hm.'));
    const [found] = noDeadAir(j.entries);
    expect(found?.message).toContain(`nothing reached the caller for ${DEFAULT_DEAD_AIR_MS + 1_000} ms after their turn c1`);
    expect(found?.entries[1]).toMatchObject({ source: 'twilio', name: 'media', data: { item: 'filler-1' } });
  });

  it('catches a turn met with silence: the reply stalled and nothing covered it', () => {
    const j = turnThen(16_000, (journal) => journal.started('r1', 'caller-turn', '1').speak('a1', 'Where is the vehicle?'));
    const [found] = noDeadAir(j.entries);
    expect(found?.rule).toBe('dead-air');
    expect(found?.message).toContain('nothing reached the caller for 16000 ms after their turn c1');
    expect(found?.entries[0]?.name).toBe('onCallerTurn');
  });

  it('takes the bound as an option', () => {
    const j = turnThen(1_500, (journal) => journal.started('r1', 'caller-turn', '1').speak('a1', 'Where is the vehicle?'));
    expect(noDeadAir(j.entries, { deadAirMs: 1_000 })).toHaveLength(1);
    expect(noDeadAir(j.entries, { deadAirMs: 1_500 })).toEqual([]);
  });

  it('is satisfied by a recorded decision that no reply is needed', () => {
    const thinking = turnThen(500, (j) => j.event('OVERLAP_DECIDED', { said: 'Um', decision: 'no reply', hesitation: true }));
    expect(noDeadAir(thinking.entries)).toEqual([]);
    const answer = turnThen(500, (j) => j.event('OVERLAP_DECIDED', { said: 'What?', decision: 'answer' }));
    expect(noDeadAir(answer.entries)).toHaveLength(1);
  });

  it('gives a caller who broke off mid-sentence their moment, and then counts again', () => {
    const waited = (replyAfter: number) =>
      turnThen(500, (j) => {
        j.event('OVERLAP_DECIDED', { said: 'I am on the', decision: 'wait', unfinished: true, waitMs: 1_200 });
        j.wait(replyAfter).started('r1', 'caller-turn', '1').speak('a1', 'Sorry, on the what?');
      });
    expect(noDeadAir(waited(1_200 + DEFAULT_DEAD_AIR_MS).entries)).toEqual([]);
    expect(noDeadAir(waited(1_200 + DEFAULT_DEAD_AIR_MS + 100).entries)).toHaveLength(1);
  });

  it('does not count the time the caller is speaking again, and hands the wait to their next turn', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(800).speechStarted();
    j.wait(9_000).speechStopped(9_000);
    j.wait(20).turn('c2');
    j.wait(1_000).started('r1', 'caller-turn', '1').speak('a1', 'Where is the vehicle?');
    expect(noDeadAir(j.entries)).toEqual([]);

    // They stop, no turn comes of it, and the line stays silent.
    const quiet = greeted();
    quiet.wait(1_000).turn('c1');
    quiet.wait(800).speechStarted();
    quiet.wait(9_000).speechStopped(9_000);
    quiet.wait(DEFAULT_DEAD_AIR_MS + 20).in('twilio', 'media', { bytes: 160, rms: 10 });
    expect(noDeadAir(quiet.entries)).toHaveLength(1);
  });

  it('counts from the end of a reply that was still playing when the turn ended', () => {
    // The reply plays on after the "uh-huh", and the decision that it needs no reply comes once it has ended.
    const j = talkedThrough();
    expect(noDeadAir(j.entries)).toEqual([]);

    const unanswered = greeted();
    const [m1, m2] = replyUnderWay(unanswered) as [string, string, string, string];
    unanswered.wait(500).played(m1);
    unanswered.wait(100).turn('c2');
    unanswered.wait(400).played(m2);
    // The old reply is not an answer to this turn: once it has played out, the silence is counted.
    unanswered.wait(DEFAULT_DEAD_AIR_MS + 1).in('twilio', 'media', { bytes: 160, rms: 10 });
    const [found] = noDeadAir(unanswered.entries);
    expect(found?.message).toContain(`nothing reached the caller for ${DEFAULT_DEAD_AIR_MS + 1} ms after their turn c2`);
  });

  it('does not take the start of a reply the gateway went on to stop for an answer', () => {
    // A third reply stopped for breaking a rule: its first words played, it was stopped, and nothing was asked for in its place.
    const stopped = (then: (j: Journal) => void) =>
      turnThen(1_500, (j) => {
        j.started('r1', 'caller-turn', '1').speak('a1', 'A driver will be');
        j.wait(200).out('model', 'truncate', { itemId: 'a1', audioEndMs: 150 });
        j.clear();
        then(j);
      });
    const [found] = noDeadAir(stopped(() => undefined).entries);
    expect(found?.rule).toBe('dead-air');
    expect(found?.message).toContain(`nothing reached the caller for ${DEFAULT_DEAD_AIR_MS + 1_000} ms`);
    // Counted from the stop, not from the turn.
    expect(found?.entries[1]).toMatchObject({ source: 'model', name: 'truncate' });

    // The reply asked for in its place answers the turn, if it comes in time.
    const recovered = (after: number) => stopped((j) => j.wait(after).done('r1', 'cancelled').started('r2', 'guardrail-recovery', '2').speak('a2', 'The team will go over that with you.'));
    expect(noDeadAir(recovered(2_000).entries)).toEqual([]);
    expect(noDeadAir(recovered(DEFAULT_DEAD_AIR_MS + 1).entries)).toHaveLength(1);
  });

  it('excuses a call that is ending, hung up, or whose journal stops first', () => {
    const ending = greeted();
    ending.wait(1_000).turn('c1');
    ending.wait(200).ending();
    ending.wait(9_000).in('twilio', 'media', { bytes: 160, rms: 10 });
    expect(noDeadAir(ending.entries)).toEqual([]);

    const hungUp = greeted();
    hungUp.wait(1_000).turn('c1');
    hungUp.wait(900).torn();
    hungUp.wait(9_000).recordEnd();
    expect(noDeadAir(hungUp.entries)).toEqual([]);

    const cutShort = greeted();
    cutShort.wait(1_000).turn('c1');
    cutShort.wait(DEFAULT_DEAD_AIR_MS).in('twilio', 'media', { bytes: 160, rms: 10 });
    expect(noDeadAir(cutShort.entries)).toEqual([]);
  });
});

describe('nothing after a stop', () => {
  it('catches audio still arriving for a stopped reply being sent on', () => {
    const j = interrupted();
    j.audio('a1', 4_000);
    j.send('a1', 4_000);
    const found = nothingAfterAStop(j.entries);
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toBe('audio of reply item a1 was sent after it was stopped');
    expect(found[0]?.entries.map((e) => e.name)).toEqual(['truncate', 'media']);
  });

  it('catches old audio coming back after a clear that nothing decided to carry on from', () => {
    const j = greeted();
    const [m1] = replyUnderWay(j) as [string, string, string, string];
    j.wait(500).played(m1);
    j.wait(100).speechStarted().clear();
    // Held back while paused; here it leaks out while the caller is still talking.
    j.wait(40).audio('a1', 4_000);
    j.send('a1', 4_000);
    const [found] = nothingAfterAStop(j.entries);
    expect(found?.message).toContain('audio of reply item a1 came back after the line was cleared, and no decision to carry on is in the trail');
    // A journal still settling may have the decision on its way.
    expect(nothingAfterAStop(j.entries, { complete: false })).toEqual([]);
  });

  it('wants a decision of its own for each clear, and not one that only played through', () => {
    const j = pausedAndResumed();
    expect(nothingAfterAStop(j.entries)).toEqual([]);
    // Paused a second time, and carried on with nothing in the trail to say so.
    j.wait(10).audio('a1', 4_000);
    j.send('a1', 4_000);
    j.wait(100).clear();
    j.wait(300).send('a1', 4_000);
    j.event('HOLD_RESUMED', { playedThrough: true });
    expect(nothingAfterAStop(j.entries)).toHaveLength(1);
  });

  it('lets a new reply follow a clear with no decision at all', () => {
    expect(nothingAfterAStop(interrupted().entries)).toEqual([]);
  });

  /** A question is half heard when the model starts a second reply by itself, which is stopped two words in: the clear takes the rest of the question with it. */
  function stoppedBehindAQuestion(): Journal {
    const j = greeted();
    const [m1, m2] = replyUnderWay(j) as [string, string, string, string];
    j.wait(500).played(m1);
    j.wait(500).played(m2);
    j.started('r2', undefined);
    j.wait(50).says('a2', "That'll be about $95");
    j.out('model', 'cancelResponse', { keepQueued: false });
    j.out('model', 'truncate', { itemId: 'a2', audioEndMs: 0 });
    j.clear();
    return j;
  }

  it('lets the lines a stop of one reply cut off be sent again, when the trail records that reply as stopped by a live check', () => {
    for (const stopped of ['guardrail', 'redirected']) {
      const j = stoppedBehindAQuestion();
      // The other half of the question, sent again behind the clear.
      const rest = j.send('a1', 8_000);
      j.event('AI_RESPONSE', { text: "That'll be about $95", stopped, heard: '', inReplyTo: 'not requested', turn: 1 });
      j.wait(1_000).played(rest);
      expect(nothingAfterAStop(j.entries), stopped).toEqual([]);
    }
  });

  it('still catches old audio coming back after a clear when the only stop on record is an interruption, or none is', () => {
    const cutOff = stoppedBehindAQuestion();
    cutOff.send('a1', 8_000);
    cutOff.event('AI_RESPONSE', { text: "That'll be about $95", stopped: 'interrupted', heard: '', inReplyTo: 'not requested', turn: 1 });
    expect(nothingAfterAStop(cutOff.entries).map((found) => found.message)).toEqual([
      'audio of reply item a1 came back after the line was cleared, and no decision to carry on is in the trail',
    ]);

    const unrecorded = stoppedBehindAQuestion();
    unrecorded.send('a1', 8_000);
    expect(nothingAfterAStop(unrecorded.entries)).toHaveLength(1);
  });

  it('never lets the stopped reply itself come back, whatever the trail records', () => {
    const j = stoppedBehindAQuestion();
    j.send('a1', 8_000);
    j.event('AI_RESPONSE', { text: "That'll be about $95", stopped: 'guardrail', heard: '', inReplyTo: 'not requested', turn: 1 });
    j.audio('a2', 4_000);
    j.send('a2', 4_000);
    expect(nothingAfterAStop(j.entries).map((found) => found.message)).toEqual(['audio of reply item a2 was sent after it was stopped']);
  });

  it('catches a filler sent again after the trail recorded it as cut off', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(1_100).timer('filler');
    const filler = j.filler('One moment.', 8_000);
    j.wait(200).speechStarted();
    j.wait(700).clear();
    j.event('AI_RESPONSE', { text: 'One moment.', stopped: 'interrupted', filler: true });
    j.wait(2_000).clear();
    j.wait(300).send(filler.id, 6_000);
    j.event('HOLD_RESUMED', { pausedMs: 300, resumedMs: 750 });
    const [found] = nothingAfterAStop(j.entries);
    expect(found?.message).toBe('audio of filler filler-1 was sent after the trail recorded it as stopped');
  });
});

describe('only a goodbye after ending begins', () => {
  /** The backend takes the caller's yes and ends the call while a reply asked for earlier has yet to start. */
  function endingWithAReplyOnItsWay(heard: boolean): Journal {
    const j = greeted();
    plainTurn(j, 1, 'It is a blue Honda Civic.', 'So that is a blue Honda Civic at exit 12. Were those details right?');
    j.wait(500).turn('c2');
    j.ask('caller-turn', '2');
    j.wait(300).heardAs('c2', 'Yes.');
    j.callerLine('Yes.', 2);
    j.ending();
    j.ask('confirmed-goodbye', '3');
    j.wait(200).started('r2', 'caller-turn', '2');
    if (heard) j.speak('a2', 'Were those details right?');
    else j.out('model', 'cancelResponse', { keepQueued: true });
    j.done('r2', heard ? 'completed' : 'cancelled');
    j.wait(200).started('r3', 'confirmed-goodbye', '3');
    const goodbye = j.speak('a3', 'Thanks. Goodbye.', 8_000);
    j.done('r3');
    j.wait(1_000).played(goodbye).hangUp();
    return j;
  }

  it('lets the goodbye be heard, and a reply dropped unheard', () => {
    expect(onlyAGoodbyeHeardAfterEnding(endingWithAReplyOnItsWay(false).entries)).toEqual([]);
  });

  it('catches a question played just before the line closed', () => {
    const [found] = onlyAGoodbyeHeardAfterEnding(endingWithAReplyOnItsWay(true).entries);
    expect(found?.rule).toBe('after-ending');
    expect(found?.message).toBe('a reply that is not the goodbye (caller-turn) was heard after the call had begun ending');
  });

  it('lets a reply already under way when ending began play out', () => {
    const j = greeted();
    j.wait(1_000).started('r1', 'caller-turn', '1');
    j.speak('a1', 'One more thing:');
    j.ending();
    j.audio('a1', 4_000);
    j.send('a1', 4_000);
    j.speak('a1b', 'stay safe.');
    expect(onlyAGoodbyeHeardAfterEnding(j.entries)).toEqual([]);
  });

  it('catches a filler that begins after ending began, and a reply the model started on its own', () => {
    const j = greeted();
    j.wait(1_000).ending();
    j.wait(1_100).timer('filler');
    j.filler('Mm-hm.');
    j.wait(900).started('r1', undefined);
    j.speak('a1', 'Is there anything else?');
    expect(onlyAGoodbyeHeardAfterEnding(j.entries).map((v) => v.message)).toEqual([
      'filler filler-1 began after the call had begun ending',
      'a reply that is not the goodbye (not requested) was heard after the call had begun ending',
    ]);
  });

  it('reads the ending from the trail when the note itself is not in the journal', () => {
    const j = greeted();
    j.wait(1_000).event('MODEL_NOTE', { kind: 'state', pinned: true, action: 'CLOSE' });
    j.wait(100).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the vehicle?');
    expect(onlyAGoodbyeHeardAfterEnding(j.entries)).toHaveLength(1);
  });

  it('catches a reply that is not the goodbye being asked for once the call is ending', () => {
    const j = greeted();
    j.wait(1_000).ending();
    j.ask('confirmed-goodbye', '1');
    j.out('model', 'submitToolResults', { results: [], request: null });
    expect(onlyAGoodbyeAskedAfterEnding(j.entries)).toEqual([]);

    j.out('model', 'submitToolResults', { results: [], note: 'CALL STATE', request: { reason: 'tool-results', tag: '2' } });
    j.ask('retry', '3');
    j.ask('retry-goodbye', '4');
    expect(onlyAGoodbyeAskedAfterEnding(j.entries).map((v) => v.message)).toEqual([
      'a reply that is not the goodbye (tool-results) was asked for after the call had begun ending',
      'a reply that is not the goodbye (retry) was asked for after the call had begun ending',
    ]);
  });
});

describe('one goodbye', () => {
  /** A goodbye, and then a second one asked for by a retry timer left armed from a reply that failed earlier. */
  function twoGoodbyes(first: { status?: string; stopped?: boolean } = {}): Journal {
    const j = greeted();
    j.wait(1_000).ending();
    j.ask('tool-results-goodbye', '1');
    j.wait(150).started('r1', 'tool-results-goodbye', '1');
    const goodbye = j.speak('a1', 'You are all set. Take care.', 16_000);
    j.wait(500).timer('retry');
    j.ask('retry-goodbye', '2');
    if (first.stopped) {
      j.out('model', 'truncate', { itemId: 'a1', audioEndMs: 500 });
      j.clear();
    }
    j.done('r1', first.status ?? 'completed');
    if (!first.stopped) j.wait(1_500).played(goodbye);
    j.wait(300).started('r2', 'retry-goodbye', '2');
    const again = j.speak('a2', 'Thanks for calling. Take care.', 16_000);
    j.done('r2');
    j.wait(2_000).played(again).hangUp();
    return j;
  }

  it('catches the caller being told goodbye twice', () => {
    const [found] = oneGoodbye(twoGoodbyes().entries);
    expect(found?.rule).toBe('one-goodbye');
    expect(found?.message).toBe('a second reply (retry-goodbye) was heard after the goodbye (tool-results-goodbye) had been said');
    expect(found?.entries.map((e) => e.name)).toEqual(['onResponseStarted', 'onResponseDone', 'onResponseStarted', 'media']);
  });

  it('lets a goodbye that failed, or was stopped, be said again', () => {
    expect(oneGoodbye(twoGoodbyes({ status: 'failed' }).entries)).toEqual([]);
    expect(oneGoodbye(twoGoodbyes({ stopped: true }).entries)).toEqual([]);
    expect(oneGoodbye(normalCall().entries)).toEqual([]);
  });
});

describe('transcript in speaking order', () => {
  it('catches a caller line whose words came after the wait for them, written at the end without its turn', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.ask('caller-turn', '1');
    j.wait(600).started('r1', 'caller-turn', '1');
    const mark = j.speak('a1', 'You are all set. Take care.');
    j.done('r1');
    j.wait(500).played(mark);
    // The line's eight seconds run out: it is dropped, and the reply's line is free to be written.
    j.wait(6_900).timer('line');
    j.event('TRANSCRIPT_DROPPED', { speaker: 'customer', reason: 'timeout', turn: 1 });
    j.aiLine('You are all set. Take care.');
    // Then the words arrive after all, and are written where the transcript has got to.
    j.wait(300).heardAs('c1', 'Yes, that is right.');
    j.callerLine('Yes, that is right.', undefined);
    const [found] = transcriptInSpeakingOrder(j.entries);
    expect(found?.message).toContain('a caller line spoken earlier was written after one spoken later');
    expect(found?.entries[0]?.name).toBe('onCallerTurn');
  });

  it('catches a reply written ahead of the caller line it answers, whose words came late', () => {
    const j = greeted();
    const turn = j.wait(1_000).turn('c1');
    j.ask('caller-turn', '1');
    j.wait(600).started('r1', 'caller-turn', '1');
    const mark = j.speak('a1', 'Where is the vehicle right now?');
    j.done('r1');
    j.wait(500).played(mark);
    // The reply has played before the caller's words are transcribed: it must wait for their line.
    j.aiLine('Where is the vehicle right now?');
    j.wait(2_000).heardAs('c1', 'My car broke down.');
    j.callerLine('My car broke down.', turn);
    const [found] = transcriptInSpeakingOrder(j.entries);
    expect(found?.rule).toBe('transcript-order');
    expect(found?.message).toContain('a caller line spoken earlier was written after one spoken later');
    expect(found?.entries.map((e) => e.name)).toEqual(['onCallerTurn', 'onSpokenText', 'callSession.appendAiTranscriptLine', 'callSession.applyIntakeOperation']);
  });

  it('catches a filler written after the reply it played ahead of', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.callerLine('My car broke down.', 1);
    j.wait(1_100).timer('filler');
    const filler = j.filler('Mm-hm.');
    j.wait(100).started('r1', 'caller-turn', '1');
    const mark = j.speak('a1', 'Where is the vehicle right now?');
    j.done('r1');
    j.wait(1_000).played(filler.mark, mark);
    j.aiLine('Where is the vehicle right now?');
    j.aiLine('Mm-hm.');
    expect(transcriptInSpeakingOrder(j.entries)).toHaveLength(1);
  });

  it('places a stopped line by its words, whatever it is marked with', () => {
    expect(transcriptInSpeakingOrder(interrupted().entries)).toEqual([]);
    expect(transcriptInSpeakingOrder(hungUpMidReply().entries)).toEqual([]);
  });

  it('takes two lines with the same words in the order they were said', () => {
    const j = greeted();
    plainTurn(j, 1, 'Hello?', 'Where is the vehicle right now?');
    plainTurn(j, 2, 'Sorry?', 'Where is the vehicle right now?');
    expect(transcriptInSpeakingOrder(j.entries, { strictTranscript: true })).toEqual([]);
  });

  it('places a caller line written without its turn by its words', () => {
    const j = greeted();
    plainTurn(j, 1, 'My car broke down.', 'Where is the vehicle right now?');
    j.wait(500).heardAs('c2', 'Exit 12.');
    j.turn('c2');
    j.callerLine('Exit 12.', undefined);
    expect(transcriptInSpeakingOrder(j.entries)).toEqual([]);
  });

  it('does not place a recorded line at a dropped reply that had the same words', () => {
    // The reply asked for without the caller's words is dropped as it starts, having got as far as "Alright.";
    // the recorded ack played later says "Alright." too, and is written where it was played.
    const j = greeted();
    j.wait(400).speechStarted();
    j.wait(900).speechStopped(900);
    const turn = j.wait(20).turn('c1');
    j.ask('caller-turn', '1');
    j.wait(150).heardAs('c1', 'Can you hear me?');
    j.ask('caller-words', '2');
    j.callerLine('Can you hear me?', turn);
    j.wait(300).started('r1', 'caller-turn', '1');
    j.out('model', 'cancelResponse', { keepQueued: true });
    j.wait(80).says('a1', 'Alright.').audio('a1', 3_200);
    j.done('r1', 'cancelled');
    j.wait(300).started('r2', 'caller-words', '2');
    const mark = j.wait(100).speak('a2', 'Yes, I can hear you.', 8_000);
    j.done('r2');
    j.wait(1_000).played(mark);
    j.aiLine('Yes, I can hear you.');
    const ack = j.wait(500).filler('Alright.', 3_200, 'detail');
    j.wait(400).played(ack.mark);
    j.aiLine('Alright.');
    expect(transcriptInSpeakingOrder(j.entries).map(describeViolation)).toEqual([]);

    // The same line written when nothing was dropped is out of order, and still caught.
    const kept = j.entries.filter((entry) => entry.name !== 'cancelResponse').map((entry, seq) => ({ ...entry, seq }));
    expect(transcriptInSpeakingOrder(kept)).toHaveLength(1);
  });

  it('leaves out a line it cannot place, unless told to report it', () => {
    const j = greeted();
    j.aiLine('Nobody said this.');
    expect(transcriptInSpeakingOrder(j.entries)).toEqual([]);
    expect(transcriptInSpeakingOrder(j.entries, { strictTranscript: true })[0]?.message).toContain('matches nothing the journal shows was said: "Nobody said this."');
  });
});

describe('a superseded reply is never heard', () => {
  it('catches the audio of a dropped reply reaching the caller', () => {
    const j = staleAndReplaced({ leak: 4_000 });
    const [found] = supersededNeverHeard(j.entries);
    expect(found?.rule).toBe('superseded-heard');
    expect(found?.message).toBe('audio of a reply the gateway had dropped as out of date (caller-turn) was sent to the caller');
    expect(found?.entries.map((e) => e.name)).toEqual(['onResponseStarted', 'cancelResponse', 'media']);
  });

  it('catches a replaced reply that was never dropped at all: the check on its number is gone', () => {
    const j = staleAndReplaced({ leak: 4_000, dropped: false });
    const [found] = supersededNeverHeard(j.entries);
    expect(found?.message).toContain("a reply (caller-turn, number 1) was heard although one asked for with the caller's words had replaced it before it started");
    expect(found?.entries.map((e) => e.name)).toEqual(['requestResponse', 'onResponseStarted', 'media']);
  });

  it('lets a reply be heard that started before the one asked for with the caller’s words', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.ask('caller-turn', '1');
    j.wait(300).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the vehicle?');
    j.ask('caller-words', '2');
    j.audio('a1', 4_000);
    j.send('a1', 4_000);
    j.done('r1');
    j.started('r2', 'caller-words', '2');
    j.speak('a2', 'Yes, I can hear you.');
    expect(supersededNeverHeard(j.entries)).toEqual([]);
  });

  it('catches audio held back during a pause being sent for a reply dropped meanwhile', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.ask('caller-turn', '1');
    j.wait(300).started('r1', 'caller-turn', '1');
    // The caller speaks before any of it is heard: it is held back.
    j.speechStarted().clear();
    j.says('a1', 'Where is the vehicle?').audio('a1', 4_000);
    // Their yes is taken by the backend and the call ends: the reply under way is dropped.
    j.ending();
    j.out('model', 'cancelResponse', { keepQueued: true });
    j.ask('confirmed-goodbye', '2');
    // The pause ends and what was held back goes out.
    j.wait(300).speechStopped(300);
    j.send('a1', 4_000);
    expect(supersededNeverHeard(j.entries).map((v) => v.rule)).toEqual(['superseded-heard']);
  });
});

describe('nothing after teardown', () => {
  it('lets the backend be written to after the line has gone, and late inputs arrive', () => {
    const j = hungUpMidReply();
    j.wait(300).heardAs('c9', 'Hello?');
    j.audio('a1', 4_000);
    j.out('twilio', 'close', {});
    expect(nothingAfterTeardown(j.entries)).toEqual([]);
  });

  it('catches a timer firing after teardown, once for each timer', () => {
    const j = hungUpMidReply();
    j.wait(700).timer('filler');
    j.wait(4_000).timer('stall');
    j.wait(5_000).timer('stall');
    expect(nothingAfterTeardown(j.entries).map((v) => v.message)).toEqual([
      'the filler timer fired after the call was torn down',
      'the stall timer fired after the call was torn down',
    ]);
  });

  it('catches audio sent to Twilio and a reply asked of the model after teardown', () => {
    const j = hungUpMidReply();
    j.audio('a1', 4_000);
    j.send('a1', 4_000);
    j.ask('tool-results', '2');
    expect(nothingAfterTeardown(j.entries).map((v) => v.message)).toEqual([
      'a media was sent to Twilio after the call was torn down',
      'a mark was sent to Twilio after the call was torn down',
      'requestResponse was asked of the model after the call was torn down',
    ]);
  });

  it('takes Twilio’s stop as teardown too', () => {
    const j = greeted();
    j.wait(1_000).in('twilio', 'stop', {});
    j.out('model', 'close', {});
    j.wait(7_000).timer('noInput');
    expect(nothingAfterTeardown(j.entries)).toHaveLength(1);
  });

  it('has nothing to say about a call that is still going', () => {
    const j = greeted();
    j.wait(7_000).timer('noInput');
    expect(nothingAfterTeardown(j.entries)).toEqual([]);
  });
});

describe('every collaborator call gets a result', () => {
  it('catches a call that never came back', () => {
    const j = greeted();
    j.call('callSession.applyIntakeOperation', { op: { kind: 'state' } });
    j.wait(60_000).in('twilio', 'media', { bytes: 160, rms: 10 });
    const [found] = everyCallAnswered(j.entries);
    expect(found?.message).toBe('callSession.applyIntakeOperation was never answered');
    expect(everyCallAnswered(j.entries, { complete: false })).toEqual([]);
  });

  it('catches a call answered twice, a result for no call, and a result under another name', () => {
    const j = greeted();
    const state = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' } });
    j.answer(state).answer(state);
    j.in('result', 'callSession.logCallEvent', { of: 9_999, value: null });
    const judged = j.call('judge.judgeOverlap', { spoken: 'okay' });
    j.in('result', 'callSession.judgeReply', { of: judged.seq, value: null });
    expect(everyCallAnswered(j.entries, { complete: false }).map((v) => v.message)).toEqual([
      'callSession.applyIntakeOperation was answered twice',
      'a result of callSession.logCallEvent answers no call made before it (of: 9999)',
      'a result named callSession.judgeReply answers a call to judge.judgeOverlap',
    ]);
  });

  it('takes a call that failed as answered', () => {
    const j = greeted();
    const state = j.call('callSession.applyIntakeOperation', { op: { kind: 'state' } });
    j.in('result', state.name, { of: state.seq, error: 'the database is away' });
    expect(everyCallAnswered(j.entries)).toEqual([]);
  });
});

describe('marks', () => {
  it('lets the marks of cleared audio be echoed after the clear, and a mark never be echoed', () => {
    const j = greeted();
    const a = j.send('a1');
    const b = j.send('a1');
    j.send('a1');
    j.clear().played(a, b);
    expect(marksEchoedOnce(j.entries)).toEqual([]);
  });

  it('catches a mark echoed that was never sent, and one echoed twice', () => {
    const j = greeted();
    const a = j.send('a1');
    j.played(a, 'p77', a);
    j.in('twilio', 'mark', { name: null });
    expect(marksEchoedOnce(j.entries).map((v) => v.message)).toEqual([
      'Twilio echoed a mark that was never sent (p77)',
      `Twilio echoed the mark ${a} twice`,
      'Twilio echoed a mark that was never sent (no name)',
    ]);
  });

  it('catches a mark echoed before it was sent, and a name sent twice', () => {
    const j = greeted();
    j.played('p2');
    j.send('a1');
    j.out('twilio', 'mark', { name: 'p2' });
    expect(marksEchoedOnce(j.entries).map((v) => v.message)).toEqual(['Twilio echoed a mark that was never sent (p2)', 'the mark p2 was sent twice']);
  });
});

describe('nothing said twice', () => {
  it('lets a paused reply carry on with exactly what was not heard', () => {
    expect(nothingSaidTwice(pausedAndResumed(8_000).entries)).toEqual([]);
  });

  it('catches a paused reply starting again from the beginning', () => {
    const [found] = nothingSaidTwice(pausedAndResumed(16_000).entries);
    expect(found?.rule).toBe('said-twice');
    expect(found?.message).toContain('reply item a1 holds 2000 ms of audio; 1000 ms of it had been heard, and 2000 ms has been sent since the line was last cleared');
  });

  it('does not count as heard a mark echoed for audio the clear discarded', () => {
    const j = greeted();
    const [m1, m2, m3, m4] = replyUnderWay(j) as [string, string, string, string];
    j.wait(500).played(m1);
    j.wait(100).speechStarted().clear();
    j.played(m2, m3, m4);
    // Half a second was heard: a second and a half is still to be said.
    j.wait(300).send('a1', 12_000);
    j.event('HOLD_RESUMED', { pausedMs: 300, resumedMs: 1_500 });
    expect(nothingSaidTwice(j.entries)).toEqual([]);
  });

  it('catches more audio sent than the model produced', () => {
    const j = greeted();
    j.wait(1_000).started('r1', 'caller-turn', '1');
    j.says('a1', 'Where is the vehicle?').audio('a1', 4_000);
    j.send('a1', 4_000);
    j.send('a1', 4_000);
    expect(nothingSaidTwice(j.entries)[0]?.message).toContain('part of it is being said again, or was never produced');
  });

  it('catches a filler played again in full after a pause, by the length the bank gave or by what was first sent', () => {
    const play = (known: boolean) => {
      const j = greeted();
      j.wait(1_000).turn('c1');
      j.wait(1_100).timer('filler');
      if (known) j.did('fillers.next', { kind: 'turn' }, { text: 'One moment.', audio: { bytes: 8_000 } });
      const first = j.send('filler-1', 4_000);
      const second = j.send('filler-1', 4_000);
      j.wait(500).played(first);
      j.wait(100).speechStarted().clear();
      j.played(second);
      j.wait(300).send('filler-1', 8_000);
      j.event('HOLD_RESUMED', { pausedMs: 300, resumedMs: 1_000 });
      return j;
    };
    expect(nothingSaidTwice(play(true).entries).map((v) => v.rule)).toEqual(['said-twice']);
    expect(nothingSaidTwice(play(false).entries).map((v) => v.rule)).toEqual(['said-twice']);
  });
});

describe('a filler is not played just ahead of the reply', () => {
  /** A turn, a reply asked for `askedAfter` ms into it, and the filler timer firing `fillerAfter` ms into it. */
  function fillerAt(askedAfter: number, fillerAfter: number, timer = 'filler'): Journal {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(askedAfter).ask('caller-turn', '1');
    j.wait(fillerAfter - askedAfter).timer(timer);
    j.filler('Mm-hm.');
    j.wait(60).started('r1', 'caller-turn', '1');
    j.speak('a1', 'Where is the vehicle?');
    return j;
  }

  it('catches a filler played 670 ms after the reply was asked for', () => {
    const [found] = fillerNotAheadOfReply(fillerAt(430, 1_100).entries);
    expect(found?.rule).toBe('filler-ahead-of-reply');
    expect(found?.message).toContain('filler filler-1 was played 670 ms after a reply was asked for');
    expect(found?.entries.map((e) => e.name)).toEqual(['requestResponse', 'filler', 'media']);
  });

  it('lets a filler play once the reply has had its 1.2 s to start', () => {
    expect(fillerNotAheadOfReply(fillerAt(430, 1_630).entries)).toEqual([]);
    expect(fillerNotAheadOfReply(fillerAt(430, 1_100).entries, { fillerAfterRequestMs: 600 })).toEqual([]);
  });

  it('leaves alone the filler for a stalled reply and the recorded ack for a silent save', () => {
    expect(fillerNotAheadOfReply(fillerAt(4_500, 5_000, 'stall').entries)).toEqual([]);
    expect(fillerNotAheadOfReply(normalCall().entries)).toEqual([]);
  });

  it('does not count a reply that is done, or one asked for before the caller’s turn', () => {
    const j = greeted();
    j.wait(1_000).ask('silence-check', '1');
    j.wait(100).turn('c1');
    j.wait(300).ask('caller-turn', '2');
    j.wait(100).started('r2', 'caller-turn', '2');
    j.wait(100).done('r2', 'completed', [{ callId: 't1', name: 'get_business_info', arguments: '{}' }]);
    j.wait(600).timer('filler');
    j.filler('Mm-hm.');
    expect(fillerNotAheadOfReply(j.entries)).toEqual([]);
  });
});

describe('the line closes after the goodbye', () => {
  /** A call that ends with a goodbye heard in full; `then` says what follows it. */
  function goodbyeHeard(then: (j: Journal) => void): Journal {
    const j = greeted();
    plainTurn(j, 1, 'Yes, that is right.', 'Great.', 4_000);
    j.wait(100).ending();
    j.ask('confirmed-goodbye', '2');
    j.wait(400).started('r2', 'confirmed-goodbye', '2');
    const goodbye = j.speak('a2', 'Thanks. Goodbye.', 8_000);
    j.done('r2');
    j.wait(1_000).played(goodbye);
    then(j);
    return j;
  }

  it('is satisfied by a line closed as the goodbye finishes', () => {
    expect(lineClosesAfterGoodbye(goodbyeHeard((j) => j.hangUp()).entries)).toEqual([]);
    expect(lineClosesAfterGoodbye(normalCall().entries)).toEqual([]);
  });

  it('catches a line held open after the goodbye by a reply still counted as owed', () => {
    const j = goodbyeHeard((journal) => {
      // Tool results asked for a reply that is dropped when it starts: nothing closes the line until the backstop.
      journal.wait(50).started('r3', 'tool-results', '3');
      journal.out('model', 'cancelResponse', { keepQueued: true });
      journal.done('r3', 'cancelled');
      journal.wait(18_500).timer('end');
      journal.hangUp();
    });
    const [found] = lineClosesAfterGoodbye(j.entries);
    expect(found?.rule).toBe('line-left-open');
    expect(found?.message).toBe('the goodbye had played in full and the line was still open 2000 ms later');
  });

  it('says nothing while the journal has not run past the bound, or when the caller spoke over the goodbye', () => {
    expect(lineClosesAfterGoodbye(goodbyeHeard((j) => j.wait(1_500).in('twilio', 'media', { bytes: 160, rms: 10 })).entries)).toEqual([]);
    const spoke = goodbyeHeard((j) => {
      j.wait(100).speechStarted();
      j.wait(9_000).in('twilio', 'media', { bytes: 160, rms: 10 });
    });
    expect(lineClosesAfterGoodbye(spoke.entries)).toEqual([]);
  });

  it('catches a line still open past the backstop, with no goodbye heard at all', () => {
    const j = greeted();
    j.wait(1_000).ending();
    j.ask('silence-goodbye', '1');
    j.wait(20_001).in('twilio', 'media', { bytes: 160, rms: 10 });
    const [found] = lineClosesAfterGoodbye(j.entries);
    expect(found?.message).toBe('the line was still open 20000 ms after the call began ending');

    const closed = greeted();
    closed.wait(1_000).ending();
    closed.wait(20_000).timer('end');
    closed.hangUp();
    expect(lineClosesAfterGoodbye(closed.entries)).toEqual([]);
  });
});

describe('every caller line is accounted for', () => {
  it('is satisfied by a line written, or dropped with a reason in the trail', () => {
    const j = greeted();
    plainTurn(j, 1, 'My car broke down.', 'Where is the vehicle right now?');
    j.wait(500).turn('c2');
    j.wait(8_000).timer('line');
    j.event('TRANSCRIPT_DROPPED', { speaker: 'customer', reason: 'timeout', turn: 2 });
    j.torn().recordEnd();
    expect(callerLinesAccountedFor(j.entries)).toEqual([]);
  });

  it('catches a caller line that is in neither the transcript nor the trail', () => {
    const j = greeted();
    plainTurn(j, 1, 'My car broke down.', 'Where is the vehicle right now?');
    j.wait(500).turn('c2');
    j.wait(400).heardAs('c2', 'Exit 12.');
    j.wait(300).torn().recordEnd();
    const [found] = callerLinesAccountedFor(j.entries);
    expect(found?.rule).toBe('caller-line-lost');
    expect(found?.message).toBe("the caller's line on turn 2 is not in the transcript, and the trail does not say why");
  });

  it('catches a caller line written twice', () => {
    const j = greeted();
    plainTurn(j, 1, 'My car broke down.', 'Where is the vehicle right now?');
    j.callerLine('My car broke down.', 1);
    j.torn().recordEnd();
    expect(callerLinesAccountedFor(j.entries)[0]?.message).toBe("the caller's line on turn 1 was written to the transcript twice");
  });

  it('waits for the call to be over and its ending recorded', () => {
    const j = greeted();
    j.wait(500).turn('c1');
    expect(callerLinesAccountedFor(j.entries)).toEqual([]);
    j.torn();
    expect(callerLinesAccountedFor(j.entries)).toEqual([]);
    j.recordEnd();
    expect(callerLinesAccountedFor(j.entries)).toHaveLength(1);
    expect(callerLinesAccountedFor(j.entries, { complete: false })).toEqual([]);
  });
});

describe('nothing starts on top of the caller', () => {
  /** `ms` of the caller's voice, as the frames Twilio sends: 20 ms each. */
  const voice = (j: Journal, ms: number, rms = 2_000) => {
    for (let at = 0; at < ms; at += 20) j.wait(20).in('twilio', 'media', { bytes: 160, rms });
  };

  /** The check-in is asked for just as the caller begins to speak: it starts after they have, and nothing holds it back. */
  function startsOverThem(then: (j: Journal) => void): Journal {
    const j = greeted();
    j.wait(7_000).timer('noInput');
    j.ask('silence-check', '1');
    j.wait(100).speechStarted();
    voice(j, 200);
    j.started('r1', 'silence-check', '1');
    voice(j, 400);
    j.speak('a1', 'Still there?', 4_800);
    then(j);
    return j;
  }

  it('catches a reply that begins while the caller is speaking and plays on over them', () => {
    const j = startsOverThem((journal) => voice(journal, 600));
    const [found] = nothingStartsOverTheCaller(j.entries);
    expect(found?.rule).toBe('starts-over-caller');
    expect(found?.message).toContain('reply item a1 began while the caller was speaking, and played over 500 ms of their speech');
    expect(found?.entries.map((entry) => entry.name)).toEqual(['onSpeechStarted', 'media', 'media']);
    expect(nothingStartsOverTheCaller(j.entries)).toHaveLength(1);
  });

  it('catches a filler that begins over the caller too', () => {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(800).speechStarted();
    voice(j, 300);
    j.timer('filler').filler('Mm-hm.');
    voice(j, 700);
    expect(nothingStartsOverTheCaller(j.entries)[0]?.message).toContain('filler filler-1 began while the caller was speaking');
  });

  it('lets a reply start on the caller\'s last word, or be paused as soon as it has started', () => {
    // They stop 200 ms after it starts; the model reports the end of their speech half a second later.
    const lastWord = startsOverThem((j) => {
      voice(j, 200);
      voice(j, 500, 10);
      j.speechStopped(1_400);
    });
    expect(nothingStartsOverTheCaller(lastWord.entries)).toEqual([]);

    // The hold pauses it 300 ms in: the line is cleared, and the caller goes on.
    const paused = startsOverThem((j) => {
      voice(j, 300);
      j.clear();
      voice(j, 2_000);
    });
    expect(nothingStartsOverTheCaller(paused.entries)).toEqual([]);
  });

  it('is not about a reply that was already playing when the caller spoke up, and takes its bounds as options', () => {
    expect(nothingStartsOverTheCaller(talkedThrough().entries)).toEqual([]);
    expect(nothingStartsOverTheCaller(pausedAndResumed().entries)).toEqual([]);

    const j = startsOverThem((journal) => voice(journal, 300));
    expect(nothingStartsOverTheCaller(j.entries)).toEqual([]);
    expect(nothingStartsOverTheCaller(j.entries, { overCallerMs: 300 })).toHaveLength(1);
    // Sound too quiet to be a voice is not the caller speaking.
    expect(nothingStartsOverTheCaller(j.entries, { overCallerMs: 300, voicedRms: 5_000 })).toEqual([]);
  });

  it('stops counting once the call is torn down', () => {
    const j = startsOverThem((journal) => {
      voice(journal, 200);
      journal.torn();
      voice(journal, 800);
    });
    expect(nothingStartsOverTheCaller(j.entries)).toEqual([]);
  });
});

describe('heard to the end means played to the end', () => {
  /**
   * A filler is still playing when the reply behind it is stopped for
   * breaking a rule. Stopping the reply clears the line, the filler with it;
   * Twilio sends the filler's mark back, and the gateway counts it as heard.
   */
  function fillerCutByAStop(playedMs: number): Journal {
    const j = greeted();
    j.wait(1_000).turn('c1');
    j.wait(1_100).timer('filler');
    const filler = j.filler('One moment.', 4_000);
    j.wait(playedMs).started('r1', 'caller-turn', '1');
    j.says('a1', "That'll be about $95");
    j.out('model', 'truncate', { itemId: 'a1', audioEndMs: 0 });
    j.clear();
    j.event('AI_RESPONSE', { text: "That'll be about $95", stopped: 'guardrail', heard: '', turn: 1 });
    j.wait(10).played(filler.mark);
    j.event('AI_RESPONSE', { text: 'One moment.', stopped: null, heardMs: 500, audioMs: 500, filler: true, turn: 1 });
    return j;
  }

  it('catches a filler cut off by the stop of another reply and recorded as heard in full', () => {
    const [found] = heardInFullWasPlayed(fillerCutByAStop(200).entries);
    expect(found?.rule).toBe('heard-in-full');
    expect(found?.message).toBe('filler filler-1 is recorded as heard to the end, but 200 ms of its 500 ms had played when the line was cleared');
    expect(found?.entries.map((entry) => entry.name)).toEqual(['media', 'clear', 'callSession.logCallEvent']);
  });

  it('is satisfied when the line was cleared only after it had played out, whenever its mark came back', () => {
    // All 500 ms had played when the line was cleared; the echo of its mark arrives after the clear all the same.
    expect(heardInFullWasPlayed(fillerCutByAStop(500).entries)).toEqual([]);
    expect(heardInFullWasPlayed(fillerCutByAStop(480).entries)).toEqual([]);
  });

  it('catches a reply cut off behind the one that followed it', () => {
    // The safety line is two seconds in when the reply after it is stopped: the caller heard less than half of it.
    const j = greeted();
    plainTurn(j, 1, 'My car broke down.', 'Where is the vehicle right now?');
    j.wait(600).turn('c2');
    j.wait(600).started('r2', 'caller-turn', '2');
    const safety = j.speak('a2', "First, are you safely off the road? If anyone's hurt, call 911 right now.", 40_000);
    j.done('r2');
    j.wait(2_000).started('r3', undefined);
    j.says('a3', 'A driver will be there in 20 minutes.');
    j.out('model', 'truncate', { itemId: 'a3', audioEndMs: 0 });
    j.clear();
    j.played(safety);
    j.event('AI_RESPONSE', { text: "First, are you safely off the road? If anyone's hurt, call 911 right now.", stopped: null, heardMs: 5_000, audioMs: 5_000, turn: 2 });
    const [found] = heardInFullWasPlayed(j.entries);
    expect(found?.message).toBe('reply item a2 is recorded as heard to the end, but 2000 ms of its 5000 ms had played when the line was cleared');
  });

  it('has nothing to say about a line recorded as stopped, a paused reply carried on, or a journal still settling', () => {
    expect(heardInFullWasPlayed(interrupted().entries)).toEqual([]);
    expect(heardInFullWasPlayed(hungUpMidReply().entries)).toEqual([]);
    expect(heardInFullWasPlayed(pausedAndResumed().entries)).toEqual([]);
    expect(heardInFullWasPlayed(normalCall().entries)).toEqual([]);
    expect(heardInFullWasPlayed(fillerCutByAStop(200).entries, { complete: false })).toEqual([]);
  });

  it('counts a paused reply that never said its rest as cut short', () => {
    // Paused half-way, and then recorded as heard without the rest ever being sent again.
    const j = greeted();
    const [m1, m2, m3, m4] = replyUnderWay(j) as [string, string, string, string];
    j.wait(1_000).played(m1, m2);
    j.clear();
    j.played(m3, m4);
    j.event('AI_RESPONSE', { text: 'Sorry to hear that. Where is the vehicle right now?', stopped: null, turn: 1 });
    expect(heardInFullWasPlayed(j.entries)).toHaveLength(1);
  });
});

describe('a quiet line is not left alone', () => {
  /** The caller's own audio keeps arriving on an open line: time passes in the journal. */
  const quiet = (j: Journal, ms: number) => {
    for (let at = 0; at < ms; at += 1_000) j.wait(1_000).in('twilio', 'media', { bytes: 160, rms: 10 });
  };

  it('catches a line where the silence was never checked on', () => {
    // The silence was counted, the count failed, and the timer was not armed again.
    const j = greeted();
    j.wait(7_000).timer('noInput');
    const silence = j.call('callSession.applyIntakeOperation', { op: { kind: 'silence' } });
    j.in('result', silence.name, { of: silence.seq, error: 'The database did not answer' });
    quiet(j, 40_000);
    const [found] = quietLineNotLeftAlone(j.entries);
    expect(found?.rule).toBe('left-in-silence');
    // Counted from the greeting's last mark, 7 s before the timer: the first frame past the bound is 34 s after it.
    expect(found?.message).toBe('nothing was said, heard or asked for on an open line for 34000 ms (the bound is 33000 ms)');
    expect(quietLineNotLeftAlone(j.entries)).toHaveLength(1);
  });

  it('is satisfied by a check-in, by the caller speaking, or by the line being closed', () => {
    const checked = greeted();
    quiet(checked, 25_000);
    checked.timer('noInput').ask('silence-check', '1');
    quiet(checked, 20_000);
    expect(quietLineNotLeftAlone(checked.entries)).toEqual([]);

    const spoke = greeted();
    quiet(spoke, 30_000);
    spoke.speechStarted();
    quiet(spoke, 40_000);
    spoke.speechStopped(40_000);
    quiet(spoke, 30_000);
    expect(quietLineNotLeftAlone(spoke.entries)).toEqual([]);

    const closed = greeted();
    quiet(closed, 20_000);
    closed.hangUp();
    quiet(closed, 60_000);
    expect(quietLineNotLeftAlone(closed.entries)).toEqual([]);
  });

  it('takes the bound as an option, and says nothing of a journal that stops before it', () => {
    const j = greeted();
    quiet(j, 20_000);
    expect(quietLineNotLeftAlone(j.entries)).toEqual([]);
    expect(quietLineNotLeftAlone(j.entries, { silentMs: 15_000 })).toHaveLength(1);
    expect(quietLineNotLeftAlone(normalCall().entries)).toEqual([]);
  });
});

describe("the tenant's limit is kept", () => {
  /** The limit timer fires 30 s into a call, and `then` is what the gateway does about it. */
  function atTheLimit(then: (j: Journal) => void): Journal {
    const j = greeted();
    j.wait(28_000).timer('limit');
    then(j);
    for (let at = 0; at < 30_000; at += 1_000) j.wait(1_000).in('twilio', 'media', { bytes: 160, rms: 10 });
    return j;
  }

  it('is satisfied by a call that says goodbye and hangs up', () => {
    const j = atTheLimit((journal) => {
      journal.ending().ask('time-limit-goodbye', '9');
      journal.wait(400).started('r9', 'time-limit-goodbye', '9');
      const goodbye = journal.speak('a9', 'The towing team will give you a call. Goodbye.', 16_000);
      journal.done('r9');
      journal.wait(2_000).played(goodbye);
      journal.hangUp();
    });
    expect(limitIsKept(j.entries)).toEqual([]);
  });

  it('catches a call that goes on as if nothing had happened: the operation that ends it failed', () => {
    const j = atTheLimit((journal) => {
      const end = journal.call('callSession.applyIntakeOperation', { op: { kind: 'end' } });
      journal.in('result', end.name, { of: end.seq, error: 'The database did not answer' });
    });
    const [found] = limitIsKept(j.entries);
    expect(found?.rule).toBe('past-the-limit');
    expect(found?.message).toBe("the call was still up 25000 ms after it reached the tenant's maximum length");
    expect(found?.entries[0]).toMatchObject({ source: 'timer', name: 'limit' });
  });

  it('takes the bound as an option, and has nothing to say of a call with no limit or a journal that stops first', () => {
    const j = atTheLimit(() => undefined);
    expect(limitIsKept(j.entries, { pastTheLimitMs: 40_000 })).toEqual([]);
    expect(limitIsKept(normalCall().entries)).toEqual([]);
    const early = greeted();
    early.wait(28_000).timer('limit');
    early.wait(5_000).in('twilio', 'media', { bytes: 160, rms: 10 });
    expect(limitIsKept(early.entries)).toEqual([]);
  });
});

describe('describeViolation', () => {
  it('gives the rule, what happened, and the entries that show it, timed from the first', () => {
    const j = staleAndReplaced({ leak: 4_000 });
    const [found] = supersededNeverHeard(j.entries);
    const lines = describeViolation(found!).split('\n');
    expect(lines[0]).toBe(`[superseded-heard] at #${found!.at}: audio of a reply the gateway had dropped as out of date (caller-turn) was sent to the caller`);
    expect(lines[1]).toMatch(/^ {2}#\d+ \+0ms <- model onResponseStarted \{"responseId":"r1"/);
    expect(lines[2]).toMatch(/^ {2}#\d+ \+0ms -> model cancelResponse \{"keepQueued":true\}$/);
    expect(lines[3]).toMatch(/^ {2}#\d+ \+80ms -> twilio media \{"item":"a1","bytes":4000\}$/);
  });
});

/** An entry's data, for reading a field in an assertion. */
function fields(entry: JournalEntry): Record<string, unknown> {
  return entry.data as Record<string, unknown>;
}
