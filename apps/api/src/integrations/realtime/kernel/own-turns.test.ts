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
  // The gauge hears voice where Silero hears speech, unless told otherwise.
  for (let end = fromMs + 32; end <= fromMs + ms; end += 32) out.push({ type: 'window', endMs: end, probability: p, playing: false, gaugeVoiced: p >= 0.5, peakDb: db, action: 'ASK_VEHICLE', ...extra });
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

  it('ends a short complete line at 500 ms though Smart Turn calls it unfinished ("Hello", 151e1a32 turn 1)', () => {
    const asked = run([...windows(0, 320, 0.95), ...windows(320, 128, 0.02)]);
    const said = run([{ type: 'answer', id: 1, probability: 0.21, complete: false, atMs: 570 }, { type: 'words', fromMs: 40, toMs: 300, atMs: 700, short: true }, ...windows(448, 600, 0.02)], asked.state);
    // 500 ms after the last speech (320): the window that ends at 832, not the 1 s ceiling at 1,344.
    expect(of(said.effects, 'end')[0]).toMatchObject({ atMs: 832, endedBy: 'short line' });
    // Words that are no short line leave it to the ceiling.
    const longer = run([{ type: 'answer', id: 1, probability: 0.21, complete: false, atMs: 570 }, { type: 'words', fromMs: 40, toMs: 300, atMs: 700 }, ...windows(448, 1_000, 0.02)], asked.state);
    expect(of(longer.effects, 'end')[0]).toMatchObject({ endedBy: 'ceiling' });
  });
});

describe('the extra wait after Smart Turn says complete (CASCADE_TURN_HOLD_MS)', () => {
  /** `run`, with the wait set. */
  function held(holdMs: number, events: OwnTurnsEvent[], start: OwnTurnsState = initialOwnTurns()): { state: OwnTurnsState; effects: OwnTurnsEffect[] } {
    let state = start;
    const effects: OwnTurnsEffect[] = [];
    for (const event of events) {
      const next = stepOwnTurns(state, event, { holdMs });
      state = next.state;
      effects.push(...next.effects);
    }
    return { state, effects };
  }
  // Speech to 320, Smart Turn asked at 448, and its "complete" at 560.
  const spoken = [...windows(0, 320, 0.95), ...windows(320, 128, 0.02)];
  const complete: OwnTurnsEvent = { type: 'answer', id: 1, probability: 0.9, complete: true, atMs: 560 };

  it('is no wait at 0: every step gives what it gives with no setting', () => {
    const events = [...spoken, complete, ...windows(448, 320, 0.02), ...windows(768, 320, 0.95), ...windows(1_088, 1_400, 0.02)];
    const none = held(0, events);
    expect(none.effects).toEqual(run(events).effects);
    expect(none.state).toEqual(run(events).state);
    expect(of(none.effects, 'end')[0]).toMatchObject({ atMs: 576, endedBy: 'smart turn' });
  });

  it('ends the turn once the caller has been quiet that long since their last speech', () => {
    const { effects } = held(650, [...spoken, complete, ...windows(448, 700, 0.02)]);
    // 320 + 650 = 970: the window that ends at 992, not the one at 576.
    expect(of(effects, 'end')).toEqual([{ type: 'end', atMs: 992, fromMs: 0, lastSpeechMs: 320, openedBy: 'strong voice', endedBy: 'smart turn', probability: 0.9, ceilingMs: CEILING_MS.default }]);
  });

  it('ends nothing when they speak again inside the wait, and a later answer ends the longer turn', () => {
    // Quiet to 640, then they go on to 960; asked again at 1,088.
    const went = held(650, [...spoken, complete, ...windows(448, 192, 0.02), ...windows(640, 320, 0.95), ...windows(960, 128, 0.02)]);
    expect(of(went.effects, 'end')).toEqual([]);
    expect(of(went.effects, 'ask').map((ask) => ask.id)).toEqual([1, 2]);
    expect(of(went.effects, 'ask')[1]).toMatchObject({ fromMs: 0, atMs: 1_088 });
    const after = held(650, [{ type: 'answer', id: 2, probability: 0.8, complete: true, atMs: 1_150 }, ...windows(1_088, 700, 0.02)], went.state);
    // 960 + 650 = 1,610: the window that ends at 1,632. One turn, from the start.
    expect(of(after.effects, 'end')).toEqual([expect.objectContaining({ atMs: 1_632, fromMs: 0, lastSpeechMs: 960, endedBy: 'smart turn', probability: 0.8 })]);
  });

  it('leaves the turn to the ceiling when the ceiling comes first', () => {
    const yesNo = { action: 'AWAIT_CONFIRMATION' };
    const { effects } = held(1_000, [...windows(0, 320, 0.95, -20, yesNo), ...windows(320, 128, 0.02, -20, yesNo), complete, ...windows(448, 1_000, 0.02, -20, yesNo)]);
    // 320 + 800, not 320 + 1,000.
    expect(of(effects, 'end')).toEqual([expect.objectContaining({ atMs: 1_120, endedBy: 'ceiling', probability: 0.9, ceilingMs: CEILING_MS.yesNo })]);
  });

  it('ends at once on an answer that comes when the quiet is already longer than the wait', () => {
    const { effects } = held(300, [...spoken, ...windows(448, 224, 0.02), { ...complete, atMs: 700 }]);
    expect(of(effects, 'end')).toEqual([expect.objectContaining({ atMs: 700, endedBy: 'smart turn' })]);
  });

  it('still ends a short complete line at 500 ms', () => {
    const { effects } = held(650, [...spoken, complete, { type: 'words', fromMs: 40, toMs: 300, atMs: 600, short: true }, ...windows(448, 700, 0.02)]);
    expect(of(effects, 'end')[0]).toMatchObject({ atMs: 832, endedBy: 'short line' });
  });
});

/**
 * Turns 18 and 20 of a real call (151e1a32), as Silero and the gauge heard
 * them up to the moment the turn was ended: each window's probability, and
 * the gauge's frames, X for voice. Both were quiet for some 300 ms when the
 * turn ended, and the caller went on 100 to 160 ms after: Smart Turn ended
 * them in a pause, and the line was not loud. The loudness rule keeps those
 * ends where they were; it moves only an end over a line still loud.
 */
const TURN_18 = {
  firstWindowEnd: -868,
  probabilities: [1, 0.99, 0.99, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0.98, 0.86, 0.35, 0.06, 0.02, 0.04, 0.05, 0.02, 0.07, 0.1],
  gauge: '....XXXXX.XXXXXXXXXXXXXXXX....................',
  answer: { atMs: 0, probability: 0.95 },
};
const TURN_20 = {
  firstWindowEnd: -892,
  probabilities: [1, 0.99, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0.94, 0.33, 0.05, 0.05, 0.03, 0.05, 0.02, 0.0, 0.0],
  gauge: 'XXXXXXXXXXXXXXXXXXXXXXXXXXXX.................',
  answer: { atMs: 0, probability: 0.86 },
};

/** A real turn's windows, placed at `base`, with each one's gauge voice from the frames under it (frame k begins at -900 + 20k). */
function realTurn(turn: typeof TURN_18, base: number, gauge = turn.gauge): OwnTurnsEvent[] {
  return turn.probabilities.map((probability, i) => {
    const end = turn.firstWindowEnd + i * 32;
    const gaugeVoiced = [...gauge].some((mark, k) => mark === 'X' && -900 + 20 * k < end && -900 + 20 * k + 20 > end - 32);
    return { type: 'window', endMs: base + end, probability, playing: false, gaugeVoiced, peakDb: -20, action: 'AWAIT_CONFIRMATION' };
  });
}

describe('never ending a turn while the line is loud', () => {
  for (const [name, turn] of [['18', TURN_18], ['20', TURN_20]] as const) {
    it(`ends turn ${name} of 151e1a32 where it ended: Silero and the gauge had both been quiet 250 ms`, () => {
      const base = 10_000;
      const heard = run([...realTurn(turn, base).filter((event) => event.type === 'window' && event.endMs <= base), { type: 'answer', id: 1, probability: turn.answer.probability, complete: true, atMs: base + turn.answer.atMs }]);
      expect(of(heard.effects, 'end')).toEqual([expect.objectContaining({ atMs: base, endedBy: 'smart turn' })]);
    });
  }

  it('waits for the gauge to be quiet 250 ms before Smart Turn ends a turn (turn 18, the line still loud)', () => {
    const base = 10_000;
    // The same windows, with the gauge hearing voice until 100 ms before the answer.
    const loud = realTurn(TURN_18, base, `${'X'.repeat(40)}${'.'.repeat(5)}`).filter((event) => event.type === 'window' && event.endMs <= base);
    const heard = run([...loud, { type: 'answer', id: 1, probability: 0.95, complete: true, atMs: base }, ...windows(base + 4, 400, 0.02, -20, { gaugeVoiced: false, action: 'AWAIT_CONFIRMATION' })]);
    const end = of(heard.effects, 'end')[0]!;
    expect(end.atMs).toBeGreaterThanOrEqual(base - 100 + 250);
    expect(end.endedBy).toBe('smart turn');
  });

  it('holds a ceiling while the line is loud, and no more than 2 s past it', () => {
    const steady = run([...windows(0, 320, 0.95), ...windows(320, 4_000, 0.02, -20, { gaugeVoiced: true })]);
    const end = of(steady.effects, 'end')[0]!;
    expect(end.atMs).toBeGreaterThanOrEqual(320 + CEILING_MS.default + 2_000);
  });
});
