import { describe, expect, it } from 'vitest';

import type { CallJudgments } from '../integrations/judgment/judgment.interface';
import { assessLocation, classifyLocation, placeOnly, refineLocation, samePlace } from './location';
import { initialContext } from './types';

const AREAS = ['Dallas', 'Fort Worth', 'Lahore'];

describe('classifyLocation', () => {
  it.each([[''], ['   '], [null], [undefined]])('treats %j as missing', (text) => {
    expect(classifyLocation(text).status).toBe('missing');
  });

  it.each([
    ['I-95'],
    ['on I-95'],
    ['Interstate 85'],
    ['I 85 northbound'],
    ['Highway 10'],
    ['US-75'],
    ['Route 66'],
    ['on the highway'],
    ['the interstate'],
    ['I-85 near the exit'],
    ['Main Street'],
    ['around 5th Avenue in'],
    ['downtown'],
    ['somewhere near Dallas'],
    ['Dallas'],
    ['in Fort Worth'],
    ['side of the road'],
    ['on the shoulder'],
    ['Dakolani'],
    // A town, on a real call (b870cc31), sent to the towing team as the location.
    ["Saint John's"],
    ["in St. John's"],
    ['Springfield'],
    ['at Oak Hill'],
    ['Piney Woods'],
    // A real caller's whole answer (be577e89), the street cut off.
    ['I am in the ninety first'],
    ["I'm on the Riverside"],
    ["it's at Oak Hill"],
  ])('asks for more detail on %j', (text) => {
    expect(classifyLocation(text, { knownAreas: AREAS }).status).toBe('partial');
  });

  it.each([
    ['I-95 near exit 42'],
    ['exit 42 on I-95'],
    ['mile marker 118'],
    ['I-95 at mile marker 118 northbound'],
    ['just past exit 12'],
    ['123 Main Street'],
    ['4500 N Central Expressway'],
    ['Main Street and Elm'],
    ['corner of Main and 5th'],
    ['near Liberty Market'],
    ['Liberty Market'],
    ['the Shell station on Highway 10'],
    ["Love's truck stop off I-40"],
    ['in the Walmart parking lot on Preston Road'],
    ['near the Hilton downtown'],
    ['32.7767, -96.7970'],
    ['outside the airport'],
    ['rest area on I-35'],
  ])('accepts %j as precise enough', (text) => {
    expect(classifyLocation(text, { knownAreas: AREAS }).status).toBe('complete');
  });

  it('names the road so the question can be "where on I-95?"', () => {
    expect(classifyLocation('on I-95 heading north').road).toBe('I-95');
    expect(classifyLocation('on the highway').road).toBe('the highway');
  });
});

describe('assessLocation', () => {
  const judged = (text: string, status: 'partial' | 'complete', confidence: number): CallJudgments => ({
    location: { text, status, confidence, probabilities: {} },
  });
  const ctx = (location: string, judgments?: CallJudgments) => ({ ...initialContext({ location }), judgments });

  it('lets a confident judgment overrule the rules in both directions', () => {
    // A place the rules take as specific; Jev knows it is not one a driver can find.
    expect(classifyLocation('behind the old mill').status).toBe('complete');
    expect(assessLocation(ctx('behind the old mill', judged('behind the old mill', 'partial', 0.9))).status).toBe('partial');
    // A business the rules do not know: they ask for more; Jev knows the place.
    expect(classifyLocation("Bob's Auto Body").status).toBe('partial');
    expect(assessLocation(ctx("Bob's Auto Body", judged("Bob's Auto Body", 'complete', 0.85))).status).toBe('complete');
    // A road: the rules ask for a point on it; Jev may know better.
    expect(classifyLocation('I-95').status).toBe('partial');
    expect(assessLocation(ctx('I-95', judged('I-95', 'complete', 0.8))).status).toBe('complete');
  });

  it('ignores a judgment made about other text', () => {
    expect(assessLocation(ctx('I-95', judged('I-95, exit 42', 'complete', 0.95))).status).toBe('partial');
  });

  it('ignores a judgment below the confidence floor', () => {
    expect(assessLocation(ctx('I-95', judged('I-95', 'complete', 0.4))).status).toBe('partial');
    expect(assessLocation(ctx('123 Main Street', judged('123 Main Street', 'partial', 0.4))).status).toBe('complete');
  });

  it('takes a judgment of any confidence where no rule knows the text', () => {
    // No rule knows it: the rules' "complete" is only their default.
    const unknown = 'I am in the ninety first heading north to the lake';
    expect(classifyLocation(unknown).reason).toBe('treated as a specific place');
    expect(assessLocation(ctx(unknown, judged(unknown, 'partial', 0.31))).status).toBe('partial');
    expect(assessLocation(ctx(unknown, judged(unknown, 'complete', 0.31))).status).toBe('complete');
    expect(assessLocation(ctx(unknown)).status).toBe('complete');
  });

  it('takes "the highway" alone for vague, whatever the judge says (real call 151e1a32)', () => {
    expect(assessLocation(ctx('the highway', judged('the highway', 'complete', 0.95))).status).toBe('partial');
    expect(assessLocation(ctx('Highway', judged('Highway', 'complete', 0.95))).status).toBe('partial');
    expect(assessLocation(ctx('the highway', judged('the highway', 'complete', 0.95))).road).toBe('the highway');
  });

  it('falls back to the rules with no judgment, and still names the road', () => {
    const assessment = assessLocation(ctx('on I-95 heading north'));
    expect(assessment).toEqual(classifyLocation('on I-95 heading north'));
    expect(assessLocation(ctx('I-95', judged('I-95', 'partial', 0.9))).road).toBe('I-95');
  });
});

describe('placeOnly: the place, without the words around it', () => {
  it.each([
    // The real call 151e1a32, turn 9.
    ["I'm in the highway", 'the highway'],
    ["I'm on I-95 near exit 42.", 'I-95 near exit 42'],
    ["we're at the Shell on Main Street", 'the Shell on Main Street'],
    ['My car is stuck on Route 9', 'Route 9'],
    ['The car is parked at 3114 Holloway Street', '3114 Holloway Street'],
    ["I'm near the Walmart", 'near the Walmart'],
    ['in front of the Walmart', 'in front of the Walmart'],
    ['on I-95 near exit 42', 'on I-95 near exit 42'],
    ['3114 Holloway Street', '3114 Holloway Street'],
    ['The truck stop on I-20', 'The truck stop on I-20'],
  ])('"%s" is "%s"', (said, place) => expect(placeOnly(said)).toBe(place));

  it.each([
    // The real call 151e1a32, turn 7: saved as the location, and the two tries at a better one spent on it.
    'my car is stuck',
    'My car is stuck.',
    'the car broke down',
    "my car won't start",
    "I'm stuck",
  ])('"%s" is no place', (said) => expect(placeOnly(said)).toBeNull());
});

describe('refineLocation', () => {
  it('combines a detail with the road it belongs to', () => {
    expect(refineLocation('I-95', 'exit 42')).toBe('I-95, exit 42');
    expect(refineLocation('I-95', 'near the Shell station')).toBe('I-95, near the Shell station');
  });

  it('takes a full new location as it is', () => {
    expect(refineLocation('I-95', 'I-95 near exit 42')).toBe('I-95 near exit 42');
    expect(refineLocation('I-95', 'actually on I-40 at mile marker 3')).toBe('actually on I-40 at mile marker 3');
    expect(refineLocation('123 Main Street', 'Liberty Market')).toBe('Liberty Market');
    expect(refineLocation(undefined, 'exit 42')).toBe('exit 42');
  });

  it('on the cascade path, keeps what a correction puts right, not what it takes back (rehearsal e1)', () => {
    expect(refineLocation('1450 Oak Lawn Avenue in Dallas', '1540 Oak Lawn, not 1450.', { noRepeats: true })).toBe('1540 Oak Lawn');
    expect(refineLocation(undefined, '1540 Oak Lawn instead of 1450', { noRepeats: true })).toBe('1540 Oak Lawn');
    // The older pipelines as before.
    expect(refineLocation(undefined, '1540 Oak Lawn, not 1450.')).toBe('1540 Oak Lawn, not 1450.');
  });

  it('on the cascade path, adds a landmark said alone to a place a driver can find (rehearsal c2)', () => {
    expect(refineLocation('2250 Elm Street in Fort Worth', 'Next to the Shell gas station.', { noRepeats: true })).toBe('2250 Elm Street in Fort Worth, next to the Shell gas station');
    // A new address replaces it.
    expect(refineLocation('2250 Elm Street in Fort Worth', '300 Main Street in Dallas', { noRepeats: true })).toBe('300 Main Street in Dallas');
    // A previous place a driver could not find is replaced, as before.
    expect(refineLocation('somewhere downtown', 'Next to the Shell gas station.', { noRepeats: true })).toBe('Next to the Shell gas station.');
  });
});

describe('samePlace', () => {
  it('finds two descriptions of the same spot, and only those (rehearsal f1)', () => {
    expect(samePlace('300 Reunion Boulevard', '300 Reunion Boulevard in Dallas, in the hotel car park')).toBe(true);
    expect(samePlace('300 Reunion Blvd, Dallas', '300 Reunion Boulevard in Dallas')).toBe(true);
    expect(samePlace("Joe's Garage", "joe's garage")).toBe(true);
    expect(samePlace('300 Reunion Boulevard', "Joe's Garage on 12 Main Street")).toBe(false);
    expect(samePlace('300 Reunion Boulevard', '301 Reunion Boulevard')).toBe(false);
    expect(samePlace('', 'Main Street')).toBe(false);
  });
});
