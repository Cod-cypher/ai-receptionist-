/**
 * What real phone calls measured, stage by stage: what a simulated call is
 * held to (`MEASURED_TIMINGS` in simulated-call.ts is fitted to these, and
 * `realistic-calls.test.ts` compares a simulated call with them).
 *
 * WHERE THE FIGURES COME FROM. The journals of the seven real calls taken
 * from 22 to 25 November 2026 with the turn detector as it is set now
 * (`server_vad`, `silence_duration_ms` 450): 42eea36e, b870cc31, ae4aa49a,
 * 579edadd, 40098d72, bdb29285 and 4dbce454, 80 caller turns in all. Read
 * with `callTiming` (call-timing.ts) on 25 November 2026:
 *
 *   npm run call:timing -- <those seven journals>
 *
 * Every figure is at the gateway, on the gateway's clock, with a frame of the
 * caller's audio counted as sound from 120 RMS. All seven calls were made by
 * one person, on one phone, to a gateway on one laptop behind a tunnel: they
 * are what that line does, not what every line does. Run the command again
 * on newer journals before trusting them for another line or another setting.
 *
 * WHAT THEY DO NOT SAY. When the turn detector decided anything (only when
 * its word arrived), when the caller heard anything (only when audio left the
 * gateway), and how the wait divides between OpenAI and the network. The
 * journals from 25 November on keep where each provider places its events in
 * its own audio (`meta`), and will say more.
 */

import type { Spread, StageName } from './call-timing';

/** The calls measured, by the start of their ids. */
export const REAL_CALLS_MEASURED = ['42eea36e', 'b870cc31', 'ae4aa49a', '579edadd', '40098d72', 'bdb29285', '4dbce454'] as const;
/** The turn detector's silence setting on those calls. */
export const REAL_CALLS_SILENCE_MS = 450;
/** Caller turns in them. */
export const REAL_CALLS_TURNS = 80;

/** Each stage as those calls measured it, in milliseconds. */
export const REAL_CALL_TIMING: Record<StageName, Spread> = {
  firstSoundToSpeechStarted: { n: 79, min: 329, p10: 354, median: 405, p90: 469, max: 905 },
  lastSoundToSpeechStopped: { n: 80, min: 310, p10: 791, median: 925, p90: 993, max: 1068 },
  speechStoppedToCommitted: { n: 80, min: 0, p10: 0, median: 1, p90: 2, max: 29 },
  committedToTranscript: { n: 80, min: 244, p10: 340, median: 443, p90: 559, max: 707 },
  lastSoundToLiveSettled: { n: 73, min: -338, p10: 834, median: 1031, p90: 2359, max: 3275 },
  committedToLiveSettled: { n: 73, min: -1105, p10: -75, median: 87, p90: 1534, max: 2375 },
  stateRead: { n: 75, min: 12, p10: 21, median: 44, p90: 66, max: 104 },
  // Not the detector's doing: it is the gateway's own waiting (for the words, for the caller to go on), which differed from call to call.
  committedToRequest: { n: 72, min: 22, p10: 38, median: 71, p90: 654, max: 5022 },
  requestToResponseStarted: { n: 122, min: 49, p10: 261, median: 296, p90: 337, max: 1663 },
  responseStartedToFirstAudio: { n: 73, min: 272, p10: 296, median: 373, p90: 484, max: 737 },
  requestToFirstAudio: { n: 73, min: 538, p10: 576, median: 684, p90: 838, max: 2051 },
  firstAudioToMediaSent: { n: 73, min: 0, p10: 0, median: 1, p90: 1, max: 2589 },
  responseStartedToToolCall: { n: 47, min: 185, p10: 192, median: 276, p90: 357, max: 566 },
  toolCallToResponseDone: { n: 47, min: 53, p10: 71, median: 96, p90: 163, max: 242 },
  lastSoundToReplySent: { n: 71, min: 1480, p10: 1599, median: 2323, p90: 3081, max: 7370 },
  // Mostly the caller listening to the reply before speaking again: the short ones are what matter (see below).
  pauseThatEndedATurn: { n: 74, min: 260, p10: 919, median: 5620, p90: 8099, max: 9597 },
  pauseInsideATurn: { n: 20, min: 201, p10: 223, median: 362, p90: 520, max: 701 },
  resumedBeforeSpeechStopped: { n: 7, min: 24, p10: 92, median: 110, p90: 196, max: 363 },
};

/**
 * Which pauses ended a turn. The longest pauses the detector heard through
 * were 489, 491, 495, 520, 520, 559 and 701 ms; the shortest that ended a
 * turn with the caller going on were 552 and 561 ms (and one of 260 ms,
 * where the gauge's bar and the detector's ear plainly disagreed). So at a
 * setting of 450, a pause of under about 490 ms never ended a turn, one of
 * over about 700 always did, and between the two it went either way.
 */
export const REAL_PAUSE_NEVER_ENDS_A_TURN_UNDER_MS = 490;
export const REAL_PAUSE_ALWAYS_ENDS_A_TURN_OVER_MS = 700;

/** On 7 turns of the 80 the caller was already talking again when the gateway was told their speech had stopped. */
export const REAL_TURNS_RESUMED_BEFORE_TOLD = 7;

/**
 * The live transcriber, of those 80 turns: it had settled the turn before
 * the turn was committed on 27, had some words for it by then on 68 (so none
 * at all on 12), and never settled 7.
 */
export const REAL_LIVE_SETTLED_BEFORE_COMMIT = 27;
export const REAL_LIVE_HAD_WORDS_AT_COMMIT = 68;
export const REAL_LIVE_NEVER_SETTLED = 7;

/**
 * The two calls taken at a setting of 300 (be577e89 and ca8243f5, 25 turns),
 * for what they say of the setting: the gateway was told speech had stopped a
 * median 708 ms after the last sound, and the longest pause heard through
 * was 401 ms. So the wait on top of the setting was about the same at both
 * (some 410 to 475 ms), which is why it is modelled as added to the setting
 * and not as a share of it. Two calls: a pointer, not a measurement.
 */
export const REAL_AT_SILENCE_300 = { turns: 25, lastSoundToSpeechStoppedMedian: 708, longestPauseInsideATurn: 401 } as const;
