import { describe, expect, it } from 'vitest';

import { CEILING_MS, ceilingFor, initialOwnTurns, isStrongVoice, stepOwnTurns, type OwnTurnsEffect, type OwnTurnsEvent, type OwnTurnsState } from './own-turns';

/** Feeds events in order and gathers every effect. */
function run(events: OwnTurnsEvent[], start: OwnTurnsState = initialOwnTurns()): { state: OwnTurnsState; effects: OwnTurnsEffect[] } {
  let state = start;
  const effects: OwnTurnsEffect[] = [];
  for (const event of events) {
    const next = stepOwnTurns(state, event);
    state = next.state;
    effects.push(...next.effects);
  }
  return { state, effects };
}

/** Windows from `fromMs` for `ms`, each with probability `p` and peak `db`. */
function windows(fromMs: number, ms: number, p: number, db = -20, extra: Partial<Extract<OwnTurnsEvent, { type: 'window' }>> = {}): OwnTurnsEvent[] {
  const out: OwnTurnsEvent[] = [];
  for (let end = fromMs + 32; end <= fromMs + ms; end += 32) out.push({ type: 'window', endMs: end, probability: p, playing: false, gaugeVoiced: true, peakDb: db, action: 'ASK_VEHICLE', ...extra });
  return out;
}
const of = <T extends OwnTurnsEffect['type']>(effects: OwnTurnsEffect[], type: T) => effects.filter((effect): effect is Extract<OwnTurnsEffect, { type: T }> => effect.type === type);

describe('our own turns', () => {
  it('opens a turn on strong voice, asks Smart Turn at 128 ms of quiet, and ends it at 250 ms when it says complete', () => {
    const { effects, state } = run([...windows(0, 320, 0.95), ...windows(320, 128, 0.02)]);
    expect(of(effects, 'open')).toEqual([{ type: 'open', atMs: 448, fromMs: 0, by: 'strong voice' }]);
    expect(of(effects, 'ask')).toEqual([{ type: 'ask', id: 1, fromMs: 0, atMs: 448 }]);
    const after = run([{ type: 'answer', id: 1, probability: 0.9, complete: true, atMs: 560 }, ...windows(448, 160, 0.02)], state);
    // At 560 the caller has been quiet 240 ms: the end comes with the next window past 570.
    expect(of(after.effects, 'end')).toEqual([{ type: 'end', atMs: 576, fromMs: 0, lastSpeechMs: 320, openedBy: 'strong voice', endedBy: 'smart turn', probability: 0.9, ceilingMs: CEILING_MS.default }]);
  });

  it('ends at the ceiling when Smart Turn says not yet, or answers after 400 ms', () => {
    const asked = run([...windows(0, 320, 0.95), ...windows(320, 128, 0.02)]);
    const no = run([{ type: 'answer', id: 1, probability: 0.1, complete: false, atMs: 560 }, ...windows(448, 1_000, 0.02)], asked.state);
    expect(of(no.effects, 'end')[0]).toMatchObject({ atMs: 1_344, endedBy: 'ceiling', probability: 0.1 });
    const late = run([{ type: 'answer', id: 1, probability: 0.95, complete: true, atMs: 900 }, ...windows(448, 1_000, 0.02)], asked.state);
    expect(of(late.effects, 'end')[0]).toMatchObject({ endedBy: 'ceiling' });
  });

  it('gives location and number answers 1.5 s, and a yes or no 800 ms', () => {
    expect(ceilingFor('ASK_LOCATION')).toBe(1_500);
    expect(ceilingFor('ASK_CALLBACK_NUMBER')).toBe(1_500);
    expect(ceilingFor('AWAIT_CONFIRMATION')).toBe(800);
    expect(ceilingFor('ASK_VEHICLE_YEAR')).toBe(1_000);
  });

  it('takes 150 ms for strong voice only when Silero is sure of it, and needs the level near the caller’s', () => {
    expect(isStrongVoice([0.95, 0.95, 0.95, 0.95, 0.95], [-20, -20, -20, -20, -20], null)).toBe(true);
    expect(isStrongVoice([0.8, 0.8, 0.8, 0.8, 0.8], [-20, -20, -20, -20, -20], null)).toBe(false);
    expect(isStrongVoice(Array(8).fill(0.8), Array(8).fill(-20), null)).toBe(true);
    expect(isStrongVoice(Array(8).fill(0.8), Array(8).fill(-38), null)).toBe(false);
    expect(isStrongVoice(Array(8).fill(0.8), Array(8).fill(-30), -20)).toBe(false);
  });

  it('never opens a faint sound with no words, and so never ends it', () => {
    const { effects } = run([...windows(0, 320, 0.9, -45), ...windows(320, 2_000, 0.02)]);
    expect(of(effects, 'open')).toEqual([]);
    expect(of(effects, 'end')).toEqual([]);
  });

  it('opens on a word placed in the sound, even when it comes after the ask, and ends then if the ceiling has passed', () => {
    const faint = run([...windows(0, 320, 0.9, -45), ...windows(320, 1_200, 0.02)]);
    expect(of(faint.effects, 'open')).toEqual([]);
    const opened = run([{ type: 'words', fromMs: 40, toMs: 300, atMs: 1_520 }], faint.state);
    expect(of(opened.effects, 'open')).toEqual([{ type: 'open', atMs: 1_520, fromMs: 0, by: 'words' }]);
    expect(of(opened.effects, 'end')[0]).toMatchObject({ atMs: 1_520, endedBy: 'ceiling', openedBy: 'words' });
  });

  it('opens on words where Silero heard nothing, and ends at the ceiling from the last word', () => {
    const { effects } = run([...windows(0, 200, 0.02), { type: 'words', fromMs: 220, toMs: 500, atMs: 900 }, ...windows(200, 1_400, 0.02)]);
    expect(of(effects, 'open')).toEqual([{ type: 'open', atMs: 900, fromMs: 220, by: 'words' }]);
    expect(of(effects, 'end')[0]).toMatchObject({ atMs: 1_512, lastSpeechMs: 500, endedBy: 'ceiling' });
  });

  it('hears speech over the receptionist only where the gauge hears it too', () => {
    const echo = run(windows(0, 400, 0.95, -20, { playing: true, gaugeVoiced: false }));
    expect(of(echo.effects, 'speech.started')).toEqual([]);
    const caller = run(windows(0, 400, 0.95, -20, { playing: true, gaugeVoiced: true }));
    expect(of(caller.effects, 'speech.started')).toEqual([{ type: 'speech.started', atMs: 0 }]);
  });

  it('tells the floor speech stopped after 300 ms of quiet, with how long it lasted', () => {
    const { effects } = run([...windows(0, 640, 0.95), ...windows(640, 320, 0.02)]);
    expect(of(effects, 'speech.stopped')[0]).toMatchObject({ durationMs: 640 });
  });

  it('cancels the end when they speak again, and asks again after the next quiet', () => {
    const { effects } = run([...windows(0, 320, 0.95), ...windows(320, 200, 0.02), ...windows(520, 320, 0.95), ...windows(840, 160, 0.02)]);
    expect(of(effects, 'ask').map((ask) => ask.id)).toEqual([1, 2]);
    expect(of(effects, 'end')).toEqual([]);
  });

  it('says the live transcriber has stalled after a second of strong voice with no word, once', () => {
    const { effects } = run([...windows(0, 1_100, 0.95), ...windows(1_100, 500, 0.95)]);
    expect(of(effects, 'stalled')).toHaveLength(1);
    const heard = run([...windows(0, 600, 0.95), { type: 'words', fromMs: 0, toMs: 500, atMs: 600 }, ...windows(600, 800, 0.95)]);
    expect(of(heard.effects, 'stalled')).toEqual([]);
  });
});
