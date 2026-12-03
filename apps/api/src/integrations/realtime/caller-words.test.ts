import { describe, expect, it } from 'vitest';

import {
  asksWhy,
  isNoise,
  nothingToSave,
  whyAbout,
  type CallerWordsKind,
  NEEDS_REPLY,
  type YesNo,
  answerInDispute,
  answersQuestion,
  asksToHearAgain,
  classifyCallerWords,
  completeAnswer,
  fieldsInDispute,
  harmlessExtension,
  replyStillAnswers,
  hasOtherScript,
  hearingOf,
  inLatinScript,
  isBackchannel,
  isFirstName,
  isHesitation,
  nameAnswer,
  nameIn,
  readTurn,
  readYesNo,
  sameInformation,
  sameWords,
  saysAskedAlready,
  saysDoesNotKnow,
  saysUnsure,
  spelledName,
} from './caller-words';

describe('two transcripts of one caller turn (real call 4dbce454)', () => {
  // What the session's transcriber and the live transcriber each wrote, turn by turn.
  const DISAGREE: Array<[string, string]> = [
    ["He's not signing.", "So it's not static."],
    ["I don't know, it's frustrating.", "I don't know. It's not starting."],
    ['Artó?', 'At Coke.'],
    ['My son starting I need a tote.', "It's not starting. I need a tow."],
    ["It's German.", "It's Germaine."],
  ];
  const AGREE: Array<[string, string]> = [
    ['Hey, where are you guys located?', 'Hey. Where are you guys located?'],
    ['At 5532 Big River Drive?', 'At 5532 Big River Drive.'],
    ["I'm not sure.", 'Not sure.'],
    ['No, I don’t know.', "No. I don't know."],
    ['Jacob', 'Jacob.'],
    ['Yep.', 'Yeah.'],
    ['Yeah, it’s a corona.', "Yeah. It's a"],
    ['Okay.', 'Okay'],
    // One number written in two pieces (real call 7a0baa79): asked "Sorry, where was that?" for an address both had right.
    ['I am at 173rd Street.', "I'm at 1 73rd Street."],
  ];

  it.each(DISAGREE)('%j and %j are two readings', (a, b) => {
    expect(sameWords(a, b)).toBe(false);
    expect(sameWords(b, a)).toBe(false);
  });

  it.each(AGREE)('%j and %j are one reading', (a, b) => {
    expect(sameWords(a, b)).toBe(true);
    expect(sameWords(b, a)).toBe(true);
  });

  it('reads a turn with one transcript, or two that agree, as before', () => {
    expect(readTurn('Hey, where are you guys located?')).toEqual({ text: 'Hey, where are you guys located?', kind: 'question' });
    expect(readTurn('Hey, where are you guys located?', 'Hey. Where are you guys located?')).toEqual({ text: 'Hey, where are you guys located?', kind: 'question' });
  });

  it('replies to a question or a complaint in either of two transcripts that disagree, with both readings beside it', () => {
    // 4dbce454: "A tow.", heard as "Artó?" and "At Coke.": the second reads as a place, so the line is a detail, as before.
    expect(classifyCallerWords('Artó?')).toBe('question');
    expect(readTurn('Artó?', 'At Coke.')).toEqual({ text: 'Artó?', kind: 'detail', other: 'At Coke.' });
    // A question against a line of no known kind: replied to as a question. The gateway keeps the reply's tools
    // where the transcripts disagree, so what the model heard can still be saved.
    expect(readTurn('Purple monkey.', 'How long will it take?')).toEqual({ text: 'How long will it take?', kind: 'question', other: 'Purple monkey.' });
    // f2024525 turn 9, met with "Where are you right now?".
    const live = 'Mhmm. It was too confrontational, like, calm down a bit. Don\'t need to be so rashid rashid.';
    expect(readTurn("Don't need to be so rushy rushy.", live).kind).toBe('complaint');
    expect(readTurn('Purple monkey.', live)).toEqual({ text: live, kind: 'complaint', other: 'Purple monkey.' });
    expect(NEEDS_REPLY).toContain('complaint');
  });

  it('takes a detail in either transcript for a detail, and keeps both', () => {
    expect(readTurn('My son starting I need a tote.', "It's not starting. I need a tow.")).toEqual({
      text: 'My son starting I need a tote.',
      kind: 'detail',
      other: "It's not starting. I need a tow.",
    });
  });

  it('keeps a kind both transcripts make of the line, in whatever words', () => {
    expect(readTurn('How long will it take?', 'How long is it going to take?')).toEqual({ text: 'How long will it take?', kind: 'question' });
  });
});

describe('asksWhy', () => {
  it.each(['Why are you asking me so directly where I am?', 'Why do you need my name?', "What's that for?", 'Why does it matter?', 'Why do you want to know what car I have?'])(
    'hears %j as asking why a detail is wanted',
    (text) => expect(asksWhy(text)).toBe(true),
  );
  it.each(["Why didn't you answer me the first time?", 'Why is it taking so long?', 'How long will it take?', 'Where are you guys located?'])('does not hear %j so', (text) =>
    expect(asksWhy(text)).toBe(false),
  );
  it('knows what the question is about from its words', () => {
    expect(whyAbout('Why are you asking me so directly where I am?')).toBe('ASK_LOCATION');
    expect(whyAbout('Why do you need my name?')).toBe('ASK_CUSTOMER_NAME');
    expect(whyAbout("What's that for?")).toBeNull();
  });
});

describe('isNoise and nothingToSave (real calls 151e1a32, 6cbdb924, f2024525)', () => {
  it.each(['Oh', 'Ah.', 'The', 'Um', 'Huh?', ''])('takes %j for a noise', (text) => expect(isNoise(text)).toBe(true));
  it.each(['Tow.', 'Oh, a tow.', 'Yes.', 'Main Street'])('does not take %j for one', (text) => expect(isNoise(text)).toBe(false));
  it('finds nothing to save after thanks, small talk, a complaint or a noise, and something after a detail', () => {
    expect(nothingToSave({ text: 'Thank you', kind: classifyCallerWords('Thank you') }, 'ASK_SERVICE_TYPE')).toBe(true);
    expect(nothingToSave({ text: 'How is your day going?', kind: classifyCallerWords('How is your day going?') }, 'ASK_SERVICE_TYPE')).toBe(true);
    expect(nothingToSave({ text: "Don't need to be so rushy rushy.", kind: classifyCallerWords("Don't need to be so rushy rushy.") }, 'ASK_LOCATION')).toBe(true);
    expect(nothingToSave({ text: 'Oh', kind: classifyCallerWords('Oh') }, 'ASK_SERVICE_TYPE')).toBe(true);
    expect(nothingToSave({ text: 'My car is stuck.', kind: classifyCallerWords('My car is stuck.') }, 'ASK_SERVICE_TYPE')).toBe(false);
    // As before: a yes to a question a yes answers, and "I already told you", are saved after.
    expect(nothingToSave({ text: 'Yeah.', kind: 'backchannel' }, 'CONFIRM_CALLBACK_NUMBER')).toBe(false);
    expect(nothingToSave({ text: 'I already told you that.', kind: 'complaint' }, 'ASK_LOCATION')).toBe(false);
  });
  it.each(["Don't need to be so rushy rushy.", 'Goddamn, straight to the business.', 'You tell me'])('reads %j (f2024525) as a complaint', (text) =>
    expect(classifyCallerWords(text)).toBe('complaint'),
  );
});

describe('saysDoesNotKnow', () => {
  it.each(["I'm not sure.", 'Not sure.', "No, I don't know.", "I don't know", 'No idea.', 'I have no idea', "Um, I don't know the make or model.", "I can't remember.", 'Honestly, I dunno.'])(
    'hears %j as an answer: they do not know',
    (text) => expect(saysDoesNotKnow(text)).toBe(true),
  );

  it.each(["I don't know, it's not starting.", "I don't know where I am", "I'm not sure, maybe a Honda", 'No.', "It's a SUV.", "I don't know why you keep asking"])(
    'does not hear %j as that alone',
    (text) => expect(saysDoesNotKnow(text)).toBe(false),
  );
});

describe('saysUnsure', () => {
  // Real call d16a64b4: "I don't know what is going on with the car" was no answer to anything but the vehicle
  // question, and the question it answered was asked again.
  it.each([
    "I don't know.",
    "I'm not sure.",
    'Not sure.',
    'No idea.',
    'Dunno.',
    'Beats me.',
    "Yeah, I don't know.",
    "No, I don't know.",
    'Um, not really sure',
    "I really don't know",
    "I don't even know",
    "I don't know what's going on with the car.",
    "I don't know what is going on with the car",
    "I'm not sure what's wrong with it.",
    "I don't know where I am",
    "I'm not sure if it rolls",
    "I can't remember the year",
    "Um, I don't know the make or model.",
  ])('hears %j as an answer: they do not know', (text) => expect(saysUnsure(text)).toBe(true));

  it.each([
    "I don't know, it's not starting",
    "I don't know. It's not starting.",
    "Not sure, but it's a Honda",
    "Not sure. It's a Honda.",
    "I'm not sure, maybe a Honda",
    "I don't know the make but it's a Honda",
    "I don't know exactly, somewhere on I-95",
    "I don't know, a tow I guess",
    "I don't know, what do you think?",
    "I don't know why you keep asking",
    "I just told you I don't know",
    "I know it's a Honda",
    "I'm sure.",
    'No.',
    "It's a SUV.",
    'What?',
  ])('does not hear %j as that alone', (text) => expect(saysUnsure(text)).toBe(false));

  it('hears everything saysDoesNotKnow does', () => {
    for (const text of ["I'm not sure.", 'Not sure.', "No, I don't know.", "I don't know", 'No idea.', 'I have no idea', "Um, I don't know the make or model.", "I can't remember.", 'Honestly, I dunno.']) {
      expect(saysUnsure(text), text).toBe(true);
    }
  });
});

describe('saysAskedAlready', () => {
  // Real call d16a64b4: "What did I just say?", "Why are you asking again?": each was met with a sentence and then the same question.
  it.each([
    'What did I just say?',
    'What did I tell you?',
    'I already told you.',
    'I just told you.',
    'I just said that.',
    "I've already told you.",
    'I have already said it.',
    'I literally just answered that.',
    'Why are you asking me that again?',
    'Why do you keep asking me that?',
    'Why did you ask me that again?',
    'You already asked that.',
    'You just asked me that.',
    'Same question again?',
    'How many times do I have to say it?',
    'Stop asking me.',
    'Like I said.',
    'As I said, this one.',
  ])('hears %j as: I have answered that', (text) => expect(saysAskedAlready(text)).toBe(true));

  it.each([
    'What did you say?',
    'What?',
    'What should I say?',
    'Can you say that again?',
    "I don't know.",
    "It's a Honda Civic.",
    'Yes.',
    'I told my wife.',
    'I need a tow again.',
    'Why is it taking so long?',
    'You asked about the car.',
    'Did I say Main Street?',
  ])('does not hear %j as that', (text) => expect(saysAskedAlready(text)).toBe(false));
});

describe('asksToHearAgain', () => {
  it.each(['What?', 'what', 'Huh?', 'Pardon?', 'Pardon me?', 'Sorry?', "I'm sorry?", 'Come again?', 'Say that again?', 'What was that?', 'What did you say?', "Sorry, I didn't catch that.", "I didn't hear you.", 'Can you repeat that?', 'Could you say that again please?', 'Um, what?', "I can't hear you."])(
    'hears %j as a caller who did not catch it',
    (text) => {
      expect(asksToHearAgain(text)).toBe(true);
    },
  );

  it.each(['Sorry.', 'What did I just tell you?', 'What do you guys do?', 'What is it?', 'What happened?', 'What time is it?', 'A tow, what else?', 'Yes'])('does not hear %j that way', (text) => {
    expect(asksToHearAgain(text)).toBe(false);
  });
});

describe('inLatinScript', () => {
  it('takes out what the transcriber wrote in another script, and keeps the rest', () => {
    // The real call 09ba2f2a: "5522 Highway", and a line that was not English at all.
    expect(inLatinScript('5522 ہائی وے')).toBe('5522');
    expect(inLatinScript('السلام علیکم')).toBeNull();
    expect(inLatinScript('I am on 高速 near exit 12.')).toBe('I am on near exit 12.');
    expect(inLatinScript('Привет, exit 42')).toBe('exit 42');
  });

  it('leaves a line in Latin script as it is, accents and all', () => {
    for (const said of ["It's José, I'm at 3114 Holloway Street.", 'Yes.', 'I-95, mile marker 118!', 'Señora Muñoz — café on 5th']) {
      expect(inLatinScript(said), said).toBe(said);
    }
  });
});

describe('hasOtherScript', () => {
  it('is true only when something in the line is written in another script', () => {
    for (const said of ['5522 ہائی وے', 'السلام علیکم', 'I am on 高速 near exit 12.', 'Привет, exit 42']) {
      expect(hasOtherScript(said), said).toBe(true);
    }
  });

  it('is false for a line inLatinScript only tidies: its spacing, the punctuation in front of it', () => {
    for (const said of ['Okay  then', "- It's a  Honda Civic.", ' Yes. ', '...', "It's José, I'm at 3114 Holloway Street.", 'I-95, mile marker 118!']) {
      expect(hasOtherScript(said), said).toBe(false);
    }
    // Tidied all the same.
    expect(inLatinScript('Okay  then')).toBe('Okay then');
    expect(inLatinScript("- It's a  Honda Civic.")).toBe("It's a Honda Civic.");
  });

  it('gives the same answer each time it is asked', () => {
    // A pattern that remembers where it last matched would answer every other time.
    expect([hasOtherScript('5522 ہائی وے'), hasOtherScript('5522 ہائی وے'), hasOtherScript('5522 ہائی وے')]).toEqual([true, true, true]);
  });
});

describe('isHesitation', () => {
  it('recognises a sound of thinking with no word in it', () => {
    // The real call 09ba2f2a: "Um", then "5532" as a turn of its own.
    for (const said of ['Um', 'um...', 'Uh.', 'Umm, uh', 'Hmm.', 'Er', 'erm', 'Ah.', 'Uhh -']) {
      expect(isHesitation(said), said).toBe(true);
    }
  });

  it('leaves anything with a word or a question in it to be answered', () => {
    for (const said of ['Um, 5532', 'Uh, I think it is a Honda', 'Hm?', 'Ah?', 'Okay.', 'Mm-hm.', 'Yes', 'Umbrella', '']) {
      expect(isHesitation(said), said).toBe(false);
    }
  });
});

describe('isBackchannel', () => {
  it('recognises words of acknowledgement, in any mix', () => {
    for (const said of ['Okay.', 'uh-huh', 'Yeah, okay.', 'Mm-hmm.', 'Right, got it.', 'yes', 'Sure!']) {
      expect(isBackchannel(said), said).toBe(true);
    }
  });

  it('treats anything with content as the caller taking the floor', () => {
    for (const said of ['Okay, but it is a Ford.', 'Hello?', 'Wait.', 'Yes, exit 12.', 'No.']) {
      expect(isBackchannel(said), said).toBe(false);
    }
  });

  it('answers at once on a long hum', () => {
    // Without a word boundary after each word, "mm+" could split a hum every
    // possible way: 28 m's took 58 ms, and each extra m doubled it.
    const started = performance.now();
    expect(isBackchannel(`${'m'.repeat(200)}, it's a Ford`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

/** Every caller line of the 12 Oct call (6d1304af): the caller never gave a detail and probed the bot. */
const REAL_CALL: Array<[string, CallerWordsKind]> = [
  ['Can you help me?', 'question'],
  // The "No" answers nothing: it is followed by "but" and a question.
  ['No, but are you capable of helping me with my issues?', 'question'],
  ["How's the weather today?", 'small_talk'],
  // Cut off by the turn detector, and answered with "Where is the vehicle right now?".
  ['Okay, so what happens if we try to', 'unfinished'],
  // As the transcriber wrote it on a live check: the mark does not finish the sentence.
  ['Okay, so what happens if we try to?', 'unfinished'],
  ['Okay, so what happens if we try to.', 'unfinished'],
  ['Who am I talking to?', 'question'],
  ['Is that what you were talking about?', 'question'],
  ['I asked you something else.', 'complaint'],
  // The real call a0b7d66e. A complaint that gives the answer again carries
  // it: sent without tools, the name was asked for a third time.
  ["I just told you, it's big Michael Michael.", 'detail'],
  ["I just told you. It's big Michael Michael.", 'detail'],
  ['I already told you my name is Sarah.', 'detail'],
  ['I told you that already.', 'complaint'],
  // The same call, and 09ba2f2a before it: a car is named, and no job. Taken
  // for a detail it was saved as a tow.
  ["I don't have a car.", 'unknown'],
  ["Well, I don't have a car.", 'unknown'],
  ['I have no vehicle.', 'unknown'],
  // Something else follows it, or it is not the vehicle they are without: still a detail.
  ["I don't have a car, it's my mom's truck on I-95.", 'detail'],
  ["I don't have a car jack, the tire is flat.", 'detail'],
  ['What kind of information have I already given you?', 'question'],
  ['Now, what kind of information have I already given you?', 'question'],
];

const DETAILS: Array<[string, CallerWordsKind]> = [
  // A detail wins even when the line also asks something: the save must not be blocked.
  ["I'm at exit 42, how long will it take?", 'detail'],
  ['My Civic died at 5th and Main', 'detail'],
  ["It's a Honda", 'detail'],
  ['I need a tow', 'detail'],
  ['My name is Mike.', 'detail'],
  ['This is Sarah.', 'detail'],
  ["My husband's name is Ali, can you call him?", 'detail'],
  ["I'm on the highway", 'detail'],
  ['Exit forty two', 'detail'],
  ['five five five one two three four', 'detail'],
  ["It's a pickup.", 'detail'],
  ['A Ram.', 'detail'],
  ['Can you tow a Mehran?', 'detail'],
  ['Do you guys do jump starts?', 'detail'],
  ['Do you go as far as Lahore?', 'detail'],
  ['Can you hurry, there are kids in the car?', 'detail'],
  ['Could you call me on my cell instead?', 'detail'],
  ["What if I'm in the city center?", 'detail'],
  ['The cross street is Elm.', 'detail'],
  ["Hold on, I'm at the Walmart.", 'detail'],
  ["Let me see, I think it's exit 12.", 'detail'],
  ['What is your price for a tow?', 'detail'],
  // A name or a place said back as a question would otherwise be sent with no tool.
  ['Dallas?', 'detail'],
  ['Mike Johnson.', 'detail'],
  // The eval scenarios' caller lines.
  ['I need a tow. My name is Mike and my semi truck broke down on I-95.', 'detail'],
  ["I need a tow for my pickup truck. It's on Highway 10 and I want it taken to Joe's Garage.", 'detail'],
  ['I need a tow, my box truck broke down on the interstate.', 'detail'],
  ['I need a jump start for my SUV in the Walmart parking lot on Preston Road.', 'detail'],
  ["I was in an accident at Main Street and Elm, the car's smashed up.", 'detail'],
  ['Hi, I broke down.', 'detail'],
  ["Yes, I'm safe.", 'detail'],
  ['Yes, this number is the best one.', 'detail'],
];

const YES_AND_NO: Array<[string, CallerWordsKind]> = [
  // A bare "No." answers the pending question; a bare "Yes." takes the model's normal path.
  ['No.', 'detail'],
  ["No, that's not my number.", 'detail'],
  ['Nope.', 'detail'],
  ['Yeah it is', 'detail'],
  ['Correct.', 'detail'],
  ["That's right.", 'detail'],
  ["That's wrong.", 'detail'],
  ["Yes, that's all correct.", 'detail'],
  ['I said no.', 'detail'],
  ['Yes.', 'backchannel'],
  ['Okay.', 'backchannel'],
  ['Yes, please.', 'backchannel'],
  ['Mm-hmm.', 'backchannel'],
  ['Thank you so much.', 'backchannel'],
  ['Okay, thank you so much.', 'backchannel'],
  ['No problem.', 'backchannel'],
  ['Okay then', 'backchannel'],
  ['Yes, but how long will it take?', 'question'],
  ['No, I asked you something else.', 'complaint'],
];

const NO_DETAIL: Array<[string, CallerWordsKind]> = [
  ['Hold on, let me find the exit.', 'asking_for_time'],
  ['Hold on, let me check the cross street.', 'asking_for_time'],
  ['Let me look at the sign.', 'asking_for_time'],
  ["One sec, I'm checking the mile marker.", 'asking_for_time'],
  ['Hold on, let me find my keys.', 'asking_for_time'],
  ["Sorry, one second, my kid is talking to me. Okay, I'm back.", 'asking_for_time'],
  ['Hello? Can you hear me?', 'line_check'],
  ['Hello?', 'line_check'],
  ['Hello, can you hear me okay?', 'line_check'],
  ['Are you still there?', 'line_check'],
  // A complaint beats a question.
  ['Why do you keep cutting me off?', 'complaint'],
  ['You already asked me that.', 'complaint'],
  ["You're not listening.", 'complaint'],
  ["That's not what I asked.", 'complaint'],
  ['Let me finish.', 'complaint'],
  ['Are you a real person?', 'small_talk'],
  ['Am I talking to a robot?', 'small_talk'],
  ['Hi, how are you doing today?', 'small_talk'],
  // Real call fe228d39: met with "What's going on with the car?".
  ['How are you doing this day?', 'small_talk'],
  ['Good morning.', 'small_talk'],
  ['How soon can you get someone here?', 'question'],
  ['How much is this going to cost me?', 'question'],
  // The tow truck already coming is not a request for one.
  ['When will the tow truck get here?', 'question'],
  ['How long will the tow take?', 'question'],
  ["Is this Joe's Towing?", 'question'],
  ['Is this a towing company?', 'question'],
  ['Is it a flat rate?', 'question'],
  ['Is twenty minutes okay?', 'question'],
  ["I don't understand.", 'question'],
  ['Can I talk to a real person?', 'question'],
  ['Wait, what?', 'question'],
  ['Really?', 'question'],
  ['', 'unknown'],
  ["I'm not sure.", 'unknown'],
  ["I'll call you", 'unknown'],
];

/** Transcripts often lack the full stop: only a line that ends on a word no sentence ends on is unfinished. */
const UNFINISHED: Array<[string, CallerWordsKind]> = [
  ['the car is', 'unfinished'],
  ["Alright, I'll", 'unfinished'],
  ['The car is a', 'unfinished'],
  ['I was wondering if', 'unfinished'],
  ["I'm calling about", 'unfinished'],
  ['I need help with', 'unfinished'],
  ['What happens if the car is', 'unfinished'],
  ['Can you', 'unfinished'],
  ['What do you', 'unfinished'],
  ["I'm on", 'unfinished'],
  ['I think that', 'unfinished'],
  ['and then', 'unfinished'],
  ['So,', 'unfinished'],
  ['Um', 'unfinished'],
  // A yes or a no that opens a sentence not finished (ca8243f5: "Yeah. So", then "what do you guys do?").
  ['Yeah. So', 'unfinished'],
  ['Yeah, so', 'unfinished'],
  ['No, and', 'unfinished'],
  ['Yes, the', 'unfinished'],
  // Finished after the yes: still the answer it was.
  ['Yeah, so it is', 'detail'],
  ['Yeah. So that is right.', 'detail'],
  // A yes that is only a greeting (be577e89, ca8243f5): small talk, nothing to save.
  ["Yeah, how's it going?", 'small_talk'],
  ["Yeah. How's it going?", 'small_talk'],
  ['Hey, yeah, how are you doing?', 'small_talk'],
  // Asked to hear it again (ca8243f5): a question, answered by putting the last one again.
  ['What?', 'question'],
  ['Huh', 'question'],
  ['Pardon?', 'question'],
  ['Sorry?', 'question'],
  ['can you help me', 'question'],
  ['who am I talking to', 'question'],
  ['Who am I speaking with', 'question'],
  ['Where are they', 'question'],
  ["What's going on", 'question'],
  ["I don't know where I am", 'unknown'],
  ['There it is', 'unknown'],
  ['Come on', 'unknown'],
  ['I know that', 'unknown'],
];

describe('classifyCallerWords', () => {
  it.each(REAL_CALL)('the 12 Oct call: %j is %s', (said, kind) => {
    expect(classifyCallerWords(said)).toBe(kind);
  });

  it.each(DETAILS)('%j is %s', (said, kind) => {
    expect(classifyCallerWords(said)).toBe(kind);
  });

  it.each(YES_AND_NO)('%j is %s', (said, kind) => {
    expect(classifyCallerWords(said)).toBe(kind);
  });

  it.each(NO_DETAIL)('%j is %s', (said, kind) => {
    expect(classifyCallerWords(said)).toBe(kind);
  });

  it.each(UNFINISHED)('%j is %s', (said, kind) => {
    expect(classifyCallerWords(said)).toBe(kind);
  });

  it('reads curly apostrophes and extra spaces as plain ones', () => {
    expect(classifyCallerWords('  It’s   a Honda ')).toBe('detail');
    expect(classifyCallerWords('Alright,  I’ll')).toBe('unfinished');
  });

  // The gateway sends a reply to a needs-reply line with `toolChoice: 'none'`;
  // a detail in such a line would not be saved on that turn.
  describe('a line that carries a detail is always a detail', () => {
    const needsReply = [...REAL_CALL, ...NO_DETAIL, ...UNFINISHED, ...YES_AND_NO].filter(([, kind]) => NEEDS_REPLY.includes(kind));
    const fragments = [
      "I'm at exit 42.",
      'My Civic died at 5th and Main.',
      "It's a Honda.",
      'I need a tow.',
      'My name is Mike.',
      "It won't start.",
      'My number is 555 0134.',
      "I'm on the highway.",
      'The battery is dead.',
      "It's a pickup truck.",
      'Take it to my mechanic.',
      "We're at the Walmart on Preston Road.",
      'Mile marker one eighteen.',
      "No, that's not my number.",
    ];

    it('covers every kind that needs a reply', () => {
      expect(new Set(needsReply.map(([, kind]) => kind))).toEqual(new Set(NEEDS_REPLY));
    });

    it.each(fragments)('with %j, before or after any needs-reply line', (detail) => {
      for (const [said] of needsReply) {
        expect(classifyCallerWords(`${said} ${detail}`), `${said} ${detail}`).toBe('detail');
        expect(classifyCallerWords(`${detail} ${said}`), `${detail} ${said}`).toBe('detail');
      }
    });
  });

  it('is cheap enough to run on every caller turn', () => {
    const lines = [...REAL_CALL, ...DETAILS, ...YES_AND_NO, ...NO_DETAIL, ...UNFINISHED].map(([said]) => said);
    const started = performance.now();
    for (let i = 0; i < 100; i++) for (const said of lines) classifyCallerWords(said);
    // About 15 microseconds a line; the bound only catches runaway backtracking.
    expect((performance.now() - started) / (100 * lines.length)).toBeLessThan(1);
    const humStarted = performance.now();
    expect(classifyCallerWords(`${'M'.repeat(200)}, no`)).toBe('detail');
    expect(performance.now() - humStarted).toBeLessThan(100);
  });
});

describe('nameIn', () => {
  it.each([
    ['My name is Ali.', 'Ali'],
    ['Michael.', 'Michael'],
    ['Mike Johnson', 'Mike Johnson'],
    ["It's Sarah.", 'Sarah'],
    ['This is Dana Lee, calling about my car.', 'Dana Lee'],
    ["The name's Raj.", 'Raj'],
  ])('reads "%s" as %s', (text, name) => {
    expect(nameIn(text)).toBe(name);
  });

  it.each(["It's a Honda City.", 'Yes.', 'Okay.', 'Hold on.', 'Who is this?', 'my name is ali', 'I need a tow.', 'Hello?'])('reads no name in "%s"', (text) => {
    expect(nameIn(text)).toBeNull();
  });

  it('reads a name spelled out, and one written in capitals, as the name (579edadd)', () => {
    expect(nameIn('T-R-E-V-O-R.')).toBe('Trevor');
    expect(nameIn('TREVOR.')).toBe('Trevor');
    expect(nameIn('TJ.')).toBe('TJ');
  });

  it('reads no name where the transcriber wrote the word after "it\'s" in lower case (579edadd)', () => {
    // Taken for a bare name, the name was "It's".
    expect(nameIn("It's travel.")).toBeNull();
    expect(nameIn("It's me.")).toBeNull();
  });
});

describe('spelledName', () => {
  it.each([
    ['T-R-E-V-O-R.', 'Trevor'],
    ['T R E V O R', 'Trevor'],
    ['t. r. e. v. o. r.', 'Trevor'],
    ["It's T-R-E-V-O-R.", 'Trevor'],
    ['Trevor, T-R-E-V-O-R.', 'Trevor'],
    ['T as in Tom, R, E, V, O, R.', 'Trevor'],
    ['A, L, I.', 'Ali'],
  ])('reads "%s" as %s', (text, name) => {
    expect(spelledName(text)).toBe(name);
  });

  it.each(['Trevor.', 'TJ.', 'I need a tow for my car.', "It's a Honda.", 'A B'])('finds no spelling in "%s"', (text) => {
    expect(spelledName(text)).toBeNull();
  });
});

describe('isFirstName', () => {
  it.each(['Trevor', 'trevor', 'Priya', 'Jaspreet', 'Muhammad', 'Zoë', "D'Angelo", 'Mary-Jane', 'François'])('knows %s', (word) => {
    expect(isFirstName(word)).toBe(true);
  });

  // What the transcribers made of "Trevor" on a real call (579edadd).
  it.each(['travel', 'Tavern', 'terrible', 'terror', 'Corolla', 'Big'])('does not know %s', (word) => {
    expect(isFirstName(word)).toBe(false);
  });
});

describe('nameAnswer', () => {
  it.each<[string, string, boolean]>([
    ["It's Trevor.", 'Trevor', false],
    ['My name is Trevor.', 'Trevor', false],
    ['Trevor Smith.', 'Trevor Smith', false],
    ['My name is Big Michael.', 'Big Michael', false],
    ["Yeah, it's Mike.", 'Mike', false],
    ['This is Dave.', 'Dave', false],
    ["It's Priya.", 'Priya', false],
    ['T-R-E-V-O-R.', 'Trevor', true],
    ['T R E V O R', 'Trevor', true],
  ])('gives "%s" the name %s', (text, name, spelled) => {
    expect(nameAnswer(text)).toEqual({ name, spelled });
  });

  // The real call (579edadd): "It's Trevor", three times.
  it.each(["It's travel.", "It's terrible.", "It's Tavern.", "It's terror.", 'Tavern.', 'My name is tavern.'])('takes "%s" for a name that did not come through', (text) => {
    expect(nameAnswer(text)).toBe('unclear');
  });

  it.each(['Yes.', 'Okay.', 'Hold on.', 'Why do you need my name?', "I'd rather not say.", "It's urgent.", "It's me.", "It's for my mom.", "It's a Corolla."])(
    'finds no attempt at a name in "%s"',
    (text) => {
      expect(nameAnswer(text)).toBeNull();
    },
  );
});

describe('answersQuestion', () => {
  // Decides whether the next question may be asked before the answer is
  // saved: narrow on purpose, since a line that is not the answer must be
  // saved first.
  it.each<[string, string]>([
    ['ASK_VEHICLE', "It's a Honda Civic."],
    ['ASK_VEHICLE', 'A Ford pickup.'],
    ['ASK_VEHICLE', 'My Focus.'],
    ['ASK_VEHICLE', "It's a Hyundai Sonata 2016."],
    ['ASK_VEHICLE_CONDITION', "It won't start."],
    ['ASK_VEHICLE_CONDITION', 'I had a blowout.'],
    ['ASK_VEHICLE_MOVABLE', 'No.'],
    ['ASK_VEHICLE_MOVABLE', 'Yeah, it still rolls.'],
    ['ASK_CUSTOMER_NAME', 'Mike'],
    ['ASK_CUSTOMER_NAME', "It's Sarah."],
    ['ASK_CUSTOMER_NAME', 'My name is Big Michael.'],
    ['ASK_CUSTOMER_NAME', 'T-R-E-V-O-R.'],
  ])('takes "%s" as answered by "%s"', (action, said) => {
    expect(answersQuestion(action, said)).toBe(true);
  });

  it.each<[string, string]>([
    // Another detail, not this one.
    ['ASK_VEHICLE', "I'm on the shoulder now."],
    ['ASK_VEHICLE_CONDITION', "It's a Honda Civic."],
    // Asks something, or is not an answer at all.
    ['ASK_VEHICLE', 'Is a Honda Civic okay?'],
    ['ASK_VEHICLE', "I don't have a car."],
    // Only a kind of vehicle: what is asked after it is its make and model, not the question named to follow those.
    ['ASK_VEHICLE', 'A pickup truck.'],
    ['ASK_VEHICLE', "It's an SUV."],
    ['ASK_VEHICLE', 'My truck.'],
    ['ASK_CUSTOMER_NAME', 'Okay.'],
    ['ASK_CUSTOMER_NAME', 'Yes.'],
    ['ASK_CUSTOMER_NAME', 'Um'],
    ['ASK_CUSTOMER_NAME', 'Hello'],
    ['ASK_CUSTOMER_NAME', 'I just told you.'],
    // A name that did not come through as one is not said back: the caller is asked to spell it (579edadd).
    ['ASK_CUSTOMER_NAME', "It's travel."],
    ['ASK_CUSTOMER_NAME', "It's Tavern."],
    // Questions whose follow-up depends on judging the answer are never taken.
    ['ASK_LOCATION', '5532 Big River Drive'],
    ['ASK_SERVICE_TYPE', 'I need a tow.'],
    ['CONFIRM_CALLBACK_NUMBER', 'Yes.'],
  ])('does not take "%s" as answered by "%s"', (action, said) => {
    expect(answersQuestion(action, said)).toBe(false);
  });
});

describe('readYesNo', () => {
  const LINES: Array<[string, YesNo | null]> = [
    ['Yes.', 'yes'],
    ['Yeah.', 'yes'],
    ['Yep, that is correct.', 'yes'],
    ["Yes, that's all correct, thank you.", 'yes'],
    ["That's right.", 'yes'],
    ["That's all correct.", 'yes'],
    ['It is.', 'yes'],
    ['Correct.', 'yes'],
    ["Okay, yes, that's my number.", 'yes'],
    ['Sounds good.', 'yes'],
    ['Perfect, thank you.', 'yes'],
    ['No.', 'no'],
    ['Nope.', 'no'],
    ["That's wrong.", 'no'],
    ["No, that's not my number.", 'no'],
    ["No, it's a Ford.", 'no'],
    ["It's not.", 'no'],
    ['It is not my number.', 'no'],
    ["I don't think so.", 'no'],
    ['Yes, but how long will it take?', 'yes_but'],
    ['Yeah, what happens next?', 'yes_but'],
    // Not plain enough for the backend to act on: left to the model.
    ['Okay.', null],
    ['Uh-huh.', null],
    ['Thank you.', null],
    ['I think so.', null],
    ['No problem.', null],
    ["No, no, that's right.", null],
    ["Yes, it's a Honda Civic.", null],
    ['Hello?', null],
    ['', null],
  ];

  it.each(LINES)('%j is %s', (said, answer) => {
    expect(readYesNo(said)).toBe(answer);
  });
});

/**
 * Whether an answer is whole, which is all the patience asks: a whole answer
 * has nothing to go on with, and the reply to it does not wait. Whether the
 * words are right is another question, with another answer (`hearingOf`).
 */
describe('an answer that is whole, and one the caller may still go on with', () => {
  it.each([
    // A yes or a no, where one was asked for.
    ['ASK_VEHICLE_MOVABLE', 'Yes.'],
    ['CONFIRM_CALLBACK_NUMBER', 'No.'],
    ['AWAIT_CONFIRMATION', "Yeah, that's right."],
    ['ASK_CUSTOMER_NAME', 'Jacob.'],
    ['ASK_CUSTOMER_NAME', 'My name is Jacob.'],
    ['ASK_VEHICLE', "I don't know."],
    ['ASK_VEHICLE', 'A Honda Civic.'],
    ['ASK_VEHICLE_DETAIL', "It's a Ford Explorer."],
    ['ASK_CALLBACK_NUMBER', '817 409 8408.'],
    ['ASK_CALLBACK_NUMBER', "It's 8 1 7, 4 0 9, 8 4 0 8."],
    ['ASK_LOCATION', '5532 Hazeldon Road.'],
    ['ASK_LOCATION', "I'm at 5532 Big River Drive."],
    ['ASK_LOCATION_DETAIL', '3114 Holloway Street'],
    ['ASK_SERVICE_TYPE', 'I need a tow.'],
    ['ASK_SERVICE_TYPE', "My car won't start, the battery is dead."],
  ])('%s: "%s" is whole', (action, text) => {
    expect(completeAnswer(action, text)).toBe(true);
  });

  it.each([
    // The real calls: the number, then a pause, then the street.
    ['ASK_LOCATION', "I'm at 5532"],
    ['ASK_LOCATION', 'I am in 70'],
    ['ASK_LOCATION', "I'm on Highway 10,"],
    ['ASK_LOCATION', "I'm at 5532 Big River Drive, and"],
    ['ASK_VEHICLE', "It's a"],
    ['ASK_VEHICLE', "It's a blue"],
    ['ASK_CUSTOMER_NAME', 'My name is'],
    ['ASK_CUSTOMER_NAME', 'Um,'],
    ['ASK_CALLBACK_NUMBER', '817 409'],
    ['ASK_SERVICE_TYPE', "My car won't start. I need a"],
    ['ASK_SERVICE_TYPE', 'Well, so what happened was'],
    // A question is answered, not waited on; and it is no answer.
    ['ASK_LOCATION', 'Where are you guys located?'],
    // A yes or a no to a question that asks for a detail is not its answer: whoever said it has not begun theirs.
    // Real call ada4611e: a muttered "No." to "Where are you right now?", and the address came straight after.
    ['ASK_LOCATION', 'No.'],
    ['ASK_SERVICE_TYPE', 'Yes.'],
    ['ASK_VEHICLE', 'Okay, yeah.'],
  ])('%s: "%s" may go on', (action, text) => {
    expect(completeAnswer(action, text)).toBe(false);
  });

  it('holds a number and a street to the location question only, and a name to the name question only', () => {
    expect(completeAnswer('ASK_VEHICLE', '5532 Hazeldon Road.')).toBe(false);
    expect(completeAnswer('ASK_LOCATION', 'Jacob.')).toBe(false);
    expect(completeAnswer('ASK_LOCATION', 'A Honda Civic.')).toBe(false);
  });

  it('says nothing of whether the words were heard right: a whole answer two transcripts disagree on is whole, and disputed', () => {
    expect(completeAnswer('ASK_CUSTOMER_NAME', 'Jacob.')).toBe(true);
    const hearing = hearingOf({ openai: 'Jacob.', live: 'Caleb.', liveFinal: true });
    expect(hearing.disputed).toBe(true);
    expect(fieldsInDispute({ customerName: 'Jacob' }, hearing, ['customerName'])).toEqual(['customerName']);
  });
});

/**
 * Two transcripts of one turn, each kept as it came. Neither is the audio,
 * and nothing here picks between them by how sure either transcriber was.
 */
describe('everything heard of one caller turn', () => {
  const KEYS = ['customerName', 'customerPhone', 'location', 'vehicleMake', 'vehicleModel', 'vehicleMovable', 'serviceType'];

  it('both agree: the reading is settled, and nothing is in dispute', () => {
    const hearing = hearingOf({ openai: "I'm at 5532 Big River Drive.", live: "I'm at 5532 Big River Drive", liveFinal: true, liveConfidence: 0.99, placedBy: 'audio' });
    expect(hearing).toEqual({
      openai: "I'm at 5532 Big River Drive.",
      live: "I'm at 5532 Big River Drive",
      liveFinal: true,
      liveConfidence: 0.99,
      placedBy: 'audio',
      selected: "I'm at 5532 Big River Drive.",
      source: 'openai',
      final: true,
      disputed: false,
    });
    expect(fieldsInDispute({ location: '5532 Big River Drive' }, hearing, KEYS)).toEqual([]);
  });

  it('tells a finished line that says what a reply was prepared for from one that adds to it or takes it back', () => {
    // A predicted reply is said only when the line the caller finished carries the same information.
    expect(sameInformation('Honda Civic', "It's a Honda Civic.")).toBe('same');
    expect(sameInformation("It's a Honda Civic", "Um, it's a Honda Civic.")).toBe('same');
    expect(sameInformation('Yes.', 'Yes')).toBe('same');
    // The caller's latest correction wins: never the same.
    expect(sameInformation('Honda Civic', "Actually, it's a Toyota Corolla")).toBe('different');
    expect(sameInformation("I'm at 19th Avenue", "I'm at 19th Avenue, not 19th Street")).toBe('different');
    expect(sameInformation('It can move', 'It can not move')).toBe('different');
    expect(sameInformation('Yes.', 'No.')).toBe('different');
    expect(sameInformation('5532 Big River Drive', '5530 Big River Drive')).toBe('different');
    expect(sameInformation('Big River Drive', '5532 Big River Drive')).toBe('different');
    // More than was heard: what was added may answer the very question the reply would ask.
    expect(sameInformation('I need a tow', "I need a tow because the car won't start")).toBe('extension');
    expect(sameInformation('Honda', 'Honda Civic')).toBe('extension');
    // Nothing to go on is never the same.
    expect(sameInformation('', 'Honda Civic')).toBe('different');
    expect(sameInformation('Um', 'Uh')).toBe('different');
  });

  it('keeps a reply made for an answer the caller only finished off (073065aa)', () => {
    // The reply was made on "It's a Honda"; they finished "It's a Honda Civic." and it was thrown away for the "Civic".
    expect(harmlessExtension("It's a Honda", "It's a Honda Civic.")).toBe(true);
    expect(harmlessExtension('I need a tow', 'I need a tow truck')).toBe(true);
    expect(harmlessExtension('A flat', 'A flat tire, please')).toBe(true);
    // What was added opens something more: it may answer the question the reply would ask.
    expect(harmlessExtension('I need a tow', "I need a tow because the car won't start")).toBe(false);
    expect(harmlessExtension("It's a Honda", "It's a Honda at the Shell station")).toBe(false);
    expect(harmlessExtension("It's a Honda", "It's a Honda and my name is Ali")).toBe(false);
    // A figure, or more than a word or two.
    expect(harmlessExtension("It's a Honda", "It's a Honda Civic 2016")).toBe(false);
    expect(harmlessExtension("It's a Honda", "It's a Honda Civic the blue one outside")).toBe(false);
    // Not an extension at all.
    expect(harmlessExtension('Honda Civic', 'Honda Civic')).toBe(false);
    expect(harmlessExtension('Honda Civic', 'Actually a Toyota')).toBe(false);

    expect(replyStillAnswers("It's a Honda", "It's a Honda Civic.")).toBe(true);
    expect(replyStillAnswers('Honda Civic', "Um, it's a Honda Civic.")).toBe(true);
    expect(replyStillAnswers('I need a tow', "I need a tow because the car won't start")).toBe(false);
    // One transcriber has a word the other has not: thrown away while kept back, not stopped once it is being heard.
    expect(replyStillAnswers('A gray Honda Civic', 'A Honda Civic')).toBe(false);
    expect(replyStillAnswers('A gray Honda Civic', 'A Honda Civic', true)).toBe(true);
    // A correction, another figure or another yes stops it whether it is being heard or not.
    expect(replyStillAnswers('Honda Civic', 'Not a Honda Civic', true)).toBe(false);
    expect(replyStillAnswers('5532 Big River Drive', '5530 Big River Drive', true)).toBe(false);
    expect(replyStillAnswers('Yes it does', 'No it does', true)).toBe(false);
    expect(replyStillAnswers('Honda Civic', 'Toyota Corolla', true)).toBe(false);
  });

  it('a yes spelled two ways is one yes (116f03e7)', () => {
    // The caller said yes to the read-back. One transcriber wrote "Ya.", the other "Yeah."; they were taken to
    // disagree on whether it was a yes, the request was not completed, and the caller hung up on the silence.
    for (const spelled of ['Ya.', 'Yah.', 'Yeh.', 'ya']) {
      expect(readYesNo(spelled)).toBe('yes');
      const hearing = hearingOf({ openai: spelled, live: 'Yeah.', liveFinal: true });
      expect(hearing.disputed).toBe(false);
      expect(answerInDispute(hearing)).toBe(false);
    }
    // A yes against a no is still a dispute. A yes against something that is neither is a yes one of them missed.
    expect(answerInDispute(hearingOf({ openai: 'Ya.', live: 'Nah.', liveFinal: true }))).toBe(true);
    const missed = hearingOf({ openai: 'Ya.', live: 'Yard.', liveFinal: true });
    expect(missed.disputed).toBe(true);
    expect(answerInDispute(missed)).toBe(false);
    // And "ya" at the start of something else is no yes.
    expect(readYesNo('Ya know what, hold on.')).toBe(null);
  });

  it('a difference of punctuation, case or a filler word is no dispute', () => {
    expect(hearingOf({ openai: 'Yes.', live: 'yes', liveFinal: true }).disputed).toBe(false);
    expect(hearingOf({ openai: 'Uh, a Honda Civic.', live: 'A Honda Civic', liveFinal: true }).disputed).toBe(false);
  });

  it('both disagree: each reading is kept, the session\'s is the one gone by, and the turn is disputed', () => {
    const hearing = hearingOf({ openai: "He's not signing.", live: "So it's not static.", liveFinal: true, liveConfidence: 0.68 });
    expect(hearing.openai).toBe("He's not signing.");
    expect(hearing.live).toBe("So it's not static.");
    expect(hearing.selected).toBe("He's not signing.");
    expect(hearing.source).toBe('openai');
    expect(hearing.disputed).toBe(true);
  });

  it('is not decided by confidence: the surer transcriber is not gone by for being surer', () => {
    const sure = hearingOf({ openai: 'Artó?', live: 'At Coke.', liveFinal: true, liveConfidence: 0.99 });
    expect(sure.selected).toBe('Artó?');
    expect(sure.disputed).toBe(true);
    // The figure is kept for the record, and changes nothing.
    expect(hearingOf({ openai: 'Artó?', live: 'At Coke.', liveFinal: true, liveConfidence: 0.2 })).toMatchObject({ selected: 'Artó?', disputed: true });
  });

  it('one running text and one settled: the settled one is gone by, and a running text that differs is not yet a dispute', () => {
    const hearing = hearingOf({ openai: "I'm at 5532 Big River Drive.", live: "I'm at 5530 Big", liveFinal: false });
    expect(hearing.selected).toBe("I'm at 5532 Big River Drive.");
    expect(hearing.final).toBe(true);
    expect(hearing.disputed).toBe(false);
  });

  it('only a running text: it is gone by for now, and marked as not settled', () => {
    const hearing = hearingOf({ live: "I'm at 5532", liveFinal: false });
    expect(hearing).toMatchObject({ selected: "I'm at 5532", source: 'live', final: false, disputed: false });
    expect('openai' in hearing).toBe(false);
  });

  it('one missing: the other is gone by, and there is nothing to dispute', () => {
    expect(hearingOf({ openai: 'A Honda Civic.', live: null, liveFinal: false })).toMatchObject({ selected: 'A Honda Civic.', source: 'openai', final: true, disputed: false });
    // The session's transcript came with no words: the live transcriber's settled ones stand in.
    expect(hearingOf({ openai: null, live: 'A Honda Civic.', liveFinal: true })).toMatchObject({ selected: 'A Honda Civic.', source: 'live', final: true, disputed: false });
    expect(hearingOf({ openai: null, live: null, liveFinal: false })).toMatchObject({ selected: null, source: null, final: false, disputed: false });
  });

  it('one clearly incomplete: a reading the other contains is the same words, cut short, and no dispute', () => {
    const hearing = hearingOf({ openai: "I'm at 5532 Big River Drive.", live: "I'm at 5532", liveFinal: true });
    expect(hearing.disputed).toBe(false);
    expect(hearing.selected).toBe("I'm at 5532 Big River Drive.");
  });

  it('a disputed address: the address is not taken as heard, whichever reading it was saved from', () => {
    const hearing = hearingOf({ openai: "I'm at 5530 Big River.", live: "I'm at 5532 Big Rivera Dry.", liveFinal: true });
    expect(hearing.disputed).toBe(true);
    expect(fieldsInDispute({ location: '5532 Big River Drive' }, hearing, KEYS)).toEqual(['location']);
    expect(fieldsInDispute({ location: '5530 Big River' }, hearing, KEYS)).toEqual(['location']);
  });

  it('a disputed name: the name is not taken as heard', () => {
    const hearing = hearingOf({ openai: "It's Trevor.", live: "It's travel.", liveFinal: true });
    expect(fieldsInDispute({ customerName: 'Trevor' }, hearing, KEYS)).toEqual(['customerName']);
  });

  it('a disputed yes or no: the answer is in dispute, and so is anything saved from it', () => {
    const hearing = hearingOf({ openai: 'No.', live: 'Yeah.', liveFinal: true });
    expect(hearing.disputed).toBe(true);
    expect(answerInDispute(hearing)).toBe(true);
    // Two ways of saying yes are one answer.
    expect(answerInDispute(hearingOf({ openai: 'Yes.', live: "Yeah, that's right.", liveFinal: true }))).toBe(false);
    // One has a yes the other dropped: on a real call (61fb40a9) that was "Yep. Yep. And how long..." against only the
    // question. Only a yes against a no is a dispute: a yes one of them missed is a yes (7a0baa79, asked four times).
    expect(answerInDispute(hearingOf({ openai: 'How long will it take for them to come?', live: 'Yep. Yep. And how long do you think it will take?', liveFinal: true }))).toBe(false);
    expect(answerInDispute(hearingOf({ openai: 'Yeah.', live: 'here', liveFinal: true }))).toBe(false);
  });

  it('a disputed word on whether the vehicle moves: it is not taken as heard', () => {
    const cannot = hearingOf({ openai: "No, it won't move.", live: 'Yeah, it moves.', liveFinal: true });
    expect(fieldsInDispute({ vehicleMovable: false }, cannot, KEYS)).toEqual(['vehicleMovable']);
    // Both have the same answer, though they differ after it: that much was heard.
    const same = hearingOf({ openai: "No, it's stuck in a ditch off the county road.", live: 'No. It is sitting in the dish by the country store.', liveFinal: true });
    expect(same.disputed).toBe(true);
    expect(fieldsInDispute({ vehicleMovable: false }, same, KEYS)).toEqual([]);
  });

  it('a detail both readings have is taken, on a turn they dispute elsewhere', () => {
    const hearing = hearingOf({ openai: "I'm Jacob and it's afford explore her.", live: "I'm Jacob, and it's a Ford Explorer.", liveFinal: true });
    expect(hearing.disputed).toBe(true);
    expect(fieldsInDispute({ customerName: 'Jacob', vehicleMake: 'Ford', vehicleModel: 'Explorer' }, hearing, KEYS)).toEqual(['vehicleMake', 'vehicleModel']);
  });

  it('a phone number is the same number however each wrote it down, and disputed when a digit differs', () => {
    const same = hearingOf({ openai: 'Sure, it is 817-409-8408, call me any time today please.', live: 'Sure. 8174098408. Call anytime.', liveFinal: true });
    expect(fieldsInDispute({ customerPhone: '+1 817 409 8408' }, same, KEYS)).toEqual([]);
    const differ = hearingOf({ openai: 'My number is 817-409-8408.', live: 'My number is 817-409-8409.', liveFinal: true });
    expect(differ.disputed).toBe(true);
    expect(fieldsInDispute({ customerPhone: '8174098408' }, differ, KEYS)).toEqual(['customerPhone']);
  });

  it('nothing is in dispute on a turn that is not, and only the details asked about are looked at', () => {
    const agreed = hearingOf({ openai: 'A Honda Civic.', live: 'A Honda Civic.', liveFinal: true });
    expect(fieldsInDispute({ vehicleMake: 'Toyota' }, agreed, KEYS)).toEqual([]);
    const hearing = hearingOf({ openai: "He's not signing.", live: "So it's not static.", liveFinal: true });
    expect(fieldsInDispute({ vehicleCondition: 'not starting', serviceType: 'tow' }, hearing, KEYS)).toEqual(['serviceType']);
  });
});
