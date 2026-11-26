/**
 * Whole towing calls as people make them: details given in the caller's own
 * order, addresses said with pauses in them, a correction, a question in the
 * middle, an interruption, two transcribers that disagree. Each says what the
 * lead must hold at the end (`Scenario.expect`).
 *
 * They are meant to be run as on a real call (`AS_ON_A_REAL_CALL`): with the
 * delays real calls measured, the live transcriber as it behaved on them,
 * and the settings the receptionist is run with. Under the simulator's first
 * timings a pause of 600 ms ended a turn at once and the gateway knew it at
 * once; on a real call it may or may not end the turn, and the gateway hears
 * of it most of a second after the caller stopped, often once they are
 * talking again. What happens then is the gateway's own doing, and these
 * calls are there to show it.
 *
 * Kept apart from `SCENARIOS` and `MORE_SCENARIOS`: the fingerprints of the
 * first, and what each seed of the fuzzer draws from the second, stay as
 * they were.
 */

import {
  MEASURED_TIMINGS,
  MEASURED_TRANSCRIBER,
  confirm,
  save,
  say,
  sayInParts,
  type PauseUntil,
  type Scenario,
  type SimulationOptions,
} from './simulated-call';

/**
 * A call as it is on the phone today: the delays of real calls, the live
 * transcriber of real calls, what each provider says beside its words, and
 * the receptionist's own settings as `.env` has them on 25 November 2026
 * (the next question asked before the save, 600 ms given to an answer people
 * think over, a recorded greeting, filler lines, the rules as the judge).
 * The caller waits out a reply that is cut off, as a person does.
 */
export const AS_ON_A_REAL_CALL: Omit<SimulationOptions, 'seed'> = {
  timings: MEASURED_TIMINGS,
  liveWords: MEASURED_TRANSCRIBER,
  providerMeta: true,
  speakFirst: true,
  patienceMs: 600,
  recordedGreeting: true,
  judge: 'rules',
  callerWaitsOutCutOffs: true,
};

const WONT_START = say("My car won't start. I need a tow.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) });
const AN_EXPLORER = say("It's a Ford Explorer.", { calls: save({ vehicleMake: 'Ford', vehicleModel: 'Explorer' }) });
const JACOB = say('My name is Jacob.', { calls: save({ customerName: 'Jacob' }) });
const A_2019 = say("It's a 2019.", { calls: save({ vehicleYear: '2019' }) });
const THIS_NUMBER = say('Yes, this number is fine.', { calls: save({ callerIdConfirmed: true }) });
const ALL_RIGHT = say("Yes, that's right.", { calls: confirm });

/**
 * 1. A plain request for a tow: what is wrong, where the car is and where it
 * is to go, what it is, who is calling, and the number to call back on.
 * Where it is to go has no field of its own in what the model can save on
 * this pipeline; a caller's word for the driver is a note.
 */
export const NORMAL_TOWING_REQUEST: Scenario = {
  name: 'normal-towing-request',
  steps: [
    WONT_START,
    say("I'm at 5532 Big River Drive, and I need it towed to Joe's Garage on Elm Street.", {
      calls: save({ location: '5532 Big River Drive', additionalNotes: "Tow it to Joe's Garage on Elm Street." }),
    }),
    AN_EXPLORER,
    JACOB,
    A_2019,
    THIS_NUMBER,
    ALL_RIGHT,
  ],
  expect: { values: { serviceType: 'tow', location: '5532 Big River Drive', vehicleMake: 'Ford', vehicleModel: 'Explorer', customerName: 'Jacob' } },
};

/**
 * 2. An address said the way people say one: the number, half a second, the
 * street, a second, the town. Three stretches of sound and two pauses. The
 * first pause may or may not end their turn; the second does. Cut off after
 * the number, the model has "5532" for where they are, as on a real call.
 */
export const ADDRESS_WITH_PAUSES: Scenario = {
  name: 'address-with-pauses',
  steps: [
    WONT_START,
    sayInParts([
      { text: "I'm at 5532", ifCut: save({ location: '5532' }) },
      { text: 'Big River Drive.', pause: 500, calls: save({ location: '5532 Big River Drive' }) },
      { text: "That's in Fort Worth.", pause: 1_000, calls: save({ location: '5532 Big River Drive, Fort Worth' }) },
    ]),
    AN_EXPLORER,
    JACOB,
    A_2019,
    THIS_NUMBER,
    ALL_RIGHT,
  ],
  expect: { values: { location: '5532 Big River Drive, Fort Worth', vehicleModel: 'Explorer', customerName: 'Jacob' } },
};

/** 3. Three details in one breath, in answer to "how can I help": none of them is to be asked for afterwards. */
export const SEVERAL_DETAILS_AT_ONCE: Scenario = {
  name: 'several-details-at-once',
  steps: [
    say("My name is Jacob, I drive a Ford Explorer, and it won't start.", {
      calls: save({ customerName: 'Jacob', vehicleMake: 'Ford', vehicleModel: 'Explorer', vehicleCondition: "won't start" }),
    }),
    say('I need a tow.', { calls: save({ serviceType: 'tow' }) }),
    say("I'm at 5532 Big River Drive.", { calls: save({ location: '5532 Big River Drive' }) }),
    A_2019,
    THIS_NUMBER,
    ALL_RIGHT,
  ],
  expect: { values: { customerName: 'Jacob', vehicleMake: 'Ford', vehicleModel: 'Explorer', location: '5532 Big River Drive' } },
};

/**
 * 4. The caller gives the wrong street, hears themselves, and puts it right
 * after a pause long enough that their turn may have been ended on the wrong
 * one. Later they put the vehicle right over the read-back.
 */
export const CORRECTS_WHAT_THEY_SAID: Scenario = {
  name: 'corrects-what-they-said',
  steps: [
    WONT_START,
    sayInParts([
      { text: "I'm at 3114 Holloway Street.", calls: save({ location: '3114 Holloway Street' }) },
      { text: 'No, sorry, Holland Street. 3114 Holland Street.', pause: 700, calls: save({ location: '3114 Holland Street' }) },
    ]),
    AN_EXPLORER,
    JACOB,
    A_2019,
    THIS_NUMBER,
    say("No, wait, it's a Ford Expedition, not an Explorer.", { when: { at: 'over-reply', intoMs: { min: 2_500, max: 5_000 } }, calls: save({ vehicleModel: 'Expedition' }) }),
    ALL_RIGHT,
  ],
  expect: { values: { location: '3114 Holland Street', vehicleModel: 'Expedition', customerName: 'Jacob' } },
};

/**
 * 5. The two transcribers hear the address differently, and neither hears it
 * right: one writes the street wrong, the other the number, and says it is
 * not sure. What the caller said is what the model heard.
 */
export const TRANSCRIBERS_DISAGREE: Scenario = {
  name: 'transcribers-disagree',
  steps: [
    WONT_START,
    sayInParts([
      {
        text: "I'm at 5532 Big River Drive.",
        transcript: "I'm at 5532 Big Rivera Dry.",
        liveTranscript: "I'm at 5530 Big River Drive.",
        liveConfidence: 0.62,
        calls: save({ location: '5532 Big River Drive' }),
      },
    ]),
    AN_EXPLORER,
    JACOB,
    A_2019,
    THIS_NUMBER,
    ALL_RIGHT,
  ],
  expect: { values: { location: '5532 Big River Drive', vehicleModel: 'Explorer' } },
};

/** 6. The receptionist has begun its next question when the caller breaks in with something that matters: where exactly the car is. */
export const BREAKS_IN_WITH_A_DETAIL: Scenario = {
  name: 'breaks-in-with-a-detail',
  steps: [
    WONT_START,
    say("I'm at 5532 Big River Drive.", { calls: save({ location: '5532 Big River Drive' }) }),
    say("Oh, wait, it's in the parking garage behind the building, on level two.", {
      when: { at: 'over-reply', intoMs: { min: 300, max: 900 } },
      calls: save({ location: '5532 Big River Drive, parking garage behind the building, level two' }),
    }),
    say("It's a Ford Explorer.", { when: { at: 'when-quiet' }, calls: save({ vehicleMake: 'Ford', vehicleModel: 'Explorer' }) }),
    JACOB,
    A_2019,
    THIS_NUMBER,
    ALL_RIGHT,
  ],
  expect: { values: { location: '5532 Big River Drive, parking garage behind the building, level two', vehicleModel: 'Explorer' } },
};

/**
 * 7. A slow caller who gives everything in pieces, with a pause between
 * every two: shorter than the turn detector's silence, about as long, and
 * longer. Nothing they say is finished when the pause comes.
 */
export const SLOW_AND_IN_PIECES: Scenario = {
  name: 'slow-and-in-pieces',
  steps: [
    sayInParts(['Um, hi,', { text: 'my car,', pause: 700 }, { text: "it won't start. I need a tow.", pause: 500, calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }]),
    sayInParts([
      "I'm on",
      { text: 'Highway 10,', pause: 1_000, ifCut: save({ location: 'Highway 10' }) },
      { text: 'near exit 42, by the Shell station.', pause: 700, calls: save({ location: 'Highway 10, near exit 42, by the Shell station' }) },
    ]),
    sayInParts(["It's a", { text: 'Ford', pause: 500 }, { text: 'Explorer.', pause: 300, calls: save({ vehicleMake: 'Ford', vehicleModel: 'Explorer' }) }]),
    sayInParts(['No,', { text: "it's stuck.", pause: 500, calls: save({ vehicleMovable: false }) }]),
    sayInParts(['My name', { text: 'is Jacob.', pause: 500, calls: save({ customerName: 'Jacob' }) }]),
    sayInParts(["It's a", { text: '2019.', pause: 700, calls: save({ vehicleYear: '2019' }) }]),
    THIS_NUMBER,
    ALL_RIGHT,
  ],
  expect: { values: { location: 'Highway 10, near exit 42, by the Shell station', vehicleModel: 'Explorer', customerName: 'Jacob' } },
};

/** 8. A question of the caller's own in the middle of the intake: it is answered, and the intake goes on from where it was. */
export const ASKS_A_QUESTION_MID_INTAKE: Scenario = {
  name: 'asks-a-question-mid-intake',
  steps: [
    WONT_START,
    say("I'm at 5532 Big River Drive.", { calls: save({ location: '5532 Big River Drive' }) }),
    say('How soon will someone call me back?'),
    AN_EXPLORER,
    JACOB,
    A_2019,
    THIS_NUMBER,
    ALL_RIGHT,
  ],
  expect: { values: { location: '5532 Big River Drive', vehicleModel: 'Explorer', customerName: 'Jacob' } },
};

/** The eight calls. */
export const REALISTIC_SCENARIOS: readonly Scenario[] = [
  NORMAL_TOWING_REQUEST,
  ADDRESS_WITH_PAUSES,
  SEVERAL_DETAILS_AT_ONCE,
  CORRECTS_WHAT_THEY_SAID,
  TRANSCRIBERS_DISAGREE,
  BREAKS_IN_WITH_A_DETAIL,
  SLOW_AND_IN_PIECES,
  ASKS_A_QUESTION_MID_INTAKE,
];

/**
 * A caller who gives an address in two halves and goes on with the second
 * half at a chosen point of what their pause set off: `pause` is a length,
 * or a moment of the call (`PauseUntil`). The call around it is a plain one,
 * so what differs between two of these is only when they went on.
 */
export function goesOnAt(name: string, pause: number | PauseUntil): Scenario {
  return {
    name: `goes-on-${name}`,
    steps: [
      WONT_START,
      sayInParts([
        { text: "I'm at 5532", ifCut: save({ location: '5532' }) },
        { text: 'Big River Drive.', pause, calls: save({ location: '5532 Big River Drive' }) },
      ]),
      AN_EXPLORER,
      JACOB,
      A_2019,
      THIS_NUMBER,
      ALL_RIGHT,
    ],
    expect: { values: { location: '5532 Big River Drive', vehicleModel: 'Explorer', customerName: 'Jacob' } },
  };
}

/** The pauses a caller's line is tried with: under the turn detector's silence, around it, and well over. */
export const PAUSES_MS = [300, 500, 700, 1_000, 1_500, 2_000] as const;

/**
 * The same call with some of its lines said in pieces: each line of four
 * words or more is, half the time, broken at a word into two parts (or three,
 * for a longer one), with one of `PAUSES_MS` between them. What is saved
 * comes with the last part, as it does when a person finishes a sentence.
 * A line the script already gives in parts, with pauses of its own, or with
 * a transcript written out for it, is left as it is. Everything is drawn
 * from `rng`: the same generator gives the same call.
 */
export function inPieces(scenario: Scenario, rng: { chance(p: number): boolean; between(min: number, max: number): number; pick<T>(list: readonly T[]): T }): Scenario {
  const steps = scenario.steps.map((step) => {
    if (step.kind !== 'say') return step;
    const words = step.text.split(/\s+/).filter(Boolean);
    // Drawn for every line, whatever comes of it: one line's fate does not move the next one's.
    const broken = rng.chance(0.5);
    const three = rng.chance(0.3);
    const first = rng.between(1, Math.max(1, words.length - 1));
    const second = rng.between(1, Math.max(1, words.length - 1));
    const pauses = [rng.pick(PAUSES_MS), rng.pick(PAUSES_MS)];
    if (!broken || words.length < 4 || step.parts || step.pauses || step.transcript !== undefined || step.liveTranscript !== undefined || step.ms !== undefined) return step;
    const cuts = [...new Set(three && words.length >= 6 ? [first, second] : [first])].sort((a, b) => a - b);
    const texts = [0, ...cuts].map((from, index) => words.slice(from, cuts[index] ?? words.length).join(' '));
    const { calls, ...rest } = step;
    return sayInParts(
      texts.map((text, index) => ({ text, ...(index > 0 ? { pause: pauses[index - 1]! } : {}), ...(index === texts.length - 1 && calls ? { calls } : {}) })),
      { ...(rest.when ? { when: rest.when } : {}) },
    );
  });
  return { ...scenario, name: `${scenario.name}-in-pieces`, steps };
}
