import { describe, expect, it } from 'vitest';

import { describeIntake, type IntakeSnapshot } from '../../conversation/intake';
import { determineNextAction } from '../../conversation/next-action';
import { initialContext } from '../../conversation/types';
import {
  REASON_FOR,
  SPELL_YOUR_NAME,
  buildActionNote,
  nameSpeakFirstInstructions,
  remarkInstructions,
  replyInstructions,
  redirectNote,
  saveAfterInstructions,
  saveNameInstructions,
  speakFirstInstructions,
  speakThenSaveInstructions,
  spellNameInstructions,
  spelledNameInstructions,
  type ActionNoteOptions,
} from './action-note';
import { readTurn, type CallerWordsKind } from './caller-words';
import { TOOL } from './realtime-tools';
import { renderReadBack, renderReadBackRest } from './spoken-lines';

const state = () => {
  const ctx = initialContext({ customerPhone: '+18174098408', serviceType: 'vehicle towing', customerName: 'Mike', location: 'I-95' });
  return describeIntake(ctx, determineNextAction(ctx, { emergencyNumber: '911' }));
};

const ALI = [
  { label: 'Name', value: 'Ali' },
  { label: 'Service', value: 'tow' },
  { label: 'Location', value: '3114 Holloway Street' },
  { label: 'Vehicle', value: 'Hyundai Sonata' },
  { label: 'Vehicle movable', value: 'no' },
  { label: 'Callback number', value: '+18174098408' },
];

/**
 * What is wrong with the vehicle is asked, and the name is known to come
 * next: the plan names it (`ifAnswered`), for whatever answers the question.
 * The vehicle question's follow-up is for one answer only, a make and model
 * (`vehicleState` below).
 */
const conditionState = () => {
  const ctx = {
    ...initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: '3114 Holloway Street', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleMovable: false }),
    vehicleYear: '2016',
  };
  return describeIntake(ctx, determineNextAction(ctx, { emergencyNumber: '911' }));
};
const SAVE_AND_ASK = `If it answers your question: save it with ${TOOL.UPDATE} and, in the same reply, say a short ack and ask: "And who am I speaking with?"`;

const lastLine = (note: string) => note.split('\n').at(-1)!;
/**
 * The two lines that give the model the choice of what to ask: the list of
 * what is still needed, and the leave to take another of them than the one
 * the backend names. The limits on the rest of the note are as they were
 * before those lines; what the two cost has a limit of its own below.
 */
const CHOICE_LINES = ['STILL NEEDED, in order:', 'That is the usual next question.'];
const withoutChoice = (note: string) =>
  note
    .split('\n')
    .filter((line) => !CHOICE_LINES.some((start) => line.startsWith(start)))
    .join('\n');
const lineOf = (note: string, start: string) => note.split('\n').findIndex((line) => line.startsWith(start));

/** One line per kind, from the real calls where there is one. */
const SAID: Record<CallerWordsKind, string> = {
  question: 'What kind of information have I already given you?',
  complaint: 'I asked you something else.',
  line_check: 'Can you hear me?',
  small_talk: "How's the weather today?",
  unfinished: 'Okay, so what happens if we try to',
  backchannel: 'Okay.',
  asking_for_time: 'Hold on, let me find the exit.',
  detail: "I'm at exit 42, how long will it take?",
  unknown: 'The sun rises.',
};
const KINDS = Object.keys(SAID) as CallerWordsKind[];

describe('the action note', () => {
  it('puts the state first, the context before the required action, and the live rule last', () => {
    const note = buildActionNote(state(), { beforeSave: true, alreadySaid: 'Got it.', overlap: 'Okay' });
    const lines = note.split('\n');
    expect(lines[0]).toBe('CALL STATE');
    expect(note.indexOf('You ALREADY SAID')).toBeLessThan(note.indexOf('REQUIRED ACTION: ASK_LOCATION_DETAIL'));
    expect(note.indexOf('while you were still speaking')).toBeLessThan(note.indexOf('REQUIRED ACTION:'));
    // The ask on the line after the marker, then DO NOT ASK, then the rule.
    expect(lines[lineOf(note, 'REQUIRED ACTION:') + 1]).toBe(state().ask);
    expect(lineOf(note, 'DO NOT ASK ABOUT:')).toBeGreaterThan(lineOf(note, 'REQUIRED ACTION:'));
    expect(lineOf(note, 'This state does not include')).toBeGreaterThan(lineOf(note, 'DO NOT ASK ABOUT:'));
    expect(lastLine(note)).toContain('ANY detail');
  });

  it('shows the vehicle with its year once the year is saved, so the model can see that it is', () => {
    expect(buildActionNote(conditionState()).split('\n')).toContain('- Vehicle: 2016 Honda Civic');
    const { vehicleYear: _unsaid, ...noYear } = conditionState();
    expect(buildActionNote(noYear).split('\n')).toContain('- Vehicle: Honda Civic');
  });

  it('ends, when the caller\'s words are not known yet, with the answer-first rule and then the save rule', () => {
    // The real call: "How are you doing?" - "Could you tell me what kind of help you need?"
    // The save rule is last since the live check where a line full of details was met with a question and nothing was saved.
    const note = buildActionNote(state(), { beforeSave: true });
    const lines = note.split('\n');
    expect(lines.at(-2)).toBe("This state does not include anything from what the caller just said. Not a detail? Answer it in one sentence FIRST, then ask the next thing.");
    expect(lines.at(-1)).toBe(`ANY detail (a yes or no counts): save it with ${TOOL.UPDATE} first and say nothing until the result.`);
  });

  it('tells the model to answer the caller after a save too, when the note before it is gone', () => {
    // The real call: a question was taken for a detail, and the reply after the save ignored it.
    const note = buildActionNote(state(), { alreadySaid: 'Okay.' });
    expect(lastLine(note)).toBe('If what they just said needs a reply, answer it in one sentence FIRST, then ask the next thing.');
    expect(note).not.toContain('does not include anything');
  });

  it('never has the model make up a live fact, where a question may ask for one, and has small talk answered like a person', () => {
    // The real calls: "How is the weather?" - "The weather is clear right now.";
    // then, told only not to make answers up, "How are you?" - "I'm here to help", three times.
    for (const note of [
      buildActionNote(state(), { callerJustSaid: { text: 'How is the weather?', kind: 'question' } }),
      buildActionNote(state(), { callerJustSaid: { text: 'How is the weather?', kind: 'small_talk' } }),
      buildActionNote({ ...state(), callerSaid: { kind: 'question', text: 'How is the weather?' } }),
    ]) {
      expect(note).toContain("Never make up a live fact like the weather; say you can't check it.");
    }
    expect(buildActionNote(state(), { callerJustSaid: { text: 'How are you?', kind: 'small_talk' } })).toContain('Answer it like a person, in a few words');
    // Not where it would only make the model evasive.
    expect(buildActionNote(state(), { callerJustSaid: { text: 'I asked you something else.', kind: 'complaint' } })).not.toContain('live fact');
  });

  it('has a line said over the receptionist replied to, never "didn\'t catch it", nor what it said repeated', () => {
    // The real calls: "Ipi? How's the weather?" - "Where is the vehicle right now?";
    // "The sun rises." - "Sorry, I didn't catch that".
    const note = buildActionNote(state(), { beforeSave: true, overlap: "How's the weather?" });
    expect(note).toContain(`The caller said "How's the weather?" while you were still speaking, then heard you finish`);
    expect(note).toContain("never say you didn't catch it");
    expect(note).toContain("don't repeat what you said");
    expect(note).toContain('Answer it in one sentence FIRST');
  });

  it('says the caller\'s answer is saved when the backend took it, instead of the before-save rules', () => {
    const note = buildActionNote(state(), { answered: 'Yes.' });
    expect(note).toContain('The caller said "Yes.", and that answer to your question is saved');
    expect(note).toContain("don't ask it again");
    expect(note).not.toContain('This state does not include anything from what the caller just said');
    expect(note.indexOf('is saved')).toBeLessThan(note.indexOf('REQUIRED ACTION:'));
    expect(lastLine(note)).toBe(`If they also gave another detail, save it with ${TOOL.UPDATE} first; otherwise ask the next thing now.`);
  });

  it('lets a question asked in the same breath as the save be answered, rather than asking another', () => {
    const note = buildActionNote(state(), { alreadySaid: 'Got it. What happened to the car?' });
    expect(note).toContain('You ALREADY SAID: "Got it. What happened to the car?"');
    expect(note).toContain("That question came before the details were saved: don't ask it again or anything else until they answer.");
  });

  it('asks for the urgency to be acknowledged only on the turn it is due', () => {
    expect(buildActionNote({ ...state(), urgent: true, acknowledgeUrgency: true })).toContain('urgent situation: acknowledge it briefly, once');
    expect(buildActionNote({ ...state(), urgent: true, acknowledgeUrgency: false })).not.toContain('urgent');
  });

  it('says nothing about saving, overlaps or earlier words unless there is something to say', () => {
    const note = buildActionNote(state());
    expect(note).not.toContain('ALREADY SAID');
    expect(note).not.toContain('while you were still speaking');
    expect(note).not.toContain('does not include anything');
    expect(note).not.toContain('THE CALLER');
  });

  it('never shows the number they are calling from until it is confirmed', () => {
    // The real call: the caller ID in CALL STATE was sent back as a "detail" on a turn with none.
    const note = buildActionNote(state());
    expect(note).toContain("- Callback number: the number they're calling from (not confirmed yet)");
    expect(note).not.toContain('8174098408');
    expect(buildActionNote({ ...state(), phoneConfirmed: true })).toContain('- Callback number: +18174098408 (confirmed)');
  });

  it('puts a complaint that went unanswered just before the last line, in the caller\'s words', () => {
    // The real call: "Why do you keep cutting me off?" - "What kind of help do you need right now?"
    const note = buildActionNote({ ...state(), callerSaid: { kind: 'complaint', text: 'Why do you keep cutting me off?' } });
    expect(note).toContain('YOU DID NOT ANSWER THIS. The caller complained: "Why do you keep cutting me off?"');
    // Owned, not apologised for: every complaint used to be met with "Sorry about that".
    expect(note).toContain('start by owning it in a few words, with no apology');
    expect(note).not.toMatch(/\bsorry\b/i);
    const lines = note.split('\n');
    expect(lineOf(note, 'YOU DID NOT ANSWER THIS')).toBe(lines.length - 2);
    expect(lineOf(note, 'YOU DID NOT ANSWER THIS')).toBeGreaterThan(lineOf(note, 'DO NOT ASK ABOUT:'));
  });

  it('has an unanswered question answered first, and a line check acknowledged', () => {
    expect(buildActionNote({ ...state(), callerSaid: { kind: 'question', text: 'How much will it cost?' } })).toContain(
      'The caller asked: "How much will it cost?"',
    );
    expect(buildActionNote({ ...state(), callerSaid: { kind: 'line_check', text: 'Can you hear me?' } })).toContain('saying you can hear them');
  });

  it('gives the rest of a read-back the caller spoke over, word for word, and not the list to start again from', () => {
    const heard = 'Let me read that back. Your name is Ali, you need a tow, the vehicle is at 3114 Holloway Street, it';
    const note = buildActionNote({ ...state(), nextAction: 'AWAIT_CONFIRMATION', readBack: ALI, readBackHeard: heard });
    expect(note).toContain(`To finish the read-back, say exactly: "${renderReadBackRest(ALI, heard)}"`);
    expect(note).not.toContain('- Name: Ali');
    expect(lastLine(note)).toContain('then finish the read-back.');
  });

  it('gives the whole read-back word for word, not a list to phrase, after the required action', () => {
    // The real call: handed a list, the model read the number as "+18174098408".
    const note = buildActionNote({ ...state(), nextAction: 'CONFIRM_DETAILS', readBack: ALI }, { callerJustSaid: { text: 'How long?', kind: 'question' } });
    expect(note).toContain(`To read the details back, say exactly: "${renderReadBack(ALI)}"`);
    // No list of the details to phrase: the saved facts above it stay as they are.
    expect(note).not.toContain('- Name: Ali');
    expect(note).not.toMatch(/^- Callback number: \+18174098408$/m);
    expect(lineOf(note, 'To read the details back')).toBe(lineOf(note, 'REQUIRED ACTION: CONFIRM_DETAILS') + 2);
    // Asked a question first, the model answers it and then reads, rather than asking.
    expect(lastLine(note)).toContain('Answer it in one sentence, then read the details back.');
  });

  it('has the safety advice given after an answer, not "the next thing" asked', () => {
    const note = buildActionNote({ ...state(), nextAction: 'HANDLE_SAFETY' }, { callerJustSaid: { text: 'Can you hear me?', kind: 'line_check' } });
    expect(lastLine(note)).toBe("They're checking the line. Say you can hear them, then give the safety advice.");
  });
});

describe('what is still needed, and what is off limits', () => {
  it('lists every detail still to get, in order, before the required action, and gives the leave to choose after its ask', () => {
    const note = buildActionNote(state(), { beforeSave: true });
    const lines = note.split('\n');
    expect(state().needed).toEqual([
      { topic: 'location', asked: 0 },
      { topic: 'vehicle', asked: 0 },
      { topic: 'condition', asked: 0 },
      { topic: 'movable', asked: 0 },
      { topic: 'callback_number', asked: 0 },
    ]);
    expect(lines).toContain('STILL NEEDED, in order: the location; the vehicle; what is wrong with the vehicle; whether it can move; the callback number');
    expect(lineOf(note, 'STILL NEEDED, in order:')).toBeLessThan(lineOf(note, 'REQUIRED ACTION:'));
    // The backend's own question first, then that another may be taken in its place.
    expect(lines[lineOf(note, 'REQUIRED ACTION:') + 1]).toBe(state().ask);
    expect(lines[lineOf(note, 'REQUIRED ACTION:') + 2]).toMatch(/^That is the usual next question\. If another thing on the STILL NEEDED list follows better/);
    expect(lines[lineOf(note, 'REQUIRED ACTION:') + 2]).toContain('Never ask for something asked twice already, and never two things at once.');
  });

  it('keeps off limits only what is not still needed: what is saved, and where to take the vehicle', () => {
    // The plan still has everything but the one question as not to be asked; the note no longer says so of what is missing.
    expect(state().doNotAsk).toEqual(expect.arrayContaining(['vehicle', 'condition', 'movable', 'callback_number', 'name', 'service', 'destination']));
    expect(buildActionNote(state(), { beforeSave: true }).split('\n')).toContain('DO NOT ASK ABOUT: their name, what help they need, where to take the vehicle');
  });

  it('says how often the caller has heard each one asked for', () => {
    const ctx = {
      ...initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: '3114 Holloway Street' }),
      asked: { ASK_VEHICLE: { count: 1, turn: 2 } },
      talkedOver: { ASK_VEHICLE: 1 },
    };
    const snapshot = describeIntake(ctx, determineNextAction(ctx, { emergencyNumber: '911' }));
    expect(snapshot.nextAction).toBe('ASK_VEHICLE');
    const listed = buildActionNote(snapshot).split('\n').find((line) => line.startsWith('STILL NEEDED'))!;
    // Put once and counted, and once more talked over: twice in the caller's ears.
    expect(listed).toBe('STILL NEEDED, in order: the vehicle (asked 2 times); what is wrong with the vehicle; whether it can move; their name; the callback number');
    const once = { ...ctx, talkedOver: {} };
    expect(buildActionNote(describeIntake(once, determineNextAction(once, { emergencyNumber: '911' })))).toContain('STILL NEEDED, in order: the vehicle (asked once); what is wrong');
  });

  it('lists the one thing left without the leave to choose, and nothing once there is nothing to ask', () => {
    const ctx = {
      ...initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: '3114 Holloway Street', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'flat tire', vehicleMovable: false, customerName: 'Ali' }),
      vehicleYear: '2016',
    };
    const last = describeIntake(ctx, determineNextAction(ctx, { emergencyNumber: '911' }));
    expect(last.nextAction).toBe('CONFIRM_CALLBACK_NUMBER');
    const note = buildActionNote(last, { beforeSave: true });
    expect(note.split('\n')).toContain('STILL NEEDED, in order: the callback number');
    expect(note).not.toContain('That is the usual next question.');
    expect(note).toContain('DO NOT ASK ABOUT: what help they need, the location, the vehicle, what is wrong with the vehicle, whether it can move, their name, where to take the vehicle');

    // The read-back and the safety advice are said as given: no list, and everything else stays off limits.
    const done = { ...ctx, phoneConfirmed: true };
    const readBack = describeIntake(done, determineNextAction(done, { emergencyNumber: '911' }));
    expect(readBack.nextAction).toBe('CONFIRM_DETAILS');
    expect(readBack.needed).toBeUndefined();
    expect(buildActionNote(readBack)).not.toContain('STILL NEEDED');
    const safety = buildActionNote({ ...state(), nextAction: 'HANDLE_SAFETY' }, { beforeSave: true });
    expect(safety).not.toContain('STILL NEEDED');
    expect(safety).not.toContain('That is the usual next question.');
    expect(safety).toContain('DO NOT ASK ABOUT: the vehicle, what is wrong with the vehicle, whether it can move, their name, the callback number, what help they need, where to take the vehicle');
  });
});

describe('the instructions for a reply that speaks first and is saved after', () => {
  const said = { text: 'Exit 42.', kind: 'detail' } as const;

  it('quote the words, forbid a tool, list what is still needed, and have the next thing asked for if the first was given', () => {
    const lines = speakThenSaveInstructions(state(), said, false).split('\n');
    expect(lines).toEqual([
      'The caller just said: "Exit 42." (a rough transcript: go by what you heard).',
      'Do not call a tool in this reply: what they said is saved straight after it.',
      'Still needed, in order: the location; the vehicle; what is wrong with the vehicle; whether it can move; the callback number.',
      // The acknowledgement is the gateway's, from a recording: the model starts with their word or the question.
      'If what they said gives the location: Start with their key word in two or three words if it helps ("A Civic."), or with the question itself. Do not open with an acknowledgement word ("Okay", "Got it", "Alright", "Sure"). Then ask for the vehicle, or for whichever other thing still needed follows best, in your own short words.',
      `If it does not: answer anything they asked in one short sentence, then ask for it. ${state().ask}`,
      'One question at most. No apology. Nothing else.',
    ]);
    expect(lines.join('\n')).not.toContain(TOOL.UPDATE);
  });

  it('say there is no transcript when the words are not here yet, and are otherwise the same', () => {
    const lines = speakThenSaveInstructions(state(), undefined, false).split('\n');
    expect(lines[0]).toBe('The caller has just spoken. There is no transcript yet: go by what you heard.');
    expect(lines.slice(1)).toEqual(speakThenSaveInstructions(state(), said, false).split('\n').slice(1));
  });

  it('show both readings of a line the two transcribers read differently', () => {
    const text = speakThenSaveInstructions(state(), { text: 'Artó?', kind: 'unknown', other: 'At Coke.' }, false);
    expect(text.split('\n')[0]).toBe('The caller just said: "Artó?" (a second transcript has: "At Coke.") (a rough transcript: go by what you heard).');
  });

  it('have no second acknowledgement said after a recorded one', () => {
    const text = speakThenSaveInstructions(state(), said, true);
    expect(text).toContain('If what they said gives the location: They have just heard a short acknowledgement from you: do not say another, start with the question itself. Do not open with an acknowledgement word ("Okay", "Got it", "Alright", "Sure"). Then ask for the vehicle');
    expect(text).not.toContain('Start with their key word');
    // With or without a recorded one, the model opens with no acknowledgement word of its own.
    expect(speakThenSaveInstructions(state(), said, false)).toContain('Do not open with an acknowledgement word ("Okay", "Got it", "Alright", "Sure").');
    expect(speakThenSaveInstructions(state(), said, false)).not.toContain('do not say another');
  });

  it('have only an ack said when the one thing still needed is given: what follows is not the model\'s to ask', () => {
    const ctx = {
      ...initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: '3114 Holloway Street', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'flat tire', vehicleMovable: false, customerName: 'Ali' }),
      vehicleYear: '2016',
    };
    const last = describeIntake(ctx, determineNextAction(ctx, { emergencyNumber: '911' }));
    expect(last.needed).toEqual([{ topic: 'callback_number', asked: 0 }]);
    const lines = speakThenSaveInstructions(last, { text: 'Yes.', kind: 'backchannel' }, false).split('\n');
    expect(lines[2]).toBe('Still needed, in order: the callback number.');
    expect(lines[3]).toBe('If what they said gives the callback number: say a short ack and nothing else; the next step follows by itself.');
    expect(lines[4]).toBe(`If it does not: answer anything they asked in one short sentence, then ask for it. ${last.ask}`);
    expect(lines.join('\n')).not.toContain('whichever other thing');
  });

  it('name the question\'s own topic, and list nothing, for a state that carries no list', () => {
    const { needed: _none, ...bare } = state();
    const lines = speakThenSaveInstructions(bare, said, false).split('\n');
    expect(lines.some((line) => line.startsWith('Still needed'))).toBe(false);
    expect(lines[2]).toBe('If what they said gives the location: say a short ack and nothing else; the next step follows by itself.');
  });
});

describe('the instructions for the save after a spoken reply', () => {
  it('quote the words as a rough transcript and ask for the tool alone, with every detail and no words', () => {
    expect(saveAfterInstructions('Exit 42.').split('\n')).toEqual([
      'Now save what the caller said just before your last reply. "Exit 42." is a rough transcript: save what you heard them say, in their words.',
      `Call ${TOOL.UPDATE} with every detail of the job in it and nothing else. If it held no detail, call it with nothing new. Say nothing. Mark nothing as confirmed.`,
    ]);
  });

  it('go by what the model heard when the words never came', () => {
    const lines = saveAfterInstructions('').split('\n');
    expect(lines[0]).toBe('Now save what the caller said just before your last reply, as you heard it, in their words.');
    expect(lines[0]).not.toContain('""');
    expect(lines[1]).toBe(saveAfterInstructions('Exit 42.').split('\n')[1]);
  });

  it('have the whole call looked back over for a caller who says they have answered already, and never quote that line as the detail', () => {
    const lines = saveAfterInstructions('I already told you that.', true).split('\n');
    expect(lines).toEqual([
      'The caller says they have already told you something you asked for again. Look back over what they have said on this call.',
      `Call ${TOOL.UPDATE} with every detail of the job they gave that CALL STATE does not have yet, in their words, and nothing else. If there is none, call it with nothing new. Say nothing. Mark nothing as confirmed.`,
    ]);
    expect(lines.join('\n')).not.toContain('I already told you that.');
  });

  it('tell the model, with the question known to follow, not to say a second acknowledgement after a recorded one', () => {
    // The line to ask is the last thing in quotes, and no acknowledgement word opens the reply.
    expect(speakFirstInstructions('A Honda Civic.', "What's wrong with it?").split('\n')[2]).toBe(
      'Do not open with an acknowledgement word ("Okay", "Got it", "Alright", "Sure"). Say their key word back in two or three words if it helps, then ask exactly: "What\'s wrong with it?"',
    );
    expect(speakFirstInstructions('A Honda Civic.', "What's wrong with it?", true).split('\n')[2]).toBe(
      'They have just heard a short acknowledgement from you. Do not say another: ask exactly: "What\'s wrong with it?"',
    );
  });
});

describe('the live rule is the last thing the model reads', () => {
  const READ_BACK = { ...state(), nextAction: 'CONFIRM_DETAILS' as const, readBack: ALI };
  const cases: Array<[string, IntakeSnapshot, ActionNoteOptions, string]> = [
    ['before the save', state(), { beforeSave: true }, 'ANY detail'],
    ['after the save', state(), { alreadySaid: 'Got it.' }, 'If what they just said needs a reply'],
    ['an answer the backend saved', state(), { answered: 'Yes.', overlap: 'Yes.' }, 'If they also gave another detail'],
    ['the caller\'s words known', state(), { beforeSave: true, callerJustSaid: { text: SAID.complaint, kind: 'complaint' } }, "That's a complaint."],
    ['with an unanswered earlier line', { ...state(), callerSaid: { kind: 'question', text: 'Who is this?' } }, { beforeSave: true }, 'ANY detail'],
    ['with the read-back', READ_BACK, { callerJustSaid: { text: SAID.backchannel, kind: 'backchannel' } }, 'Just an acknowledgement: read the details back.'],
    ['with the question after this one', conditionState(), { beforeSave: true }, 'But if it answers your question: save it'],
    ['with the question after this one and an unanswered earlier line', { ...conditionState(), callerSaid: { kind: 'question', text: 'Who is this?' } }, { beforeSave: true }, 'But if it answers your question: save it'],
  ];

  it.each(cases)('%s', (_, snapshot, options, rule) => {
    const note = buildActionNote(snapshot, options);
    const last = note.split('\n').length - 1;
    expect(lastLine(note).startsWith(rule)).toBe(true);
    for (const marker of ['REQUIRED ACTION:', 'DO NOT ASK ABOUT:', 'To read the details back', 'YOU DID NOT ANSWER THIS', 'THE CALLER JUST SAID']) {
      expect(lineOf(note, marker), marker).toBeLessThan(last);
    }
  });
});

describe('the note when the caller\'s words are known', () => {
  it('quotes the words and gives one directive for every kind, last, in place of the before-save rules', () => {
    for (const kind of KINDS) {
      const note = buildActionNote(state(), { beforeSave: true, callerJustSaid: { text: 'I asked you something else.', kind } });
      const lines = note.split('\n');
      expect(lines.at(-2), kind).toBe('THE CALLER JUST SAID: "I asked you something else."');
      expect(note, kind).not.toContain('This state does not include anything from what the caller just said');
      expect(lineOf(note, 'THE CALLER JUST SAID'), kind).toBeGreaterThan(lineOf(note, 'DO NOT ASK ABOUT:'));
    }
  });

  it.each<[CallerWordsKind, string]>([
    ['question', "That's a question. Answer it in one sentence, then ask the next thing."],
    ['complaint', `That's a complaint. Own it in a few words ("You're right.", "Fair enough.", "I hear you."), then ask the next thing. Don't say sorry. Don't explain.`],
    ['line_check', "They're checking the line. Say you can hear them, then ask the next thing."],
    ['small_talk', "That's small talk. Answer it like a person, in a few words, then ask the next thing."],
    ['asking_for_time', "They asked for a moment. Say that's fine and wait; ask nothing."],
    ['unknown', 'If it needs an answer, answer it in one sentence; then ask the next thing.'],
  ])('tells the model what to do about a %s', (kind, directive) => {
    expect(lastLine(buildActionNote(state(), { callerJustSaid: { text: SAID[kind], kind } }))).toContain(directive);
  });

  it('has a cut-off line finished before anything is asked, in the caller\'s own last words', () => {
    // The real call: "Okay, so what happens if we try to" - "Where is the vehicle right now?"
    const finish = (text: string) => lastLine(buildActionNote(state(), { callerJustSaid: { text, kind: 'unfinished' } }));
    // No "Sorry," in front: nothing has gone wrong. The line opens with their own word, capitalised.
    expect(finish(SAID.unfinished)).toBe('They were cut off mid-sentence. Ask them to finish, like: "Try to what?" Say only that: the REQUIRED ACTION question waits for your next reply.');
    expect(finish('My car is on I-95 at the')).toContain('"At the what?"');
    // A word or two is nothing to pick up from: on real calls (116f03e7, 0cf1736c) "I'm" was all a transcriber
    // caught of a second and a half of speech, and the caller was asked "Sorry, I'm what?". They are given the floor.
    expect(finish('So I,')).toContain('"Go ahead."');
    expect(finish("I'm")).toContain('"Go ahead."');
    expect(finish('The')).toContain('"Go ahead."');
    expect(finish('...')).toContain('"Go ahead."');
    for (const text of [SAID.unfinished, 'My car is on I-95 at the', 'So I,', "I'm", '...']) expect(finish(text), text).not.toMatch(/\bsorry\b/i);
  });

  it('owns a complaint about the call with no apology, and says sorry once a call for one about the service', () => {
    const rule = (text: string, apologised?: boolean) =>
      lastLine(buildActionNote(state(), { callerJustSaid: { text, kind: 'complaint' }, ...(apologised ? { apologised } : {}) }));
    // About this call: owned. The caller of d16a64b4 asked "why do you keep apologizing?".
    expect(rule('You keep cutting me off.')).toContain('Own it in a few words');
    expect(rule('You keep cutting me off.')).toContain("Don't say sorry.");
    // About the service the company gave: sorry, once.
    expect(rule('I called an hour ago and nobody came.')).toContain('Say sorry once, in a few words');
    // Said already on this call: not again, whatever the complaint.
    expect(rule('I called an hour ago and nobody came.', true)).toContain("You've said sorry on this call already: don't say it again.");
    expect(rule('I called an hour ago and nobody came.', true)).not.toContain('Say sorry once');
    expect(rule('You keep cutting me off.', true)).toContain("don't say it again");
  });

  it('tells a caller who says they have answered already what is saved, and goes on: no explanation, no sorry, and not the question again', () => {
    // Real call d16a64b4: "What did I just say?" and "Why are you asking again?" each got an explanation and then a question again.
    // The backend has closed the question they mean (`saidAlready` in intake.ts), so the required action is already the next thing.
    const SAID_ALREADY =
      'They\'ve answered that already, as far as they\'re concerned. Don\'t ask it again, don\'t explain and don\'t say sorry. Say in one short sentence what you have so far, from CALL STATE ("Okay, I\'ve got ..."), then ask the next thing.';
    const rule = (text: string, kind: 'complaint' | 'question', extra: { apologised?: boolean; beforeSave?: boolean } = {}) =>
      lastLine(buildActionNote(state(), { callerJustSaid: { text, kind }, ...extra }));
    for (const text of ['Why do you keep asking me that?', 'I already told you.', 'How many times do I have to say it?']) expect(rule(text, 'complaint'), text).toBe(SAID_ALREADY);
    for (const text of ['What did I just say?', 'Why are you asking me that again?']) expect(rule(text, 'question'), text).toBe(SAID_ALREADY);
    // Whether or not a sorry was said before, and before a save as after one.
    expect(rule('I already told you.', 'complaint', { apologised: true })).toBe(SAID_ALREADY);
    expect(rule('What did I just say?', 'question', { beforeSave: true })).toBe(SAID_ALREADY);
    // Not "What?": that is the question put again, plainly. And not any other question.
    expect(rule('What did you say?', 'question')).not.toBe(SAID_ALREADY);
    expect(rule(SAID.question, 'question')).not.toBe(SAID_ALREADY);
    // Only for a question or a complaint: a line with a detail in it is saved as one.
    expect(lastLine(buildActionNote(state(), { callerJustSaid: { text: "I already told you, it's a Honda Civic.", kind: 'detail' } }))).not.toBe(SAID_ALREADY);
  });

  it('has a detail saved first while the state predates it, and only what is missing saved after', () => {
    const before = buildActionNote(state(), { beforeSave: true, callerJustSaid: { text: SAID.detail, kind: 'detail' } });
    expect(lastLine(before)).toBe(
      `That's a rough transcript: save what you heard them say, in their words. Save it with ${TOOL.UPDATE} first and say nothing until the result. If it also asked something, answer that after the save.`,
    );
    // After the save it is in CALL STATE; the question in the same line is answered then.
    const after = buildActionNote(state(), { alreadySaid: 'Okay.', callerJustSaid: { text: SAID.detail, kind: 'detail' } });
    expect(lastLine(after)).toBe(
      `If any of it isn't in CALL STATE yet, save that with ${TOOL.UPDATE} first. If it also asked something, answer that in one sentence; then ask the next thing.`,
    );
  });

  it('says a recorded ack was heard without quoting it, so the model does not say it again', () => {
    // Live run, 18 Nov: shown ALREADY SAID: "Alright.", the model said "Alright. What's wrong with it?".
    const note = buildActionNote(state(), { acked: true, callerJustSaid: { text: SAID.detail, kind: 'detail' } });
    expect(note).toContain("The caller has just heard a short ack from you. Don't say another: start with what comes next.");
    expect(note).not.toContain('ALREADY SAID');
    // Above the required action, like the line for what the model said itself.
    expect(note.indexOf('has just heard a short ack')).toBeLessThan(note.indexOf('REQUIRED ACTION'));
    // Nothing in quotes that the note without it does not have: no ack for the model to copy.
    const quotes = (text: string) => text.match(/"[^"\n]+"/g) ?? [];
    expect(quotes(note)).toEqual(quotes(buildActionNote(state(), { callerJustSaid: { text: SAID.detail, kind: 'detail' } })));
    expect(buildActionNote(state(), {})).not.toContain('short ack');
  });

  it('has a short line that may answer the question saved first while the state predates it', () => {
    // A yes is an answer: on a real call "Yes." was heard three times, nothing saved, and the question asked again.
    for (const kind of ['backchannel', 'unknown'] as const) {
      expect(lastLine(buildActionNote(state(), { beforeSave: true, callerJustSaid: { text: 'Yeah.', kind } })), kind).toContain(
        `save it with ${TOOL.UPDATE} first and say nothing until the result`,
      );
      expect(lastLine(buildActionNote(state(), { callerJustSaid: { text: 'Yeah.', kind } })), kind).not.toContain(TOOL.UPDATE);
    }
    expect(lastLine(buildActionNote(state(), { callerJustSaid: { text: 'Okay.', kind: 'backchannel' } }))).toBe('Just an acknowledgement: ask the next thing.');
  });

  it('never has a line that needs a reply saved', () => {
    for (const kind of ['question', 'complaint', 'line_check', 'small_talk', 'unfinished', 'asking_for_time'] as const) {
      expect(lastLine(buildActionNote(state(), { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } })), kind).not.toContain(TOOL.UPDATE);
    }
  });

  it('quotes an unanswered line once when it is the very line the caller just said', () => {
    const said = { kind: 'complaint' as const, text: 'I asked you something else.' };
    const once = buildActionNote({ ...state(), callerSaid: said }, { callerJustSaid: { text: said.text, kind: 'complaint' } });
    expect(once.match(/I asked you something else\./g)).toHaveLength(1);
    expect(once).not.toContain('YOU DID NOT ANSWER THIS');
    const twice = buildActionNote({ ...state(), callerSaid: said }, { callerJustSaid: { text: 'What do you have so far?', kind: 'question' } });
    expect(twice).toContain('YOU DID NOT ANSWER THIS');
    expect(twice).toContain('THE CALLER JUST SAID: "What do you have so far?"');
    expect(lineOf(twice, 'YOU DID NOT ANSWER THIS')).toBe(lineOf(twice, 'THE CALLER JUST SAID') - 1);
  });
});

describe('the note that names the question after this one', () => {
  // Real call 5176f4be: told to save, say nothing and wait for a second reply
  // to ask with, the model kept the caller waiting a median of two seconds.
  const ROUGH = "That's a rough transcript: save what you heard them say, in their words.";
  const SAVE_FIRST = `save it with ${TOOL.UPDATE} first and say nothing until the result`;
  const without = (): IntakeSnapshot => {
    const { ifAnswered: _named, ...rest } = conditionState();
    return rest;
  };

  it('is built from a plan that names one', () => {
    expect(conditionState().nextAction).toBe('ASK_VEHICLE_CONDITION');
    expect(conditionState().ifAnswered).toEqual({ topic: 'name', sample: 'And who am I speaking with?' });
    expect(state().ifAnswered).toBeUndefined();
  });

  describe('for the vehicle question', () => {
    // What follows a make and model is what is wrong with it. A caller who
    // says only "a pickup" is asked for the make and model instead, so the
    // note names the follow-up for that one answer, and the kind alone is
    // saved first and waits for the result like any other detail.
    const vehicleState = () => {
      const ctx = initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: '3114 Holloway Street' });
      return describeIntake(ctx, determineNextAction(ctx, { emergencyNumber: '911' }));
    };
    const FOR_A_MAKE_AND_MODEL = `it's a make and model: save it with ${TOOL.UPDATE} and, in the same reply, say a short ack and ask: "What's wrong with it?"`;

    it('is named for an answer that is a make and model, and for no other', () => {
      expect(vehicleState().nextAction).toBe('ASK_VEHICLE');
      expect(vehicleState().ifAnswered).toEqual({ topic: 'condition', sample: "What's wrong with it?" });
      const lines = buildActionNote(vehicleState(), { beforeSave: true }).split('\n');
      expect(lines.slice(-2)).toEqual([`ANY detail (a yes or no counts): save it with ${TOOL.UPDATE} first and say nothing until the result.`, `But if ${FOR_A_MAKE_AND_MODEL}`]);
      expect(buildActionNote(vehicleState(), { beforeSave: true })).not.toContain('answers your question');
    });

    it.each<[CallerWordsKind, string]>([
      ['detail', `But if it's a make and model: save it with ${TOOL.UPDATE} and, in the same reply, say a short ack, answer anything it asked, and ask: "What's wrong with it?"`],
      ['backchannel', `If ${FOR_A_MAKE_AND_MODEL}`],
      ['unknown', `But if ${FOR_A_MAKE_AND_MODEL}`],
    ])('says so after a quoted %s too', (kind, ending) => {
      const note = buildActionNote(vehicleState(), { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } });
      expect(lastLine(note).endsWith(ending)).toBe(true);
    });

    it('stays within the length of a note that names a follow-up', () => {
      const count = (note: string) =>
        note
          .split('\n')
          .filter((line) => !line.startsWith('DO NOT ASK ABOUT:'))
          .join(' ')
          .split(/\s+/)
          .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
      // Without the list of what is still needed and the leave to choose among it (`CHOICE_LINES`).
      expect(count(withoutChoice(buildActionNote(vehicleState(), { beforeSave: true })))).toBeLessThanOrEqual(110);
    });
  });

  it('keeps the usual words for every other question', () => {
    expect(buildActionNote(conditionState(), { beforeSave: true })).toContain('But if it answers your question: save it');
  });

  it('ends, with the caller\'s words unknown, on saving the answer and asking that question in one reply', () => {
    const lines = buildActionNote(conditionState(), { beforeSave: true }).split('\n');
    expect(lines.slice(-3)).toEqual([
      'This state does not include anything from what the caller just said. Not a detail? Answer it in one sentence FIRST, then ask the REQUIRED ACTION question.',
      // Every detail is still saved, in the words that rule had; one that is not the answer changes what comes next, and waits for the result.
      `ANY detail (a yes or no counts): save it with ${TOOL.UPDATE} first and say nothing until the result.`,
      `But if it answers your question: save it with ${TOOL.UPDATE} and, in the same reply, say a short ack and ask: "And who am I speaking with?"`,
    ]);
  });

  it.each<[CallerWordsKind, string]>([
    [
      'detail',
      `${ROUGH} Save it with ${TOOL.UPDATE} first and say nothing until the result. But if it answers your question: save it with ${TOOL.UPDATE} and, in the same reply, say a short ack, answer anything it asked, and ask: "And who am I speaking with?"`,
    ],
    ['backchannel', `If it's only an acknowledgement, ask the REQUIRED ACTION question. ${SAVE_AND_ASK}`],
    [
      'unknown',
      `If it needs an answer, answer it in one sentence; then ask the REQUIRED ACTION question. If it's a detail, ${SAVE_FIRST}. But if it answers your question: save it with ${TOOL.UPDATE} and, in the same reply, say a short ack and ask: "And who am I speaking with?"`,
    ],
  ])('ends a quoted %s on it too, after the caller\'s words', (kind, rule) => {
    const lines = buildActionNote(conditionState(), { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } }).split('\n');
    expect(lines.at(-2)).toBe(`THE CALLER JUST SAID: "${SAID[kind]}"`);
    expect(lines.at(-1)).toBe(rule);
    // The line to say is the last thing read, and the save is in the same sentence as it.
    expect(lines.at(-1)!.endsWith('ask: "And who am I speaking with?"')).toBe(true);
    expect(lines.at(-1)!.lastIndexOf(TOOL.UPDATE)).toBeGreaterThan(lines.at(-1)!.lastIndexOf('. '));
  });

  it('keeps saving the rule for any detail, and silence until the result for one that is not the answer', () => {
    const notes = [
      buildActionNote(conditionState(), { beforeSave: true }),
      ...(['detail', 'unknown'] as const).map((kind) => buildActionNote(conditionState(), { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } })),
    ];
    for (const note of notes) {
      expect(note).toContain(`with ${TOOL.UPDATE} first`);
      expect(note).toContain('say nothing until the result');
      expect(note.indexOf('say nothing until the result')).toBeLessThan(note.indexOf('But if it answers your question:'));
    }
    expect(notes[0]).toContain('ANY detail (a yes or no counts): save it');
  });

  it('leaves a line that needs a reply of its own as it was', () => {
    for (const kind of ['question', 'complaint', 'line_check', 'small_talk', 'unfinished', 'asking_for_time'] as const) {
      const options: ActionNoteOptions = { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } };
      expect(buildActionNote(conditionState(), options), kind).toBe(buildActionNote(without(), options));
    }
  });

  it('is not named without one on the plan, on the note after a save, or once the backend has saved the answer', () => {
    const named = 'in the same reply';
    const quoted = { text: SAID.detail, kind: 'detail' } as const;
    for (const options of [{ beforeSave: true }, { beforeSave: true, callerJustSaid: quoted }] satisfies ActionNoteOptions[]) {
      expect(buildActionNote(conditionState(), options)).toContain(named);
      expect(buildActionNote(without(), options)).not.toContain(named);
      expect(buildActionNote(state(), options)).not.toContain(named);
    }
    // The note with the tool results asks from a state that has the answer in it.
    for (const options of [{}, { alreadySaid: 'Got it.' }, { callerJustSaid: quoted }, { answered: "It won't start." }] satisfies ActionNoteOptions[]) {
      expect(buildActionNote(conditionState(), options)).toBe(buildActionNote(without(), options));
      expect(buildActionNote(conditionState(), options)).not.toContain('And who am I speaking with?');
    }
    expect(replyInstructions(conditionState(), { text: SAID.question, kind: 'question' })).toBe(replyInstructions(without(), { text: SAID.question, kind: 'question' }));
  });

  it('is not named when a line said word for word comes next', () => {
    const readBack: IntakeSnapshot = { ...conditionState(), nextAction: 'CONFIRM_DETAILS', readBack: ALI };
    expect(buildActionNote(readBack, { beforeSave: true })).not.toContain('in the same reply');
  });
});

describe('a quoted detail is a transcript, not what the caller said', () => {
  // Real call 5176f4be: the transcriber wrote "Kalimantan Malay is 73rd", the
  // note quoted it, and the model saved that text as the location and read it back.
  const heard = { text: 'Kalimantan Malay is 73rd', kind: 'detail' } as const;
  const TRUST = "That's a rough transcript: save what you heard them say, in their words.";

  it('says so before the save, where the quote is what would be saved', () => {
    for (const snapshot of [state(), conditionState()]) {
      const lines = buildActionNote(snapshot, { beforeSave: true, callerJustSaid: heard }).split('\n');
      // The label is as it was: the prompt and the gateway refer to it.
      expect(lines.at(-2)).toBe('THE CALLER JUST SAID: "Kalimantan Malay is 73rd"');
      expect(lines.at(-1)!.startsWith(TRUST)).toBe(true);
    }
  });

  it('says nothing of it for any other kind of line, or once the save is done', () => {
    for (const kind of KINDS.filter((k) => k !== 'detail')) {
      expect(buildActionNote(conditionState(), { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } }), kind).not.toContain('rough transcript');
    }
    expect(buildActionNote(state(), { callerJustSaid: heard })).not.toContain('rough transcript');
  });
});

describe('the note is short', () => {
  /**
   * Words in the note, without DO NOT ASK (a list of labels, as long as the
   * plan's) and any read-back (said word for word). The ask is the
   * next-action engine's and is being made short in its own file; this one is
   * the length it aims at.
   */
  const all = (note: string) =>
    note
      .split('\n')
      .filter((line) => !line.startsWith('DO NOT ASK ABOUT:') && !line.includes('say exactly:'))
      .join(' ')
      .split(/\s+/)
      .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  /** The same, without the list of what is still needed and the leave to choose among it: those two lines have their own limit. */
  const words = (note: string) => all(withoutChoice(note));
  const midCall = (): IntakeSnapshot => ({ ...state(), ask: 'Ask exactly where on I-95. Say it like: "Where on I-95 are you? An exit or a mile marker?"' });

  it('is at most 90 words before the save, with the caller\'s words unknown', () => {
    expect(words(buildActionNote(midCall(), { beforeSave: true }))).toBeLessThanOrEqual(90);
  });

  it.each(KINDS)('is at most 90 words with a %s quoted, before or after the save', (kind) => {
    expect(words(buildActionNote(midCall(), { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } }))).toBeLessThanOrEqual(90);
    expect(words(buildActionNote(midCall(), { callerJustSaid: { text: SAID[kind], kind } }))).toBeLessThanOrEqual(90);
  });

  it('is at most 120 words where it also names the question after this one, and the question costs at most 30 of them', () => {
    // The follow-up costs some twenty-five words: a second reply costs the
    // caller two seconds. The limit was 110 while the vehicle was the first
    // question to have one, with three details saved. Nothing is named to
    // follow the vehicle now, so the first note with a follow-up has the
    // vehicle and whether it moves saved as well: two more lines of CALL
    // STATE, which is what the limit went up by.
    const { ifAnswered: _named, ...without } = conditionState();
    expect(words(buildActionNote(conditionState(), { beforeSave: true }))).toBeLessThanOrEqual(120);
    expect(words(buildActionNote(conditionState(), { beforeSave: true })) - words(buildActionNote(without, { beforeSave: true }))).toBeLessThanOrEqual(30);
    for (const kind of ['detail', 'backchannel', 'unknown'] as const) {
      const options: ActionNoteOptions = { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } };
      expect(words(buildActionNote(conditionState(), options)), kind).toBeLessThanOrEqual(120);
      expect(words(buildActionNote(conditionState(), options)) - words(buildActionNote(without, options)), kind).toBeLessThanOrEqual(30);
    }
    // Every other note for that state is as short as before.
    for (const kind of KINDS.filter((k) => !['detail', 'backchannel', 'unknown'].includes(k))) {
      expect(words(buildActionNote(conditionState(), { beforeSave: true, callerJustSaid: { text: SAID[kind], kind } })), kind).toBeLessThanOrEqual(90);
    }
    expect(words(buildActionNote(conditionState(), { alreadySaid: 'Got it.' }))).toBeLessThanOrEqual(90);
  });

  it('is at most 90 words after a save, with what the model already said', () => {
    expect(words(buildActionNote(midCall(), { alreadySaid: 'Got it, Mike.' }))).toBeLessThanOrEqual(90);
    expect(words(buildActionNote(midCall(), { alreadySaid: 'Got it. What happened to the car?' }))).toBeLessThanOrEqual(90);
  });

  it('pays at most 70 words more for the list of what is still needed and the leave to choose among it', () => {
    // Five things still needed on this call. The leave to choose is the same length whatever is needed; the list is as long as what is missing.
    expect(midCall().needed).toHaveLength(5);
    for (const options of [{ beforeSave: true }, { alreadySaid: 'Got it, Mike.' }] satisfies ActionNoteOptions[]) {
      const note = buildActionNote(midCall(), options);
      expect(all(note) - words(note)).toBeGreaterThan(0);
      expect(all(note) - words(note)).toBeLessThanOrEqual(70);
    }
    // With one thing left there is no choice to give: the list alone.
    const { needed, ...rest } = midCall();
    const one = buildActionNote({ ...rest, needed: needed!.slice(0, 1) }, { beforeSave: true });
    expect(one).not.toContain(CHOICE_LINES[1]);
    expect(all(one) - words(one)).toBeLessThanOrEqual(10);
  });
});

describe('the note after a stopped reply', () => {
  const plan = () => determineNextAction(initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: 'I-95' }));

  it('says the caller heard nothing only when nothing was heard, then gives the required action and its ask', () => {
    const note = redirectNote('callback_number', plan());
    expect(note).toContain('stopped before the caller heard it: the callback number has to wait');
    expect(note.split('\n').slice(1)).toEqual([`REQUIRED ACTION: ${plan().action}`, plan().ask]);
  });

  it('says a settled topic is settled, not "to wait", and gives the read-back word for word', () => {
    const ctx = {
      ...initialContext({ customerPhone: '+18174098408', serviceType: 'tow', location: 'I-95 near exit 42', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'flat tire', vehicleMovable: false, customerName: 'Ali' }),
      vehicleYear: '2016',
      phoneConfirmed: true,
    };
    const plan = determineNextAction(ctx);
    expect(plan.action).toBe('CONFIRM_DETAILS');
    const note = redirectNote('callback_number', plan, 'Is the number');
    expect(note).toContain('the callback number is already settled, so do not ask about it again');
    expect(note).not.toContain('has to wait');
    expect(lastLine(note)).toBe(`To read the details back, say exactly: "${renderReadBack(plan.summary!)}"`);
  });

  it('names what is wrong with the vehicle in words, when it has to wait', () => {
    expect(redirectNote('condition', plan())).toContain('what is wrong with the vehicle has to wait');
    expect(buildActionNote(state())).toContain('what is wrong with the vehicle');
  });

  it('says what the caller heard when they heard some of it', () => {
    const note = redirectNote('callback_number', plan(), 'Is this the best');
    expect(note).toContain('The caller heard you begin "Is this the best"');
    expect(note).toContain("Don't finish that question.");
    expect(note).not.toContain('before the caller heard it');
  });
});

describe("the instructions for the caller's name (579edadd)", () => {
  it('ask a caller to spell a name that did not come through, with none of it said back and nothing saved', () => {
    const text = spellNameInstructions("It's travel.");
    expect(text).toContain(`Say exactly: "${SPELL_YOUR_NAME}"`);
    expect(text).toContain("don't say any of it back");
    expect(text).not.toContain(TOOL.UPDATE);
  });

  it('thank the caller by their first name, ask the question after it, and save the name itself', () => {
    expect(nameSpeakFirstInstructions('Trevor Smith', 'What year is the Corolla?')).toContain('Say "Thanks, Trevor." and then ask exactly: "What year is the Corolla?"');
    expect(nameSpeakFirstInstructions('Big Michael', 'What year is the Corolla?')).toContain('Say "Thanks, Michael."');
    expect(saveNameInstructions('Trevor')).toContain(`call ${TOOL.UPDATE} with customerName "Trevor" and nothing else`);
    expect(spelledNameInstructions('Trevor')).toContain(`as customerName "Trevor" first`);
  });
});

describe("the instructions sent with a reply to the caller's words", () => {
  it('quote the words, say what to do, and give the next question, for a line that needs a reply', () => {
    // The real call (07fd8ed3): "How's your day going?" four times; the note said to answer first; three replies were the next question.
    const text = replyInstructions(state(), { text: "How's your day going?", kind: 'small_talk' })!;
    expect(text).toContain(`The caller just said: "How's your day going?"`);
    expect(text).toContain("That's small talk");
    expect(text).toContain(`The next thing: ${state().ask}`);
    expect(text.split(/\n/).at(-1)).toContain('Start your reply with your answer');
  });

  it('give the reason first to a caller who asks why a detail is wanted (real call f2024525, turn 11)', () => {
    // "Why are you asking me so directly where I am?" was met with "Understood. What's the make and model of the car?".
    const said = { text: 'Why are you asking me so directly where I am?', kind: 'question' as const };
    const text = replyInstructions(state(), said)!;
    expect(text).toContain("They asked why you need it. Start with the reason, in your own words: it's so the driver can find you.");
    expect(text).not.toContain("That's a question");
    // For the question on the table, when the words name no detail.
    expect(replyInstructions({ ...state(), nextAction: 'ASK_CUSTOMER_NAME' }, { text: 'Why do you need that?', kind: 'question' })).toContain("it's so the team can call you back");
    for (const action of ['ASK_LOCATION', 'ASK_VEHICLE', 'ASK_VEHICLE_CONDITION', 'ASK_VEHICLE_MOVABLE', 'ASK_CUSTOMER_NAME', 'ASK_CALLBACK_NUMBER']) {
      expect(REASON_FOR[action], action).toBeTruthy();
    }
  });

  it('reply to a complaint one of two disagreeing transcripts has, quoting both (real call f2024525, turn 9)', () => {
    // The other reading alone, as the call had it: "rushy rushy" was of no known kind then.
    const said = readTurn('Purple monkey.', "Mhmm. It was too confrontational, like, calm down a bit. Don't need to be so rashid rashid.");
    expect(said.kind).toBe('complaint');
    const text = replyInstructions(state(), { ...said, text: "Don't need to be so rushy rushy.", other: said.text })!;
    expect(text).toContain(`The caller just said: "Don't need to be so rushy rushy." (a second transcript has: "Mhmm. It was too confrontational`);
    expect(text).toContain("That's a complaint. Own it in a few words");
    expect(text).toContain('The two transcripts disagree');
    expect(text).toContain(`If what you heard also gave a detail, save it with ${TOOL.UPDATE} first`);
    expect(text.split(/\n/).at(-1)).toContain('Start your reply with your answer');
  });

  it('put the question again, plainly, to a caller who did not catch it', () => {
    // Real call ca8243f5: "What?" was met with "It's about your car trouble, what happened?".
    const text = replyInstructions(state(), { text: 'What?', kind: 'question' })!;
    expect(text).toContain(`The caller just said: "What?"`);
    expect(text).toContain("They didn't catch what you said. Say your question again");
    expect(text).toContain(`The question: ${state().ask}`);
    expect(text).not.toContain("That's a question");
    expect(text).not.toContain('Start your reply with your answer');
  });

  it('ask only for the rest of a sentence that was cut off', () => {
    const text = replyInstructions(state(), { text: 'Okay, so what happens if we try to', kind: 'unfinished' })!;
    expect(text).toContain('"Try to what?"');
    expect(text).not.toMatch(/\bsorry\b/i);
    expect(text).not.toContain('The next thing');
  });

  it('are not sent for a detail, an acknowledgement, or when a word-for-word line follows', () => {
    expect(replyInstructions(state(), { text: "I'm at exit 42.", kind: 'detail' })).toBeNull();
    expect(replyInstructions(state(), { text: 'Okay.', kind: 'backchannel' })).toBeNull();
    expect(replyInstructions({ ...state(), nextAction: 'CONFIRM_DETAILS' }, { text: 'How long will it take?', kind: 'question' })).toBeNull();
  });

  it('tell the model to talk back to a caller whose line fits no list and is long enough to be talk', () => {
    // The real call (8b6ae0a9): met with "Where are you right now?".
    const said = 'Okay, so you can only help me with my vehicle issues.';
    const text = remarkInstructions(state(), { text: said, kind: 'unknown' })!;
    expect(text).toContain(`The caller just said: "${said}"`);
    expect(text).toContain('reply to what they said, like a person would');
    // A detail the lists missed is still saved, and nothing about the caller is.
    expect(text).toContain(`save it with ${TOOL.UPDATE}`);
    expect(text).toContain('Never save a remark about the caller or the call.');
    expect(text).toContain(`Then: ${state().ask}`);
    expect(text.split(/\n/).at(-1)).toContain('start your reply with your answer');
  });

  it('are left to the note for a short line, which is more often an answer the lists missed', () => {
    expect(remarkInstructions(state(), { text: 'Bob.', kind: 'unknown' })).toBeNull();
    expect(remarkInstructions(state(), { text: 'A Corolla, I think.', kind: 'unknown' })).toBeNull();
    // Kinds with instructions of their own, and lines said word for word.
    expect(remarkInstructions(state(), { text: 'What kind of information have I already given you?', kind: 'question' })).toBeNull();
    expect(remarkInstructions({ ...state(), nextAction: 'CONFIRM_DETAILS' }, { text: 'Okay, so you can only help me with cars.', kind: 'unknown' })).toBeNull();
  });
});

describe('a turn the two transcribers read differently (real call 4dbce454)', () => {
  const said = { text: "He's not signing.", kind: 'unknown' as const, other: "So it's not static." };

  it('quotes both in the note, as transcripts and not as what was said, and leaves the save to what the model heard', () => {
    const lines = buildActionNote(state(), { beforeSave: true, callerJustSaid: said }).split('\n');
    expect(lines.at(-2)).toBe('THE CALLER JUST SAID: "He\'s not signing." (a second transcript has: "So it\'s not static.")');
    expect(lines.at(-1)).toContain('The two transcripts disagree, so trust neither: go by what you heard them say.');
    expect(lines.at(-1)).toContain(`save it with ${TOOL.UPDATE} first and say nothing until the result`);
    // Not made out: no apology for it, the question is put again in plain words.
    expect(lines.at(-1)).toContain("If you couldn't make it out, don't apologise: ask the next thing in a few plain words.");
  });

  it('says the same with the reply itself, however short the line', () => {
    const instructions = remarkInstructions(state(), { text: 'Artó?', kind: 'unknown', other: 'At Coke.' });
    expect(instructions).toContain('Two rough transcripts of what the caller just said: "Artó?" and "At Coke."');
    expect(instructions).toContain('go by what you heard them say');
    expect(instructions).toContain(TOOL.UPDATE);
    expect(instructions).toContain(`Then: ${state().ask}`);
  });

  it('shows both readings of a detail too', () => {
    const note = buildActionNote(state(), { beforeSave: true, callerJustSaid: { text: 'My son starting I need a tote.', kind: 'detail', other: "It's not starting. I need a tow." } });
    expect(note).toContain('(a second transcript has: "It\'s not starting. I need a tow.")');
    expect(note.split('\n').at(-1)).toContain("That's a rough transcript: save what you heard them say");
  });
});
