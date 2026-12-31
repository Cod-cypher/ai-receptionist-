/** React first, then ask (`react.ts`): which lines get a request, what the note says, and what a reaction must keep to. */

import { describe, expect, it } from 'vitest';

import { REACTION_MARK, REACT_MOST_WORDS, checkReaction, openingOf, reactionNote, wordedFault, worthReaction, type ReactGateInput } from './react';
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
    const long = "We're just past the second exit going north towards the city.";
    expect(worthReaction(turn(long)).ask).toBe(true);
    expect(worthReaction(turn(long, 'ASK_LOCATION', { turnsSinceLast: 1 }))).toEqual({ ask: false, why: 'one was said on the turn before' });
    expect(worthReaction(turn(long, 'ASK_LOCATION', { turnsSinceLast: 2 })).ask).toBe(true);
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
