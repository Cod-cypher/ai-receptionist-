/**
 * Understanding in context, and the five fixes from real call abfbb3e4 (4 December 2026): "Yeah." and "I need that
 * too." to "Is it a tow you need, or something else?" were read as no detail, three times; the service was asked six
 * times and nothing else; the model told a caller with nothing sent that "the towing team will call you"; "I need that
 * too" written "I need that to" was taken for half a line and "Go ahead." said over the caller. SIMULATION ONLY, except
 * the rules, which are tested as they are.
 */

import { describe, expect, it } from 'vitest';

import { describeIntake } from '../../../../conversation/intake';
import { determineNextAction, MAX_ASKS } from '../../../../conversation/next-action';
import { initialContext } from '../../../../conversation/types';
import { jobExists, promisesHelp, turnNote, understandMessage } from '../../../cascade/cascade-prompt';
import { endsMidPhrase, GO_ON_LINE, tooHeardAsTo, withToo } from '../../../cascade/fragments';
import { SERVICE_WHAT_LINES } from '../../../cascade/service-words';
import { meaningOf, parseUnderstanding, questionIn, settleUnderstanding, understandByRules, yesNoQuestion, type Understanding } from '../../../cascade/understanding';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall, type CascadeSimulationOptions } from './cascade-simulated-call';
import { confirm, save, say, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

async function run(scenario: Scenario, options: Partial<CascadeSimulationOptions> = {}): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, judge: 'rules', ...options });
  if (LOGS) console.log(`${scenario.name}\n${cascadeTranscript(call)}`);
  expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
  return call;
}

const heard = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.heard);
const journalled = (call: CascadeSimulatedCall, name: string) => call.journal!.entries.filter((entry) => entry.source === 'cascade' && entry.name === name).map((entry) => entry.data as Record<string, unknown>);
/** Lines that ask what help they need, in any of its wordings. */
const serviceAsks = (call: CascadeSimulatedCall) => heard(call).filter((line) => /going on with the car|tow you need|what do you need help with|what kind of help/i.test(line));
const asksWhere = (line: string) => /where (?:are you|is the (?:car|vehicle))|location|address/i.test(line);

const SERVICE_QUESTION = 'Going well, thanks. Is it a tow you need, or something else? Not sure is fine too.';
const REST: Scenario['steps'] = [
  say("I'm at 1450 Oak Lawn Avenue in Dallas.", { calls: save({ location: '1450 Oak Lawn Avenue in Dallas' }) }),
  say("It's a 2020 Nissan Altima, it won't start.", { calls: save({ vehicleMake: 'Nissan', vehicleModel: 'Altima', vehicleYear: '2020', vehicleCondition: "won't start" }) }),
  say('Priya Nair.', { calls: save({ customerName: 'Priya Nair' }) }),
  say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
  say('Yes.', { calls: confirm }),
];

describe('understanding a reply with the question asked (item 1)', () => {
  it('finds the question in the line the caller heard', () => {
    expect(questionIn(SERVICE_QUESTION)).toBe('Is it a tow you need, or something else?');
    expect(questionIn('Got it. Where is the car right now?')).toBe('Where is the car right now?');
    expect(questionIn('Okay.')).toBeNull();
  });

  it('knows a question a yes or a no answers', () => {
    for (const q of ['Is it a tow you need, or something else?', 'Is this the best number to reach you?', 'Okay, does it still drive?', 'Can you see a street sign?']) expect(yesNoQuestion(q), q).toBe(true);
    for (const q of ["What's going on with the car?", 'Where is the car right now?', 'Who am I speaking with?']) expect(yesNoQuestion(q), q).toBe(false);
  });

  it('knows a question that says back what was heard, or puts a yes-or-no question after a few words, as one a yes answers', () => {
    for (const q of ['Sorry, Michael— is this the best number to reach you on?', 'Sorry, where was that—173rd Street?', 'Sorry, what was your name, Taylor?', "What's the vehicle make and model, do you know?", 'Got it—is this the best number to reach you on?']) expect(yesNoQuestion(q), q).toBe(true);
    for (const q of ["What's the nearest exit, cross street, or a business you can see?", 'So what do you need, a tow or something else?', "Sorry, it's a what?"]) expect(yesNoQuestion(q), q).toBe(false);
  });

  it("settles the model's reading with the clerk's word rules (scoreboard, 4 December 2026)", () => {
    const model = (answer: Understanding['answer'], also: Understanding['also'] = 'none', option?: string): Understanding => ({ answer, also, by: 'model', ...(option ? { option } : {}) });
    // A yes to a question no yes answers is none; a choice from a question with no choices is the detail.
    expect(settleUnderstanding(model('yes', 'small_talk'), 'How can I help?', "Yeah. How's it going?")).toMatchObject({ answer: 'none', also: 'small_talk' });
    expect(settleUnderstanding(model('option', 'none', 'not moving'), "What's going on with the car?", "It's not moving.")).toMatchObject({ answer: 'detail' });
    // A question back with no yes in it is no yes.
    expect(settleUnderstanding(model('yes', 'question'), 'Do you need a tow, or something else?', 'What did I just say?').answer).toBe('none');
    // What else they did, by the words where the words are clear: a noise on its own is nothing, a name is no question.
    expect(settleUnderstanding(model('none', 'small_talk'), 'What year is the Corolla?', 'Ah').also).toBe('none');
    expect(settleUnderstanding(model('detail', 'question'), 'And who am I speaking with?', 'Trevor').also).toBe('none');
    // What else they did is the model's to say (9 December 2026): the words' class no longer replaces its reading.
    expect(settleUnderstanding(model('none', 'none'), "What's going on with the car?", 'How is your day going?').also).toBe('none');
    expect(settleUnderstanding(model('detail', 'none'), "What's the make and model?", "I don't know. I'm in a strange place in life?").also).toBe('none');
    // The help named in the caller's words is what they chose.
    expect(meaningOf('ASK_SERVICE_TYPE', 'Do you need a tow, or something else?', model('option', 'none', 'a tow'), "It's a flat tire, so I don't know what to do now.")).toMatchObject({ slots: { serviceType: 'flat tire' } });
  });

  it('reads "No, that\'s it." to a question for more of the place as a no, by its rules (30 December 2026)', () => {
    const q = 'Where on Oak Lane, a house number or a cross street?';
    for (const said of ["No, that's it.", "No. That's it.", 'Nope, that is all I have.', "That's all.", "Now that's it."]) expect(understandByRules('ASK_LOCATION_DETAIL', q, said), said).toEqual({ answer: 'no', also: 'none', by: 'rules' });
    // More words than that, or a question mark, are the model's to read.
    for (const said of ['No dashes.', "No, that's it by the bank.", "That's it?", 'By the bank, that is all I can see.', 'No.']) expect(understandByRules('ASK_LOCATION_DETAIL', q, said), said).toBeNull();
    // Only where more of the place was asked for.
    expect(understandByRules('ASK_CUSTOMER_NAME', 'And who am I speaking with?', "No, that's it.")).toBeNull();
    // The no closes the question.
    expect(meaningOf('ASK_LOCATION_DETAIL', q, understandByRules('ASK_LOCATION_DETAIL', q, "No, that's it.")!)).toEqual({ kind: 'no_more' });
  });

  it('keeps the yes of a line that goes on to ask or complain (30 December 2026)', () => {
    const model = (also: Understanding['also'], thread?: Understanding['thread']): Understanding => ({ answer: 'none', also, by: 'model', ...(thread ? { thread } : {}) });
    const tow = 'Is it a tow you need, or something else?';
    const number = 'Is this the best number to reach you on?';
    const holdup = "Yeah. So what's what's the holdup?";
    expect(settleUnderstanding(model('complaint'), tow, holdup)).toMatchObject({ answer: 'yes', also: 'complaint' });
    expect(settleUnderstanding(model('question'), number, 'Yes. How long will it take?')).toMatchObject({ answer: 'yes', also: 'question' });
    expect(meaningOf('ASK_SERVICE_TYPE', tow, settleUnderstanding(model('complaint'), tow, holdup), holdup)).toMatchObject({ slots: { serviceType: 'tow' } });
    // Not when what follows takes the yes back, asks to hear the question again, or talks of what was asked.
    for (const said of ["Yeah, but it's not a tow?", "Yeah. It's not a tow though, is it?", 'Yeah. What?', 'Yeah. What did you just ask me?', 'Yeah. No. Can you do a jump start?']) expect(settleUnderstanding(model('question'), tow, said).answer, said).toBe('none');
    // Nor when they have lost the thread, the question takes no yes, or the rest is chat or more of their own sentence.
    expect(settleUnderstanding(model('question', 'lost'), tow, 'Yeah. How do you mean?').answer).toBe('none');
    expect(settleUnderstanding(model('question'), 'Where are you right now?', 'Yeah. How long will it take?').answer).toBe('none');
    expect(settleUnderstanding(model('small_talk'), tow, 'Yeah. How is it going?').answer).toBe('none');
    expect(settleUnderstanding(model('none'), tow, 'Yeah. So I was driving home.').answer).toBe('none');
  });

  it('reads a word or two given as the name as the detail asked for, however odd, by its rules (31 December 2026)', () => {
    const q = 'And who am I speaking with?';
    for (const said of ["It's travel.", "It's Trevor.", 'My name is Ali.', "Yeah. It's Michael.", 'Hi. This is Sarah Jones.', 'Call me Winter.']) expect(understandByRules('ASK_CUSTOMER_NAME', q, said), said).toEqual({ answer: 'detail', also: 'none', by: 'rules' });
    // A remark in the same shape, a question, or more than the name is the model's to read.
    for (const said of ["It's fine.", "It's ridiculous.", "It's terrible.", "It's raining.", 'This is taking forever.', "It's a Ford.", "It's none of your business.", "It's me.", "It's 2015.", "It's Michael?", "It's Michael. What did you ask?", 'My name is']) expect(understandByRules('ASK_CUSTOMER_NAME', q, said), said).toBeNull();
    // Only to the question of the name.
    expect(understandByRules('ASK_VEHICLE', "What's the make and model?", "It's travel.")).toBeNull();
  });

  it('reads "I don\'t have that." to a question for more of the place as a no, by its rules (31 December 2026)', () => {
    const q = 'Any landmark near you, a gas station or a store?';
    for (const said of ["Yeah. I don't have that.", "I don't have any of that.", 'No, I do not have one.']) expect(understandByRules('ASK_LOCATION_DETAIL', q, said), said).toEqual({ answer: 'no', also: 'none', by: 'rules' });
    for (const said of ["I don't have a car.", "I don't have that information, why?", "I don't have that?"]) expect(understandByRules('ASK_LOCATION_DETAIL', q, said), said).toBeNull();
    expect(understandByRules('ASK_VEHICLE', "What's the make and model?", "I don't have that.")).toBeNull();
  });

  it('takes no yes or no from a line that has lost the thread, and keeps the yes a complaint ends on (31 December 2026)', () => {
    const model = (answer: Understanding['answer'], also: Understanding['also'], thread?: Understanding['thread']): Understanding => ({ answer, also, by: 'model', ...(thread ? { thread } : {}) });
    const tow = 'Is it a tow you need, or something else?';
    const number = 'Should we call you back on this number?';
    // Lost the thread: the no pushes back, it does not choose "something else".
    expect(settleUnderstanding(model('no', 'complaint', 'question'), tow, 'No. I asked you how I can help you. So why were you giving me the options?')).toMatchObject({ answer: 'none', also: 'complaint', thread: 'question' });
    expect(settleUnderstanding(model('yes', 'question', 'lost'), number, 'Yes. What do you mean by model?').answer).toBe('none');
    // A plain answer has lost nothing, whatever the request says; a detail given stays one.
    expect(settleUnderstanding(model('no', 'none', 'lost'), number, 'No.').answer).toBe('no');
    expect(settleUnderstanding(model('detail', 'question', 'question'), "What's the make and model?", "It's a Ford. No. What did you ask me?").answer).toBe('detail');
    // A complaint that ends on a yes of its own sentence.
    expect(settleUnderstanding(model('none', 'complaint'), number, 'Are you dumb or what? Obviously')).toMatchObject({ answer: 'yes', also: 'complaint' });
    expect(settleUnderstanding(model('none', 'complaint'), number, 'Why do you keep asking? Yes.').answer).toBe('yes');
    // Not a yes inside a sentence, to a question no yes answers, with the thread lost, or without a complaint.
    for (const said of ['Obviously you are not listening.', 'Why would I say yes?']) expect(settleUnderstanding(model('none', 'complaint'), number, said).answer, said).toBe('none');
    expect(settleUnderstanding(model('none', 'complaint'), 'Where are you right now?', 'Are you dumb or what? Obviously').answer).toBe('none');
    expect(settleUnderstanding(model('none', 'complaint', 'question'), number, 'What did you ask? Obviously.').answer).toBe('none');
    expect(settleUnderstanding(model('none', 'question'), number, 'What number? Yes.').answer).toBe('none');
  });

  it('reads a bare yes, a bare no and "I don\'t know" by its rules; a line with a question in it is for the model', () => {
    const q = 'Is it a tow you need, or something else?';
    expect(understandByRules('ASK_SERVICE_TYPE', q, 'Yeah.')).toMatchObject({ answer: 'yes', also: 'none', by: 'rules' });
    expect(understandByRules('ASK_SERVICE_TYPE', q, 'Nope.')).toMatchObject({ answer: 'no' });
    expect(understandByRules('ASK_SERVICE_TYPE', q, "I don't know.")).toMatchObject({ answer: 'dont_know' });
    expect(understandByRules('ASK_SERVICE_TYPE', q, 'Something else.')).toMatchObject({ answer: 'option', option: 'something else' });
    expect(understandByRules('ASK_SERVICE_TYPE', q, "Yeah. How's it going?")).toBeNull();
    expect(understandByRules('ASK_SERVICE_TYPE', q, 'Yeah. So what\'s the holdup?')).toBeNull();
    // "Yes" to a question no yes answers is no answer the rules can read.
    expect(understandByRules('ASK_LOCATION', 'Where is the car right now?', 'Yes.')).toBeNull();
  });

  it('reads the model\'s understand_reply, and nothing that is not one', () => {
    expect(parseUnderstanding('{"answer":"yes","also":"complaint"}')).toEqual({ answer: 'yes', also: 'complaint', by: 'model' });
    expect(parseUnderstanding('{"answer":"option","option":" a tow ","also":"none"}')).toEqual({ answer: 'option', option: 'a tow', also: 'none', by: 'model' });
    expect(parseUnderstanding('{"answer":"maybe","also":"none"}')).toBeNull();
    expect(parseUnderstanding('not json')).toBeNull();
  });

  it('works out what a yes, a no or a choice means for the question asked', () => {
    const q = 'Is it a tow you need, or something else?';
    expect(meaningOf('ASK_SERVICE_TYPE', q, { answer: 'yes', also: 'none', by: 'model' })).toEqual({ kind: 'save', slots: { serviceType: 'tow' }, keys: ['serviceType'] });
    expect(meaningOf('ASK_SERVICE_TYPE', q, { answer: 'no', also: 'none', by: 'model' })).toEqual({ kind: 'something_else' });
    expect(meaningOf('ASK_SERVICE_TYPE', q, { answer: 'option', option: 'a jump start', also: 'none', by: 'model' })).toMatchObject({ kind: 'save', slots: { serviceType: 'jump start' } });
    expect(meaningOf('ASK_SERVICE_TYPE', "What's going on with the car?", { answer: 'yes', also: 'none', by: 'model' })).toBeNull();
    expect(meaningOf('CONFIRM_CALLBACK_NUMBER', 'Is this the best number?', { answer: 'yes', also: 'none', by: 'model' })).toEqual({ kind: 'number', confirmed: true });
    expect(meaningOf('AWAIT_CONFIRMATION', 'Is all that right?', { answer: 'no', also: 'none', by: 'model' })).toEqual({ kind: 'read_back', confirmed: false });
    expect(meaningOf('ASK_VEHICLE_MOVABLE', 'Does it still drive, or is it dead?', { answer: 'option', option: 'dead', also: 'none', by: 'model' })).toMatchObject({ slots: { vehicleMovable: false } });
    expect(meaningOf('ASK_LOCATION_DETAIL', 'Anything nearby?', { answer: 'no', also: 'none', by: 'model' })).toEqual({ kind: 'no_more' });
    expect(meaningOf('ASK_LOCATION', 'Where is the car?', { answer: 'dont_know', also: 'none', by: 'model' })).toEqual({ kind: 'dont_know' });
  });

  it('gives the read the question word for word, with what it is about', () => {
    const message = understandMessage('Is it a tow you need, or something else?', 'what help they need', SERVICE_QUESTION, 'Yeah.');
    expect(message).toContain('The receptionist asked: "Is it a tow you need, or something else?" (about what help they need)');
    expect(message).toContain(`Their whole line was: "${SERVICE_QUESTION}"`);
    expect(message).toContain('What the caller said: "Yeah."');
  });

  it('call abfbb3e4: "Yeah." to the tow question saves a tow, and the next thing asked is where the car is', async () => {
    const call = await run({
      name: 'abfbb3e4-yeah',
      steps: [say("Yeah. How's it going?", { calls: understood('none', 'small_talk') }), say('Yeah.', { calls: understood('yes') }), ...REST],
    });
    const lines = heard(call);
    const yes = lines.findIndex((line) => /tow you need/.test(line));
    expect(yes).toBeGreaterThanOrEqual(0);
    expect(asksWhere(lines[yes + 1]!)).toBe(true);
    expect(call.finalContext.values.serviceType).toBe('tow');
    expect(serviceAsks(call).length).toBeLessThanOrEqual(MAX_ASKS);
    expect(call.lead).not.toBeNull();
  });

  it('call abfbb3e4: "I need that to." is "too", a whole line: a tow, and no "Go ahead."', async () => {
    const call = await run({
      name: 'abfbb3e4-need-that-to',
      steps: [say("Yeah. How's it going?", { calls: understood('none', 'small_talk') }), say('Yeah. I need that to.', { calls: understood('yes') }), ...REST],
    });
    expect(heard(call)).not.toContain(GO_ON_LINE);
    expect(journalled(call, 'too, not to').length).toBe(1);
    expect(call.finalContext.values.serviceType).toBe('tow');
    expect(call.lead).not.toBeNull();
  });

  it('call abfbb3e4: "Yeah. So what\'s the holdup?" saves a tow, answers with no promise, and asks where the car is', async () => {
    const call = await run({
      name: 'abfbb3e4-holdup',
      steps: [say("Yeah. How's it going?", { calls: understood('none', 'small_talk') }), say("Yeah. So what's the holdup?", { calls: understood('yes', 'complaint') }), ...REST],
    });
    const lines = heard(call);
    // A complaint about the pace (9 December 2026): the call's one apology, then a different question.
    // The yes is taken (a tow), the complaint is met in one sentence, and the next thing asked is where the car is.
    const holdup = lines.findIndex((line, i) => i > 1 && asksWhere(line));
    expect(holdup).toBe(2);
    expect(lines.filter((line) => /sorry/i.test(line)).length).toBeLessThanOrEqual(1);
    expect(call.finalContext.values.serviceType).toBe('tow');
    expect(serviceAsks(call).length).toBeLessThanOrEqual(MAX_ASKS);
  });

  it('"don\'t know" from the read closes the question; "something else" from the read asks what they need', async () => {
    const unsure = await run({
      name: 'model-dont-know',
      steps: [say("Yeah. How's it going?", { calls: understood('none', 'small_talk') }), say('Honestly, beats me what I need.', { calls: understood('dont_know') }), ...REST],
    });
    expect(unsure.finalContext.callerUnsure).toContain('serviceType');
    expect(serviceAsks(unsure).length).toBeLessThanOrEqual(MAX_ASKS);

    const other = await run({
      name: 'model-something-else',
      steps: [
        say("Yeah. How's it going?", { calls: understood('none', 'small_talk') }),
        say("It's for a different thing really.", { calls: understood('option', 'none', 'something else') }),
        say('My keys are locked inside.', { calls: save({ serviceType: 'lockout' }) }),
        ...REST,
      ],
    });
    // After the sound of listening the line does not open with a second acknowledgement ("Okay. What do you...").
    expect(heard(other).some((line) => (SERVICE_WHAT_LINES as readonly string[]).some((one) => one.endsWith(line)))).toBe(true);
    expect(other.finalContext.values.serviceType).toBe('lockout');
  });
});

describe('after two asks, the clerk moves on (item 2)', () => {
  it('the plan asks the next topic on the cascade path, and keeps the open door on the older path', () => {
    const base = { ...initialContext(), turnCount: 3, asked: { ASK_SERVICE_TYPE: { count: MAX_ASKS, turn: 2 } } };
    expect(determineNextAction({ ...base, cascade: true }, { callerTurn: 3 }).action).toBe('ASK_LOCATION');
    expect(determineNextAction(base, { callerTurn: 3 }).action).toBe('ASK_SERVICE_TYPE');
  });

  it('a caller who never says what they need is asked twice, then where they are, never a third time', async () => {
    const call = await run({
      name: 'two-asks-then-on',
      steps: [
        say("Hi. How's your day going?", { calls: understood('none', 'small_talk') }),
        say("Oh it's been a long one, you know how it is.", { calls: understood('none', 'small_talk') }),
        say('Ha, yeah, Mondays.', { calls: understood('none', 'small_talk') }),
        ...REST,
      ],
    });
    expect(serviceAsks(call).length).toBeLessThanOrEqual(MAX_ASKS);
    expect(heard(call).some(asksWhere)).toBe(true);
  });
});

describe('no promises before a lead or a call back (fix c)', () => {
  it('knows a promise of a call or of help under way', () => {
    for (const line of ["We're getting it handled, and the towing team will call you about the next step.", 'Someone is on the way.', "They'll give you a call shortly.", 'The team will go over that when they call.']) expect(promisesHelp(line), line).toBe(true);
    for (const line of ['I just need a couple of details first.', 'Going well, thanks.', "You're right.", 'The team can tell you once I have your details.']) expect(promisesHelp(line), line).toBe(false);
  });

  it('tells the model, before a lead or a call back, to promise nothing and answer "what\'s the holdup" with the details', () => {
    const state = describeIntake({ ...initialContext(), cascade: true });
    expect(jobExists(state)).toBe(false);
    const note = turnNote(state, { words: "What's the holdup?", answerOnly: true });
    expect(note).toContain('Nothing has gone to the towing team yet');
    expect(note).toContain('you just need a couple of details first');
    const made = turnNote({ ...state, status: 'submitted' }, { words: "What's the holdup?", answerOnly: true });
    expect(made).not.toContain('Nothing has gone to the towing team yet');
  });
});

describe('"to" heard for "too" (fix d)', () => {
  it('reads "that to", "this to", "me to" at the end of a line as "too", unless something is taken somewhere', () => {
    for (const line of ['Yeah. I need that to.', 'I want this to', 'Me to.']) {
      expect(tooHeardAsTo(line), line).toBe(true);
      expect(endsMidPhrase(line), line).toBe(false);
    }
    for (const line of ['Can you tow that to', 'Take me to', 'I need to']) expect(tooHeardAsTo(line), line).toBe(false);
    expect(endsMidPhrase('Can you tow that to')).toBe(true);
    expect(withToo('Yeah. I need that to.')).toBe('Yeah. I need that too.');
  });
});
