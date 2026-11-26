import { describe, expect, it } from 'vitest';

import {
  MAX_DISCARDS,
  MAX_PREDICTIONS,
  initialPrediction,
  maySound,
  mayPredict,
  pending,
  saidEarly,
  step,
  type PredictionBasis,
  type PredictionEffect,
  type PredictionEvent,
  type PredictionState,
} from './prediction';

const BASIS: PredictionBasis = { text: "It's a Honda Civic.", action: 'ASK_VEHICLE', sample: 'Does it roll and steer, or is it stuck where it is?', name: null };

class Call {
  state: PredictionState = initialPrediction();
  log: PredictionEffect[] = [];
  tags = 0;

  send(event: PredictionEvent): PredictionEffect[] {
    const next = step(this.state, event);
    this.state = next.state;
    this.log.push(...next.effects);
    // The conversation names each prediction as it is asked for.
    for (const effect of next.effects) if (effect.type === 'ask') this.send({ type: 'asked', generationId: effect.generationId, tag: `pred-${++this.tags}` });
    return next.effects;
  }

  predict(turn = 1, basis: PredictionBasis = BASIS, epoch = turn, blocked = false) {
    return this.send({ type: 'predict', at: 1_000, epoch, turn, basis, blocked });
  }
  of = (type: PredictionEffect['type']) => this.log.filter((effect) => effect.type === type);
  tag = () => this.state.live?.tag ?? '';
}

/** Whether sound was ever let through for a prediction that had not been validated. */
function soundBeforeValidation(effects: readonly PredictionEffect[]): boolean {
  const released = new Set<number>();
  for (const effect of effects) {
    if (effect.type === 'release') released.add(effect.generationId);
    if ((effect.type === 'forward' || effect.type === 'finish') && !released.has(effect.generationId)) return true;
  }
  return false;
}

describe('a predicted reply, from asked for to said', () => {
  it('is kept back as it comes, and said only once its turn has ended and it holds', () => {
    const call = new Call();
    expect(call.predict().map((effect) => effect.type)).toEqual(['ask']);
    expect(call.state.live).toMatchObject({ phase: 'predicting', tag: 'pred-1', turn: 1, generationId: 1 });
    expect(call.send({ type: 'audio', tag: 'pred-1' })).toEqual([]);
    expect(call.state.live!.phase).toBe('withheld');
    expect(maySound(call.state, 'pred-1')).toBe(false);
    expect(call.send({ type: 'done', tag: 'pred-1', status: 'completed' })).toEqual([]);
    expect(call.state.live!.phase).toBe('ready');
    expect(pending(call.state)).not.toBeNull();

    const released = call.send({ type: 'validate', at: 1_900, turn: 1, verdict: 'holds' });
    expect(released.map((effect) => effect.type)).toEqual(['release', 'outcome', 'finish']);
    expect(released[0]).toMatchObject({ tag: 'pred-1', aheadMs: 900, complete: true });
    expect(call.state.live!.phase).toBe('released');
    expect(maySound(call.state, 'pred-1')).toBe(true);

    call.send({ type: 'settled', generationId: 1 });
    expect(call.state.live).toBeNull();
    expect(call.state).toMatchObject({ made: 1, discards: 0 });
  });

  it('is said as it comes when it is validated while still being made', () => {
    const call = new Call();
    call.predict();
    call.send({ type: 'audio', tag: 'pred-1' });
    const released = call.send({ type: 'validate', at: 1_300, turn: 1, verdict: 'holds' });
    expect(released.map((effect) => effect.type)).toEqual(['release', 'outcome']);
    expect(released[0]).toMatchObject({ complete: false });
    expect(call.send({ type: 'audio', tag: 'pred-1' })).toEqual([{ type: 'forward', generationId: 1, tag: 'pred-1' }]);
    expect(call.send({ type: 'done', tag: 'pred-1', status: 'completed' })).toEqual([{ type: 'finish', generationId: 1, tag: 'pred-1' }]);
  });
});

describe('a predicted reply that is not said', () => {
  it.each(['different words', 'more was said', 'another question follows'] as const)('is thrown away when the check finds: %s', (verdict) => {
    const call = new Call();
    call.predict();
    call.send({ type: 'audio', tag: 'pred-1' });
    const effects = call.send({ type: 'validate', at: 1_900, turn: 1, verdict });
    expect(effects).toEqual([
      { type: 'cancel', generationId: 1, tag: 'pred-1' },
      expect.objectContaining({ type: 'outcome', outcome: 'discarded', reason: verdict }),
    ]);
    expect(call.state.live).toBeNull();
    expect(call.state.discards).toBe(1);
    // Whatever still comes of it goes nowhere.
    expect(call.send({ type: 'audio', tag: 'pred-1' })).toEqual([]);
    expect(call.send({ type: 'done', tag: 'pred-1', status: 'cancelled' })).toEqual([]);
  });

  it('is never said for a turn other than the one it was made for', () => {
    const call = new Call();
    call.predict(1);
    call.send({ type: 'done', tag: 'pred-1', status: 'completed' });
    const effects = call.send({ type: 'validate', at: 2_000, turn: 2, verdict: 'holds' });
    expect(effects.map((effect) => effect.type)).toEqual(['cancel', 'outcome']);
    expect(call.of('release')).toEqual([]);
  });

  it('is given up when the caller goes on, when it fails, and when the call ends', () => {
    for (const end of [{ type: 'invalidate', reason: 'caller went on' }, { type: 'done', tag: 'pred-1', status: 'failed' }, { type: 'teardown' }] as const) {
      const call = new Call();
      call.predict();
      call.send(end);
      expect(call.of('release')).toEqual([]);
      expect(call.of('outcome')).toEqual([expect.objectContaining({ outcome: 'discarded' })]);
      expect(call.state.live).toBeNull();
    }
  });

  it('gives way to a newer one for other words, and is left alone for the same words', () => {
    const call = new Call();
    call.predict(1);
    expect(call.predict(1)).toEqual([]);
    const effects = call.predict(1, { ...BASIS, text: "It's a Honda Civic, a blue one." });
    expect(effects.map((effect) => effect.type)).toEqual(['cancel', 'outcome', 'ask']);
    expect(call.state.live).toMatchObject({ generationId: 2, tag: 'pred-2' });
    // The older one's sound, arriving late, is nobody's.
    expect(call.send({ type: 'audio', tag: 'pred-1' })).toEqual([]);
    expect(call.send({ type: 'validate', at: 2_000, turn: 1, verdict: 'holds' })[0]).toMatchObject({ type: 'release', generationId: 2, tag: 'pred-2' });
  });

  it('is stopped under its name when it was given up before the conversation had named it', () => {
    let state = initialPrediction();
    const asked = step(state, { type: 'predict', at: 0, epoch: 1, turn: 1, basis: BASIS, blocked: false });
    state = step(asked.state, { type: 'invalidate', reason: 'caller went on' }).state;
    expect(step(state, { type: 'asked', generationId: 1, tag: 'pred-1' }).effects).toEqual([{ type: 'cancel', generationId: 1, tag: 'pred-1' }]);
  });
});

describe('what a call spends on predictions', () => {
  it('makes none while something rules it out, and never overtakes one being said', () => {
    const call = new Call();
    expect(call.predict(1, BASIS, 1, true)).toEqual([]);
    call.predict(1);
    call.send({ type: 'validate', at: 1_500, turn: 1, verdict: 'holds' });
    expect(call.predict(2, { ...BASIS, text: 'Mike.' })).toEqual([]);
  });

  it(`stops for good after ${MAX_DISCARDS} thrown away`, () => {
    const call = new Call();
    for (let turn = 1; turn <= MAX_DISCARDS; turn += 1) {
      call.predict(turn);
      call.send({ type: 'invalidate', reason: 'caller went on' });
    }
    expect(mayPredict(call.state)).toBe(false);
    expect(call.predict(9)).toEqual([]);
  });

  it(`makes no more than ${MAX_PREDICTIONS} on a call`, () => {
    const call = new Call();
    for (let turn = 1; turn <= MAX_PREDICTIONS + 3; turn += 1) {
      call.predict(turn);
      call.send({ type: 'validate', at: 2_000, turn, verdict: 'holds' });
      call.send({ type: 'settled', generationId: call.state.generations });
    }
    expect(call.of('ask')).toHaveLength(MAX_PREDICTIONS);
  });
});

describe('whatever comes in, in whatever order', () => {
  it('lets no sound of a prediction through before it has been validated', () => {
    // A seeded shuffle of everything that can happen to a call's predictions.
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let run = 0; run < 300; run += 1) {
      const call = new Call();
      let turn = 1;
      for (let i = 0; i < 40; i += 1) {
        const roll = random();
        const tag = `pred-${1 + Math.floor(random() * Math.max(1, call.tags))}`;
        if (roll < 0.25) call.predict(turn, { ...BASIS, text: `words ${Math.floor(random() * 3)}` }, turn, random() < 0.1);
        else if (roll < 0.5) call.send({ type: 'audio', tag });
        else if (roll < 0.62) call.send({ type: 'done', tag, status: random() < 0.8 ? 'completed' : 'failed' });
        else if (roll < 0.78) call.send({ type: 'validate', at: 2_000, turn: random() < 0.85 ? turn : turn + 1, verdict: random() < 0.7 ? 'holds' : 'different words' });
        else if (roll < 0.88) call.send({ type: 'invalidate', reason: 'caller went on' });
        else if (roll < 0.95) call.send({ type: 'settled', generationId: call.state.generations });
        else turn += 1;
      }
      expect(soundBeforeValidation(call.log)).toBe(false);
      // Every release is of the newest prediction, for the turn it was made for.
      for (const effect of call.log) if (effect.type === 'release') expect(call.log.filter((e) => e.type === 'ask' && e.generationId > effect.generationId && call.log.indexOf(e) < call.log.indexOf(effect))).toEqual([]);
    }
  });
});

describe('a predicted reply said early, before its turn has been checked', () => {
  const early = () => {
    const call = new Call();
    call.predict();
    call.send({ type: 'audio', tag: 'pred-1' });
    return call;
  };

  it('is said only once some of its sound has come', () => {
    const call = new Call();
    call.predict();
    // Asked for, and nothing of it here yet: there is nothing to say.
    expect(call.send({ type: 'release.early', at: 1_200 })).toEqual([]);
    expect(call.state.live!.phase).toBe('predicting');
    call.send({ type: 'audio', tag: 'pred-1' });
    const released = call.send({ type: 'release.early', at: 1_400 });
    expect(released).toEqual([{ type: 'release', generationId: 1, tag: 'pred-1', aheadMs: 400, complete: false, early: true }]);
    expect(call.state.live!.phase).toBe('early');
    expect(saidEarly(call.state)).not.toBeNull();
    // Nothing is waiting to be checked as kept back, and its sound goes through.
    expect(pending(call.state)).toBeNull();
    expect(maySound(call.state, 'pred-1')).toBe(true);
    expect(call.send({ type: 'audio', tag: 'pred-1' })).toEqual([{ type: 'forward', generationId: 1, tag: 'pred-1' }]);
  });

  it('becomes the reply of its turn when it passes the check, and is ended as one', () => {
    const call = early();
    call.send({ type: 'release.early', at: 1_400 });
    // All of it has come: not told to anyone yet, since it is nobody's reply.
    expect(call.send({ type: 'done', tag: 'pred-1', status: 'completed' })).toEqual([]);
    const adopted = call.send({ type: 'validate', at: 2_000, turn: 1, verdict: 'holds' });
    expect(adopted.map((effect) => effect.type)).toEqual(['adopt', 'outcome', 'finish']);
    expect(adopted[0]).toMatchObject({ tag: 'pred-1', complete: true, played: false });
    expect(adopted[1]).toMatchObject({ outcome: 'released', early: true });
    expect(call.state.live!.phase).toBe('released');
    call.send({ type: 'settled', generationId: 1 });
    expect(call.state.live).toBeNull();
    expect(call.state.discards).toBe(0);
  });

  it('is adopted as already said when it had played out before the check', () => {
    const call = early();
    call.send({ type: 'release.early', at: 1_400 });
    call.send({ type: 'done', tag: 'pred-1', status: 'completed' });
    call.send({ type: 'settled', generationId: 1 });
    // Still the turn's to check: it was said, and nobody has taken it as a reply.
    expect(saidEarly(call.state)).toMatchObject({ played: true });
    const adopted = call.send({ type: 'validate', at: 3_000, turn: 1, verdict: 'holds' });
    expect(adopted[0]).toMatchObject({ type: 'adopt', played: true });
    expect(call.state.live).toBeNull();
  });

  it('is stopped when it fails the check, when the turn is another, and when the caller goes on', () => {
    for (const event of [
      { type: 'validate', at: 2_000, turn: 1, verdict: 'different words' },
      { type: 'validate', at: 2_000, turn: 2, verdict: 'holds' },
      { type: 'retract', reason: 'caller went on' },
    ] as const) {
      const call = early();
      call.send({ type: 'release.early', at: 1_400 });
      const stopped = call.send(event);
      expect(stopped.map((effect) => effect.type)).toEqual(['retract', 'outcome']);
      expect(stopped[1]).toMatchObject({ outcome: 'discarded', early: true });
      expect(call.state.live).toBeNull();
      expect(call.state.discards).toBe(1);
      // Its sound goes nowhere from here.
      expect(maySound(call.state, 'pred-1')).toBe(false);
      expect(call.send({ type: 'audio', tag: 'pred-1' })).toEqual([]);
    }
  });

  it('is not given up as one kept back is: only a retraction or the check ends it', () => {
    const call = early();
    call.send({ type: 'release.early', at: 1_400 });
    expect(call.send({ type: 'invalidate', reason: 'new speech' })).toEqual([]);
    expect(call.state.live!.phase).toBe('early');
    // Nor is another made in its place while it is being said.
    expect(call.predict(1, { ...BASIS, text: 'more words' })).toEqual([]);
    // And one never said early is not retracted.
    const kept = early();
    expect(kept.send({ type: 'retract', reason: 'caller went on' })).toEqual([]);
    expect(kept.state.live!.phase).toBe('withheld');
  });
});
