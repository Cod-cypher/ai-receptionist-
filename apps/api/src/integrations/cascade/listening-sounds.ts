/**
 * A sound of listening while the caller is still talking (CASCADE_LISTENING_SOUNDS=on).
 *
 * A caller who stops in the middle of an answer ("I'm at 5532…", a number said in groups, a sentence left on a comma)
 * is waited for: nothing is read from the half, and nothing is said. To the caller that is a dead line. A person
 * listening makes a small sound there. One recorded "Mm-hm." is played into that pause, and nothing else changes: it
 * is not a reply, it answers nothing, and the wait, the read of the whole answer and the "Go ahead." that follows a
 * longer silence go on as they did.
 *
 * Pure: when one is due. The gateway plays it, and only into quiet (never over the caller, or anything being said).
 */

/** The sound: one of the recorded fillers, so it is in the bank already. */
export const LISTENING_SOUND = 'Mm-hm.';
/** At most one in this long. */
export const LISTENING_SOUND_EVERY_MS = 6_000;

export interface ListeningMoment {
  now: number;
  /** The caller turn being waited out. */
  turn: number;
  /** When the last one was played, and on which turn; null when none has been. */
  last: { at: number; turn: number } | null;
  /** What the clerk asks next. */
  action: string | null | undefined;
  /** Their words speak of danger. */
  hazard: boolean;
}

/**
 * Whether a sound of listening is due in this pause: at most once in six seconds, never twice running without the
 * caller having spoken again between (a turn is their speech: one a turn at most), and never to someone who may be in
 * danger, whose next line is the safety advice.
 */
export function listeningSoundDue(moment: ListeningMoment): boolean {
  if (moment.hazard || moment.action === 'HANDLE_SAFETY') return false;
  if (!moment.last) return true;
  return moment.turn > moment.last.turn && moment.now - moment.last.at >= LISTENING_SOUND_EVERY_MS;
}
