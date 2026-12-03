/**
 * Calls whose turns the gateway ends itself (AI_REALTIME_ENDPOINT=own):
 * Silero and Smart Turn stood in for, and the scripted session detecting
 * nothing. Each scenario is a moment a turn detector gets wrong on real
 * calls, and every call is held to every rule.
 */

import { describe, expect, it } from 'vitest';

import type { JournalEntry } from '../../../realtime/journal/call-journal';
import { checkCall, describeCallViolation } from './call-invariants';
import { checkInvariants, describeViolation } from './invariants';
import { A_2016, MEASURED_TIMINGS, PLAIN_TOW, confirm, runSimulatedCall, save, say, sayInParts, type CallerStep, type Scenario, type SimulatedCall, type SimulationOptions } from './simulated-call';

const SERVICE = say("Hi, I need a tow. My car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) });
const PLACE = say("I'm at 3114 Holloway Street.", { calls: save({ location: '3114 Holloway Street' }) });
const CIVIC = say("It's a Honda Civic.", { calls: save({ vehicleMake: 'Honda', vehicleModel: 'Civic' }) });
const ALI = say('My name is Ali.', { calls: save({ customerName: 'Ali' }) });
const THIS_NUMBER = say('Yes, it is.', { calls: save({ callerIdConfirmed: true }) });
const RIGHT = say("Yes, that's right.", { calls: confirm });

const scenario = (name: string, steps: CallerStep[]): Scenario => ({ name, steps });

const OWN: Partial<SimulationOptions> = { endpoint: 'own', liveWords: true, providerMeta: true };

const inputs = (call: SimulatedCall, source: string, name: string): JournalEntry[] =>
  (call.journal?.entries ?? []).filter((entry) => entry.dir === 'in' && entry.source === source && entry.name === name);
const timings = (call: SimulatedCall) => call.events.filter((event) => event.type === 'TURN_TIMING').map((event) => event.payload as { own?: { openedBy: string; endedBy: string } });

/** Every rule of the journal and of the script, on one call: what it broke, in words. */
function broken(call: SimulatedCall, played: Scenario): string {
  return [...checkInvariants(call.journal!.entries).map(describeViolation), ...checkCall(call, played).map(describeCallViolation), ...call.errors].join('\n\n');
}

describe('our own turn ends (AI_REALTIME_ENDPOINT=own)', () => {
  it('has the scripted session detect nothing: no speech events from it, a turn only when the gateway commits one', async () => {
    const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, ...OWN });
    expect(broken(call, PLAIN_TOW)).toBe('');
    expect(inputs(call, 'model', 'onSpeechStarted')).toEqual([]);
    expect(inputs(call, 'model', 'onSpeechStopped')).toEqual([]);
    expect(call.model.filter((entry) => entry.name === 'commit')).toHaveLength(call.turns.length);
    expect(call.journal!.header.settings.endpoint).toBe('own');
    expect(call.lead).not.toBeNull();
    // Every turn says what opened it and what ended it.
    expect(timings(call).every((timing) => timing.own !== undefined)).toBe(true);
  });

  describe('the turn begins at our own commit, not at OpenAI\'s acknowledgement of it', () => {
    const outs = (call: SimulatedCall, source: string, name: string): JournalEntry[] =>
      (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === source && entry.name === name);
    const states = (call: SimulatedCall) =>
      outs(call, 'call', 'callSession.applyIntakeOperation').filter((entry) => ((entry.data as { args?: { op?: { kind?: string } } }).args?.op?.kind ?? '') === 'state');

    it('reads each turn\'s state before the acknowledgement comes (151e1a32: it came a median 311 ms after the commit)', async () => {
      // The acknowledgement as late as it was on that call.
      const call = await runSimulatedCall(PLAIN_TOW, { seed: 1, ...OWN, timings: { ...MEASURED_TIMINGS, commitMs: { min: 250, max: 400 } } });
      expect(broken(call, PLAIN_TOW)).toBe('');
      const commits = outs(call, 'model', 'commit');
      const acks = inputs(call, 'model', 'onCallerTurn');
      expect(acks).toHaveLength(commits.length);
      // Each turn's state is read, and its reply asked for, before its acknowledgement comes.
      const requests = outs(call, 'model', 'requestResponse');
      commits.forEach((commit, i) => {
        const state = states(call).find((entry) => entry.seq > commit.seq);
        const request = requests.find((entry) => entry.seq > commit.seq);
        expect(state!.seq, `turn ${i + 1}`).toBeLessThan(acks[i]!.seq);
        expect(request!.seq, `turn ${i + 1}`).toBeLessThan(acks[i]!.seq);
      });
      expect(call.lead).not.toBeNull();
    });

    it.each([1, 2, 3])('goes on when an acknowledgement never comes: the live words stand in (seed %i)', async (seed) => {
      const call = await runSimulatedCall(PLAIN_TOW, { seed, ...OWN, misbehaviour: { lostAck: 0.5 } });
      expect(broken(call, PLAIN_TOW)).toBe('');
      expect(inputs(call, 'model', 'onCallerTurn').length).toBeLessThan(outs(call, 'model', 'commit').length);
      expect(call.lead).not.toBeNull();
    });

    it.each([1, 2, 3])('goes on when OpenAI refuses a commit: the live words stand in (seed %i)', async (seed) => {
      const call = await runSimulatedCall(PLAIN_TOW, { seed, ...OWN, misbehaviour: { refusedCommit: 0.3 } });
      expect(broken(call, PLAIN_TOW)).toBe('');
      expect(inputs(call, 'model', 'onCommitFailed').length).toBeGreaterThan(0);
      expect(call.tornDown).toBe(true);
    });
  });

  for (const seed of [1, 2, 3]) {
    it(`a) answers a "Yes." of 224 ms, opened on strong voice alone (seed ${seed})`, async () => {
      const played = scenario('short-yes', [SERVICE, PLACE, CIVIC, ALI, A_2016, say('Yes.', { ms: 224, calls: save({ callerIdConfirmed: true }) }), RIGHT]);
      // No live transcriber: nothing but the strong-voice gate can open the turn.
      const call = await runSimulatedCall(played, { seed, endpoint: 'own' });
      expect(broken(call, played)).toBe('');
      // The yes was heard and answered: the caller's own number is kept, and the call went on to the read-back.
      expect(call.finalContext.values).toMatchObject({ customerPhone: '+18174098408' });
      expect(call.lead).not.toBeNull();
      expect(timings(call).filter((timing) => timing.own?.openedBy === 'strong voice').length).toBeGreaterThan(0);
    });

    it(`b) takes a breath during the receptionist's reply for no turn: no reply, no ask (seed ${seed})`, async () => {
      const breath: CallerStep = { kind: 'breath', ms: 300, when: { at: 'over-reply', intoMs: { min: 500, max: 900 } } };
      const played = scenario('breath-over-reply', [SERVICE, PLACE, CIVIC, breath, ALI, A_2016, THIS_NUMBER, RIGHT]);
      const call = await runSimulatedCall(played, { seed, ...OWN });
      expect(broken(call, played)).toBe('');
      // Seven lines said, seven turns: the breath was none.
      expect(call.turns).toHaveLength(7);
      const asked = call.ops.filter((op) => (op as { op?: { kind?: string } }).op?.kind === 'state').length;
      const without = await runSimulatedCall(scenario('no-breath', [SERVICE, PLACE, CIVIC, ALI, A_2016, THIS_NUMBER, RIGHT]), { seed, ...OWN });
      // No state read of its own. Not one more than the call without it: a turn's state is read a second time
      // when its words come after the first read (`readHeldWords`), which depends on the timings of each call.
      expect(asked).toBeLessThanOrEqual(without.ops.filter((op) => (op as { op?: { kind?: string } }).op?.kind === 'state').length);
      expect(call.lead).not.toBeNull();
    });

    it(`c) waits out a 1.5 s pause in the middle of an address (lead 18) (seed ${seed})`, async () => {
      const address = sayInParts(["I'm at 5532", { text: 'Big River Drive.', pause: 1_500, calls: save({ location: '5532 Big River Drive' }) }], {
        calls: save({ location: '5532 Big River Drive' }),
      });
      const played = scenario('address-with-a-pause', [SERVICE, address, CIVIC, ALI, A_2016, THIS_NUMBER, RIGHT]);
      const call = await runSimulatedCall(played, { seed, ...OWN, timings: MEASURED_TIMINGS });
      expect(broken(call, played)).toBe('');
      expect(call.finalContext.values).toMatchObject({ location: '5532 Big River Drive' });
    });

    it(`d) takes a phone number read slowly as one turn (seed ${seed})`, async () => {
      const number = sayInParts(['Five five five,', { text: 'two one two,', pause: 900 }, { text: 'four four seven seven.', pause: 900, calls: save({ customerPhone: '5552124477' }) }]);
      const played = scenario('number-read-slowly', [SERVICE, PLACE, CIVIC, ALI, A_2016, say('No, call me on a different one.', { calls: save({ callerIdConfirmed: false }) }), number, RIGHT]);
      const call = await runSimulatedCall(played, { seed, ...OWN });
      expect(broken(call, played)).toBe('');
      const turn = call.turns.find((made) => made.parts.some((part) => part.text === 'Five five five,'));
      expect(turn?.parts.map((part) => part.text)).toEqual(['Five five five,', 'two one two,', 'four four seven seven.']);
    });

    it(`e) answers "I don't know." then "It's a Honda CR-V." once, for both (seed ${seed})`, async () => {
      const unsure = sayInParts(["I don't know.", { text: "It's a Honda CR-V.", pause: 600, calls: save({ vehicleMake: 'Honda', vehicleModel: 'CR-V' }) }]);
      const played = scenario('dont-know-then-answer', [SERVICE, PLACE, unsure, ALI, A_2016, THIS_NUMBER, RIGHT]);
      const call = await runSimulatedCall(played, { seed, ...OWN });
      expect(broken(call, played)).toBe('');
      expect(call.finalContext.values).toMatchObject({ vehicleMake: 'Honda', vehicleModel: 'CR-V' });
      // On the turns the two parts were in, the caller heard one reply of the model's, not two.
      const turns = call.turns.flatMap((made, i) => (made.parts.some((part) => part.text === "I don't know." || part.text === "It's a Honda CR-V.") ? [i + 1] : []));
      const heard = call.receptionist.filter((line) => turns.includes(line.turn) && !line.filler && !line.greeting && line.heard.trim() !== '');
      expect(heard.map((line) => line.text)).toHaveLength(1);
    });

    it(`g) answers "No, no, no." to the read-back with what came after it, when its own reply was dropped (151e1a32 turns 20-21) (seed ${seed})`, async () => {
      // The turn ends in the pause after "No, no, no." (Smart Turn takes it for whole), its reply is dropped as the caller
      // goes on, and the turn after it must be answered with both: never the call closed as unconfirmed.
      const no = sayInParts(['No, no, no.', { text: 'My name is Mike, not Ali.', pause: 450, calls: save({ customerName: 'Mike' }) }]);
      const played = scenario('no-to-the-read-back', [SERVICE, PLACE, CIVIC, ALI, A_2016, THIS_NUMBER, no, RIGHT]);
      const call = await runSimulatedCall(played, { seed, ...OWN });
      expect(broken(call, played)).toBe('');
      expect(call.finalContext.values).toMatchObject({ customerName: 'Mike' });
      expect(call.model.filter((entry) => entry.name === 'requestResponse' && (entry.data as { reason?: string }).reason === 'unconfirmed-goodbye')).toEqual([]);
      // Where the two parts were two turns, the note for the second quotes the first with it.
      const parts = call.turns.filter((made) => made.parts.some((part) => part.text === 'No, no, no.' || part.text === 'My name is Mike, not Ali.'));
      if (parts.length === 2) {
        const notes = call.model.filter((entry) => entry.name === 'addNote').map((entry) => (entry.data as { text: string }).text);
        expect(notes.some((text) => text.includes('No, no, no.') && text.includes('Mike'))).toBe(true);
      }
    });

    it(`f) goes on when the live transcriber stalls mid-call: connects again, and the call still completes (seed ${seed})`, async () => {
      const call = await runSimulatedCall(PLAIN_TOW, { seed, endpoint: 'own', providerMeta: true, liveWords: { stallAtMs: 12_000 } });
      expect(broken(call, PLAIN_TOW)).toBe('');
      expect(inputs(call, 'stt', 'opened').length).toBeGreaterThanOrEqual(2);
      expect(call.lead).not.toBeNull();
      expect(call.finalContext.values).toMatchObject({ customerName: 'Ali', customerPhone: '+18174098408' });
    });
  }
});
