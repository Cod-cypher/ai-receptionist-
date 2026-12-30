/**
 * Real call 326e39ac (17 December 2026), Claude as the caller, its own lines: safety asked twice, "where exactly?" after
 * a landmark and an exit, "heading north" lost, the caller's sentences read back. SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { pointOnRoad, placeTogether } from '../../../../conversation/location';
import { sayBack, shortTrouble, spokenPlace } from '../../../cascade/say-back';
import { cascadeTranscript } from './cascade-invariants';
import { runCascadeCall, understood, type CascadeSimulatedCall } from './cascade-simulated-call';
import { save, say, type CallerStep, type ScriptedToolCall } from './simulated-call';

const PLACE = 'the shoulder of Route 9 heading north, just past the Shell station, last exit seen was Maple Avenue';
const danger = (hazard: string) => [{ tool: 'note_danger', args: { hazard } }] as unknown as ScriptedToolCall[];

async function run(steps: CallerStep[]): Promise<CascadeSimulatedCall> {
  const call = await runCascadeCall({ name: '326e39ac', steps: [...steps, { kind: 'silent', ms: 1_500 }, { kind: 'hangup' }] }, { seed: 1, judge: 'rules' });
  if (process.env.CASCADE_LOGS) console.log(cascadeTranscript(call));
  return call;
}
const lines = (call: CascadeSimulatedCall) => call.receptionist.filter((line) => line.kind !== 'filler').map((line) => line.text);
const safetyAsks = (call: CascadeSimulatedCall) => lines(call).filter((line) => /okay and off the road|somewhere safe|safely off/i.test(line));

const START: CallerStep[] = [
  say('Oh, hi. Yeah. My car just died on me, and I need a tow.', { calls: [...save({ serviceType: 'tow', vehicleCondition: 'my car just died on me', vehicleType: 'car' }), ...understood('detail')] }),
  say("I'm on the shoulder of Route 9 heading north. Just past the Shell station. I think the last exit I saw was Maple Avenue.", {
    calls: [...danger('live_traffic'), ...save({ location: PLACE, locationPrecise: false }), ...understood('detail')],
  }),
];

describe('the place', () => {
  it('a road with a landmark or an exit on it stands, whatever the model makes of it', () => {
    expect(pointOnRoad(PLACE)).toBe(true);
    expect(pointOnRoad('I-95, exit 42')).toBe(true);
    for (const vague of ['the shoulder of Route 9', 'Route 9 near Dallas', 'Iqbal Town', 'the highway']) expect(pointOnRoad(vague), vague).toBe(false);
  });

  it('described again, it is added to', () => {
    expect(placeTogether(PLACE, 'Route 9, a quarter mile past a Shell station, last exit was Maple Avenue')).toBe(
      'the shoulder of Route 9 heading north, a quarter mile past a Shell station, last exit seen was Maple Avenue',
    );
    expect(placeTogether('Route 9 heading north', 'a mile past the Chevron', true)).toBe('Route 9 heading north, a mile past the Chevron');
  });

  it('another place, direction or exit stands alone', () => {
    expect(placeTogether(PLACE, 'Route 9 heading south, by the Chevron')).toBeNull();
    expect(placeTogether(PLACE, 'Route 12 by the Shell station')).toBeNull();
    expect(placeTogether('I-95, exit 42', 'I-95, exit 43')).toBeNull();
    expect(placeTogether(PLACE, '500 Main Street', true)).toBeNull();
    expect(placeTogether(PLACE, 'the Walmart')).toBeNull();
  });
});

describe('said back', () => {
  it('in a few words, never the caller’s sentence', () => {
    expect(shortTrouble('my car just died on me')).toBe('it died on you');
    expect(shortTrouble("Engine just cut out. It won't start again.")).toBe("it won't start");
    expect(shortTrouble("won't start")).toBe("it won't start");
    expect(shortTrouble('I was driving along and it made a funny noise')).toBeNull();
    expect(sayBack({ serviceType: 'tow', vehicle: 'car', vehicleCondition: 'my car just died on me' }, ['serviceType', 'vehicle', 'vehicleCondition'])).toBe('Okay, so your car died on you, and you need a tow.');
    expect(spokenPlace(PLACE)).toBe('on the shoulder of Route 9 heading north, just past the Shell station');
  });
});

describe('on the call', () => {
  it('safety once, no "where exactly?", and north is kept', async () => {
    const call = await run([
      ...START,
      say("Yeah. Yeah. No. We're fine. It's just me, and I'm pulled way over on the shoulder.", { calls: understood('yes') }),
      say("There's a Shell station right behind me. Maybe a quarter mile back, and the last exit was Maple Avenue.", {
        calls: [...save({ location: 'Route 9, a quarter mile past a Shell station, last exit was Maple Avenue' }), ...understood('detail')],
      }),
      say("It's a Honda Accord.", { calls: [...save({ vehicleMake: 'Honda', vehicleModel: 'Accord' }), ...understood('detail')] }),
    ]);
    const said = lines(call).join('\n');
    expect(safetyAsks(call)).toHaveLength(1);
    expect(said).not.toMatch(/where exactly|mile marker|where on route/i);
    expect(said).not.toMatch(/died on me|a car,/i);
    expect(said).toMatch(/Route 9 heading north, just past the Shell station/);
    expect(call.finalContext.values.location).toBe('the shoulder of Route 9 heading north, a quarter mile past a Shell station, last exit seen was Maple Avenue');
    expect(call.finalContext.safety?.issuedAtTurn).not.toBeNull();
    // The place in the same line is kept, though the safety question did not wait for it.
    expect(said.indexOf('okay and off the road')).toBeLessThan(said.indexOf('Route 9'));
  });

  it('a caller who is not safe is told to ring, and the call goes on', async () => {
    const call = await run([...START, say("No, my friend is bleeding.", { calls: understood('no') }), say("Okay, I've called them.", { calls: understood('none') })]);
    expect(lines(call).filter((line) => /^Please call 911 right now/.test(line))).toHaveLength(1);
    expect(lines(call).find((line) => /^Please call 911/.test(line))).toMatch(/\?$/);
  });

  it('a correction replaces the place', async () => {
    const call = await run([
      ...START,
      say("We're fine.", { calls: understood('yes') }),
      say("Sorry, it's Route 9 heading south, by the Chevron.", { calls: [...save({ location: 'Route 9 heading south, by the Chevron' }), ...understood('detail')] }),
    ]);
    expect(call.finalContext.values.location).toBe('Route 9 heading south, by the Chevron');
  });
});
