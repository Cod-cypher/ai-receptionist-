import { describe, expect, it } from 'vitest';

import type { IntakeSnapshot } from '../../conversation/intake';
import { ETA_ANSWER, PRICE_ANSWER } from '../../conversation/ready-answers';
import { READ_BACK_QUESTION } from '../realtime/spoken-lines';
import { ROADSIDE_LINES } from './cascade-constants';
import { GREETING_AGAIN_LINE, GREETING_BACK_LINE, HEAR_YOU_LINE, READ_BACK_NO_LINE, TAKE_YOUR_TIME_LINE } from './cascade-prompt';
import {
  decideAfterRead,
  decideAnswer,
  decideAtStart,
  decideOnKind,
  decideOnPlan,
  decideOnSayBack,
  decideOnWords,
  ringFirstLine,
  type Heard,
  type KindInput,
  type PlanInput,
  type ReadInput,
  type SayBackInput,
  type StartInput,
  type WordsInput,
} from './decide-answer';
import { GO_ON_LINE } from './fragments';
import { MISHEARD_LINES } from './hearing';
import { NUMBER_FROM_START_LINE, allWeHave, askAgainFor } from './say-back';
import { SERVICE_WHAT_LINES } from './service-words';
import type { Understanding } from './understanding';
import type { Verdict } from './verdict';

/** The clerk's state, as far as the decisions read it. */
const snapshot = (nextAction: string, more: Partial<IntakeSnapshot> = {}): IntakeSnapshot => ({ nextAction, collected: {}, missing: [], ask: '', doNotAsk: [], ...more }) as unknown as IntakeSnapshot;

const heard = (words: string, action: string, askedBefore: string | null = action, more: Partial<IntakeSnapshot> = {}): Heard => ({ words, action, askedBefore, state: snapshot(action, more) });

const verdict = (kind: Verdict['kind'], more: Partial<Verdict> = {}): Verdict => ({ kind, answered: null, confidence: 0.9, by: 'rules', ...more });
const ANSWER = verdict('answer', { answered: 'detail' });

const READ_BACK = [{ label: 'Service', value: 'a tow' }] as unknown as NonNullable<IntakeSnapshot['readBack']>;

describe('decideAnswer, start: before the verdict', () => {
  const start = (action: string, more: Partial<StartInput> = {}, state: Partial<IntakeSnapshot> = {}): StartInput => ({ ...heard('On Elm Street.', action, action, state), lead: 'clerk', missingAtClose: false, ...more });

  const cases: Array<[string, StartInput, string]> = [
    ['clerk-led: nothing is decided before the verdict', start('ASK_LOCATION'), 'next'],
    ['model-led: the lead model writes the reply to a turn that is not the read-back or the close', start('ASK_LOCATION', { lead: 'model' }), 'lead answer'],
    ['model-led, item 3: the close is held open for a required detail still missing', start('CONFIRM_DETAILS', { lead: 'model', missingAtClose: true }), 'lead held open'],
    ['model-led: the last detail came in these words, so the read-back at once', start('CONFIRM_DETAILS', { lead: 'model' }, { readBack: READ_BACK, tookFromWords: ['location'] }), 'say plan'],
    ['model-led: the yes to the read-back stays the clerk\'s', start('AWAIT_CONFIRMATION', { lead: 'model' }), 'next'],
    ['model-led: the close stays the clerk\'s', start('CLOSE', { lead: 'model' }), 'next'],
    ['real call 1cb61224: a number put right at the read-back is the clerk\'s, before any verdict', start('AWAIT_CONFIRMATION', { numberFix: { kind: 'again' } }), 'number fixed'],
  ];
  it.each(cases)('%s', (_name, input, type) => {
    expect(decideAtStart(input).decision.type).toBe(type);
  });

  it('the held-open close comes before the read-back, and both before the lead model (the order of the checks)', () => {
    const state = { readBack: READ_BACK, tookFromWords: ['location'] };
    expect(decideAtStart(start('CONFIRM_DETAILS', { lead: 'model', missingAtClose: true }, state)).decision.type).toBe('lead held open');
    expect(decideAtStart(start('ASK_LOCATION', { lead: 'model', numberFix: { kind: 'again' } })).decision.type).toBe('lead answer');
  });
});

describe('decideAnswer, words: lines the clerk says from the words alone', () => {
  const words = (said: string, action: string, askedBefore: string | null = action, more: Partial<WordsInput> = {}): WordsInput => ({
    ...heard(said, action, askedBefore),
    onlyByTheRoad: false,
    toldToRing: undefined,
    nameCheckPending: false,
    nameNow: undefined,
    phoneCheck: null,
    heardCheck: null,
    phonePart: '',
    phoneOpen: false,
    ...more,
  });
  const CLEVER = { field: 'customerName' as const, heard: 'Clever', question: 'And who am I speaking with?' };

  it('the safety question is the plan, and not only for the road: the plan\'s own line', () => {
    expect(decideOnWords(words('I am on the highway.', 'HANDLE_SAFETY', 'ASK_LOCATION'))).toEqual({ decision: { type: 'say plan' } });
    expect(decideOnWords(words('I am on the highway.', 'HANDLE_SAFETY', 'ASK_LOCATION', { onlyByTheRoad: true })).decision.type).toBe('next');
  });

  it('"No, my wife is bleeding." to the safety question: the number to ring first, once', () => {
    expect(decideOnWords(words('No, my wife is bleeding.', 'ASK_LOCATION', 'HANDLE_SAFETY'))).toEqual({ decision: { type: 'ring first' }, memory: { toldToRing: true } });
    expect(decideOnWords(words('No, my wife is bleeding.', 'ASK_LOCATION', 'HANDLE_SAFETY', { toldToRing: true })).decision.type).toBe('next');
    expect(decideOnWords(words("We're fine.", 'ASK_LOCATION', 'HANDLE_SAFETY')).decision.type).toBe('next');
  });

  it('real call df64611e, item 6: a yes to the name put to them keeps it as heard; another name is saved in its place', () => {
    const checking = { nameCheckPending: true, nameNow: 'Sudan' };
    expect(decideOnWords(words('Yes.', 'CLARIFY_FIELD', 'CLARIFY_FIELD', checking))).toEqual({ decision: { type: 'save name checked', name: 'Sudan' }, memory: { nameCheckPending: false } });
    expect(decideOnWords(words('My name is Trevor.', 'CLARIFY_FIELD', 'CLARIFY_FIELD', checking))).toEqual({ decision: { type: 'save name checked', name: 'Trevor' }, memory: { nameCheckPending: false } });
    // Neither a yes nor a name: the check is over, and the line is read as any other.
    expect(decideOnWords(words('What?', 'CLARIFY_FIELD', 'CLARIFY_FIELD', checking))).toEqual({ decision: { type: 'next' }, memory: { nameCheckPending: false } });
    // No name on the record: there was nothing to check.
    expect(decideOnWords(words('Yes.', 'CLARIFY_FIELD', 'CLARIFY_FIELD', { nameCheckPending: true }))).toEqual({ decision: { type: 'next' }, memory: {} });
  });

  it('a number put together from two lines: a yes saves it, a bare no begins it again', () => {
    const check = { phoneCheck: '5551234567' };
    expect(decideOnWords(words('Yes.', 'ASK_CALLBACK_NUMBER', 'ASK_CALLBACK_NUMBER', check))).toEqual({ decision: { type: 'number said', number: '5551234567' }, memory: { phoneCheck: null } });
    expect(decideOnWords(words('No.', 'ASK_CALLBACK_NUMBER', 'ASK_CALLBACK_NUMBER', check))).toEqual({ decision: { type: 'say line', line: NUMBER_FROM_START_LINE }, memory: { phoneCheck: null } });
  });

  it('an odd answer said back ("Did you say your name is Clever?"): a yes saves it as heard, a bare no asks again', () => {
    expect(decideOnWords(words('Yes.', 'ASK_CUSTOMER_NAME', 'ASK_CUSTOMER_NAME', { heardCheck: CLEVER }))).toEqual({ decision: { type: 'save odd answer', check: CLEVER }, memory: { heardCheck: null } });
    expect(decideOnWords(words('No.', 'ASK_CUSTOMER_NAME', 'ASK_CUSTOMER_NAME', { heardCheck: CLEVER }))).toEqual({ decision: { type: 'say line', line: MISHEARD_LINES.customerName }, memory: { heardCheck: null } });
    // A no with what they did say in it ("No, Trevor.") is read as any answer.
    expect(decideOnWords(words('No, Trevor.', 'ASK_CUSTOMER_NAME', 'ASK_CUSTOMER_NAME', { heardCheck: CLEVER }))).toEqual({ decision: { type: 'next' }, memory: { heardCheck: null } });
  });

  it('real call df64611e: "032893111114." to the number question is read by the clerk, from any country', () => {
    expect(decideOnWords(words('032893111114.', 'ASK_CALLBACK_NUMBER'))).toEqual({ decision: { type: 'number said', number: '032893111114.' }, memory: {} });
  });

  it('digits are a callback number only where one is due', () => {
    // A number begun on an earlier line: any digits go on with it.
    expect(decideOnWords(words('4567.', 'ASK_LOCATION', 'ASK_LOCATION', { phonePart: '555123' })).decision.type).toBe('number said');
    // They said no to the number they ring from: a whole number in any line is it.
    expect(decideOnWords(words('It is 555 123 4567.', 'ASK_LOCATION', 'ASK_LOCATION', { phoneOpen: true })).decision.type).toBe('number said');
    expect(decideOnWords(words('It is 555 123 4567.', 'ASK_LOCATION')).decision.type).toBe('next');
    // "No, it's 1450 Oak Lawn Avenue" at the number question puts a place right: its digits are no part of a phone number.
    expect(decideOnWords(words("No, it's 1450 Oak Lawn Avenue.", 'CONFIRM_CALLBACK_NUMBER')).decision.type).toBe('next');
  });

  it('the order of the checks: safety before a pending check, whose memory is then left as it was', () => {
    expect(decideOnWords(words('Yes.', 'HANDLE_SAFETY', 'ASK_CALLBACK_NUMBER', { phoneCheck: '5551234567', heardCheck: CLEVER }))).toEqual({ decision: { type: 'say plan' } });
    // The number check is answered: the odd answer's check is not reached, and stays.
    expect(decideOnWords(words('Yes.', 'ASK_CALLBACK_NUMBER', 'ASK_CALLBACK_NUMBER', { phoneCheck: '5551234567', heardCheck: CLEVER })).memory).toEqual({ phoneCheck: null });
  });

  it('what a caller who is not safe is told first: get clear of the road, or ring now', () => {
    expect(ringFirstLine({ words: 'No.', lastQuestion: ROADSIDE_LINES[0]!, emergencyNumber: undefined })).toBe("Okay. Get well away from the traffic if you can, and call 911 if you're in danger.");
    expect(ringFirstLine({ words: 'No, my wife is bleeding.', lastQuestion: ROADSIDE_LINES[0]!, emergencyNumber: '112' })).toBe('Please call 112 right now, before anything else.');
    expect(ringFirstLine({ words: 'No.', lastQuestion: 'Is everyone okay?', emergencyNumber: undefined })).toBe('Please call 911 right now, before anything else.');
  });
});

describe('decideAnswer, say-back: what was said back refused, a name given as one', () => {
  const sayBack = (said: string, more: Partial<SayBackInput> = {}, state: Partial<IntakeSnapshot> = {}): SayBackInput => ({ ...heard(said, 'ASK_VEHICLE', 'ASK_VEHICLE', state), turn: 4, saidBack: null, lastQuestion: "What's the make and model?", ...more });

  it('"No, that\'s wrong." to one detail said back: taken off, and asked for alone', () => {
    expect(decideOnSayBack(sayBack("No, that's wrong.", { saidBack: { keys: ['location'], turn: 3 } }))).toEqual({
      decision: { type: 'take off', key: 'location' },
      memory: { saidBack: null },
      journal: { what: 'say-back refused', data: { keys: ['location'] } },
    });
  });

  it('two details said back and refused: asked which part is wrong', () => {
    const outcome = decideOnSayBack(sayBack("No, that's wrong.", { saidBack: { keys: ['location', 'vehicle'], turn: 4 } }));
    expect(outcome.decision).toEqual({ type: 'say line', line: askAgainFor(['location', 'vehicle']) });
  });

  it('a bare "No." refuses the say-back only when the question said after it is not one a no answers', () => {
    const saidBack = { keys: ['location' as const], turn: 3 };
    expect(decideOnSayBack(sayBack('No.', { saidBack })).decision.type).toBe('take off');
    expect(decideOnSayBack(sayBack('No.', { saidBack, lastQuestion: 'Can the car still move?' }))).toEqual({ decision: { type: 'next' }, memory: { saidBack: null } });
    expect(decideOnSayBack({ ...sayBack('No.', { saidBack }), askedBefore: 'ASK_DESTINATION' }).decision.type).toBe('next');
  });

  it('a say-back from two turns ago is not what a no is about, and is left as it was', () => {
    expect(decideOnSayBack(sayBack("No, that's wrong.", { saidBack: { keys: ['location'], turn: 2 } }))).toEqual({ decision: { type: 'next' }, memory: {} });
  });

  it('real call 84f64230: "Hi. This is Ali." is a name given as one, saved by the clerk', () => {
    expect(decideOnSayBack(sayBack('Hi. This is Ali.')).decision).toEqual({ type: 'save name given', name: 'Ali' });
    // A name is saved already: the line is read as any other.
    expect(decideOnSayBack(sayBack('Hi. This is Ali.', {}, { collected: { customerName: 'Sam' } as IntakeSnapshot['collected'] })).decision.type).toBe('next');
  });
});

describe('decideAnswer, plan: the clerk\'s own lines by the plan and the verdict', () => {
  const plan = (said: string, action: string, more: Partial<PlanInput> = {}, state: Partial<IntakeSnapshot> = {}): PlanInput => ({
    ...heard(said, action, action, state),
    verdict: ANSWER,
    rules: null,
    serviceWhatSaid: 0,
    readBackChanged: false,
    facts: null,
    ...more,
  });
  const rules = (answer: Understanding['answer']): Understanding => ({ answer, also: 'none', by: 'rules' });

  it('real call df64611e, item 4: "Something else." to what help they need is asked what, each time in other words', () => {
    expect(decideOnPlan(plan('Something else.', 'ASK_SERVICE_TYPE'))).toEqual({ decision: { type: 'say line', line: SERVICE_WHAT_LINES[0] }, memory: { serviceWhatSaid: 1 } });
    expect(decideOnPlan(plan('Something else.', 'ASK_SERVICE_TYPE', { serviceWhatSaid: SERVICE_WHAT_LINES.length + 1 }))).toEqual({
      decision: { type: 'say line', line: SERVICE_WHAT_LINES[1 % SERVICE_WHAT_LINES.length] },
      memory: { serviceWhatSaid: SERVICE_WHAT_LINES.length + 2 },
    });
  });

  it('the details are complete and the line is a plain answer: the read-back, word for word', () => {
    expect(decideOnPlan(plan('A Honda Civic.', 'CONFIRM_DETAILS', {}, { readBack: READ_BACK })).decision.type).toBe('say plan');
    expect(decideOnPlan(plan('A Honda Civic.', 'CONFIRM_DETAILS', { verdict: verdict('correction') }, { readBack: READ_BACK })).decision.type).toBe('say plan');
    expect(decideOnPlan(plan('Mm.', 'CONFIRM_DETAILS', { verdict: verdict('other') }, { readBack: READ_BACK })).decision.type).toBe('say plan');
    // A question or a complaint goes to the model first.
    expect(decideOnPlan(plan('Why do you need all that?', 'CONFIRM_DETAILS', { verdict: verdict('question') }, { readBack: READ_BACK })).decision.type).toBe('next');
    expect(decideOnPlan(plan('Why do you need all that?', 'CONFIRM_DETAILS', { verdict: verdict('question') }, { readBack: READ_BACK, tookFromWords: ['vehicle'] })).decision.type).toBe('say plan');
  });

  it('real call df64611e: "Yes. You got that right." to the read-back is a yes, and completes the lead', () => {
    expect(decideOnPlan(plan('Yes. You got that right.', 'AWAIT_CONFIRMATION')).decision).toEqual({ type: 'complete' });
    expect(decideOnPlan(plan('Yes.', 'AWAIT_CONFIRMATION')).decision).toEqual({ type: 'complete' });
  });

  it('a yes to details they have not all been told: the one that changed since is said first', () => {
    expect(decideOnPlan(plan('Yes.', 'AWAIT_CONFIRMATION', { readBackChanged: true })).decision).toEqual({ type: 'say plan' });
  });

  it('a no to the read-back: asked what to change', () => {
    expect(decideOnPlan(plan('No.', 'AWAIT_CONFIRMATION')).decision).toEqual({ type: 'say line', line: READ_BACK_NO_LINE });
  });

  it('a yes or no to the number they ring from is saved; not a no to the question the plan has just moved on from', () => {
    expect(decideOnPlan(plan('Yes.', 'CONFIRM_CALLBACK_NUMBER')).decision).toEqual({ type: 'caller id', confirmed: true });
    expect(decideOnPlan(plan('No.', 'CONFIRM_CALLBACK_NUMBER')).decision).toEqual({ type: 'caller id', confirmed: false });
    // "No." to "where should it go?" is no word on the number.
    expect(decideOnPlan({ ...plan('No.', 'CONFIRM_CALLBACK_NUMBER'), askedBefore: 'ASK_DESTINATION' }).decision.type).toBe('next');
  });

  it('a question about the arrival time or the price, and nothing else: the ready answer, then the question on the table', () => {
    const question = verdict('question');
    expect(decideOnPlan(plan('How long will it take?', 'ASK_LOCATION', { verdict: question })).decision).toEqual({ type: 'clerk says lines', lines: [ETA_ANSWER], thenClerkLine: { orElse: '' } });
    expect(decideOnPlan(plan('How much does it cost?', 'ASK_LOCATION', { verdict: question })).decision).toEqual({ type: 'clerk says lines', lines: [PRICE_ANSWER], thenClerkLine: { orElse: '' } });
    // Not a question by the verdict: no ready answer.
    expect(decideOnPlan(plan('How long will it take?', 'ASK_LOCATION')).decision.type).toBe('next');
  });

  it('real call 6ab9104e, item 7: "Hi." is greeted back, not told "Yes, I can hear you."; a line check is', () => {
    expect(decideOnPlan(plan('Hi.', 'ASK_SERVICE_TYPE', { verdict: verdict('greeting', { bare: true }) })).decision).toEqual({ type: 'clerk says lines', lines: [GREETING_BACK_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } });
    expect(decideOnPlan(plan('Can you hear me?', 'ASK_SERVICE_TYPE', { verdict: verdict('line_check') })).decision).toEqual({ type: 'clerk says lines', lines: [HEAR_YOU_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } });
    // A greeting with more in it is not the clerk's fixed line.
    expect(decideOnPlan(plan('Hi, how are you doing today?', 'ASK_SERVICE_TYPE', { verdict: verdict('greeting') })).decision.type).toBe('next');
  });

  it('item 13: a complaint about the questions or the pace is owned by the clerk, at a question of its own', () => {
    const complaint = verdict('complaint', { about: 'repetition' });
    expect(decideOnPlan(plan('You keep asking me the same thing.', 'ASK_LOCATION', { verdict: complaint })).decision).toEqual({ type: 'own complaint' });
    // Not at the read-back; not one that also answered; not one about nothing the clerk owns.
    expect(decideOnPlan(plan('You keep asking me the same thing.', 'HANDLE_SAFETY', { verdict: complaint })).decision.type).toBe('next');
    expect(decideOnPlan(plan('You keep asking me the same thing.', 'ASK_LOCATION', { verdict: { ...complaint, answered: 'detail' } })).decision.type).toBe('next');
    expect(decideOnPlan(plan('This is ridiculous.', 'ASK_LOCATION', { verdict: verdict('complaint') })).decision.type).toBe('next');
  });

  it('real call e29a3bb9: "What was my name? I told you my name." is a question too, and the answer is what they want', () => {
    expect(decideOnPlan(plan('What was my name? I told you my name.', 'ASK_LOCATION', { verdict: verdict('complaint', { about: 'repetition' }) })).decision.type).toBe('next');
  });

  it('real call df64611e, item 6: "Sudan." to the name question is saved as not clearly heard, never the next question over it', () => {
    expect(decideOnPlan(plan('Sudan.', 'ASK_CUSTOMER_NAME')).decision).toEqual({ type: 'save doubted name', name: 'Sudan' });
    // A name like any other is the read's to save.
    expect(decideOnPlan(plan('Michael.', 'ASK_CUSTOMER_NAME')).decision.type).toBe('next');
    // Not the answer to the name question: the plan only got there on this turn.
    expect(decideOnPlan({ ...plan('Sudan.', 'ASK_CUSTOMER_NAME'), askedBefore: 'ASK_VEHICLE' }).decision.type).toBe('next');
  });

  it('real call abfbb3e4: "Yeah." to "Is it a tow you need, or something else?" is read by the rules, and saved as the detail it means', () => {
    expect(decideOnPlan(plan('Yeah.', 'ASK_SERVICE_TYPE', { rules: rules('yes') })).decision).toEqual({ type: 'apply meaning' });
    expect(decideOnPlan(plan('Nope.', 'ASK_VEHICLE_MOVABLE', { rules: rules('no') })).decision).toEqual({ type: 'apply meaning' });
    expect(decideOnPlan(plan('A tow.', 'ASK_SERVICE_TYPE', { rules: rules('option') })).decision).toEqual({ type: 'apply meaning' });
    expect(decideOnPlan(plan('I am not sure.', 'ASK_SERVICE_TYPE', { rules: rules('dont_know') })).decision.type).toBe('next');
    expect(decideOnPlan(plan('Yeah.', 'ASK_SERVICE_TYPE')).decision.type).toBe('next');
  });

  it('the order of the checks: the read-back\'s yes before the rules\' yes, a greeting before a doubtful name', () => {
    expect(decideOnPlan(plan('Yes.', 'AWAIT_CONFIRMATION', { rules: rules('yes') })).decision.type).toBe('complete');
    expect(decideOnPlan(plan('Hi.', 'ASK_CUSTOMER_NAME', { verdict: verdict('greeting', { bare: true }) })).decision.type).toBe('clerk says lines');
  });
});

describe('decideAnswer, kind: what the clerk says to a line that saved nothing yet', () => {
  const kind = (said: string, action: string, of: Verdict = ANSWER, state: Partial<IntakeSnapshot> = {}): KindInput => ({ ...heard(said, action, action, state), verdict: of, callerId: '+15551234567' });

  it('real call 3008c30e: "What?" to the read-back is told the details again, all of them, not the bare question', () => {
    const input = kind('What?', 'AWAIT_CONFIRMATION', verdict('question'), { collected: { customerName: 'Sam' } as IntakeSnapshot['collected'] });
    expect(decideOnKind(input)).toEqual({ decision: { type: 'clerk says lines', lines: [allWeHave(input.state, '+15551234567'), READ_BACK_QUESTION] }, confused: true });
    expect(decideOnKind({ ...input, action: 'CONFIRM_DETAILS' }).confused).toBe(true);
  });

  it('"What?" to any other question: the question put again by the clerk, not one more try', () => {
    expect(decideOnKind(kind('What?', 'ASK_LOCATION', verdict('question')))).toEqual({ decision: { type: 'clerk says', path: 'known line' } });
  });

  it('a moment asked for, and half a line: the clerk waits', () => {
    expect(decideOnKind(kind('Hold on a second.', 'ASK_LOCATION', verdict('other'))).decision).toEqual({ type: 'clerk says lines', lines: [TAKE_YOUR_TIME_LINE] });
    expect(decideOnKind(kind('Well, I', 'ASK_LOCATION', verdict('other'))).decision).toEqual({ type: 'clerk says lines', lines: [GO_ON_LINE] });
    // The verdict has it as an answer: read, not waited on.
    expect(decideOnKind(kind('Hold on a second.', 'ASK_LOCATION')).decision.type).toBe('next');
  });

  it('item 13: only a question, a complaint or small talk goes to the reply model', () => {
    expect(decideOnKind(kind('Do you take cards?', 'ASK_LOCATION', verdict('question'))).decision).toEqual({ type: 'model reply' });
    expect(decideOnKind(kind('This is ridiculous.', 'ASK_LOCATION', verdict('complaint'))).decision).toEqual({ type: 'model reply' });
    expect(decideOnKind(kind('Hi, how are you doing today?', 'ASK_LOCATION', verdict('greeting'))).decision).toEqual({ type: 'model reply' });
    expect(decideOnKind(kind('Nice weather for it.', 'ASK_LOCATION', verdict('other', { remark: true }))).decision).toEqual({ type: 'model reply' });
    expect(decideOnKind(kind('On Elm Street.', 'ASK_LOCATION')).decision).toEqual({ type: 'next' });
    expect(decideOnKind(kind('Okay.', 'ASK_LOCATION', verdict('other'))).decision).toEqual({ type: 'next' });
  });
});

describe('decideAnswer, read: the details of the line are read and saved', () => {
  const unsure = verdict('other', { confidence: 0.5 });
  const read = (said: string, more: Partial<ReadInput> = {}): ReadInput => ({ words: said, action: 'ASK_LOCATION', actionNow: 'ASK_LOCATION', fast: false, final: unsure, savedNothing: true, ...more });

  it('"Ugh, this is taking forever.": a line of no kind the rules know, nothing saved, the plan where it was, is answered by the model', () => {
    expect(decideAfterRead(read('Ugh, this is taking forever.'))).toEqual({
      decision: { type: 'model reply' },
      journal: { what: 'not an answer', data: { words: 'Ugh, this is taking forever.', kind: 'other', by: 'rules' } },
    });
  });

  it('...but not when something was saved, the plan moved, the rules were sure, the understanding read it, or the clerk had its line already', () => {
    const said = 'Ugh, this is taking forever.';
    expect(decideAfterRead(read(said, { savedNothing: false })).decision.type).toBe('next');
    expect(decideAfterRead(read(said, { actionNow: 'ASK_VEHICLE' })).decision.type).toBe('next');
    expect(decideAfterRead(read(said, { final: verdict('other', { confidence: 0.9 }) })).decision.type).toBe('next');
    expect(decideAfterRead(read(said, { final: verdict('other', { confidence: 0.5, by: 'model' }) })).decision.type).toBe('next');
    expect(decideAfterRead(read(said, { fast: true })).decision.type).toBe('next');
  });

  it('a yes, a no or an acknowledgement is never "not an answer"', () => {
    expect(decideAfterRead(read('Yes.')).decision.type).toBe('next');
    expect(decideAfterRead(read('Okay.')).decision.type).toBe('next');
  });

  it('the understanding is in and says they asked, complained or greeted: the model answers, whatever was saved', () => {
    expect(decideAfterRead(read('Do you take cards?', { final: verdict('question', { by: 'model' }), savedNothing: false })).decision.type).toBe('model reply');
    expect(decideAfterRead(read('Do you take cards?', { final: verdict('question', { by: 'model' }), fast: true })).decision.type).toBe('next');
  });

  it('real call 6ab9104e: a bare greeting the rules were not sure of, with no understanding back, is greeted back by the clerk; a line check is told it is heard', () => {
    expect(decideAfterRead(read('Hello there.', { final: verdict('greeting', { bare: true, confidence: 0.5 }) }))).toEqual({
      decision: { type: 'clerk says lines', lines: [GREETING_BACK_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } },
      journal: { what: 'not an answer', data: { words: 'Hello there.', kind: 'greeting', by: 'rules' } },
    });
    // The understanding read it as a bare greeting: it is no question to answer, and the clerk's own line follows.
    expect(decideAfterRead(read('Hello there.', { final: verdict('greeting', { bare: true, by: 'model' }) })).decision.type).toBe('next');
    expect(decideAfterRead(read('Are you still there?', { final: verdict('line_check', { by: 'model' }) }))).toEqual({ decision: { type: 'clerk says lines', lines: [HEAR_YOU_LINE], thenClerkLine: { orElse: GREETING_AGAIN_LINE } } });
    expect(decideAfterRead(read('Are you still there?', { final: verdict('line_check', { by: 'model' }), fast: true })).decision.type).toBe('next');
  });
});

describe('decideAnswer: one entry, a phase at a time', () => {
  it('gives each phase its own decision', () => {
    const base = heard('Yes.', 'AWAIT_CONFIRMATION');
    expect(decideAnswer({ phase: 'start', ...base, lead: 'clerk', missingAtClose: false })).toEqual(decideAtStart({ ...base, lead: 'clerk', missingAtClose: false }));
    expect(decideAnswer({ phase: 'plan', ...base, verdict: ANSWER, rules: null, serviceWhatSaid: 0, readBackChanged: false, facts: null }).decision).toEqual({ type: 'complete' });
    expect(decideAnswer({ phase: 'kind', ...base, verdict: ANSWER, callerId: '' }).decision).toEqual({ type: 'next' });
    expect(decideAnswer({ phase: 'read', words: 'Yes.', action: 'AWAIT_CONFIRMATION', actionNow: 'AWAIT_CONFIRMATION', fast: false, final: ANSWER, savedNothing: true }).decision).toEqual({ type: 'next' });
  });
});
