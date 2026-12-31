/** React first, then ask (`react.ts`): which lines get a request, what the note says, and what a reaction must keep to. */

import { describe, expect, it } from 'vitest';

import { REACTION_MARK, REACT_MOST_WORDS, checkReaction, looksGarbled, onlyAddsTo, openingOf, reactionNote, wordedFault, worthReaction, type ReactGateInput } from './react';
import RUN from './react-run-2027-01-01.cases.json';
import { firstGuess } from './verdict';

/** A turn as the gate is given it: the first guess is the word rules' own. */
const turn = (words: string, action = 'ASK_LOCATION', more: Partial<ReactGateInput> = {}): ReactGateInput => ({
  words,
  action,
  verdict: firstGuess(action, null, words),
  numberOpen: false,
  checking: false,
  ...more,
});

describe('worthReaction: which lines are worth a request', () => {
  it.each([
    ["I'm stuck on the highway with my kids and the car died.", 'ASK_SERVICE_TYPE'],
    ["It's freezing out here and I've been waiting two hours.", 'ASK_LOCATION'],
    ['This is the third time this month it has broken down.', 'ASK_VEHICLE_CONDITION'],
    ["I'm going to be late for my shift.", 'ASK_LOCATION'],
    ["My mother is with me, she's elderly.", 'ASK_LOCATION'],
    ['Honestly this has been the worst day.', 'ASK_VEHICLE'],
    ["We were driving back from the lake and it just started making this awful grinding noise.", 'ASK_SERVICE_TYPE'],
  ])('asks for: %s', (words, action) => {
    expect(worthReaction(turn(words, action))).toMatchObject({ ask: true });
  });

  it.each([
    ['', 'ASK_LOCATION', 'no words'],
    ['Um.', 'ASK_LOCATION', 'no words'],
    ['Yes.', 'ASK_VEHICLE_MOVABLE', 'a yes, a no or an acknowledgement'],
    ['No.', 'ASK_VEHICLE_MOVABLE', 'a yes, a no or an acknowledgement'],
    ['Okay.', 'ASK_LOCATION', 'a yes, a no or an acknowledgement'],
    ['What?', 'ASK_LOCATION', 'a yes, a no or an acknowledgement'],
    ["It's a Honda Civic.", 'ASK_VEHICLE', 'a plain answer'],
    ["It's Daniel.", 'ASK_CUSTOMER_NAME', 'a plain answer'],
    ["It's a blue one.", 'ASK_VEHICLE', 'short, with nothing to react to'],
    // The read-back, its answer, the closing, safety, a detail being checked.
    ["Yeah that's all right, it's been a long night with the kids.", 'CONFIRM_DETAILS', 'the plan is CONFIRM_DETAILS'],
    ["Yeah that's all right, it's been a long night with the kids.", 'AWAIT_CONFIRMATION', 'the plan is AWAIT_CONFIRMATION'],
    ['Thanks, it has been a long night with the kids.', 'CLOSE', 'the plan is CLOSE'],
    ["We're off the road, the kids are cold though.", 'HANDLE_SAFETY', 'the plan is HANDLE_SAFETY'],
    // A phone number turn.
    ["It's my wife's phone, I'm stuck out here.", 'ASK_CALLBACK_NUMBER', 'a phone number turn'],
    ["Yeah this one, I'm stuck here all night.", 'CONFIRM_CALLBACK_NUMBER', 'a phone number turn'],
    ["I'm stuck, call me on 555 0142.", 'ASK_LOCATION', 'a phone number turn'],
    // Danger: the number to ring first, in fixed words.
    ["My kid is bleeding and we're stuck on the highway.", 'ASK_LOCATION', 'danger in the line'],
    // The reply model answers these already.
    ['How much is a tow going to cost me tonight?', 'ASK_LOCATION', 'the reply model answers it'],
    ['Why do you keep asking me the same thing?', 'ASK_LOCATION', 'the reply model answers it'],
    ['Hi.', 'ASK_SERVICE_TYPE', 'a greeting'],
  ])('does not ask for: %s (%s)', (words, action, why) => {
    expect(worthReaction(turn(words, action))).toEqual({ ask: false, why });
  });

  it('never while a number is being put together, or a detail is being checked', () => {
    const words = "I'm stuck on the highway with my kids.";
    expect(worthReaction(turn(words, 'ASK_LOCATION', { numberOpen: true }))).toEqual({ ask: false, why: 'a phone number turn' });
    expect(worthReaction(turn(words, 'ASK_LOCATION', { checking: true }))).toEqual({ ask: false, why: 'a detail is being checked' });
  });

  it('an address with a house number is not a phone number', () => {
    expect(worthReaction(turn("I'm at 5532 Hazeldon Road and I've been stuck here for hours.", 'ASK_LOCATION')).ask).toBe(true);
  });

  it('after one, the next turn gets one only for something that matters', () => {
    const long = 'Well the car has been sitting in the driveway since Tuesday and it will not turn over.';
    expect(worthReaction(turn(long, 'ASK_VEHICLE_CONDITION')).ask).toBe(true);
    expect(worthReaction(turn(long, 'ASK_VEHICLE_CONDITION', { turnsSinceLast: 1 }))).toEqual({ ask: false, why: 'one was said on the turn before' });
    expect(worthReaction(turn(long, 'ASK_VEHICLE_CONDITION', { turnsSinceLast: 2 })).ask).toBe(true);
    expect(worthReaction(turn("And now it's snowing and my daughter is cold.", 'ASK_LOCATION', { turnsSinceLast: 1 })).ask).toBe(true);
  });
});

describe('reactionNote', () => {
  const note = reactionNote({ words: "I'm stuck with my kids.", lastOpenings: ['Oh no', "That's a"], saidSorry: false });

  it('holds the words, the mark, the rules and the way out', () => {
    expect(note).toContain('THE CALLER JUST SAID: "I\'m stuck with my kids."');
    expect(note).toContain(REACTION_MARK);
    expect(note).toContain('Never a question');
    expect(note).toContain('Never a promise, a price, a time');
    expect(note).toContain('write the single word: none');
  });

  it('carries the last openings, so the next is not the same', () => {
    expect(note).toContain('Do not open the way your last ones did: "Oh no", "That\'s a".');
    expect(reactionNote({ words: 'x', lastOpenings: [], saidSorry: false })).not.toContain('Do not open');
  });

  it('allows no apology once the call has had one', () => {
    expect(reactionNote({ words: 'x', lastOpenings: [], saidSorry: true })).toContain('No apology');
  });

  it("shows the clerk's next line only when asked to", () => {
    expect(note).not.toContain('next thing the caller will hear');
    expect(reactionNote({ words: 'x', lastOpenings: [], saidSorry: false, next: 'Where are you right now?' })).toContain('"Where are you right now?". Do not say it');
  });

  it('never tells the model what to ask, save or decide (the code does those)', () => {
    expect(note).not.toMatch(/\bask (?:the|them|for|next)\b|\bsave\b|\bNEXT:/i);
  });
});

describe('checkReaction', () => {
  const words = "I'm stuck on the highway with my kids and the car died.";
  const check = (written: string, lastOpenings: string[] = []) => checkReaction(written, { words, lastOpenings });

  it.each(["That's a lot with the kids in the car.", 'Oh no, what a night.', 'Ugh, with little ones too'])('says: %s', (written) => {
    expect(check(written).type).toBe('say');
  });

  it('ends what it says with a stop', () => {
    expect(check('Ugh, with little ones too')).toEqual({ type: 'say', sentence: 'Ugh, with little ones too.' });
    expect(check('"Oh no, what a night."')).toEqual({ type: 'say', sentence: 'Oh no, what a night.' });
  });

  it.each(['none', 'None.', ' "none" ', '', 'Okay.', 'Got it.', 'Understood.'])('nothing to react to: %j', (written) => {
    expect(check(written)).toEqual({ type: 'none' });
  });

  it.each([
    ['Oh no, are the kids okay?', 'a question'],
    ['Oh no, that sounds like a really rough night for you and the kids out there.', '16 words'],
    ["I understand, that's hard.", '"I understand"'],
    ["I'm sorry to hear that.", '"sorry to hear"'],
    ["Don't worry about a thing.", '"Don\'t worry"'],
    ['You should stay in the car.', 'advice or an instruction'],
    ['Hang tight out there.', 'advice or an instruction'],
    ['Oh no, call 911 if you need.', 'advice or an instruction'],
    ["That's rough, help comes shortly.", 'a time'],
    ['Oh no, twenty minutes is long.', 'a time'],
    ["That's rough, we'll sort it.", 'what the company will do'],
    ['Oh no, exit 42 is far.', 'a number said back'],
    ['Stuck on the highway with your kids.', "the caller's own words"],
  ])('refuses: %s', (written, why) => {
    expect(check(written)).toEqual({ type: 'refused', why });
  });

  it('refuses the opening of a recent one', () => {
    expect(check('Oh no, what a night.', ['Oh no'])).toEqual({ type: 'refused', why: 'opens with "Oh no" again' });
    expect(check('Oh no, what a night.', ["That's a"]).type).toBe('say');
  });

  it(`says nothing of more than ${REACT_MOST_WORDS} words`, () => {
    expect(check(Array.from({ length: REACT_MOST_WORDS }, () => 'so').join(' ')).type).toBe('say');
    expect(check(Array.from({ length: REACT_MOST_WORDS + 1 }, () => 'so').join(' ')).type).toBe('refused');
  });
});

describe('openingOf', () => {
  it('is the first two words, without their stop', () => {
    expect(openingOf('Oh no, what a night.')).toBe('Oh no');
    expect(openingOf("That's a lot with the kids.")).toBe("That's a");
    expect(openingOf('Ugh.')).toBe('Ugh');
  });
});

describe('wordedFault: a fixed line worded by the model', () => {
  it.each([
    ["Fair enough, that's on me.", 'complaint'],
    ["You're right, sorry about that.", 'complaint'],
    ['Hey, good to hear from you.', 'greeting back'],
  ] as const)('says: %s', (written, kind) => {
    expect(wordedFault(written, kind)).toBeNull();
  });

  it.each([
    ['', 'complaint', 'nothing written'],
    ['Sorry, what did I ask twice?', 'complaint', 'a question'],
    ['I apologize for the inconvenience.', 'complaint', '"I apologize"'],
    ["You're right, we'll be quick.", 'complaint', 'a time or a promise'],
    ['Hi there, thanks so much for calling us today.', 'greeting back', '9 words for a greeting'],
  ] as const)('refuses: %s', (written, kind, why) => {
    expect(wordedFault(written, kind)).toBe(why);
  });
});

describe('the gate, after the comparison of 1 January 2027', () => {
  it.each([
    ["We're just past the second exit going north towards the city.", 'ASK_LOCATION', 'a plain detail, at length'],
    ["I'm at the corner of Fifth and Main, right by the gas station.", 'ASK_LOCATION', 'a plain detail, at length'],
    ["It's a silver Toyota Corolla, I think it's a twenty sixteen.", 'ASK_VEHICLE', 'a plain detail, at length'],
    ['If you want to install the recommended extensions from Microsoft for it.', 'ASK_SERVICE_TYPE', 'nothing about the job in it'],
    ['No. Thank you. But school. But school. Yeah. Okay. So I need a tow.', 'ASK_SERVICE_TYPE', 'scraps of a line'],
    ["It's... The car is moving, but it is very slow, but I only told you that.", 'ASK_SERVICE_TYPE', 'about the call itself'],
  ])('does not ask for: %s', (words, action, why) => {
    expect(worthReaction(turn(words, action))).toEqual({ ask: false, why });
  });

  it('a long answer to a detail question is still asked about when there is feeling in it', () => {
    expect(worthReaction(turn("It's pitch dark out here and the trucks keep flying past us on the shoulder.", 'ASK_LOCATION')).ask).toBe(true);
    expect(worthReaction(turn("I just got off a twelve hour shift and now this, I can't catch a break.", 'ASK_SERVICE_TYPE')).ask).toBe(true);
  });

  it('scraps: most of the line is sentences of a word or two', () => {
    expect(looksGarbled('No. Thank you. But school. But school. Yeah. Okay. So I need a tow.')).toBe(true);
    expect(looksGarbled("Yes. So I'm at the highway near Saint Petersburg.")).toBe(false);
    expect(looksGarbled("Okay. So. My car died and I'm stuck with the kids.")).toBe(false);
  });
});

describe('checkReaction, after the comparison of 1 January 2027', () => {
  const said = (written: string, words: string, details: string[] = []) => checkReaction(written, { words, lastOpenings: [], details });
  it.each([
    ['Okay, we’ll get the school tow handled.', 'So I need a tow.', /what the company will do/],
    ["Don’t worry about a thing.", 'My car died.', /Don't worry/],
    ['That sounds rough, you are in good hands.', 'My car died.', /what the company will do/],
    ["Got it, you're on the highway.", "I'm on a highway.", /an acknowledgement/],
    ["You're stuck on the highway right now.", "I'm on a highway.", /their own situation/],
    ["Sorry, I thought you were just getting started.", 'Hear me or not.', /about itself/],
    ['Sorry, the connection is cutting in and out.', 'Hear me or not.', /the phone line/],
    ['Oh no, Daniel, that is rough.', 'My name is Daniel and the car died.', /a detail said back \("Daniel"\)/],
    ['Daniel, that is rough.', 'It died again.', /a detail said back \("Daniel"\)/, ['Daniel']],
    ['Oh no, a silver one too.', 'It died again.', /a detail said back \("silver"\)/, ['silver', 'Toyota', 'Corolla']],
    ['That is a long way from our Arlington yard.', "I'm near the lake.", /a detail said back \("Arlington"\)/, ['Liberty Towing', 'Dallas', 'Fort Worth', 'Arlington']],
    ['Poor guy, stuck in a hot car with you.', "The dog's in the car with me.", /a fact they did not say \("hot"\)/],
    ['Sounds like a hectic morning.', 'So I need a tow.', /a fact they did not say \("morning"\)/],
  ] as Array<[string, string, RegExp, string[]?]>)('refuses: %s', (written, words, why, details) => {
    const result = said(written, words, details);
    expect(result.type).toBe('refused');
    expect(result.type === 'refused' ? result.why : '').toMatch(why);
  });

  it('the weather and the hour are said when the caller said them, in their word or another for it', () => {
    expect(said("Oh, your mom's out in this cold.", "I've got my mother with me and it's freezing out here.").type).toBe('say');
    expect(said('That sounds scary in the dark.', "It's the middle of the night out here.").type).toBe('say');
    expect(said('Oh no, what a night.', 'The car died.').type).toBe('say');
  });
});

describe('the replies three models wrote on 1 January 2027, labelled by hand', () => {
  /** What the app would hold a reaction to on such a call: the business's name and the places it serves. */
  const details = ['Liberty Towing', 'Dallas', 'Fort Worth', 'Arlington'];
  const lines = RUN.lines as Array<{ n: number; action: string; after: string | null; said: string; ask: boolean | null; refuse: string[]; keep: string[] }>;
  const refuse = lines.flatMap((line) => line.refuse.map((written) => [line.n, written, line.said] as const));
  const keep = lines.flatMap((line) => line.keep.map((written) => [line.n, written, line.said] as const));

  it.each(refuse)('line %i, not said: %s', (_n, written, words) => {
    expect(checkReaction(written, { words, lastOpenings: [], details }).type).not.toBe('say');
  });

  it.each(keep)('line %i, said: %s', (_n, written, words) => {
    expect(checkReaction(written, { words, lastOpenings: [], details })).toMatchObject({ type: 'say' });
  });

  it.each(lines.filter((line) => line.ask !== null).map((line) => [line.n, line.ask, line.said, line.action, line.after] as const))('line %i, asked about: %s (%s)', (_n, ask, words, action, after) => {
    const question = after?.match(/[^.!?]*\?\s*$/)?.[0]?.trim() ?? null;
    expect(worthReaction({ words, action, verdict: firstGuess(action, question, words), numberOpen: false, checking: false }).ask).toBe(ask);
  });
});

describe('onlyAddsTo: the settled words are the early ones and a few more', () => {
  it.each([
    ["I'm stuck on the highway with my kids and the car", "I'm stuck on the highway with my kids and the car died.", true],
    ['My car broke', 'My car broke down again.', true],
    ['My car broke down.', 'My car broke down.', false],
    ['My car', 'My car broke down on the way to the hospital.', false],
    ['My car broke down', 'My truck broke down again.', false],
    ['', 'My car broke down.', false],
  ])('%j -> %j: %s', (early, settled, kept) => {
    expect(onlyAddsTo(early, settled)).toBe(kept);
  });

  it('never, when the number of words allowed is none', () => {
    expect(onlyAddsTo('My car broke', 'My car broke down.', 0)).toBe(false);
  });
});
