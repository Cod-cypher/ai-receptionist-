/**
 * How strongly the receptionist ignores sound that is not the caller
 * (CASCADE_SOUND_ISOLATION): a television, another person in the room, a
 * cough, a door. One setting with levels, each holding everything the level
 * below it does. None of it costs anything to run: it is all decided from
 * what the call already has (the line's loudness, Silero, and the words the
 * live transcriber places in the audio).
 *
 *   off      As before. A sound over a reply is judged by loudness alone: a
 *            fixed low bar, 450 ms of it stops the reply, and a reply stopped
 *            by a sound of 1.5 s or more with no words is not said again.
 *
 *   soft     The bar is set from the caller's own voice, once it is known
 *            (the speech their words were placed in): a sound far quieter
 *            than they speak is not them, and stops nothing. And a reply a
 *            sound did stop is always said again when no words came of the
 *            sound, however long the sound went on.
 *
 *   medium   Soft, with a higher bar, and words decide. A sound still pauses
 *            the reply, so the caller is never talked over, but the reply is
 *            given up only when words arrive for the sound. With none, it
 *            carries on from where it paused: when a short sound ends, or
 *            after 2.5 s of a sound that goes on. And the caller's turn ends by its words: sound that
 *            goes on after their last word with no words in it does not keep
 *            the turn open.
 *
 *   strong   Medium, with a higher bar still, and a sound does not even pause
 *            the reply until words arrive for it: the receptionist talks
 *            through anything wordless. A real interruption is talked over
 *            until its first word arrives.
 *
 * WHAT EACH LEVEL GIVES UP. From soft: a caller who suddenly speaks far more
 * quietly than before may not stop a reply (their words still open a turn,
 * and are answered when the reply ends). From medium: a real interruption is
 * confirmed when its first word arrives, and with Deepgram that is 1.2 to
 * 1.6 s after the caller begins (four calls, 31 December 2026), against half
 * a second by loudness. The reply is paused meanwhile at medium, and still
 * talking at strong. And if the transcriber is
 * late or loses real speech, a reply may be said over the caller, or their
 * turn ended while they are still talking. While the transcriber is known to
 * have stalled, the words rules are not applied: the levels fall back to
 * loudness, as off.
 *
 * A LEVEL ABOVE THESE. A voice isolation service (one that removes every
 * voice but the caller's from the audio before anything hears it) would be a
 * further level. It is a different kind of thing: it changes the audio, where
 * these levels change what is decided from it, and it would go in front of
 * `hear` in the gateway, with these rules still applying to what it lets
 * through. None is built or paid for here; a new level's name goes in
 * SOUND_ISOLATION_LEVELS and its rules below.
 */

export const SOUND_ISOLATION_LEVELS = ['off', 'soft', 'medium', 'strong'] as const;
export type SoundIsolation = (typeof SOUND_ISOLATION_LEVELS)[number];

export interface IsolationRules {
  /**
   * A sound counts as the caller's only at this share of their usual speaking
   * level (the loudest frame of each stretch of Silero's speech that words
   * were placed in). Null: the fixed bar, as before. Never lowers the bar.
   */
  readonly levelShare: number | null;
  /** A reply stopped by a sound with no words is said again whatever the sound's length. */
  readonly alwaysSayAgain: boolean;
  /** A reply is given up for a sound only once words are placed in the sound (floor.ts). */
  readonly wordsToStop: boolean;
  /** And is not paused for it before then. */
  readonly wordsToPause: boolean;
  /**
   * The caller's turn is ended by its words once the transcriber has listened,
   * past their last word, to the question's ceiling and this much more of
   * sound, and placed no word in it (own-turns.ts). Null: sound keeps the turn
   * open, as before.
   */
  readonly wordlessEndMs: number | null;
}

export const ISOLATION_RULES: Record<SoundIsolation, IsolationRules> = {
  off: { levelShare: null, alwaysSayAgain: false, wordsToStop: false, wordsToPause: false, wordlessEndMs: null },
  soft: { levelShare: 0.3, alwaysSayAgain: true, wordsToStop: false, wordsToPause: false, wordlessEndMs: null },
  medium: { levelShare: 0.4, alwaysSayAgain: true, wordsToStop: true, wordsToPause: false, wordlessEndMs: 1_000 },
  strong: { levelShare: 0.5, alwaysSayAgain: true, wordsToStop: true, wordsToPause: true, wordlessEndMs: 500 },
};

export function isolationRules(level: SoundIsolation | undefined): IsolationRules {
  return ISOLATION_RULES[level ?? 'off'];
}

/**
 * The bar a sound must reach to count as this caller's, on the gauge's scale
 * (16-bit RMS): a share of their usual level, given in dBFS as the turn
 * detector learns it (`callerLevel`). Null where the level is not yet known,
 * or the rules set no share: the fixed bar stands.
 */
export function isolationBar(rules: IsolationRules, callerLevelDb: number | null): number | null {
  if (rules.levelShare === null || callerLevelDb === null) return null;
  return Math.round(32_768 * 10 ** (callerLevelDb / 20) * rules.levelShare);
}
