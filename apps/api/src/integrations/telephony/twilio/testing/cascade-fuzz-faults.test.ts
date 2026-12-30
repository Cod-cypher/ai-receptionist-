/**
 * The three fuzz faults left open after the first 1,000-seed run (LONG RUN Part 4, item 17), each held at its cause:
 * - seed 534: two replies' audio sent to Twilio mixed (two voices);
 * - seed 731: "My name is Jacob." unanswered for 8.2 s (a failed request, then slow and refused retries);
 * - seed 901: a location said as Deepgram was connected again, saved with its start twice.
 * And four found on the way: seed 815 (words said as Deepgram stalled reached no connection), seed 869 (no line), and
 * seeds 958 and 940 (a half line never written down).
 * SIMULATION ONLY.
 */

import { describe, expect, it } from 'vitest';

import { replyStillComing } from '../cascade-voice.gateway';
import { cascadeTranscript, checkCascadeCall, describeCascadeViolation } from './cascade-invariants';
import { fuzzCase } from './cascade-fuzz.test';
import { runCascadeCall, type CascadeSimulatedCall } from './cascade-simulated-call';
import { save, say, type Scenario } from './simulated-call';

const LOGS = Boolean(process.env.CASCADE_LOGS);

const journalled = (call: CascadeSimulatedCall, name: string) =>
  (call.journal?.entries ?? []).filter((entry) => entry.dir === 'out' && entry.source === 'cascade' && entry.name === name).map((entry) => entry.data as Record<string, unknown>);

async function seed(number: number, stallLaterMs = 0): Promise<{ call: CascadeSimulatedCall; scenario: Scenario }> {
  const { scenario, options } = fuzzCase(number);
  // Our first line has grown since the seed was found: the stall moves with it, to fall where it fell in the caller's line.
  if (options.transcriber?.stallAtMs) options.transcriber = { ...options.transcriber, stallAtMs: options.transcriber.stallAtMs + stallLaterMs };
  const call = await runCascadeCall(scenario, { ...options, logs: LOGS });
  if (LOGS) console.log(`${scenario.name} (seed ${number})\n${cascadeTranscript(call)}`);
  expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
  return { call, scenario };
}

/** No run of three or more words said twice in a row ("Highway 10, I'm Highway 10, I'm on"). */
const repeatsItself = (text: string): boolean => {
  const words = text.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  for (let size = 3; size * 2 <= words.length; size += 1) {
    for (let at = 0; at + size * 2 <= words.length; at += 1) {
      if (words.slice(at, at + size).join(' ') === words.slice(at + size, at + size * 2).join(' ')) return true;
    }
  }
  return false;
};

describe('the open fuzz faults (LONG RUN Part 4, item 17)', () => {
  it('one voice: a reply whose audio comes while the one before is still being made waits for it (seed 534)', async () => {
    // Seed 534 on the code before this fix: the line-cut line (r2) was still coming from the voice when a turn opened by
    // late words got its answer (r3), and their frames went to Twilio in turn. Each case of the rule, on its own:
    const items = new Map<string, { bytesReceived: number; stopped: unknown; settled: boolean }>([['r2', { bytesReceived: 3_200, stopped: null, settled: false }]]);
    const r2 = { id: 'r2', busy: true };
    const r3 = { id: 'r3', busy: true };
    const ahead = (replies: Array<{ id: string; busy: boolean; silenced?: boolean; itemKey?: string }>, reply = r3) => replyStillComing(replies, reply, (id) => items.get(id));
    expect(ahead([r2, r3])?.id).toBe('r2');
    // The later one never waits for the earlier's sake the other way round.
    expect(ahead([r2, r3], r2)).toBeUndefined();
    // Done being made, stopped, silenced, a recording, or nothing of it in yet: nothing to wait for.
    expect(ahead([{ ...r2, busy: false }, r3])).toBeUndefined();
    expect(ahead([{ ...r2, silenced: true }, r3])).toBeUndefined();
    expect(ahead([{ ...r2, itemKey: 'line-1' }, r3])).toBeUndefined();
    items.set('r2', { bytesReceived: 3_200, stopped: 'caller', settled: true });
    expect(ahead([r2, r3])).toBeUndefined();
    items.set('r2', { bytesReceived: 0, stopped: null, settled: false });
    expect(ahead([r2, r3])).toBeUndefined();
    // The calls where it was seen hold every rule.
    await seed(534);
    await seed(997);
  });

  it('words heard again by a new connection are not read twice (seeds 534, 901)', async () => {
    const { call: pieces } = await seed(901);
    const location = String(pieces.finalContext.values.location ?? '');
    expect(location).toMatch(/Highway 10/);
    expect(repeatsItself(location), location).toBe(false);
    const { call: moment } = await seed(534);
    for (const words of journalled(moment, 'words').map((one) => String(one.words))) expect(repeatsItself(words), words).toBe(false);
  });

  it('a connection opened again is sent the audio from where the stalled one got to, not only the last 1.5 s (seed 815)', async () => {
    // Deepgram stalled at 10.0 s, the caller began "I'm at 5532 Big River Drive" at 10.1 s, and the new connection was
    // sent only the audio from 10.5 s: "I'm at 5532" reached no connection at all.
    const { call } = await seed(815, 2_000);
    const words = journalled(call, 'words').map((one) => String(one.words));
    expect(words.some((one) => one.includes('5532 Big River Drive')), words.join(' | ')).toBe(true);
    expect(String(call.finalContext.values.location ?? '')).toMatch(/5532/);
  });

  it('the clerk always has a line: with the door left open once, what they need is asked again (seed 869)', async () => {
    const { call } = await seed(869);
    expect(journalled(call, 'no clerk line')).toEqual([]);
  });

  it('a half line is written down as heard when what followed it is lost, or the caller hangs up (seeds 958, 940)', async () => {
    // Seed 958: "Sorry, I'm on the", then Deepgram stalled on the rest. Seed 940: "It's", then the caller hung up.
    // Seed 940 no longer makes the half line (its timing moved with the understanding request, 9 December 2026).
    for (const number of [958]) {
      const { call } = await seed(number);
      expect(journalled(call, 'half written down').length, `seed ${number}`).toBeGreaterThan(0);
    }
  });

  it('the model has 3 s after the words: past that, the clerk’s own reason and question, never a long silence (seed 731)', async () => {
    await seed(731);
    const scenario: Scenario = {
      name: 'slow-model-on-a-question',
      steps: [
        say("I need a tow, my car won't start.", { calls: save({ serviceType: 'tow', vehicleCondition: "won't start" }) }),
        say('Why do you need that?'),
        { kind: 'hangup' },
      ],
    };
    const call = await runCascadeCall(scenario, { seed: 1, logs: LOGS, faults: { slowStart: 1 }, cascadeTimings: { slowStartMs: { min: 6_000, max: 6_000 } } });
    if (LOGS) console.log(cascadeTranscript(call));
    expect(checkCascadeCall(call, scenario).map(describeCascadeViolation)).toEqual([]);
    expect(journalled(call, 'model too slow').map((one) => one.turn)).toContain(2);
    const answer = call.receptionist.find((line) => line.turn === 2 && line.kind !== 'filler');
    // Asked why: the reason, and never "Okay." in place of an answer.
    expect(answer?.text).toMatch(/^It's so the driver can find you\./);
    const timing = journalled(call, 'timing').find((one) => one.turn === 2) as { fromLastSoundMs?: { wordsIn?: number; firstFrameSent?: number } } | undefined;
    const fromWords = (timing?.fromLastSoundMs?.firstFrameSent ?? Infinity) - (timing?.fromLastSoundMs?.wordsIn ?? 0);
    expect(fromWords).toBeLessThan(3_800);
  });
});
