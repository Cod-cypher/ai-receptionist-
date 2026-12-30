/**
 * The faults left open in the report of 4 December 2026 (round of 5 December): asks used up by complaints and questions
 * back (persona p), a garbled number over the confirmed caller ID (persona o), two sentences the text checks let
 * through, and doubtful hearing saved as fact. SIMULATION ONLY, except the rules, which are tested as they are.
 */

import { describe, expect, it, vi } from 'vitest';

import { MAX_ASKS } from '../../../../conversation/next-action';
import { finish } from '../../../../conversation/state-machine';
import { initialContext } from '../../../../conversation/types';
import { claimsReady, speaksAsCaller } from '../../../cascade/cascade-prompt';
import { RulesJudge } from '../../../judgment/rules.judge';
import { doubtsAbout, implausibleLocation, implausibleVehicle, MISHEARD_LINES, unsureWords } from '../../../cascade/hearing';
import { endOfCallerId, wholeNumber } from '../../../cascade/phone-words';
import { intonationOnly, talkedOfSomethingElse } from '../../../cascade/understanding';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { countAsks, readsDetailsBack, uncountedAsks } from './cascade-rehearsal-score';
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
const asksWhere = (line: string) => /where (?:are you|is the (?:car|vehicle))|street name|location|address|business you can see/i.test(line);

describe('a line that only complains or asks back is no answer, and the question after it no ask (A1)', () => {
  it('knows such a line by the understanding, or by its words when there is none', () => {
    expect(talkedOfSomethingElse({ answer: 'none', also: 'complaint', by: 'model' }, 'Goddamn, straight to the business.')).toBe(true);
    expect(talkedOfSomethingElse({ answer: 'detail', also: 'complaint', by: 'model' }, 'Ugh, fine, 173rd Street.')).toBe(false);
    expect(talkedOfSomethingElse({ answer: 'none', also: 'none', by: 'model' }, 'Ah')).toBe(false);
    expect(talkedOfSomethingElse(undefined, 'Why are you asking me so directly where I am?')).toBe(true);
    expect(talkedOfSomethingElse(undefined, 'Yes, why?')).toBe(false);
  });

  it('persona p: two complaints to the location question, then the place: the place is saved and the lead made', async () => {
    const call = await run({
      name: 'p-complains',
      steps: [
        say('My Toyota Corolla broke down and I need a tow.', { calls: save({ serviceType: 'tow', vehicleMake: 'Toyota', vehicleModel: 'Corolla' }) }),
        say('Goddamn, straight to the business.', { calls: understood('none', 'complaint') }),
        say('Why are you asking me so directly where I am?', { calls: understood('none', 'question') }),
        say("Don't need to be so rushy rushy. 173rd Street and Michael Avenue.", { calls: save({ location: '173rd Street and Michael Avenue' }) }),
        say("It's not moving.", { calls: save({ vehicleMovable: false, vehicleCondition: 'not moving' }) }),
        say('Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }),
        say("I don't know.", { calls: [] }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    const where = heard(call).filter(asksWhere);
    // Heard twice with no answer (in full, then in its short form), never in the same words: then the next thing is
    // asked, and the place is taken when they give it (9 December 2026, items 11 and 12).
    expect(where.length).toBe(2);
    expect(new Set(where).size).toBe(2);
    expect(call.finalContext.values.location).toMatch(/173rd/);
    expect(call.finalContext.talkedOver?.ASK_LOCATION).toBeGreaterThanOrEqual(1);
    expect(call.finalContext.asked?.ASK_LOCATION?.count).toBeLessThanOrEqual(MAX_ASKS);
    expect(call.lead).not.toBeNull();
  });

  it('rehearsal p, 5 December: "What did I just tell you?" before any place was given is a question back: the location is asked again, and the lead made', async () => {
    const call = await run({
      name: 'p-told-you',
      steps: [
        say('My Toyota Corolla broke down and I need a tow.', { calls: save({ serviceType: 'tow', vehicleMake: 'Toyota', vehicleModel: 'Corolla' }) }),
        say('Goddamn. Straight to the business.', { calls: understood('none', 'complaint') }),
        say('What did I just tell you?', { calls: understood('none', 'question') }),
        say('173rd Street and Michael Avenue.', { calls: save({ location: '173rd Street and Michael Avenue' }) }),
        say('It is not moving.', { calls: save({ vehicleMovable: false, vehicleCondition: 'not moving' }) }),
        say('Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }),
        say("I don't know.", { calls: [] }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    // Before the fix the plan took the location as given up at "What did I just tell you?" and asked whether the car moves.
    // Heard twice, never the same words; not given up: the place is taken when they say it.
    expect(heard(call).filter(asksWhere).length).toBeGreaterThanOrEqual(2);
    expect(call.finalContext.values.location).toMatch(/173rd/);
    expect(call.lead).not.toBeNull();
  });

  it('a caller who only ever complains is still asked no more than twice in earnest, and the call goes on', async () => {
    const call = await run({
      name: 'p-never-says',
      steps: [
        say('My Toyota Corolla broke down and I need a tow.', { calls: save({ serviceType: 'tow', vehicleMake: 'Toyota', vehicleModel: 'Corolla' }) }),
        say('Goddamn, straight to the business.', { calls: understood('none', 'complaint') }),
        say('Why are you asking me so directly where I am?', { calls: understood('none', 'question') }),
        say('This is ridiculous.', { calls: understood('none', 'complaint') }),
        say('Ugh, whatever.', { calls: understood('none', 'complaint') }),
        say("It's not moving.", { calls: save({ vehicleMovable: false }) }),
        say('Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
      ],
    });
    // Two uncounted puts at most, two counted asks: four at the very most, and then the next topic.
    expect(heard(call).filter(asksWhere).length).toBeLessThanOrEqual(MAX_ASKS + 2);
    expect(call.finalContext.values.customerName).toBe('Trevor Johnson');
  });
});

describe('a number is kept only when it is whole (A2)', () => {
  it('knows a whole number from part of one', () => {
    for (const n of ['8174098408', '18174098408', '+18174098408', '+447700900123', '032893111114', '011447700900123']) expect(wholeNumber(n), n).toBe(true);
    for (const n of ['84098408', '4098408', '+184098408', '1234567890', '0328']) expect(wholeNumber(n), n).toBe(false);
    expect(endOfCallerId('84098408', '+18174098408')).toBe(true);
    expect(endOfCallerId('4098409', '+18174098408')).toBe(false);
    expect(endOfCallerId('098408', '+18174098408')).toBe(false);
  });

  const BEFORE_NUMBER: Scenario['steps'] = [
    say('I need a tow, my Honda Civic is not starting.', { calls: save({ serviceType: 'tow', vehicleMake: 'Honda', vehicleModel: 'Civic', vehicleCondition: 'not starting' }) }),
    say("I'm at 5532 Big River Drive.", { calls: save({ location: '5532 Big River Drive' }) }),
    say("It doesn't move.", { calls: save({ vehicleMovable: false }) }),
    say('Jacob.', { calls: save({ customerName: 'Jacob' }) }),
    say("I don't know.", { calls: [] }),
  ];

  it('persona o: the caller ID said back with part of it lost is a yes to it, never saved as a new number', async () => {
    const call = await run({
      name: 'o-garbled-number',
      steps: [
        ...BEFORE_NUMBER,
        // The read saves the garbled digits too, as the model did on rehearsal o2.
        say('The number I’m calling from is 8 Weaven Scene 4098408. That number is fine.', { calls: save({ customerPhone: '84098408' }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    expect(String(call.finalContext.values.customerPhone)).toBe('+18174098408');
    expect(call.finalContext.phoneConfirmed).toBe(true);
    expect(call.lead).not.toBeNull();
  });

  it('a confirmed caller ID stands against part of another number, which is asked for again', async () => {
    const call = await run({
      name: 'partial-other-number',
      steps: [
        ...BEFORE_NUMBER,
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Actually call me on 5 5 5 1 2 3 4.', { calls: save({ customerPhone: '5551234' }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    expect(String(call.finalContext.values.customerPhone)).toBe('+18174098408');
  });
});

describe('two sentences the checks let through (A3)', () => {
  it('knows a claim of having what it needs, or of the caller being done', () => {
    for (const line of ['Got it, I have what you need to request the tow.', "That's everything I need.", "I've got all the details I need.", "You're all set.", "I've passed everything to the team."]) expect(claimsReady(line), line).toBe(true);
    for (const line of ['I just need a couple more details.', 'Got it.', 'What do you need help with?', 'I need your location so the driver can find you.']) expect(claimsReady(line), line).toBe(false);
  });

  it('knows the receptionist speaking as the caller', () => {
    expect(speaksAsCaller('Yes, this is Michael.', 'Michael?')).toBe(true);
    expect(speaksAsCaller('My name is Trevor.', 'Why?', 'Trevor Johnson')).toBe(true);
    expect(speaksAsCaller('My car broke down on the highway.', 'What?')).toBe(true);
    expect(speaksAsCaller('Yes, this is Liberty Towing.', 'Is this Liberty Towing?')).toBe(false);
    expect(speaksAsCaller('Thanks, Michael.', 'Michael?', 'Michael')).toBe(false);
    expect(speaksAsCaller('So the driver can find your car quickly.', 'Why are you asking me where I am?')).toBe(false);
  });

  it('reads "Michael?" to the name question as the name said with a rising tone, and nothing else as one', () => {
    expect(intonationOnly('ASK_CUSTOMER_NAME', 'Michael?')).toBe(true);
    expect(intonationOnly('ASK_LOCATION', '173rd Street?')).toBe(true);
    expect(intonationOnly('ASK_CUSTOMER_NAME', 'Why do you need that?')).toBe(false);
    expect(intonationOnly('ASK_CUSTOMER_NAME', 'Sorry?')).toBe(false);
    expect(intonationOnly('ASK_CUSTOMER_NAME', 'Hello?')).toBe(false);
    expect(intonationOnly('CONFIRM_CALLBACK_NUMBER', 'This one?')).toBe(false);
    expect(intonationOnly('ASK_SERVICE_TYPE', 'A tow?')).toBe(false);
  });

  it('rehearsal m2: "Michael?" to "And who am I speaking with?" is saved as the name, and the model is not asked to answer it', async () => {
    const call = await run({
      name: 'm2-michael-tone',
      steps: [
        say("Hi, I need a tow, my Toyota Corolla won't move.", { calls: save({ serviceType: 'tow', vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehicleMovable: false }) }),
        say("I'm at 27th Street on Michael Avenue.", { calls: save({ location: '27th Street on Michael Avenue' }) }),
        say("Yes, I'm safe.", { calls: [] }),
        say('Michael?', { calls: save({ customerName: 'Michael' }) }),
        say("I don't know.", { calls: [] }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    const tone = call.journal!.entries.filter((entry) => entry.source === 'cascade' && entry.name === 'tone, not a question');
    expect(tone.length).toBe(1);
    const turn = (tone[0]!.data as { turn: number }).turn;
    expect(call.receptionist.filter((line) => line.kind === 'model' && line.turn === turn)).toEqual([]);
    expect(call.finalContext.values.customerName).toBe('Michael');
  });
});

describe('the rehearsal counts a follow-up for more of the location as no repeat (A4)', () => {
  it('persona m: "Where on 27th Street…?" after the location was saved is a detail asked for, not the location again', () => {
    const counts = countAsks([
      { topics: ['location'], values: {}, phoneConfirmed: false, turn: 2 },
      { topics: ['location'], values: { location: '27th Street' }, phoneConfirmed: false, turn: 3 },
    ]);
    expect(counts.get('location')).toBe(1);
    expect(counts.get('location detail')).toBe(1);
  });

  it('a question put again after a complaint, as the gateway journalled it, is no ask', () => {
    const uncounted = uncountedAsks([
      { source: 'cascade', name: 'asked', data: { turn: 2, topics: ['location'], uncounted: true } },
      { source: 'cascade', name: 'asked', data: { turn: 3, topics: ['location'] } },
    ]);
    const counts = countAsks(
      [
        { topics: ['location'], values: {}, phoneConfirmed: false, turn: 1 },
        { topics: ['location'], values: {}, phoneConfirmed: false, turn: 2 },
        { topics: ['location'], values: {}, phoneConfirmed: false, turn: 3 },
      ],
      uncounted,
    );
    expect(counts.get('location')).toBe(2);
  });
});

describe('what was probably misheard is not saved as heard (B5)', () => {
  it('knows a place, a vehicle and a name that cannot be one', () => {
    for (const place of ['There am I', 'Okay so', 'yeah']) expect(implausibleLocation(place), place).toBe(true);
    for (const place of ['173rd Street and Michael Avenue', 'Dallas', 'the Walmart parking lot', 'exit 44 on I-30', 'Liberty Market']) expect(implausibleLocation(place), place).toBe(false);
    expect(implausibleVehicle('Itzaqrola', undefined)).toBe(true);
    expect(implausibleVehicle('Toyota', 'Corolla')).toBe(false);
    expect(implausibleVehicle(undefined, 'Corolla')).toBe(false);
    expect(doubtsAbout({ customerName: 'driver' }, []).map((one) => one.field)).toEqual(['customerName']);
    expect(doubtsAbout({ customerName: 'Trevor Johnson', location: '207 7th Street' }, [])).toEqual([]);
  });

  it("holds a detail back when Deepgram was unsure of its words, and only then", () => {
    const words = [{ word: 'Taylor', confidence: 0.41 }, { word: 'Street', confidence: 0.98 }];
    expect(unsureWords('Taylor', words)).toEqual([{ word: 'Taylor', confidence: 0.41 }]);
    expect(doubtsAbout({ customerName: 'Taylor' }, words)[0]?.why).toMatch(/unsure of "Taylor" \(0.41\)/);
    expect(doubtsAbout({ customerName: 'Taylor' }, [{ word: 'Taylor', confidence: 0.9 }])).toEqual([]);
  });

  const START: Scenario['steps'] = [say('I need a tow, my Honda Civic broke down.', { calls: save({ serviceType: 'tow', vehicleMake: 'Honda', vehicleModel: 'Civic' }) })];
  const AFTER: Scenario['steps'] = [
    say("It won't move.", { calls: save({ vehicleMovable: false }) }),
    say('Trevor Johnson.', { calls: save({ customerName: 'Trevor Johnson' }) }),
    say("I don't know.", { calls: [] }),
    say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
  ];

  it('"There am I" as the location: not saved, asked once more in other words; the place given then is saved as heard', async () => {
    const call = await run({
      name: 'misheard-place-then-clear',
      steps: [...START, say('There am I.', { calls: save({ location: 'There am I' }) }), say("I'm at 207 7th Street.", { calls: save({ location: '207 7th Street' }) }), ...AFTER, say('Yes.', { calls: confirm })],
    });
    expect(heard(call).some((line) => line.includes(MISHEARD_LINES.location))).toBe(true);
    expect(call.finalContext.values.location).toBe('207 7th Street');
    expect(call.finalContext.fieldSources?.location).not.toBe('unsure');
  });

  it('a second doubtful answer is saved, marked as not clearly heard, for the read-back to check', async () => {
    const call = await run({
      name: 'misheard-place-twice',
      steps: [...START, say('There am I.', { calls: save({ location: 'There am I' }) }), say('There am I.', { calls: save({ location: 'There am I' }) }), ...AFTER, say('Yes.', { calls: confirm }), say('Yes.', { calls: confirm })],
    });
    expect(heard(call).filter((line) => line.includes(MISHEARD_LINES.location)).length).toBe(1);
    const marked = call.journal!.entries.filter((entry) => entry.source === 'cascade' && entry.name === 'saved as not clearly heard');
    expect(marked.length).toBeGreaterThanOrEqual(1);
  });
});

describe('a vehicle detail the caller does not know does not stop the lead (rehearsal k, 5 December)', () => {
  const values = { serviceType: 'lockout', location: '9 Pine Court in Irving', customerName: 'Sam Patel', vehicleMake: 'Mazda', vehicleModel: 'CX-5', vehicleCondition: 'keys locked in', customerPhone: '+18174098408' };

  it("on the cascade path: 'I don't know' whether it drives, the read-back confirmed, a lead, not a callback", () => {
    const ctx = { ...initialContext(values), cascade: true, callerUnsure: ['vehicleMovable' as const] };
    expect(finish(ctx, { spoken: true }).effects.map((one) => one.type)).toContain('CREATE_LEAD');
    // Not known where the vehicle is: still a callback.
    const noPlace = { ...initialContext({ ...values, location: undefined }), cascade: true, callerUnsure: ['vehicleMovable' as const, 'location' as const] };
    expect(finish(noPlace, { spoken: true }).effects.map((one) => one.type)).not.toContain('CREATE_LEAD');
    // The older pipelines as they were.
    expect(finish({ ...ctx, cascade: false }, { spoken: true }).effects.map((one) => one.type)).not.toContain('CREATE_LEAD');
  });

  it("persona k end to end: a lockout, name and address at once, 'I don't know' to whether it drives", async () => {
    const call = await run({
      name: 'k-lockout',
      steps: [
        say("Hi, I locked my keys in my car, my name is Sam Patel and I'm at 9 Pine Court in Irving.", { calls: save({ serviceType: 'lockout', location: '9 Pine Court in Irving', customerName: 'Sam Patel', vehicleCondition: 'keys locked in' }) }),
        say("It's a 2021 Mazda CX-5.", { calls: save({ vehicleMake: 'Mazda', vehicleModel: 'CX-5' }) }),
        say("I don't know.", { calls: [] }),
        say('Yes.', { calls: save({ callerIdConfirmed: true }) }),
        say('Yes.', { calls: confirm }),
      ],
    });
    expect(call.lead).not.toBeNull();
    expect(call.finalContext.values.vehicleMovable).toBeUndefined();
  });
});

describe('the rehearsal judges the read-back, not a question asked again after it (rehearsal o, 5 December)', () => {
  it('takes a line as a read-back only when it says something besides the question', () => {
    expect(readsDetailsBack('A tow for the Honda Civic at 5532 Big River Drive. Did I get all that right?')).toBe(true);
    expect(readsDetailsBack('Is all that right?')).toBe(false);
    expect(readsDetailsBack("So that's a tow for the Honda Civic at 5532 Big River Drive, right?")).toBe(true);
  });
});

describe('Jev reads each caller line once (real call f26a19dd, 8 December)', () => {
  it('judges a line beside the call only, not again inside the save of the line', async () => {
    const judged = vi.spyOn(RulesJudge.prototype, 'judgeSpeech');
    try {
      await run({
        name: 'judged-once',
        steps: [
          say('My Toyota Corolla broke down and I need a tow.', { calls: save({ serviceType: 'tow', vehicleMake: 'Toyota', vehicleModel: 'Corolla' }) }),
          say('I am at 173rd Street and Michael Avenue.', { calls: save({ location: '173rd Street and Michael Avenue' }) }),
          say('It is not moving.', { calls: save({ vehicleMovable: false, vehicleCondition: 'not moving' }) }),
          { kind: 'hangup' },
        ],
      });
      const times = new Map<string, number>();
      for (const [text] of judged.mock.calls) times.set(text, (times.get(text) ?? 0) + 1);
      expect(times.size).toBeGreaterThan(0);
      // Before: every line twice, once beside the call and once inside its caller_speech save.
      expect([...times].filter(([, count]) => count > 1)).toEqual([]);
    } finally {
      judged.mockRestore();
    }
  });
});
