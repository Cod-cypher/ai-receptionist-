/** The general rules (`manners.ts`), held to on whole calls of different kinds, and the light safety question. SIMULATION ONLY. */

import { describe, expect, it } from 'vitest';

import { helpThatFollows } from '../../../cascade/service-words';
import { mannersFaults, natural, type SpokenTurn } from '../../../cascade/manners';
import { sayBack } from '../../../cascade/say-back';
import { placed } from '../../../realtime/spoken-lines';
import { cascadeTranscript } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall } from './cascade-simulated-call';
import { save, say, type CallerStep } from './simulated-call';

async function run(name: string, steps: CallerStep[]): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall({ name, steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1, judge: 'rules' });
  if (process.env.CASCADE_LOGS) console.log(cascadeTranscript(call));
  return call;
}
const tell = (words: string, slots: Record<string, unknown>) => say(words, { calls: [...save(slots), ...understood('detail')] });
const yes = (words = 'Yes.') => say(words, { calls: understood('yes') });
const turnsOf = (call: CascadeSimulatedCall, steps: CallerStep[]): SpokenTurn[] => {
  const callers = steps.flatMap((step) => ('words' in step ? [String((step as { words: string }).words)] : 'text' in step ? [String((step as { text: string }).text)] : []));
  return ['', ...callers].map((caller, i) => ({ caller, said: call.receptionist.filter((line) => line.turn === i).map((line) => line.text).join(' ') }));
};
const said = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text).join('\n');

const CALLS: Record<string, CallerStep[]> = {
  'stuck in the mud': [
    tell("Hi. I'm stuck in the mud with my truck.", { vehicleType: 'truck', vehicleCondition: 'stuck in the mud' }),
    tell("I'm out on Miller Road.", { location: 'Miller Road' }),
    yes("Yeah, I'm fine."),
    tell('The cross street is Oak Avenue.', { location: 'Miller Road and Oak Avenue' }),
    tell("It's a Ford F-150.", { vehicleMake: 'Ford', vehicleModel: 'F-150' }),
    tell("It's Mike.", { customerName: 'Mike' }),
    tell("It's a 2019.", { vehicleYear: '2019' }),
    say('Yes.', { calls: [...save({ callerIdConfirmed: true }), ...understood('yes')] }),
    yes(),
  ],
  'a tow from a highway': [
    tell("My car won't start, I need a tow.", { serviceType: 'tow', vehicleCondition: "won't start", vehicleType: 'car' }),
    tell("I'm on I-95 at exit 42.", { location: 'I-95, exit 42' }),
    yes("Yes, we're off the road."),
    tell("It's a Honda Accord.", { vehicleMake: 'Honda', vehicleModel: 'Accord' }),
    tell('It rolls fine.', { vehicleMovable: true }),
    tell("It's Daniel.", { customerName: 'Daniel' }),
    tell("It's a 2014.", { vehicleYear: '2014' }),
    say('Yes.', { calls: [...save({ callerIdConfirmed: true }), ...understood('yes')] }),
    yes(),
  ],
  'locked out at home': [
    tell("I locked my keys in the van.", { vehicleCondition: 'keys locked in the van', vehicleType: 'van' }),
    tell("I'm at home, 3114 Holloway Street.", { location: '3114 Holloway Street' }),
    tell("It's a Toyota Sienna.", { vehicleMake: 'Toyota', vehicleModel: 'Sienna' }),
    tell("It's Sara.", { customerName: 'Sara' }),
    tell('2020.', { vehicleYear: '2020' }),
    say('Yes.', { calls: [...save({ callerIdConfirmed: true }), ...understood('yes')] }),
    yes(),
  ],
};

describe('whole calls keep the general rules', () => {
  it.each(Object.entries(CALLS))('%s', async (name, steps) => {
    const call = await run(name, steps);
    expect(mannersFaults(turnsOf(call, steps))).toEqual([]);
    expect(said(call)).toMatch(/You're all set/);
    expect(call.lead).not.toBeNull();
  });

  it('the rules see the faults of real call 1cb61224', () => {
    const faults = mannersFaults([
      { caller: "Hi. I'm stuck. I need some help with my truck.", said: 'Okay. Should I put you down for a tow?' },
      { caller: "It's just stuck in the mud.", said: "Okay. What's going on with the car?" },
      { caller: 'The number, it should be 0124.', said: "You're all set, Mike." },
    ]);
    expect(faults).toHaveLength(3);
  });
});

describe('safety', () => {
  const asks = (call: CascadeSimulatedCall) => said(call).match(/somewhere safe|everyone safe|okay and off the road|safely off/gi) ?? [];

  it('a caller by a road is asked once, and the place is said back first', async () => {
    const call = await run('mud', CALLS['stuck in the mud']!);
    expect(asks(call)).toHaveLength(1);
    expect(said(call)).toMatch(/you're on Miller Road\. Are you somewhere safe there, away from traffic\?/);
    expect(said(call)).not.toMatch(/911/);
  });

  it('a caller on a highway is asked once too, and one at home is not', async () => {
    expect(asks(await run('highway', CALLS['a tow from a highway']!))).toHaveLength(1);
    expect(asks(await run('home', CALLS['locked out at home']!))).toHaveLength(0);
  });

  it('"No." is told to get clear first, and the call goes on', async () => {
    const call = await run('not safe', [...CALLS['stuck in the mud']!.slice(0, 2), say('No.', { calls: understood('no') })]);
    expect(said(call)).toMatch(/Get well away from the traffic if you can, and call 911 if you're in danger\..*\?/s);
  });

  it('danger heard after it is asked about again, with the number to ring', async () => {
    const call = await run('crash later', [...CALLS['stuck in the mud']!.slice(0, 2), tell('Yeah, but there was a crash and my friend is hurt.', { vehicleCondition: 'in a crash' })]);
    expect(said(call)).toMatch(/call 911/);
  });
});

describe('said as a person says it', () => {
  it.each([
    [{ vehicle: 'truck', vehicleCondition: 'stuck in the mud', serviceType: 'winch out' }, 'Okay, so your truck is stuck in the mud, and you need a winch-out.'],
    [{ vehicle: 'car', vehicleCondition: "won't start", serviceType: 'tow' }, "Okay, so your car won't start, and you need a tow."],
    [{ serviceType: 'tow', vehicle: 'Ford F-150' }, 'Okay, a tow for the Ford F-150.'],
    [{ vehicleCondition: 'flat tire' }, 'Okay, so it has a flat tire.'],
    [{ vehicle: 'truck', vehicleMovable: 'false' }, 'Okay, a truck.'],
    [{ vehicleMovable: 'false' }, "Okay, so it can't move."],
    [{ vehicle: 'Honda Accord' }, 'Okay, a Honda Accord.'],
  ])('%o', (now, line) => expect(sayBack(now, Object.keys(now) as never)).toBe(line));

  it('a corrected place, and "on" a road', () => {
    expect(sayBack({ location: 'Mill Creek Road' }, ['location'], true)).toBe('Got it, Mill Creek Road.');
    expect(placed('Miller Road')).toBe('on Miller Road');
    expect(placed('3114 Holloway Street')).toBe('at 3114 Holloway Street');
    expect(placed('Ontario Street and 5th Street')).toBe('at Ontario Street and 5th Street');
  });

  it('help that can only follow is not asked for; a choice still is', () => {
    expect(helpThatFollows('back wheels are just sunk in the mud and spinning')).toBe('winch out');
    expect(helpThatFollows('keys locked in the van')).toBe('lockout');
    for (const open of ['flat tire', "won't start", 'stuck', 'dead battery']) expect(helpThatFollows(open), open).toBeNull();
  });

  it('written English is said short', () => {
    expect(natural('I am not sure, but they will tell you. We do not do that.')).toBe("I'm not sure, but they'll tell you. We don't do that.");
    expect(natural('That is who I am.')).toBe('That is who I am.');
  });
});
