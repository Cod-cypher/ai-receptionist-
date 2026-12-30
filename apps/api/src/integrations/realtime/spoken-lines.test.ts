import { describe, expect, it } from 'vitest';

import { checkReply } from '../../conversation/guardrails';
import { describeIntake } from '../../conversation/intake';
import { determineNextAction } from '../../conversation/next-action';
import { initialContext } from '../../conversation/types';
import { SERVICE_LABEL } from '../judgment/typesafe-questions';
import {
  ENDING_NOTE,
  READ_BACK_QUESTION,
  SAFE_FALLBACK_LINE,
  SELF_TALK_RECOVERY_INSTRUCTIONS,
  SILENCE_CHECK_LINE,
  SILENCE_GOODBYE_INSTRUCTIONS,
  TURN_LIMIT_GOODBYE_INSTRUCTIONS,
  UNCONFIRMED_GOODBYE_INSTRUCTIONS,
  confirmedGoodbyeLine,
  guardrailRecoveryInstructions,
  renderReadBack,
  renderReadBackRest,
  spokenDigits,
} from './spoken-lines';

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

// The name and whether it moves are saved and on the lead; neither is read back.
const ALI_READ_BACK = "A tow for the Hyundai Sonata at 3114 Holloway Street. We'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?";

/** The same call, the caller having said the number they are ringing from is the best one. */
const ALI_ON_CALLER_ID = [...ALI.slice(0, -1), { label: 'Callback caller ID', value: '+18174098408' }];

const ALI_ON_CALLER_ID_READ_BACK = "A tow for the Hyundai Sonata at 3114 Holloway Street. We'll call you back on this number. Did I get all that right?";

/** The shape of real call 5176f4be: a confirmed caller ID, and a condition that only says the car does not move. */
const NOT_MOVING = [
  { label: 'Name', value: 'Sam' },
  { label: 'Service', value: 'tow' },
  { label: 'Location', value: '2200 Elm Street' },
  { label: 'Vehicle', value: 'Honda Civic' },
  { label: 'Vehicle movable', value: 'no' },
  { label: 'Condition', value: 'not moving' },
  { label: 'Callback caller ID', value: '+18174098408' },
];

/** Every detail a call can save: the read-back says five of them. */
const EVERYTHING = [
  { label: 'Name', value: 'Mike' },
  { label: 'Service', value: 'vehicle towing' },
  { label: 'Location', value: 'I-95, exit 42' },
  { label: 'Destination', value: "Joe's Garage on Main Street" },
  { label: 'Vehicle', value: 'Ford F-150 (Pickup)' },
  { label: 'Vehicle movable', value: 'no' },
  { label: 'Condition', value: 'a blowout' },
  { label: 'Notes', value: 'Caller was calm.' },
  { label: 'Callback number', value: '+18174098408' },
];

describe('the goodbye after a yes', () => {
  it('uses the caller name and says what the towing team will call about', () => {
    expect(confirmedGoodbyeLine({ ...state(), missing: ['serviceType', 'location'] })).toBe(
      "You're all set, Mike. I've passed everything to the towing team and they'll give you a call to ask what help you need and where the vehicle is. Take care.",
    );
    expect(confirmedGoodbyeLine({ ...state(), missing: [] })).toBe(
      "You're all set, Mike. I've passed everything to the towing team and they'll give you a call. Take care.",
    );
    expect(confirmedGoodbyeLine(undefined)).toBe("You're all set. I've passed everything to the towing team and they'll give you a call. Take care.");
  });

  it('never says the team will call to get the vehicle, which sounds like a promise to come for it', () => {
    expect(confirmedGoodbyeLine({ ...state(), missing: ['vehicle', 'vehicleMovable', 'customerName', 'customerPhone'] })).toBe(
      "You're all set, Mike. I've passed everything to the towing team and they'll give you a call to ask what you're driving, whether it can move and your name. Take care.",
    );
  });

  it('says what is wrong with the vehicle is still to be asked, when it is', () => {
    // The calls of 13 November: "You also didn't ask me what was wrong with the car".
    expect(confirmedGoodbyeLine({ ...state(), missing: ['vehicleCondition'] })).toBe(
      "You're all set, Mike. I've passed everything to the towing team and they'll give you a call to ask what's wrong with it. Take care.",
    );
    expect(confirmedGoodbyeLine({ ...state(), missing: ['vehicle', 'vehicleCondition', 'vehicleMovable'] })).toBe(
      "You're all set, Mike. I've passed everything to the towing team and they'll give you a call to ask what you're driving, what's wrong with it and whether it can move. Take care.",
    );
  });

  it('breaks no rule and asks nothing', () => {
    for (const missing of [[], ['location'], ['serviceType', 'location', 'vehicle', 'vehicleCondition', 'vehicleMovable', 'customerName']] as const) {
      const line = confirmedGoodbyeLine({ ...state(), missing: [...missing] });
      expect(checkReply(line)).toEqual({ ok: true });
      expect(line).not.toContain('?');
    }
    expect(checkReply(confirmedGoodbyeLine(undefined))).toEqual({ ok: true });
  });
});

describe('the read-back', () => {
  const upperFirst = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

  it('is two short sentences and the question: the help, the vehicle and where it is, then the number digit by digit', () => {
    expect(renderReadBack(ALI)).toBe(ALI_READ_BACK);
  });

  it('takes about five seconds to say, where the one it replaces took ten', () => {
    // Real call 42eea36e: 46 words took 10.4 s, and the caller hung up 5.8 s
    // in. At that pace 26 words are under six seconds, and this is the long
    // case: a year, a house number, and the number they are calling from.
    const text = renderReadBack([
      { label: 'Service', value: 'tow' },
      { label: 'Location', value: '3114 Holloway Street' },
      { label: 'Vehicle year', value: '2016' },
      { label: 'Vehicle', value: 'Honda Civic' },
      { label: 'Callback caller ID', value: '+18174098408' },
    ]);
    expect(text).toBe("A tow for the 2016 Honda Civic at 3114 Holloway Street. We'll call you back on this number. Did I get all that right?");
    expect(text.split(/\s+/).length).toBeLessThanOrEqual(26);
    expect(text.match(/[.?]/g)).toHaveLength(3);
  });

  it('does not say the name, whether it moves, what is wrong with it, or the notes', () => {
    // The same call: "Michael, you need a tow; ...; it can't move; the problem is crashed; ...".
    const said = [renderReadBack(EVERYTHING), renderReadBack(NOT_MOVING), renderReadBack([...ALI, { label: 'Condition', value: "won't start" }])];
    for (const text of said) {
      expect(text).not.toMatch(/\b(?:Mike|Sam|Ali)\b/);
      expect(text).not.toMatch(/can't move|can still move|the problem is|blowout|not moving|won't start|caller was calm/i);
      expect(text).not.toMatch(/let me make sure/i);
    }
    // A name alone, or a detail of the vehicle alone, leaves only the question.
    expect(renderReadBack([{ label: 'Name', value: 'Ali' }, { label: 'Vehicle movable', value: 'no' }, { label: 'Condition', value: 'blowout' }])).toBe(READ_BACK_QUESTION);
  });

  it('says a vehicle type in lower case', () => {
    // The real call: "it is a Small Car".
    const text = renderReadBack([
      { label: 'Name', value: 'Victor' },
      { label: 'Service', value: 'tow' },
      { label: 'Location', value: 'Dakolani' },
      { label: 'Vehicle', value: 'Small Car' },
      { label: 'Vehicle movable', value: 'no' },
      { label: 'Notes', value: 'Caller was unclear.' },
      { label: 'Callback number', value: '+18142027042' },
    ]);
    expect(text).toBe("A tow for the small car at Dakolani. We'll call you back on 8 1 4, 2 0 2, 7 0 4 2. Did I get all that right?");
  });

  it('says "a tow" for "vehicle towing"', () => {
    // The gateway's read-back once said "you need a vehicle towing".
    expect(
      renderReadBack([
        { label: 'Name', value: 'Mike' },
        { label: 'Service', value: 'vehicle towing' },
        { label: 'Location', value: 'I-95, exit 42' },
        { label: 'Vehicle', value: 'semi truck' },
        { label: 'Vehicle movable', value: 'no' },
        { label: 'Callback number', value: '+18174098408' },
      ]),
    ).toBe("A tow for the semi truck on I-95, exit 42. We'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?");
  });

  it('keeps where the vehicle is going, and a make and model with its type', () => {
    expect(renderReadBack(EVERYTHING)).toBe(
      "A tow for the Ford F-150 pickup on I-95, exit 42, going to Joe's Garage on Main Street. We'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?",
    );
    // Going somewhere, from a place that was never given.
    expect(renderReadBack([{ label: 'Service', value: 'tow' }, { label: 'Vehicle', value: 'Hyundai Sonata' }, { label: 'Destination', value: "Joe's Garage" }])).toBe(
      `A tow for the Hyundai Sonata, going to Joe's Garage. ${READ_BACK_QUESTION}`,
    );
  });

  it.each([
    ['Hyundai Sonata', '2016', 'the 2016 Hyundai Sonata'],
    ['Toyota Hilux (Pickup)', '2019', 'the 2019 Toyota Hilux pickup'],
    ['Pickup', '2012', 'the 2012 pickup'],
  ])('says the year with the vehicle: "%s" of %s as "%s"', (vehicle, year, said) => {
    // Real call 61fb40a9: "the Hyundai Sonata 2016".
    const lines = [
      { label: 'Service', value: 'tow' },
      { label: 'Location', value: 'exit 42' },
      { label: 'Vehicle year', value: year },
      { label: 'Vehicle', value: vehicle },
    ];
    expect(renderReadBack(lines)).toBe(`A tow for ${said} at exit 42. ${READ_BACK_QUESTION}`);
  });

  // The words each kind of help is saved as, the label Jev saves first.
  const SAID: Record<keyof typeof SERVICE_LABEL, string> = {
    tow: 'a tow',
    jump_start: 'a jump start',
    flat_tire: 'help with a flat tire',
    lockout: 'a lockout',
    fuel_delivery: 'fuel',
    winch_out: 'a winch-out',
  };
  it.each(Object.entries(SERVICE_LABEL) as Array<[keyof typeof SERVICE_LABEL, string]>)('says the %s label as speech', (kind, label) => {
    expect(renderReadBack([{ label: 'Service', value: label }])).toBe(`${upperFirst(SAID[kind])}. ${READ_BACK_QUESTION}`);
    expect(renderReadBack([{ label: 'Service', value: label }, { label: 'Vehicle', value: 'Honda Civic' }])).toBe(`${upperFirst(SAID[kind])} for the Honda Civic. ${READ_BACK_QUESTION}`);
  });

  it.each([
    ['towing', 'a tow'],
    ['Towing service', 'a tow'],
    ['a tow', 'a tow'],
    ['jump-start', 'a jump start'],
    ['boost', 'a jump start'],
    ['flat tyre', 'help with a flat tire'],
    ['locked out', 'a lockout'],
    ['gas', 'fuel'],
    ['winch-out', 'a winch-out'],
    // Not a label: said as saved, so no detail is lost.
    ['roadside assistance', 'roadside assistance'],
    ['two flat tires', 'two flat tires'],
  ])('says "%s" as "%s"', (saved, said) => {
    expect(renderReadBack([{ label: 'Service', value: saved }, { label: 'Location', value: 'exit 42' }])).toBe(`${upperFirst(said)} at exit 42. ${READ_BACK_QUESTION}`);
  });

  it.each([
    ['Small Car', 'The small car at'],
    ['Pickup Truck', 'The pickup truck at'],
    ['SUV', 'The SUV at'],
    ['Suv', 'The SUV at'],
    ['Hyundai Sonata', 'The Hyundai Sonata at'],
    ['Toyota Hilux (Pickup)', 'The Toyota Hilux pickup at'],
    ['Ford Transit Van', 'The Ford Transit Van at'],
  ])('says the vehicle "%s" as "%s"', (vehicle, said) => {
    const lines = [
      { label: 'Name', value: 'Ali' },
      { label: 'Vehicle', value: vehicle },
      { label: 'Location', value: 'exit 42' },
    ];
    expect(renderReadBack(lines)).toBe(`${said} exit 42. ${READ_BACK_QUESTION}`);
  });

  it.each([
    // The real call a0b7d66e: "the Ford 911 is at on the highway, 92 mile marker on the shoulder".
    ['on the highway, 92 mile marker on the shoulder', 'The Ford 911 on the highway, 92 mile marker on the shoulder'],
    ['near exit 42 on I-95', 'The Ford 911 near exit 42 on I-95'],
    ['outside the Walmart on 5th', 'The Ford 911 outside the Walmart on 5th'],
    // This wording never worked: its rule had a stray control character in it from the day it was written.
    ['highway, shoulder near mile marker 97', 'The Ford 911 on the highway, shoulder near mile marker 97'],
    ['Highway 75 near exit 12', 'The Ford 911 on Highway 75 near exit 12'],
    ['shoulder of the 405', 'The Ford 911 on the shoulder of the 405'],
    ['3114 Holloway Street', 'The Ford 911 at 3114 Holloway Street'],
    // A place whose name only begins with those letters is still "at".
    ['Ontario Street and 5th', 'The Ford 911 at Ontario Street and 5th'],
    // The real call 151e1a32: "A tow for the Toyota Corolla at I'm in the highway."
    ["I'm in the highway", 'The Ford 911 on the highway'],
    ['the highway', 'The Ford 911 on the highway'],
    ["we're at the Shell on Main Street", 'The Ford 911 at the Shell on Main Street'],
  ])('says where the vehicle is in words that fit the location "%s"', (location, said) => {
    const lines = [
      { label: 'Name', value: 'Michael' },
      { label: 'Vehicle', value: 'Ford 911' },
      { label: 'Location', value: location },
    ];
    expect(renderReadBack(lines)).toBe(`${said}. ${READ_BACK_QUESTION}`);
  });

  it('is the same with and without a name: the name is not in it', () => {
    expect(renderReadBack(ALI.filter((line) => line.label !== 'Name'))).toBe(ALI_READ_BACK);
  });

  it('says what there is when the location, the vehicle or the help was given up on', () => {
    expect(renderReadBack(ALI.filter((line) => line.label !== 'Location'))).toBe(
      "A tow for the Hyundai Sonata. We'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?",
    );
    expect(renderReadBack(ALI.filter((line) => line.label !== 'Vehicle'))).toBe(
      "A tow at 3114 Holloway Street. We'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?",
    );
    expect(renderReadBack([{ label: 'Vehicle', value: 'SUV' }])).toBe(`The SUV. ${READ_BACK_QUESTION}`);
    expect(renderReadBack([{ label: 'Location', value: 'exit 42' }, { label: 'Vehicle movable', value: 'yes' }])).toBe(`The vehicle is at exit 42. ${READ_BACK_QUESTION}`);
    expect(renderReadBack([{ label: 'Destination', value: "Joe's Garage" }])).toBe(`The vehicle is going to Joe's Garage. ${READ_BACK_QUESTION}`);
  });

  it('spells numbers outside North America with their country code', () => {
    expect(spokenDigits('+923001234567')).toBe('plus 9 2 3, 0 0 1, 2 3 4, 5 6 7');
  });

  it('does not spell out the number the caller is ringing from once they have confirmed it', () => {
    // Real call 5176f4be: ten digits read one turn after "Is this the best
    // number to reach you on?" "Yeah.", and the caller hung up 12 s into a
    // read-back of 15 s.
    const text = renderReadBack(ALI_ON_CALLER_ID);
    expect(text).toBe(ALI_ON_CALLER_ID_READ_BACK);
    expect(text).toContain("We'll call you back on this number.");
    expect(text).not.toMatch(/\d \d/);
    expect(text).not.toContain('8174098408');
    // Not printed a second time as a detail with no clause of its own.
    expect(text.toLowerCase()).not.toContain('callback caller id');
  });

  it('still reads a number the caller dictated, or has not confirmed, digit by digit', () => {
    expect(renderReadBack([{ label: 'Callback number', value: '+18174098408' }])).toBe(`We'll call you back on 8 1 7, 4 0 9, 8 4 0 8. ${READ_BACK_QUESTION}`);
    // Both labels at once: the digits are the caller's chance to catch a wrong one.
    const both = renderReadBack([...ALI, { label: 'Callback caller ID', value: '+18174098408' }]);
    expect(both).toBe(ALI_READ_BACK);
  });

  const withCondition = (condition: string, movable: string | null = 'no') => [
    { label: 'Service', value: 'tow' },
    ...(movable ? [{ label: 'Vehicle movable', value: movable }] : []),
    { label: 'Condition', value: condition },
  ];

  // The read-back used to say "it can't move; the problem is ...", and left
  // the condition out only where it said no more than that. Neither is read
  // now, whatever the condition says: both are for the lead.
  it.each(['not moving', "won't move", 'stuck', "won't start", 'blowout', 'stuck in a ditch', "engine died and it won't move", 'not moving, smoke from the hood', 'crashed'])(
    'reads neither whether it moves nor the condition "%s"',
    (condition) => {
      for (const movable of ['no', 'yes', null]) expect(renderReadBack(withCondition(condition, movable))).toBe(`A tow. ${READ_BACK_QUESTION}`);
    },
  );
});

describe('the rest of a read-back', () => {
  it('starts at the first detail the caller did not hear in full', () => {
    expect(renderReadBackRest(ALI, 'A tow for the Hyundai Sonata at 3114 Holloway')).toBe(
      "As I was saying, it's at 3114 Holloway Street, and we'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?",
    );
  });

  it('carries on after the last detail heard in full', () => {
    // The real call 42eea36e: the caller was gone 5.8 s in, most of the way through where the car was.
    expect(renderReadBackRest(ALI, 'A tow for the Hyundai Sonata at')).toBe(
      "As I was saying, it's at 3114 Holloway Street, and we'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?",
    );
    expect(renderReadBackRest(ALI, "A tow for the Hyundai Sonata at 3114 Holloway Street. We'll")).toBe(
      "As I was saying, we'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?",
    );
    expect(renderReadBackRest(ALI, "A tow for the Hyundai Sonata at 3114 Holloway Street. We'll call you back on 8 1 7, 4 0")).toBe(
      "As I was saying, we'll call you back on 8 1 7, 4 0 9, 8 4 0 8. Did I get all that right?",
    );
  });

  it('picks up where the vehicle is going when that is all that was said of where', () => {
    const lines = [
      { label: 'Service', value: 'tow' },
      { label: 'Vehicle', value: 'Hyundai Sonata' },
      { label: 'Destination', value: "Joe's Garage" },
      { label: 'Callback caller ID', value: '+18174098408' },
    ];
    expect(renderReadBackRest(lines, 'A tow for the Hyundai Sonata, going')).toBe(
      "As I was saying, it's going to Joe's Garage, and we'll call you back on this number. Did I get all that right?",
    );
  });

  it('is only the question when every detail was heard', () => {
    expect(renderReadBackRest(ALI, ALI_READ_BACK.replace(` ${READ_BACK_QUESTION}`, ''))).toBe(READ_BACK_QUESTION);
    // Heard as the model's transcript wrote it: other apostrophes and punctuation.
    expect(renderReadBackRest(ALI, ALI_READ_BACK.replace(/'/g, '’').replace(/\./g, ','))).toBe(READ_BACK_QUESTION);
  });

  it('is the whole read-back when the caller did not hear the first detail in full', () => {
    expect(renderReadBackRest(ALI, 'A tow')).toBe(renderReadBack(ALI));
    expect(renderReadBackRest(ALI, 'A tow for the Hyundai')).toBe(renderReadBack(ALI));
    expect(renderReadBackRest(ALI, '')).toBe(renderReadBack(ALI));
  });

  it('finishes with the number they are calling from, in the same words as the read-back', () => {
    expect(renderReadBackRest(ALI_ON_CALLER_ID, 'A tow for the Hyundai Sonata at 3114 Holloway Street.')).toBe("As I was saying, we'll call you back on this number. Did I get all that right?");
    // Cut off inside the sentence: it is said again whole.
    expect(renderReadBackRest(ALI_ON_CALLER_ID, "A tow for the Hyundai Sonata at 3114 Holloway Street. We'll call you back on this")).toBe(
      "As I was saying, we'll call you back on this number. Did I get all that right?",
    );
    expect(renderReadBackRest(ALI_ON_CALLER_ID, ALI_ON_CALLER_ID_READ_BACK.replace(` ${READ_BACK_QUESTION}`, ''))).toBe(READ_BACK_QUESTION);
    expect(renderReadBackRest(ALI_ON_CALLER_ID, ALI_ON_CALLER_ID_READ_BACK.replace(/'/g, '’').replace(/\./g, ','))).toBe(READ_BACK_QUESTION);
  });

  it('brings back nothing the read-back left out', () => {
    // Call 5176f4be: the caller spoke 12 s in. What is left never brings "it can't move; the problem is not moving" back.
    const rest = renderReadBackRest(NOT_MOVING, 'A tow for the Honda Civic at 2200 Elm Street.');
    expect(rest).toBe("As I was saying, we'll call you back on this number. Did I get all that right?");
    expect(renderReadBackRest(NOT_MOVING, 'A tow for the Honda Civic')).toBe("As I was saying, it's at 2200 Elm Street, and we'll call you back on this number. Did I get all that right?");
    for (const text of [rest, renderReadBackRest(NOT_MOVING, 'A tow for the Honda Civic'), renderReadBackRest(NOT_MOVING, '')]) {
      expect(text).not.toMatch(/Sam|can't move|the problem is|not moving/);
    }
  });
});

describe('the fixed lines', () => {
  const lines = {
    SILENCE_CHECK_LINE,
    SAFE_FALLBACK_LINE,
    READ_BACK_QUESTION,
    'read-back': renderReadBack(ALI),
    'read-back with every detail': renderReadBack(EVERYTHING),
    'read-back without a name': renderReadBack(ALI.slice(1)),
    'rest of a read-back': renderReadBackRest(ALI, 'A tow for the Hyundai Sonata'),
    'read-back with a confirmed caller ID': renderReadBack(ALI_ON_CALLER_ID),
    'read-back of a vehicle that is not moving': renderReadBack(NOT_MOVING),
    'rest of a read-back with a confirmed caller ID': renderReadBackRest(ALI_ON_CALLER_ID, 'A tow for the Hyundai Sonata'),
    'goodbye with nothing missing': confirmedGoodbyeLine({ ...state(), missing: [] }),
    'goodbye with details missing': confirmedGoodbyeLine({ ...state(), missing: ['serviceType', 'location', 'vehicle', 'vehicleMovable', 'customerName'] }),
    'goodbye without a state': confirmedGoodbyeLine(undefined),
  };

  it.each(Object.entries(lines))('%s breaks no rule', (_name, line) => {
    expect(checkReply(line)).toEqual({ ok: true });
  });

  it('end a read-back with the one question the backend waits for, and ask nothing else', () => {
    const readBacks = [renderReadBack(ALI), renderReadBack(EVERYTHING), renderReadBack(ALI_ON_CALLER_ID), renderReadBack(NOT_MOVING)];
    // No preamble, and no one-word ack in front: a filler has often just been played.
    for (const line of readBacks) expect(line).not.toMatch(/^(?:let me|okay|ok|alright|so|right)\b/i);
    for (const line of [...readBacks, renderReadBackRest(ALI, 'A tow'), renderReadBackRest(NOT_MOVING, 'A tow for the Honda Civic')]) {
      expect(line.endsWith(` ${READ_BACK_QUESTION}`)).toBe(true);
      expect(line.split('?')).toHaveLength(2);
    }
  });

  it('do not ask the caller anything but whether they are there', () => {
    expect(SILENCE_CHECK_LINE).toBe('Still there?');
    expect(SAFE_FALLBACK_LINE).not.toContain('?');
  });
});

describe('the instructions for a goodbye', () => {
  it.each([
    ['turn limit', TURN_LIMIT_GOODBYE_INSTRUCTIONS],
    ['unconfirmed', UNCONFIRMED_GOODBYE_INSTRUCTIONS],
    ['silence', SILENCE_GOODBYE_INSTRUCTIONS],
    ['ending note', ENDING_NOTE],
  ])('%s: forbid a question, the details again and any time, "soon" included', (_name, text) => {
    expect(text).toContain('Ask nothing');
    expect(text).toContain("don't read the details again");
    expect(text).toContain('don\'t say when the team will call, not even "soon"');
  });

  it('keep the ending note headed by its required action', () => {
    expect(ENDING_NOTE.startsWith('REQUIRED ACTION: CLOSE\n')).toBe(true);
  });
});

describe('the instructions after a stopped reply', () => {
  it('say the caller heard nothing only when nothing was heard', () => {
    expect(guardrailRecoveryInstructions('states a price')).toContain('Your last reply was stopped before the caller heard it, because it states a price');
    expect(guardrailRecoveryInstructions('states a price', 'It costs')).toContain('The caller heard you begin "It costs"');
  });

  it('say how to answer a question about what was stopped, in the words of the fixed line', () => {
    expect(guardrailRecoveryInstructions('promises an arrival time')).toContain('the team will go over it with them when they call');
    expect(SAFE_FALLBACK_LINE).toContain('the team will go over it with you when they call');
  });

  it('say what thinking aloud is, without an apology', () => {
    expect(SELF_TALK_RECOVERY_INSTRUCTIONS).toContain('thinking aloud');
    expect(SELF_TALK_RECOVERY_INSTRUCTIONS).toContain("Don't apologise");
  });
});
