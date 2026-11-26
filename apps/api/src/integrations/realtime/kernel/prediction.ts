/**
 * Replies made ahead of time: asked for while the caller is finishing,
 * held, and said only once the turn they were made for has ended and they
 * have been checked against what the caller did say.
 *
 * A predicted reply is a response made outside the conversation
 * (`RealtimeConversation.predict`). The caller's audio is never cut for it,
 * and nothing of it enters the conversation unless it is said. This machine
 * owns every one of them, at most one at a time:
 *
 *   (none)       no prediction is live                                 "idle"
 *   predicting   asked for; no sound of it has come
 *   withheld     its sound is coming, and is kept back
 *   ready        all of it has come, and is kept back
 *   validated    its turn has ended and it has passed the check
 *   released     it is being said: what was kept back has gone to the
 *                caller, and what still comes goes straight through
 *   early        it is being said before its turn has been checked (the
 *                guarded early release, `release.early`): the gateway's own
 *                detector was sure the caller had finished. It is nobody's
 *                reply yet. Checked when the turn's reply is decided, it
 *                becomes `released` (`adopt`) or is stopped where the
 *                caller has heard it to (`retract`)
 *   invalidated  it failed the check, or was overtaken
 *   discarded    given up: stopped if still being made, its sound let go
 *
 * THE RULES IT KEEPS, whatever comes in and in whatever order:
 *
 *   - No sound of a prediction goes to the caller before `validated`, or
 *     `early` where the call allows that. The only effects that let sound
 *     through are `release` and `forward`, and both are made only from
 *     there on.
 *   - One said early is checked like any other, by the same `validate`:
 *     it is never left as the turn's reply unchecked.
 *   - A prediction is said for the turn it was made for and no other
 *     (`turn`), and only if it is the newest one (`generationId`).
 *   - One at a time: asking for another gives the one before up first.
 *   - A call makes no more than MAX_PREDICTIONS, and stops making them for
 *     good after MAX_DISCARDS were thrown away: a caller whose lines cannot
 *     be predicted is not paid for again and again.
 *
 * Pure: an event in, the state after it and what to do out.
 */

export type PredictionPhase = 'predicting' | 'withheld' | 'ready' | 'validated' | 'released' | 'early' | 'invalidated' | 'discarded';

/** The most predictions one call makes. */
export const MAX_PREDICTIONS = 8;
/** Predictions thrown away after which a call makes no more. */
export const MAX_DISCARDS = 3;

/** What a prediction was made from: everything a check of it compares. */
export interface PredictionBasis {
  /** The caller's words as they stood when it was asked for. */
  text: string;
  /** The question on the table. */
  action: string;
  /** The question the reply goes on to ask. */
  sample: string;
  /** How the caller's name is handled in the reply, when the question was their name; null otherwise. */
  name: string | null;
}

export interface Prediction {
  /** Counts the call's predictions: a higher one is newer. */
  readonly generationId: number;
  /** The conversation's own name for it, once asked for; its sound and its end come back under this. */
  readonly tag: string | null;
  /** The stretch of the caller's speech it was made in (the end-of-turn detector's count). */
  readonly epoch: number;
  /** The caller turn it is a reply to: the one that had not ended yet when it was asked for. */
  readonly turn: number;
  readonly basis: PredictionBasis;
  readonly phase: PredictionPhase;
  readonly askedAt: number;
  /** Whether all of it has come. */
  readonly complete: boolean;
  /** Said early, and its playing is over (said to the end, or stopped) before it was checked. */
  readonly played?: true;
}

export interface PredictionState {
  /** The prediction that is live, if one is: anything but given up and settled. */
  readonly live: Prediction | null;
  readonly generations: number;
  /** How many this call has asked for, and thrown away. */
  readonly made: number;
  readonly discards: number;
  readonly closed: boolean;
}

/** Why a prediction was given up. */
export type DiscardReason =
  | 'caller went on'
  | 'new speech'
  | 'different words'
  | 'more was said'
  | 'another question follows'
  | 'another turn'
  | 'not the reply this turn gets'
  | 'newer prediction'
  | 'tools running'
  | 'another reply under way'
  | 'failed'
  | 'call ending';

export type PredictionEvent =
  /**
   * A reply could be made ready now. `blocked`: something that rules it out
   * at this moment (tools running, the call ending, the greeting playing).
   */
  | { type: 'predict'; at: number; epoch: number; turn: number; basis: PredictionBasis; blocked: boolean }
  /** The conversation has been asked, and knows the prediction by this tag. */
  | { type: 'asked'; generationId: number; tag: string }
  /** Sound of a prediction has come. */
  | { type: 'audio'; tag: string }
  /** A prediction has come to its end. */
  | { type: 'done'; tag: string; status: 'completed' | 'cancelled' | 'failed' }
  /**
   * The turn has ended (OpenAI's own detector has said so) and this is the
   * reply it would be given. `verdict`: whether the prediction's basis still
   * holds, and why not when it does not.
   */
  | { type: 'validate'; at: number; turn: number; verdict: 'holds' | DiscardReason }
  /** Something has overtaken whatever is live. */
  | { type: 'invalidate'; reason: DiscardReason }
  /**
   * The gateway's own detector is sure the caller has finished, and the
   * guard has passed: what is kept back is said now, ahead of the check.
   */
  | { type: 'release.early'; at: number }
  /** Something has overtaken one being said early, before it was checked: the caller went on, another reply is asked for. */
  | { type: 'retract'; reason: DiscardReason }
  /** A released prediction has been said, or stopped: nothing of it is left to do. */
  | { type: 'settled'; generationId: number }
  | { type: 'teardown' };

export type PredictionEffect =
  /** Ask the conversation for it. Answered with `asked`. */
  | { type: 'ask'; generationId: number; basis: PredictionBasis }
  /** Stop one being made, and let go of what was kept of it. */
  | { type: 'cancel'; generationId: number; tag: string | null }
  /** It is to be said: what was kept back goes to the caller now. `complete`: all of it had come. `early`: ahead of the check. */
  | { type: 'release'; generationId: number; tag: string; aheadMs: number; complete: boolean; early?: true }
  /** One said early has passed the check: it is the turn's reply. `played`: its playing was already over. */
  | { type: 'adopt'; generationId: number; tag: string; complete: boolean; played: boolean }
  /** One said early has failed the check, or been overtaken: stopped where the caller has heard it to. */
  | { type: 'retract'; generationId: number; tag: string; reason: DiscardReason }
  /** Sound of a released prediction: straight through. */
  | { type: 'forward'; generationId: number; tag: string }
  /** A released prediction has come to its end. */
  | { type: 'finish'; generationId: number; tag: string }
  /** For the trail: what became of a prediction. */
  | { type: 'outcome'; generationId: number; turn: number; outcome: 'released' | 'discarded'; reason?: DiscardReason; phase: PredictionPhase; basis: PredictionBasis; aheadMs?: number; early?: true };

export interface PredictionStep {
  state: PredictionState;
  effects: PredictionEffect[];
}

export function initialPrediction(): PredictionState {
  return { live: null, generations: 0, made: 0, discards: 0, closed: false };
}

/** Whether the call may still make one. */
export function mayPredict(state: PredictionState): boolean {
  return !state.closed && state.made < MAX_PREDICTIONS && state.discards < MAX_DISCARDS;
}

/** The prediction waiting to be checked, for a reader: asked for and not yet said or given up. */
export function pending(state: PredictionState): Prediction | null {
  const live = state.live;
  return live && (live.phase === 'predicting' || live.phase === 'withheld' || live.phase === 'ready') ? live : null;
}

/** The prediction being said ahead of its check, if one is. */
export function saidEarly(state: PredictionState): Prediction | null {
  return state.live && state.live.phase === 'early' ? state.live : null;
}

/** Whether sound under `tag` may go to the caller. */
export function maySound(state: PredictionState, tag: string): boolean {
  return state.live !== null && state.live.tag === tag && SOUNDING.includes(state.live.phase);
}

const HELD: readonly PredictionPhase[] = ['predicting', 'withheld', 'ready'];
const SOUNDING: readonly PredictionPhase[] = ['validated', 'released', 'early'];

export function step(state: PredictionState, event: PredictionEvent): PredictionStep {
  const effects: PredictionEffect[] = [];
  switch (event.type) {
    case 'predict': {
      if (event.blocked || !mayPredict(state)) return { state, effects };
      const before = state.live;
      // One being said is not overtaken by a prediction: it is a reply the caller is hearing.
      if (before && !HELD.includes(before.phase)) return { state, effects };
      // The same line, already being made ready: nothing to do.
      if (before && before.epoch === event.epoch && before.turn === event.turn && sameBasis(before.basis, event.basis)) return { state, effects };
      let next = before ? discard(state, before, 'newer prediction', effects) : state;
      if (!mayPredict(next)) return { state: next, effects };
      const generationId = next.generations + 1;
      next = {
        ...next,
        generations: generationId,
        made: next.made + 1,
        live: { generationId, tag: null, epoch: event.epoch, turn: event.turn, basis: event.basis, phase: 'predicting', askedAt: event.at, complete: false },
      };
      effects.push({ type: 'ask', generationId, basis: event.basis });
      return { state: next, effects };
    }

    case 'asked': {
      const live = state.live;
      if (!live || live.generationId !== event.generationId) {
        // Given up before the conversation had named it: stopped under the name it has now.
        effects.push({ type: 'cancel', generationId: event.generationId, tag: event.tag });
        return { state, effects };
      }
      return { state: { ...state, live: { ...live, tag: event.tag } }, effects };
    }

    case 'audio': {
      const live = state.live;
      if (!live || live.tag !== event.tag) return { state, effects };
      if (live.phase === 'predicting') return { state: { ...state, live: { ...live, phase: 'withheld' } }, effects };
      if (SOUNDING.includes(live.phase)) effects.push({ type: 'forward', generationId: live.generationId, tag: event.tag });
      return { state, effects };
    }

    case 'done': {
      const live = state.live;
      if (!live || live.tag !== event.tag) return { state, effects };
      if (event.status !== 'completed') {
        // It never came whole. Kept back, it is given up; being said, what the caller has had of it is all there is.
        if (HELD.includes(live.phase)) return { state: discard(state, live, 'failed', effects), effects };
        // Said early and not yet anyone's reply: its end is told when it is adopted.
        if (live.phase !== 'early') effects.push({ type: 'finish', generationId: live.generationId, tag: event.tag });
        return { state: { ...state, live: { ...live, complete: true } }, effects };
      }
      if (live.phase === 'early') return { state: { ...state, live: { ...live, complete: true } }, effects };
      if (live.phase === 'validated' || live.phase === 'released') {
        effects.push({ type: 'finish', generationId: live.generationId, tag: event.tag });
        return { state: { ...state, live: { ...live, complete: true } }, effects };
      }
      return { state: { ...state, live: { ...live, phase: 'ready', complete: true } }, effects };
    }

    case 'release.early': {
      const live = state.live;
      // Only one whose sound has begun to come: there is something to say.
      if (!live || live.tag === null || (live.phase !== 'withheld' && live.phase !== 'ready')) return { state, effects };
      effects.push({ type: 'release', generationId: live.generationId, tag: live.tag, aheadMs: event.at - live.askedAt, complete: live.complete, early: true });
      return { state: { ...state, live: { ...live, phase: 'early' } }, effects };
    }

    case 'retract': {
      const live = state.live;
      if (!live || live.phase !== 'early') return { state, effects };
      return { state: retract(state, live, event.reason, effects), effects };
    }

    case 'validate': {
      const live = state.live;
      if (live && live.phase === 'early') {
        const verdict: 'holds' | DiscardReason = live.turn !== event.turn ? 'another turn' : event.verdict;
        if (verdict !== 'holds') return { state: retract(state, live, verdict, effects), effects };
        const aheadMs = event.at - live.askedAt;
        effects.push({ type: 'adopt', generationId: live.generationId, tag: live.tag!, complete: live.complete, played: live.played === true });
        effects.push({ type: 'outcome', generationId: live.generationId, turn: live.turn, outcome: 'released', phase: live.phase, basis: live.basis, aheadMs, early: true });
        if (live.complete) effects.push({ type: 'finish', generationId: live.generationId, tag: live.tag! });
        // Its playing already over: there is nothing left of it to settle.
        return { state: { ...state, live: live.played ? null : { ...live, phase: 'released' } }, effects };
      }
      if (!live || !HELD.includes(live.phase)) return { state, effects };
      if (live.turn !== event.turn) return { state: discard(state, live, 'another turn', effects), effects };
      if (event.verdict !== 'holds') return { state: discard(state, live, event.verdict, effects), effects };
      // Not yet named by the conversation: there is nothing that could be said.
      if (live.tag === null) return { state: discard(state, live, 'failed', effects), effects };
      const aheadMs = event.at - live.askedAt;
      // Validated, and released in the same step: nothing stands between the two.
      effects.push({ type: 'release', generationId: live.generationId, tag: live.tag, aheadMs, complete: live.complete });
      effects.push({ type: 'outcome', generationId: live.generationId, turn: live.turn, outcome: 'released', phase: live.phase, basis: live.basis, aheadMs });
      if (live.complete) effects.push({ type: 'finish', generationId: live.generationId, tag: live.tag });
      return { state: { ...state, live: { ...live, phase: 'released' } }, effects };
    }

    case 'invalidate': {
      const live = state.live;
      if (!live || !HELD.includes(live.phase)) return { state, effects };
      return { state: discard(state, live, event.reason, effects), effects };
    }

    case 'settled': {
      const live = state.live;
      if (!live || live.generationId !== event.generationId) return { state, effects };
      if (live.phase === 'released') return { state: { ...state, live: null }, effects };
      // Said early, and over before the check: it waits for that, as said.
      if (live.phase === 'early') return { state: { ...state, live: { ...live, played: true } }, effects };
      return { state, effects };
    }

    case 'teardown': {
      const live = state.live;
      const next = live && HELD.includes(live.phase) ? discard(state, live, 'call ending', effects) : state;
      return { state: { ...next, live: null, closed: true }, effects };
    }
  }
}

function sameBasis(a: PredictionBasis, b: PredictionBasis): boolean {
  return a.text === b.text && a.action === b.action && a.sample === b.sample && a.name === b.name;
}

/** One said early is given up: stopped where the caller has heard it to, and counted as thrown away. */
function retract(state: PredictionState, live: Prediction, reason: DiscardReason, effects: PredictionEffect[]): PredictionState {
  effects.push({ type: 'retract', generationId: live.generationId, tag: live.tag!, reason });
  effects.push({ type: 'outcome', generationId: live.generationId, turn: live.turn, outcome: 'discarded', reason, phase: live.phase, basis: live.basis, early: true });
  return { ...state, live: null, discards: state.discards + 1 };
}

/** Invalidated and discarded in one step: stopped, let go of, counted. */
function discard(state: PredictionState, live: Prediction, reason: DiscardReason, effects: PredictionEffect[]): PredictionState {
  effects.push({ type: 'cancel', generationId: live.generationId, tag: live.tag });
  effects.push({ type: 'outcome', generationId: live.generationId, turn: live.turn, outcome: 'discarded', reason, phase: live.phase, basis: live.basis });
  // One overtaken by a newer one for the same turn is not a line that could not be predicted: it does not count towards stopping.
  return { ...state, live: null, discards: reason === 'newer prediction' ? state.discards : state.discards + 1 };
}
