/**
 * How long a caller waits, our own turn ends against OpenAI's detector, on
 * the eight whole towing calls with the delays real calls measured. Not part
 * of `npm test`: run it when the figures are wanted.
 *
 *   CALL_MEASURE=1 npx vitest run src/integrations/telephony/twilio/testing/own-timing.measure.test.ts
 *
 * What the two stand-ins are. OpenAI's detector is the simulator's fit to
 * seven real journals (MEASURED_TIMINGS: the end of a turn reaches the
 * gateway 750 to 1,070 ms after the last sound). Ours runs on Silero and Smart
 * Turn stood in for: Silero hears the script's sound exactly, and Smart Turn
 * takes a line ending as a sentence does for finished, answering in 120 ms.
 * The real Smart Turn is wrong some of the time (call:gate: four false ends
 * with words in 131 real turns), which this does not show.
 */

import { describe, expect, it } from 'vitest';

import { REALISTIC_SCENARIOS } from './realistic-scenarios';
import { MEASURED_TIMINGS, MEASURED_TRANSCRIBER, runSimulatedCall, type SimulationOptions } from './simulated-call';

const SEEDS = Number(process.env.CALL_MEASURE_SEEDS ?? 20);

interface Timing {
  endedMs?: number;
  replies?: Array<{ askedMs: number; audioMs?: number }>;
  voiceMs?: number;
  own?: { endedBy: string };
}

const pct = (values: number[], p: number) => {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p + 0.5))]!);
};

describe.skipIf(!process.env.CALL_MEASURE)('the caller’s wait, own turn ends against OpenAI’s', () => {
  it('measures last sound to turn end and to the first reply, on the whole towing calls', async () => {
    const rows: string[] = [];
    for (const mode of ['shadow', 'own'] as const) {
      const ended: number[] = [];
      const voice: number[] = [];
      const reply: number[] = [];
      const by = new Map<string, number>();
      let leads = 0;
      let calls = 0;
      for (const scenario of REALISTIC_SCENARIOS) {
        for (let seed = 1; seed <= SEEDS; seed += 1) {
          const options: SimulationOptions = { seed, timings: MEASURED_TIMINGS, liveWords: MEASURED_TRANSCRIBER, providerMeta: true, speakFirst: true, ...(mode === 'own' ? { endpoint: 'own' as const } : {}) };
          const call = await runSimulatedCall(scenario, options);
          calls += 1;
          if (call.lead) leads += 1;
          for (const event of call.events) {
            if (event.type !== 'TURN_TIMING') continue;
            const timing = event.payload as Timing;
            if (timing.endedMs === undefined) continue;
            ended.push(timing.endedMs);
            if (timing.voiceMs !== undefined) voice.push(timing.voiceMs);
            const first = timing.replies?.find((item) => item.audioMs !== undefined);
            if (first) reply.push(timing.endedMs + first.askedMs + first.audioMs!);
            if (timing.own) by.set(timing.own.endedBy, (by.get(timing.own.endedBy) ?? 0) + 1);
          }
        }
      }
      rows.push(
        `${mode.padEnd(7)} ${calls} calls, ${leads} leads, ${ended.length} turns | last sound to turn end: median ${pct(ended, 0.5)}, p90 ${pct(ended, 0.9)} | ` +
          `to the receptionist's voice: median ${pct(voice, 0.5)}, p90 ${pct(voice, 0.9)} | to the first reply of the model's: median ${pct(reply, 0.5)}, p90 ${pct(reply, 0.9)}` +
          (by.size > 0 ? ` | ended by ${[...by.entries()].map(([what, n]) => `${what} ${n}`).join(', ')}` : ''),
      );
    }
    // eslint-disable-next-line no-console
    console.log(rows.join('\n'));
    expect(rows).toHaveLength(2);
  }, 600_000);
});
