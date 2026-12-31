/**
 * What each level of sound isolation (CASCADE_SOUND_ISOLATION,
 * cascade/sound-isolation.ts) would have done on a recorded call. Free and
 * offline: nothing is asked of a transcriber, a model or a voice.
 *
 * A call's journal holds everything the two machines that decide these things
 * were given on the call: the loudness of each frame of the caller's audio,
 * Silero's verdict on each window, Smart Turn's answers, the transcriber's
 * words with where they lie in the audio, and when each reply was sent. They
 * are played again, in the order and at the times they came, through the real
 * machines (kernel/own-turns.ts, kernel/floor.ts) with the level's rules, as
 * the gateway drives them.
 *
 * WHAT IS REAL AND WHAT IS NOT. The caller's side is exactly the call's. The
 * receptionist's side is the call's replies, each begun when it was begun on
 * the call and as long as it was, played at the speed of speech: a reply the
 * level does not stop plays on to its end, one it pauses ends that much
 * later. What the receptionist would have said next, had a reply not been
 * cut, is not made up: later replies still come when the call's did. So the
 * report is true of each sound as it happened, and less so of what follows a
 * place where the level decides differently. With the level off, the replay
 * must give the call's own turns and stops: `checkAgainstCall` says whether
 * it does, and the report is only as good as that.
 */

import { feedGauge, gaugeFloor, newGauge, type GaugeState } from '../../../audio/speech-gauge';
import { isShortCompleteLine } from '../../../cascade/cascade-helpers';
import { VOICE_LOOKBACK_MS, VOICE_P } from '../../../cascade/cascade-constants';
import { isolationBar, isolationRules, type SoundIsolation } from '../../../cascade/sound-isolation';
import type { JournalEntry } from '../../../realtime/journal/call-journal';
import {
  holdPhase,
  initialFloor,
  isCallerSpeaking,
  isCallerTalking,
  isHeld,
  isSounding,
  overlapsWaiting,
  step as floorStep,
  type FloorEffect,
  type FloorEvent,
  type FloorOptions,
  type FloorState,
} from '../../../realtime/kernel/floor';
import { SILERO_WINDOW_MS, callerLevel, initialOwnTurns, stepOwnTurns, type EndedBy, type OpenedBy, type OwnTurnsEffect, type OwnTurnsEvent, type OwnTurnsState } from '../../../realtime/kernel/own-turns';

const FRAME_MS = 20;

/** A reply as the call sent it. */
interface SentReply {
  id: string;
  at: number;
  ms: number;
  text: string;
  /** A recording (the greeting, a filler): it starts at once, and the floor is not asked. */
  recorded: boolean;
}

export interface ReplayedTurn {
  /** Where it begins and where its last speech ends, in the caller's audio (ms from the call's first frame). */
  fromMs: number;
  lastSpeechMs: number;
  /** When it was ended, on the same clock. */
  endedMs: number;
  openedBy: OpenedBy;
  endedBy: EndedBy;
  words: string;
}

export type FloorMoment =
  | { kind: 'paused'; atMs: number; reply: string }
  | { kind: 'carried on'; atMs: number; reply: string; pausedMs: number | null; via: string }
  | { kind: 'stopped'; atMs: number; reply: string; heard: string; via: string; voicedMs: number; loudestRms: number; bar: number };

export interface IsolationReplay {
  level: SoundIsolation;
  turns: ReplayedTurn[];
  moments: FloorMoment[];
  /** The caller's level as the turn detector learned it (16-bit RMS), and the bar the level made of it, at the call's end. */
  callerRms: number | null;
  bar: number | null;
  /** Where in the audio each question to Smart Turn was asked, by its number. */
  askedAt: ReadonlyMap<number, number>;
}

const data = (entry: JournalEntry): Record<string, unknown> => (entry.data ?? {}) as Record<string, unknown>;
const num = (value: unknown, otherwise = 0): number => (typeof value === 'number' && Number.isFinite(value) ? value : otherwise);

/** The words of a reply up to `share` of the way through it: about what the caller had heard of it. */
function heardOf(text: string, share: number): string {
  const words = text.split(/\s+/).filter(Boolean);
  return words.slice(0, Math.round(words.length * Math.min(1, Math.max(0, share)))).join(' ');
}

/** The replies the call sent, from the audio that went out to the line: when each began and how long it was. */
function sentReplies(entries: readonly JournalEntry[]): SentReply[] {
  const texts = new Map<string, string>();
  const recorded = new Set<string>();
  let fillers = 0;
  const byItem = new Map<string, SentReply>();
  for (const entry of entries) {
    const d = data(entry);
    if (entry.dir !== 'out') continue;
    if (entry.source === 'voice' && entry.name === 'speak') texts.set(String(d.id), `${texts.get(String(d.id)) ?? ''} ${String(d.text ?? '')}`.trim());
    else if (entry.source === 'cascade' && entry.name === 'recorded line') {
      const id = d.kind === 'greeting' ? 'greeting' : String(d.id);
      texts.set(id, String(d.text ?? ''));
      recorded.add(id);
    } else if (entry.source === 'cascade' && entry.name === 'filler' && d.text) {
      fillers += 1;
      texts.set(`filler-${fillers}`, String(d.text));
      recorded.add(`filler-${fillers}`);
    } else if (entry.source === 'twilio' && entry.name === 'media') {
      const id = String(d.item ?? '');
      const reply = byItem.get(id) ?? { id, at: entry.t, ms: 0, text: '', recorded: false };
      reply.ms += num(d.bytes) / 8;
      byItem.set(id, reply);
    }
  }
  return [...byItem.values()].map((reply) => ({ ...reply, text: texts.get(reply.id) ?? reply.id, recorded: recorded.has(reply.id) || reply.id.startsWith('filler') || reply.id === 'greeting' }));
}

/**
 * Plays the call again at `level`. `entries`: the journal's, in order.
 */
export function replayIsolation(entries: readonly JournalEntry[], level: SoundIsolation, options: { askedAt?: ReadonlyMap<number, number> } = {}): IsolationReplay {
  const rules = isolationRules(level);
  const floorOptions: FloorOptions = rules.wordsToStop ? { wordsToStop: true, ...(rules.wordsToPause ? { wordsToPause: true } : {}) } : {};
  const replies = sentReplies(entries);
  const firstFrame = entries.find((entry) => entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media');
  const t0 = firstFrame?.t ?? 0;
  /** The transcriber's clock begins at the first audio it was sent. */
  const opened = entries.find((entry) => entry.source === 'stt' && entry.name === 'socketOpen');
  const sttOffset = opened ? num(data(opened).keepFromMs, num(data(opened).queuedFromMs)) : 0;

  let floor: FloorState = initialFloor();
  let own: OwnTurnsState = initialOwnTurns();
  let ear: GaugeState = newGauge();
  let audioMs = 0;
  let now = t0;
  let action: string | null = null;
  const silero: Array<{ endMs: number; p: number }> = [];
  const frames: Array<{ atMs: number; voiced: boolean; db: number; playing: boolean }> = [];
  const placed: Array<{ fromMs: number; toMs: number; text: string; final: boolean }> = [];
  const timers = new Map<string, number>();
  const turns: ReplayedTurn[] = [];
  const moments: FloorMoment[] = [];
  let turnCount = 0;
  /** How far the transcriber had reported: its results, and its own account once a second (the gateway reads it live, so a turn may end by its words up to a second sooner on a call than here). */
  let heardToMs: number | undefined;
  /**
   * Smart Turn's answers are the call's, each to a question the call asked. A level that hears speech in other places
   * asks its questions under other numbers: an answer goes to the question asked at the same place in the audio.
   */
  const asksOnCall = options.askedAt ?? new Map<number, number>();
  const askHere = new Map<number, number>();

  // The line: what is still to be heard of the replies sent, in order; and whether it is held.
  let queue: Array<{ reply: SentReply; leftMs: number }> = [];
  let paused = false;
  let pausedAt: number | null = null;
  let playedTo = t0;
  let nextReply = 0;
  const playing = () => queue.length > 0;
  const speaking = () => queue[0]?.reply.text ?? '';
  /** A reply is being made: between its first words going to the voice and its first audio. */
  const making: Array<{ from: number; to: number }> = [];
  {
    const asked = new Map<string, number>();
    for (const entry of entries) if (entry.dir === 'out' && entry.source === 'voice' && entry.name === 'speak' && !asked.has(String(data(entry).id))) asked.set(String(data(entry).id), entry.t);
    for (const reply of replies) if (asked.has(reply.id)) making.push({ from: asked.get(reply.id)!, to: reply.at });
  }
  const responding = () => making.some((one) => now >= one.from && now < one.to);

  const advance = (to: number): void => {
    let ms = to - playedTo;
    playedTo = to;
    if (paused) return;
    while (ms > 0 && queue.length > 0) {
      const head = queue[0]!;
      const taken = Math.min(ms, head.leftMs);
      head.leftMs -= taken;
      ms -= taken;
      if (head.leftMs <= 0) queue.shift();
    }
  };

  const bar = (): number | null => isolationBar(rules, callerLevel(own));

  const toFloor = (event: FloorEvent): void => {
    const next = floorStep(floor, event, floorOptions);
    floor = next.state;
    for (const effect of next.effects) afterFloor(effect);
  };

  const afterFloor = (effect: FloorEffect): void => {
    switch (effect.type) {
      case 'timer.arm':
        timers.set(effect.name, now + effect.ms);
        return;
      case 'timer.clear':
        timers.delete(effect.name);
        return;
      case 'playback.pause':
        if (!paused && playing()) {
          paused = true;
          pausedAt = now;
          moments.push({ kind: 'paused', atMs: now - t0, reply: speaking() });
        } else paused = true;
        return;
      case 'playback.resume': {
        const left = queue.reduce((sum, item) => sum + item.leftMs, 0);
        paused = false;
        toFloor({ type: 'resume.done', at: now, resumedMs: left });
        return;
      }
      case 'playback.stop': {
        const stopped = queue.map((item) => {
          const received = Math.round(item.reply.ms * 8);
          return { text: item.reply.text, bytesPlayed: Math.round((item.reply.ms - item.leftMs) * 8), bytesReceived: received, readBack: false };
        });
        queue = [];
        paused = false;
        pausedAt = null;
        toFloor({ type: 'stop.done', at: now, stopped });
        return;
      }
      case 'trail': {
        const payload = effect.payload as Record<string, unknown>;
        if (effect.event === 'AI_INTERRUPTED') {
          moments.push({ kind: 'stopped', atMs: now - t0, reply: String(payload.text ?? ''), heard: String(payload.heard ?? ''), via: String(payload.via), voicedMs: num(payload.voicedMs), loudestRms: num(payload.loudestRms), bar: num(payload.minVoicedRms) });
        } else if (effect.event === 'HOLD_RESUMED' && pausedAt !== null) {
          moments.push({ kind: 'carried on', atMs: now - t0, reply: speaking(), pausedMs: now - pausedAt, via: String(payload.via) });
          pausedAt = null;
        }
        return;
      }
      case 'settle.due':
        toFloor({ type: 'settle', at: now });
        return;
      case 'overlap.due':
        toFloor({ type: 'overlap.check', at: now, waited: effect.waited, playing: playing(), responding: responding(), toolsRunning: false, wordsKnown: true });
        return;
      case 'idle.check':
        if (overlapsWaiting(floor)) toFloor({ type: 'overlap.check', at: now, waited: false, playing: playing(), responding: responding(), toolsRunning: false, wordsKnown: true });
        return;
      default:
        return;
    }
  };

  const wordsBetween = (fromMs: number, toMs: number): string => {
    // The latest wording of each stretch: a settled result takes the place of the running ones it covers.
    const kept: typeof placed = [];
    for (const one of placed) {
      if (one.toMs < fromMs - 200 || one.fromMs > toMs + 300) continue;
      for (let i = kept.length - 1; i >= 0; i -= 1) if (kept[i]!.fromMs >= one.fromMs - 200 && !(kept[i]!.final && !one.final && kept[i]!.toMs <= one.fromMs)) kept.splice(i, 1);
      kept.push(one);
    }
    return kept.map((one) => one.text).join(' ').trim();
  };

  const toOwn = (event: OwnTurnsEvent): void => {
    const next = stepOwnTurns(own, event, rules.wordlessEndMs !== null ? { holdMs: 650, wordlessEndMs: rules.wordlessEndMs } : { holdMs: 650 });
    own = next.state;
    for (const effect of next.effects) afterOwn(effect);
  };

  const afterOwn = (effect: OwnTurnsEffect): void => {
    if (effect.type === 'ask') askHere.set(effect.atMs, effect.id);
    else if (effect.type === 'speech.started') toFloor({ type: 'speech.started', at: now, playing: playing(), responding: responding() });
    else if (effect.type === 'speech.stopped') toFloor({ type: 'speech.stopped', at: now, durationMs: effect.durationMs, talkedOverMs: 1_500 });
    else if (effect.type === 'end') {
      turnCount += 1;
      turns.push({ fromMs: effect.fromMs, lastSpeechMs: effect.lastSpeechMs, endedMs: effect.atMs, openedBy: effect.openedBy, endedBy: effect.endedBy, words: '' });
      toFloor({ type: 'caller.turn', at: now, key: `t${turnCount}` });
    }
  };

  const fireTimers = (to: number): void => {
    for (;;) {
      const due = [...timers.entries()].filter(([, at]) => at <= to).sort((a, b) => a[1] - b[1])[0];
      if (!due) return;
      timers.delete(due[0]);
      advance(due[1]);
      now = due[1];
      toFloor({ type: 'timer.fired', at: now, name: due[0], ...(rules.wordsToStop ? { gathering: own.open !== null } : {}) });
    }
  };

  const startReplies = (to: number): void => {
    while (nextReply < replies.length && replies[nextReply]!.at <= to) {
      const reply = replies[nextReply]!;
      nextReply += 1;
      advance(reply.at);
      now = reply.at;
      // As the gateway does with a reply's first audio: one that begins while the caller is talking is the floor's to hold.
      if (!reply.recorded) {
        const talkingNow = isCallerTalking(floor) || isSounding(floor);
        if ((talkingNow && (!isHeld(floor) || holdPhase(floor) === 'watching')) || (!talkingNow && isCallerSpeaking(floor) && holdPhase(floor) === null)) toFloor({ type: 'reply.begins', at: now });
      }
      queue.push({ reply, leftMs: reply.ms });
    }
  };

  for (const entry of entries) {
    if (entry.dir !== 'in') {
      if (entry.dir === 'out') continue;
    }
    if (entry.t < t0) continue;
    fireTimers(entry.t);
    startReplies(entry.t);
    const wasPlaying = playing();
    advance(entry.t);
    now = entry.t;
    if (wasPlaying && !playing() && overlapsWaiting(floor)) toFloor({ type: 'overlap.check', at: now, waited: false, playing: false, responding: responding(), toolsRunning: false, wordsKnown: true });
    const d = data(entry);

    if (entry.source === 'result' && entry.name === 'callSession.applyIntakeOperation') {
      const state = ((d.value as Record<string, unknown> | undefined)?.output as Record<string, unknown> | undefined)?.state as Record<string, unknown> | undefined;
      if (state && typeof state.nextAction === 'string') action = state.nextAction;
    } else if (entry.source === 'twilio' && entry.name === 'media') {
      const rms = num(d.rms);
      const atMs = audioMs;
      audioMs += FRAME_MS;
      const latest = silero.at(-1);
      const voice = !latest || atMs - latest.endMs > 2 * VOICE_LOOKBACK_MS ? undefined : silero.some((one) => one.endMs >= atMs - VOICE_LOOKBACK_MS && one.p >= VOICE_P);
      const level = bar();
      toFloor({ type: 'frame', at: now, rms, ms: FRAME_MS, playing: playing(), ...(voice === undefined ? {} : { voice }), ...(level === null ? {} : { bar: level }) });
      const heard = feedGauge(ear, voice === false ? Math.min(rms, gaugeFloor(ear)) : rms, FRAME_MS, level === null ? undefined : Math.max(ear.minVoicedRms, level));
      ear = heard.gauge;
      frames.push({ atMs, voiced: heard.voiced, db: rms > 0 ? 20 * Math.log10(rms / 32_768) : -90, playing: playing() });
      if (frames.length > 100) frames.shift();
    } else if (entry.source === 'turns' && entry.name === 'window') {
      const endMs = num(d.endMs);
      const p = num(d.p);
      silero.push({ endMs, p });
      if (silero.length > 12) silero.shift();
      const from = endMs - SILERO_WINDOW_MS;
      const under = frames.filter((kept) => kept.atMs + FRAME_MS > from && kept.atMs < endMs);
      toOwn({ type: 'window', endMs, probability: p, playing: under.some((kept) => kept.playing), gaugeVoiced: under.some((kept) => kept.voiced), peakDb: under.length > 0 ? Math.max(...under.map((kept) => kept.db)) : -90, action, ...(rules.wordlessEndMs !== null && heardToMs !== undefined ? { heardToMs } : {}) });
    } else if (entry.source === 'turns' && entry.name === 'smartTurn') {
      const askedAt = options.askedAt ? asksOnCall.get(num(d.id)) : undefined;
      const id = options.askedAt ? (askedAt === undefined ? undefined : askHere.get(askedAt)) : num(d.id);
      if (id !== undefined) toOwn({ type: 'answer', id, probability: num(d.probability), complete: Boolean(d.complete), atMs: audioMs });
    } else if (entry.source === 'stt' && entry.name === 'health') {
      if (typeof d.heardMs === 'number') heardToMs = Math.max(heardToMs ?? 0, d.heardMs + sttOffset);
    } else if (entry.source === 'stt' && (entry.name === 'onInterimTranscript' || entry.name === 'onSettledSegment')) {
      const text = String(d.text ?? '').trim();
      if (!text) continue;
      const meta = (d.meta ?? {}) as { startMs?: number; endMs?: number; words?: Array<{ startMs: number; endMs: number }> };
      const words = meta.words ?? [];
      const fromMs = (words[0]?.startMs ?? num(meta.startMs, audioMs - 600)) + sttOffset;
      const toMs = (words.at(-1)?.endMs ?? num(meta.endMs, audioMs - 300)) + sttOffset;
      const final = entry.name === 'onSettledSegment';
      if (typeof meta.endMs === 'number') heardToMs = Math.max(heardToMs ?? 0, meta.endMs + sttOffset);
      placed.push({ fromMs, toMs, text, final });
      toOwn({ type: 'words', fromMs, toMs, atMs: audioMs, ...(final && isShortCompleteLine(text) ? { short: true } : {}) });
      if (rules.wordsToStop) toFloor({ type: 'words', at: now, spokenAt: now - Math.max(0, audioMs - toMs) });
    }
  }

  for (const turn of turns) turn.words = wordsBetween(turn.fromMs, turn.lastSpeechMs);
  const levelDb = callerLevel(own);
  return { level, turns, moments, callerRms: levelDb === null ? null : Math.round(32_768 * 10 ** (levelDb / 20)), bar: bar(), askedAt: new Map([...askHere].map(([atMs, id]) => [id, atMs])) };
}

/** Every level's replay of one call. Off first: it is the check against the call, and says where the call asked Smart Turn each of its questions. */
export function replayLevels(entries: readonly JournalEntry[], levels: readonly SoundIsolation[]): IsolationReplay[] {
  const off = replayIsolation(entries, 'off');
  return [off, ...levels.filter((level) => level !== 'off').map((level) => replayIsolation(entries, level, { askedAt: off.askedAt }))];
}

/* -------------------------------------------------------------------------- */
/*  The call as it went, to hold the replay against                           */
/* -------------------------------------------------------------------------- */

export interface CallAsItWent {
  turns: Array<{ fromMs: number; lastSpeechMs: number; endedBy: string; openedBy: string }>;
  /** When each reply was stopped, in ms from the call's first frame. */
  stops: number[];
}

export function callAsItWent(entries: readonly JournalEntry[]): CallAsItWent {
  const t0 = entries.find((entry) => entry.dir === 'in' && entry.source === 'twilio' && entry.name === 'media')?.t ?? 0;
  const turns: CallAsItWent['turns'] = [];
  const stops: number[] = [];
  for (const entry of entries) {
    const d = data(entry);
    if (entry.dir === 'out' && entry.source === 'cascade' && entry.name === 'turn') turns.push({ fromMs: num(d.fromMs), lastSpeechMs: num(d.lastSpeechMs), endedBy: String(d.endedBy), openedBy: String(d.openedBy) });
    // A reply stopped before any of it was heard had no audio on the line: there is nothing of it to replay.
    const args = d.args as { type?: string; payload?: { heardMs?: number } } | undefined;
    if (entry.dir === 'out' && entry.name === 'callSession.logCallEvent' && args?.type === 'AI_INTERRUPTED' && num(args.payload?.heardMs) > 0) stops.push(entry.t - t0);
  }
  return { turns, stops };
}

/** Whether the replay with isolation off gives the call's own turns and stops: what makes the other levels' replays worth reading. */
export function checkAgainstCall(off: IsolationReplay, call: CallAsItWent): { same: boolean; differences: string[] } {
  const differences: string[] = [];
  if (off.turns.length !== call.turns.length) differences.push(`${off.turns.length} turns replayed, ${call.turns.length} on the call`);
  off.turns.forEach((turn, i) => {
    const was = call.turns[i];
    if (was && (Math.abs(turn.fromMs - was.fromMs) > 40 || Math.abs(turn.lastSpeechMs - was.lastSpeechMs) > 40 || turn.endedBy !== was.endedBy)) {
      differences.push(`turn ${i + 1}: replayed ${turn.fromMs}-${turn.lastSpeechMs} ms by ${turn.endedBy}, on the call ${was.fromMs}-${was.lastSpeechMs} ms by ${was.endedBy}`);
    }
  });
  const stops = off.moments.filter((moment) => moment.kind === 'stopped').map((moment) => moment.atMs);
  if (stops.length !== call.stops.length) differences.push(`${stops.length} replies stopped in the replay, ${call.stops.length} on the call`);
  stops.forEach((at, i) => {
    const was = call.stops[i];
    if (was !== undefined && Math.abs(at - was) > 150) differences.push(`stop ${i + 1}: replayed at ${at} ms, on the call at ${was} ms`);
  });
  return { same: differences.length === 0, differences };
}

/* -------------------------------------------------------------------------- */
/*  The report                                                                */
/* -------------------------------------------------------------------------- */

const clock = (ms: number): string => {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
};
const short = (text: string, most = 70): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text);

export function describeIsolation(replays: readonly IsolationReplay[], call: CallAsItWent): string {
  const lines: string[] = [];
  const off = replays.find((replay) => replay.level === 'off');
  if (off) {
    const check = checkAgainstCall(off, call);
    lines.push(check.same ? 'Replay check: with isolation off, the replay gives the same turns and the same stopped replies as the call itself.' : 'Replay check: with isolation off, the replay does NOT give the call as it went. Read the rest with that in mind:');
    for (const difference of check.differences) lines.push(`  - ${difference}`);
    lines.push('');
  }
  for (const replay of replays) {
    lines.push(`== ${replay.level} ==`);
    if (replay.callerRms !== null) lines.push(`Caller's usual level ${replay.callerRms}; a sound must reach ${replay.bar ?? 'the fixed bar (250)'} to count as theirs.`);
    lines.push('Replies:');
    if (replay.moments.length === 0) lines.push('  no reply was paused or stopped');
    for (const moment of replay.moments) {
      if (moment.kind === 'paused') lines.push(`  ${clock(moment.atMs)}  paused    "${short(moment.reply)}"`);
      else if (moment.kind === 'carried on') lines.push(`  ${clock(moment.atMs)}  carried on after ${moment.pausedMs === null ? 'no pause' : `${(moment.pausedMs / 1000).toFixed(1)} s`} (${moment.via})`);
      else lines.push(`  ${clock(moment.atMs)}  STOPPED   after "${short(moment.heard)}" (by ${moment.via}; ${moment.voicedMs} ms of sound over a bar of ${moment.bar}, loudest ${moment.loudestRms})`);
    }
    lines.push('Turns:');
    for (const turn of replay.turns) {
      lines.push(`  ${clock(turn.fromMs)} to ${clock(turn.lastSpeechMs)}, ended ${clock(turn.endedMs)} by ${turn.endedBy} (${((turn.endedMs - turn.lastSpeechMs) / 1000).toFixed(1)} s after its last speech): ${turn.words ? `"${short(turn.words, 90)}"` : 'no words'}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
