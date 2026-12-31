import { describe, expect, it, vi } from 'vitest';

import { validateEnv } from '../../config/configuration';
import type { JournalEntry } from '../realtime/journal/call-journal';
import { initialOwnTurns, stepOwnTurns, type OwnTurnsEffect, type OwnTurnsEvent } from '../realtime/kernel/own-turns';
import { callAsItWent, checkAgainstCall, replayIsolation, replayLevels, type FloorMoment } from '../telephony/twilio/testing/call-isolation';
import { runCascadeCall } from '../telephony/twilio/testing/cascade-simulated-call';
import { checkCascadeCall, describeCascadeViolation } from '../telephony/twilio/testing/cascade-invariants';
import { CORRECTION_OVER_READ_BACK, PLAIN_TOW } from '../telephony/twilio/testing/simulated-call';
import { DEFAULT_CASCADE_SETTINGS } from './cascade-constants';
import { ISOLATION_RULES, SOUND_ISOLATION_LEVELS, isolationBar, isolationRules } from './sound-isolation';

/**
 * Sound isolation (CASCADE_SOUND_ISOLATION): the setting, what each level
 * holds, and what the two machines do with a sound that has no words in it.
 * The machines are driven as the gateway drives them, by the replay a
 * recorded call is read with (`call-isolation.ts`), over made-up journals:
 * a reply on the line, a sound over it, and words or none.
 */

describe('CASCADE_SOUND_ISOLATION', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    VOICE_PIPELINE: 'cascade',
    DEEPGRAM_API_KEY: 'test',
    OPENAI_API_KEY: 'test',
    CASCADE_VOICE_PROVIDER: 'local',
  };

  it('is off unless set, takes the four levels in any case, and nothing else', () => {
    expect(validateEnv(base).CASCADE_SOUND_ISOLATION).toBe('off');
    expect(validateEnv({ ...base, CASCADE_SOUND_ISOLATION: '' }).CASCADE_SOUND_ISOLATION).toBe('off');
    expect(DEFAULT_CASCADE_SETTINGS.soundIsolation).toBe('off');
    for (const level of SOUND_ISOLATION_LEVELS) expect(validateEnv({ ...base, CASCADE_SOUND_ISOLATION: level }).CASCADE_SOUND_ISOLATION).toBe(level);
    expect(validateEnv({ ...base, CASCADE_SOUND_ISOLATION: ' Medium ' }).CASCADE_SOUND_ISOLATION).toBe('medium');
    expect(() => validateEnv({ ...base, CASCADE_SOUND_ISOLATION: 'loud' })).toThrow();
  });

  it('holds at each level everything the level below does', () => {
    expect(isolationRules(undefined)).toBe(ISOLATION_RULES.off);
    expect(ISOLATION_RULES.off).toEqual({ levelShare: null, alwaysSayAgain: false, wordsToStop: false, wordsToPause: false, wordlessEndMs: null });
    const [, soft, medium, strong] = SOUND_ISOLATION_LEVELS.map((level) => ISOLATION_RULES[level]);
    expect(soft!.levelShare).toBeGreaterThan(0);
    expect(medium!.levelShare!).toBeGreaterThan(soft!.levelShare!);
    expect(strong!.levelShare!).toBeGreaterThan(medium!.levelShare!);
    expect([soft!.alwaysSayAgain, medium!.alwaysSayAgain, strong!.alwaysSayAgain]).toEqual([true, true, true]);
    expect([soft!.wordsToStop, medium!.wordsToStop, strong!.wordsToStop]).toEqual([false, true, true]);
    expect([soft!.wordsToPause, medium!.wordsToPause, strong!.wordsToPause]).toEqual([false, false, true]);
    expect(soft!.wordlessEndMs).toBeNull();
    expect(strong!.wordlessEndMs!).toBeLessThan(medium!.wordlessEndMs!);
  });

  it('sets the bar from the caller’s own level once that is known, and not before', () => {
    expect(isolationBar(ISOLATION_RULES.off, -20)).toBeNull();
    expect(isolationBar(ISOLATION_RULES.soft, null)).toBeNull();
    // -20 dBFS is 3,277 on the gauge's scale.
    expect(isolationBar(ISOLATION_RULES.soft, -20)).toBe(Math.round(3_276.8 * ISOLATION_RULES.soft.levelShare!));
    expect(isolationBar(ISOLATION_RULES.strong, -20)!).toBeGreaterThan(isolationBar(ISOLATION_RULES.soft, -20)!);
  });
});

/* -------------------------------------------------------------------------- */
/*  A turn ended by its words                                                 */
/* -------------------------------------------------------------------------- */

describe('a turn that has words, with sound after them that has none', () => {
  const windows = (fromMs: number, ms: number, p: number, heardLagMs: number | null = 300): OwnTurnsEvent[] => {
    const out: OwnTurnsEvent[] = [];
    for (let end = fromMs + 32; end <= fromMs + ms; end += 32) {
      out.push({ type: 'window', endMs: end, probability: p, playing: false, gaugeVoiced: p >= 0.5, peakDb: -20, action: 'ASK_VEHICLE', ...(heardLagMs === null ? {} : { heardToMs: end - heardLagMs }) });
    }
    return out;
  };
  const run = (events: OwnTurnsEvent[], wordlessEndMs: number | null): OwnTurnsEffect[] => {
    let state = initialOwnTurns();
    const effects: OwnTurnsEffect[] = [];
    for (const event of events) {
      const next = stepOwnTurns(state, event, { holdMs: 650, wordlessEndMs });
      state = next.state;
      effects.push(...next.effects);
    }
    return effects;
  };
  const ends = (effects: OwnTurnsEffect[]) => effects.filter((effect): effect is Extract<OwnTurnsEffect, { type: 'end' }> => effect.type === 'end');
  // A second of the caller's speech, its words placed at 1.2 s, then eight seconds of sound Silero takes for speech.
  const call = (lag: number | null): OwnTurnsEvent[] => [...windows(0, 1_024, 0.95, lag), { type: 'words', fromMs: 100, toMs: 1_000, atMs: 1_200 }, ...windows(1_024, 8_000, 0.95, lag)];

  it('is kept open by the sound for as long as it lasts, with isolation off', () => {
    expect(ends(run(call(300), null))).toEqual([]);
  });

  it('ends as of its last word once the transcriber has listened to the ceiling and a second more and placed nothing', () => {
    const [end, ...more] = ends(run(call(300), 1_000));
    // The last word ends at 1,000; the ceiling is 1,000 and the margin 1,000; the transcriber is 300 ms behind.
    expect(end).toMatchObject({ endedBy: 'words', lastSpeechMs: 1_000, openedBy: 'words' });
    expect(end!.atMs).toBeGreaterThanOrEqual(3_300);
    expect(end!.atMs).toBeLessThan(3_400);
    // What goes on after it is another turn's, if it is anyone's: it opened nothing here but by strong voice, as any sound may.
    expect(more.every((turn) => turn.fromMs >= end!.atMs)).toBe(true);
  });

  it('is not ended so while the transcriber is behind, or where how far it has got is not known', () => {
    // Three seconds behind: by the end of the sound it has listened to 2 s past the last word less a little, and not before 6 s in.
    const late = ends(run(call(3_000), 1_000));
    expect(late[0]!.atMs).toBeGreaterThanOrEqual(6_000);
    expect(ends(run(call(null), 1_000))).toEqual([]);
  });

  it('goes on while words keep being placed in the sound', () => {
    const talking: OwnTurnsEvent[] = [...windows(0, 1_024, 0.95)];
    for (let at = 1_024; at < 9_000; at += 992) talking.push({ type: 'words', fromMs: at - 900, toMs: at - 200, atMs: at }, ...windows(at, 992, 0.95));
    expect(ends(run(talking, 1_000))).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/*  A reply and a sound over it                                               */
/* -------------------------------------------------------------------------- */

interface Made {
  /** When the sound over the reply begins and how long it lasts (ms from the call's start). */
  sound: { fromMs: number; ms: number; rms?: number };
  /** Words the transcriber places: when they arrive, and where they lie. */
  words?: Array<{ atMs: number; fromMs: number; toMs: number; text: string; final?: boolean }>;
  /** The caller, before the reply: their speech, with its words, so their level is known. */
  before?: boolean;
}

/** A journal of one reply (ten seconds long, begun at 6 s) and one sound over it at 8 s. */
function journal(made: Made): JournalEntry[] {
  const entries: Array<Omit<JournalEntry, 'seq'>> = [];
  const T0 = 1_000_000;
  const loud = (ms: number) => (ms >= made.sound.fromMs && ms < made.sound.fromMs + made.sound.ms) || (made.before !== false && ms >= 1_000 && ms < 3_000);
  for (let ms = 0; ms < 20_000; ms += 20) {
    const rms = ms >= made.sound.fromMs && ms < made.sound.fromMs + made.sound.ms ? (made.sound.rms ?? 3_000) : loud(ms) ? 3_000 : 40;
    entries.push({ t: T0 + ms, dir: 'in', source: 'twilio', name: 'media', data: { bytes: 160, rms } });
  }
  for (let end = 32; end <= 20_000; end += 32) entries.push({ t: T0 + end + 5, dir: 'in', source: 'turns', name: 'window', data: { endMs: end, p: loud(end - 16) ? 0.95 : 0.02 } });
  for (let at = 1_000; at <= 20_000; at += 1_000) entries.push({ t: T0 + at + 1, dir: 'in', source: 'stt', name: 'health', data: { heardMs: at - 300 } });
  if (made.before !== false) {
    entries.push({ t: T0 + 2_400, dir: 'in', source: 'stt', name: 'onInterimTranscript', data: { text: 'my car broke', meta: { startMs: 1_000, endMs: 2_100, words: [{ startMs: 1_050, endMs: 2_000 }] } } });
    entries.push({ t: T0 + 3_600, dir: 'in', source: 'stt', name: 'onSettledSegment', data: { text: 'my car broke down', meta: { startMs: 1_000, endMs: 3_300, words: [{ startMs: 1_050, endMs: 2_950 }] } } });
  }
  entries.push({ t: T0 + 5_900, dir: 'out', source: 'voice', name: 'speak', data: { id: 'r1', text: 'Okay. Where is the car right now, and is it somewhere safe?' } });
  entries.push({ t: T0 + 6_000, dir: 'out', source: 'twilio', name: 'media', data: { item: 'r1', bytes: 80_000 } });
  for (const word of made.words ?? []) {
    entries.push({ t: T0 + word.atMs, dir: 'in', source: 'stt', name: word.final ? 'onSettledSegment' : 'onInterimTranscript', data: { text: word.text, meta: { startMs: word.fromMs, endMs: word.toMs + 100, words: [{ startMs: word.fromMs, endMs: word.toMs }] } } });
  }
  return entries.sort((a, b) => a.t - b.t).map((entry, seq) => ({ ...entry, seq }) as JournalEntry);
}

const kinds = (moments: readonly FloorMoment[]) => moments.map((moment) => moment.kind);
const at = (moments: readonly FloorMoment[], kind: FloorMoment['kind']) => moments.find((moment) => moment.kind === kind)?.atMs ?? null;

describe('a sound over a reply, with no words in it', () => {
  // Four seconds of it, as loud as the caller: a television, someone else in the room.
  const noise = journal({ sound: { fromMs: 8_000, ms: 4_000 } });

  it('stops the reply after half a second, with isolation off or soft: loudness decides', () => {
    for (const level of ['off', 'soft'] as const) {
      const { moments } = replayIsolation(noise, level);
      expect(kinds(moments)).toEqual(['paused', 'stopped']);
      expect(at(moments, 'stopped')!).toBeLessThan(8_800);
    }
  });

  it('pauses the reply at medium, and carries it on after 2.5 s with the sound still going: it is not given up', () => {
    const { moments } = replayIsolation(noise, 'medium');
    expect(kinds(moments)).toEqual(['paused', 'carried on']);
    expect(at(moments, 'paused')!).toBeLessThan(8_600);
    const carriedOn = at(moments, 'carried on')!;
    expect(carriedOn).toBeGreaterThanOrEqual(10_500);
    expect(carriedOn).toBeLessThan(10_900);
  });

  it('does not so much as pause the reply at strong', () => {
    expect(replayIsolation(noise, 'strong').moments).toEqual([]);
  });

  it('is nothing at all, from soft up, when it is far quieter than the caller speaks', () => {
    // A tenth of the caller's level, and still over the fixed bar: half a second of it stops a reply today.
    const faint = journal({ sound: { fromMs: 8_000, ms: 1_500, rms: 320 } });
    expect(kinds(replayIsolation(faint, 'off').moments)).toEqual(['paused', 'stopped']);
    for (const level of ['soft', 'medium', 'strong'] as const) expect(replayIsolation(faint, level).moments).toEqual([]);
  });

  it('is judged by loudness at every level until the caller’s own level is known', () => {
    // No caller speech before it: the bar is the fixed one, and a faint sound counts as it does today.
    const faint = journal({ sound: { fromMs: 8_000, ms: 1_500, rms: 320 }, before: false });
    expect(kinds(replayIsolation(faint, 'soft').moments)).toEqual(['paused', 'stopped']);
  });
});

describe('the caller speaking over a reply', () => {
  // Three seconds of speech; its first words arrive 1.3 s after it began, as the transcriber's do.
  const interruption = journal({
    sound: { fromMs: 8_000, ms: 3_000 },
    words: [
      { atMs: 9_300, fromMs: 8_050, toMs: 8_900, text: 'No wait' },
      { atMs: 10_300, fromMs: 8_050, toMs: 9_900, text: 'No wait it is not there' },
    ],
  });

  it('stops the reply by loudness with isolation off, half a second in', () => {
    const { moments } = replayIsolation(interruption, 'off');
    expect(kinds(moments)).toEqual(['paused', 'stopped']);
    expect(at(moments, 'stopped')!).toBeLessThan(8_800);
  });

  it('pauses it at medium, and gives it up when the first words arrive', () => {
    const { moments } = replayIsolation(interruption, 'medium');
    expect(kinds(moments)).toEqual(['paused', 'stopped']);
    expect(at(moments, 'paused')!).toBeLessThan(8_600);
    expect(at(moments, 'stopped')).toBe(9_300);
    expect(moments.at(-1)).toMatchObject({ via: 'words' });
  });

  it('talks through it at strong until the first words arrive, and gives the reply up then', () => {
    const { moments } = replayIsolation(interruption, 'strong');
    expect(kinds(moments)).toEqual(['stopped']);
    expect(at(moments, 'stopped')).toBe(9_300);
  });

  it('waits, for a short interruption, for the words the transcriber settles as the turn ends', () => {
    // "No, wait.": 700 ms. Over before any word is in; its words come when the turn has ended and the transcriber settles.
    const short = journal({ sound: { fromMs: 8_000, ms: 700 }, words: [{ atMs: 10_000, fromMs: 8_050, toMs: 8_650, text: 'No, wait.', final: true }] });
    const medium = replayIsolation(short, 'medium');
    expect(kinds(medium.moments)).toEqual(['paused', 'stopped']);
    expect(medium.moments.at(-1)).toMatchObject({ via: 'words' });
    // The same sound with no words: a cough. The reply carries on from where it paused.
    const cough = replayIsolation(journal({ sound: { fromMs: 8_000, ms: 700 } }), 'medium');
    expect(kinds(cough.moments)).toEqual(['paused', 'carried on']);
    expect(at(cough.moments, 'carried on')!).toBeLessThan(11_000);
  });
});

describe('the replay of a recorded call', () => {
  it('gives, with isolation off, the turns the journal says the call had', () => {
    const entries = journal({ sound: { fromMs: 8_000, ms: 700 } });
    const [off, medium] = replayLevels(entries, ['off', 'medium']);
    expect(off!.level).toBe('off');
    expect(medium!.level).toBe('medium');
    // A made-up journal records no turns or stops of its own: the check says so, and does not pass by default.
    expect(checkAgainstCall(off!, callAsItWent(entries)).same).toBe(false);
    expect(checkAgainstCall(off!, { turns: off!.turns.map((turn) => ({ ...turn })), stops: off!.moments.filter((moment) => moment.kind === 'stopped').map((moment) => moment.atMs) }).same).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/*  Whole simulated calls, at every level                                     */
/* -------------------------------------------------------------------------- */

describe('a whole simulated call, at every level', () => {
  vi.setConfig({ testTimeout: 60_000 });

  for (const level of SOUND_ISOLATION_LEVELS) {
    it(`${level}: a plain tow call still ends in a confirmed lead, and breaks no rule`, async () => {
      const call = await runCascadeCall(PLAIN_TOW, { seed: 1, logs: false, settings: { soundIsolation: level } });
      expect(checkCascadeCall(call, PLAIN_TOW, {}).map(describeCascadeViolation)).toEqual([]);
      expect(call.lead).not.toBeNull();
      expect(call.finalContext.detailsConfirmed).toBe(true);
    });

    it(`${level}: a correction spoken over the read-back is still taken`, async () => {
      const call = await runCascadeCall(CORRECTION_OVER_READ_BACK, { seed: 1, logs: false, settings: { soundIsolation: level } });
      expect(checkCascadeCall(call, CORRECTION_OVER_READ_BACK, {}).map(describeCascadeViolation)).toEqual([]);
      expect(call.lead).not.toBeNull();
    });
  }
});
