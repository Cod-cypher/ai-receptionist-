/**
 * The journal of one live call: everything the voice gateway received and
 * everything it did, in order, with the time of each.
 *
 * `call_events` records what the gateway decided. It cannot say what the
 * gateway was given, so a fault seen on a real call could be reasoned about
 * but never run again. The gateway is deterministic given its inputs and the
 * clock; with the inputs kept, a call can be replayed exactly, on a laptop,
 * in milliseconds, at no cost, and a fault becomes a permanent test.
 *
 * No audio is kept. The gateway's decisions need only how loud each frame of
 * the caller's audio was and how many bytes each piece of the reply held.
 *
 * A journal is a list of entries. Each is either an input (`dir: 'in'`,
 * something that reached the gateway) or an output (`dir: 'out'`, something
 * the gateway did). The vocabulary, by `source` and `name`:
 *
 * INPUTS
 *
 *   twilio   start     { streamSid, callSid, customParameters }   the `token` parameter is left out
 *            media     { bytes, rms }                              one caller frame: its length and loudness
 *            mark      { name }                                    playback reached a mark
 *            stop      {}
 *            close     {}                                          the socket closed
 *            error     { message }
 *
 *   model    one entry per `RealtimeConversationCallbacks` callback, named as the callback:
 *            onSpeechStarted     { meta? }
 *            onSpeechStopped     { durationMs, meta? }
 *            onCallerTurn        { itemId }
 *            onCallerTranscript  { itemId, text, meta? }
 *            onResponseStarted   { responseId, requested, reason?, tag? }
 *            onToolCallStarted   { responseId, name }
 *            onAudio             { itemId, bytes }
 *            onSpokenText        { itemId, text }
 *            onResponseDone      { response }                      the `RealtimeResponseSummary`
 *            onUsage             { kind, usage }
 *            onError             { message }
 *            onClose             {}
 *
 *   stt      one entry per `SttSessionCallbacks` callback of the live transcriber, named as the callback:
 *            onInterimTranscript { text, meta? }      onSettledSegment { text, meta? }
 *            onFinalTranscript   { text, confidence?, meta? }
 *            onSpeechStarted { meta? }  onUtteranceEnd { meta? }  onError { message }  onClose {}
 *            and `opened {}` / `openFailed { message }` for the session itself
 *
 * `meta`: WHAT THE PROVIDER SAID BESIDE WHAT THE CALL USES
 *
 * Each provider says more of the caller's speech than the call acts on, and
 * that used to be dropped as it arrived. It is written with the entry it
 * came with, as the provider gave it, so the two transcribers can be set
 * side by side after a call: their words, how sure each was, where in the
 * audio each places them, and when each answered. Nothing in a call reads
 * `meta`, and the gateway hands on what it handed on before: a call runs the
 * same with it or without, and a journal made before it was kept has none
 * and replays as it did. Every field is there only when the provider gave it.
 *
 *   model    onSpeechStarted     meta { audioStartMs, itemId }
 *            onSpeechStopped     meta { audioStartMs, audioEndMs, itemId }
 *            onCallerTranscript  meta { status: 'completed' | 'failed', raw?, contentIndex?, error? }
 *                                `text` is still the words the call takes; `raw` is the transcript
 *                                as sent, when it is not those words to the letter.
 *            (`CallerSpeechTiming`, `CallerTranscriptMeta` in openai-realtime-conversation.ts)
 *
 *   stt      onInterimTranscript, onSettledSegment, onFinalTranscript
 *                                meta { confidence, startMs, endMs, isFinal, speechFinal, fromFinalize,
 *                                       words: [{ word, startMs, endMs, confidence }] }
 *            onSpeechStarted, onUtteranceEnd   meta { atMs }
 *            (`SttResultMeta`, `SttMomentMeta` in stt-provider.interface.ts)
 *
 * THREE CLOCKS. An entry's `t` is when it reached the gateway, by the
 * gateway's clock: the arrival time, for every entry of either provider.
 * `audioStartMs` / `audioEndMs` count the audio the realtime session was
 * sent, from the first byte it was sent. `startMs` / `endMs` / `atMs` count
 * the audio the live transcriber was sent, from the first byte it was sent.
 * The two services are fed the same frames, but each starts counting where
 * its own stream starts, and neither says when that was: the two are not one
 * clock and are not to be subtracted from each other. What ties them is the
 * call's own audio: the `twilio media` entries give how much of it had
 * arrived by any `t` (caller-audio.ts reads positions from them).
 *
 *   timer    { }  named for the timer that fired: start, limit, stall, retry,
 *            unfinished, wordsWait, filler, deferred, end, hold, noInput, line.
 *            An observation, not a driver: on replay the clock fires the
 *            timers, and these entries show whether it fired the same ones.
 *
 *   result   { of, value } or { of, error }   what a collaborator returned.
 *            `of` is the `seq` of the `call` output it answers; the name is
 *            that call's name.
 *
 * OUTPUTS
 *
 *   twilio   media { item, bytes }    mark { name }    clear {}    close {}
 *
 *   model    one entry per `RealtimeConversation` method, named as the method:
 *            requestResponse     { request }
 *            submitToolResults   { results, note?, request? }      `request: null` is kept as null
 *            addNote             { text, pinned }
 *            addAssistantMessage { text }
 *            cancelResponse      { keepQueued }
 *            truncate            { itemId, audioEndMs }
 *            close               {}
 *            `appendAudio` is not journalled: every caller frame is forwarded, so `twilio media` says it.
 *
 *   call     { args }   a call to a collaborator, named `<collaborator>.<method>`:
 *            callSession.applyIntakeOperation { op, meta? }
 *            callSession.logCallEvent         { type, payload }
 *            callSession.appendAiTranscriptLine, callSession.handleEvent,
 *            callSession.judgeReply, callSession.judgeCallerLine,
 *            gate.admit, businessConfig.load, judge.judgeOverlap,
 *            greetings.get, greetings.record, fillers.next
 *            The business and call ids are in the header and left out of `args`.
 *
 * Buffers never enter a journal: `toJournalData` turns each into `{ bytes }`.
 */

export const JOURNAL_VERSION = 1;

/** `text` and `voice`: the cascade pipeline's text model and voice (VOICE_PIPELINE=cascade). */
export type JournalInputSource = 'twilio' | 'model' | 'stt' | 'timer' | 'result' | 'turns' | 'text' | 'voice';
/** `cascade`: the cascade pipeline's own marks (a turn begun, its words, a sentence refused, its timing). */
export type JournalOutputTarget = 'twilio' | 'model' | 'call' | 'text' | 'voice' | 'cascade';

export interface JournalEntry {
  /** Position in the journal, from 0. Entries with the same `t` happened in this order. */
  seq: number;
  /** When, in milliseconds since the epoch, by the gateway's clock. */
  t: number;
  dir: 'in' | 'out';
  /** Where an input came from, or where an output went. */
  source: JournalInputSource | JournalOutputTarget;
  name: string;
  data: unknown;
}

/** What a replay needs to build a gateway like the one that took the call. */
export interface JournalSettings {
  /** How long the first reply to a turn waited for the caller's words. */
  wordsWaitMs: number;
  speakFirst: boolean;
  /** Whether a live transcriber listened beside the session. */
  liveWords: boolean;
  /** Whether recorded filler lines were available. */
  fillers: boolean;
  /** Whether a stream gate checked the stream. */
  gate: boolean;
  /** Whether recorded greetings were available. */
  greetings: boolean;
  /** Whether a judge of overlapping speech was present. */
  judge: boolean;
  /** Whose words the call kept for each caller turn (AI_REALTIME_TRANSCRIPT). Absent: the session's own, as before it could be set. */
  transcript?: 'deepgram';
  /** The wait after an answer to a question people think over (AI_REALTIME_PATIENCE_MS). Absent: none. */
  patienceMs?: number;
  /** A name that did not come through was asked to be spelled (AI_REALTIME_SPELL_NAME=on). Absent: saved as heard. */
  spellNames?: true;
  /** How strongly sound that is not the caller was ignored (CASCADE_SOUND_ISOLATION). Absent: off. */
  soundIsolation?: 'soft' | 'medium' | 'strong';
  /** Silero VAD and Smart Turn listened in shadow (AI_REALTIME_TURN_MODELS=shadow). Absent: they did not. */
  turnModels?: 'shadow';
  /** The gateway ended the caller's turns itself (AI_REALTIME_ENDPOINT=own): Silero's windows and Smart Turn's answers are inputs (`turns`). Absent: OpenAI's detector did. */
  endpoint?: 'own';
  /** The call ran on the cascade pipeline (VOICE_PIPELINE=cascade). Absent: the realtime one. */
  pipeline?: 'cascade';
}

export interface JournalHeader {
  journal: typeof JOURNAL_VERSION;
  /** Null for a stream that never named its call. */
  callId: string | null;
  businessId: string | null;
  startedAt: number;
  settings: JournalSettings;
}

export interface ParsedJournal {
  header: JournalHeader;
  entries: JournalEntry[];
}

/** The same value with every Buffer replaced by its length, and nothing JSON cannot hold. */
export function toJournalData(value: unknown, depth = 0): unknown {
  if (value === undefined || value === null) return value ?? null;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { bytes: value.length };
  if (value instanceof Error) return { message: value.message };
  if (typeof value === 'function' || typeof value === 'symbol') return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return value;
  if (depth > 12) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => toJournalData(item, depth + 1));
  if (value instanceof Map) return toJournalData(Object.fromEntries(value), depth + 1);
  if (value instanceof Set) return toJournalData([...value], depth + 1);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || typeof item === 'function') continue;
    out[key] = toJournalData(item, depth + 1);
  }
  return out;
}

/** One call's journal, in memory while the call is live. */
export class CallJournal {
  readonly entries: JournalEntry[] = [];
  readonly header: JournalHeader;

  constructor(
    settings: JournalSettings,
    private readonly now: () => number = Date.now,
  ) {
    this.header = { journal: JOURNAL_VERSION, callId: null, businessId: null, startedAt: this.now(), settings };
  }

  /** Once the stream has said which call it carries. */
  identify(businessId: string, callId: string): void {
    this.header.businessId = businessId;
    this.header.callId = callId;
  }

  /** Something reached the gateway. Returns the entry's `seq`. */
  input(source: JournalInputSource, name: string, data: unknown = {}): number {
    return this.add('in', source, name, data);
  }

  /** The gateway did something. Returns the entry's `seq`. */
  output(target: JournalOutputTarget, name: string, data: unknown = {}): number {
    return this.add('out', target, name, data);
  }

  /**
   * A call to a collaborator and, when it settles, what came back. The
   * promise returned behaves exactly as the work's own: same value, same
   * rejection, settled no later.
   */
  call<T>(name: string, args: unknown, work: () => Promise<T>): Promise<T> {
    const of = this.output('call', name, { args });
    let pending: Promise<T>;
    try {
      pending = work();
    } catch (error) {
      this.input('result', name, { of, error: describeError(error) });
      throw error;
    }
    return pending.then(
      (value) => {
        this.input('result', name, { of, value });
        return value;
      },
      (error: unknown) => {
        this.input('result', name, { of, error: describeError(error) });
        throw error;
      },
    );
  }

  /** The same, for a collaborator that answers at once. */
  callSync<T>(name: string, args: unknown, work: () => T): T {
    const of = this.output('call', name, { args });
    try {
      const value = work();
      this.input('result', name, { of, value });
      return value;
    } catch (error) {
      this.input('result', name, { of, error: describeError(error) });
      throw error;
    }
  }

  private add(dir: 'in' | 'out', source: JournalEntry['source'], name: string, data: unknown): number {
    const seq = this.entries.length;
    this.entries.push({ seq, t: this.now(), dir, source, name, data: toJournalData(data) });
    return seq;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A journal as text: the header on the first line, then one entry per line. */
export function serializeJournal(journal: Pick<CallJournal, 'header' | 'entries'>): string {
  const lines = [JSON.stringify(journal.header)];
  for (const entry of journal.entries) lines.push(JSON.stringify(entry));
  return `${lines.join('\n')}\n`;
}

export function parseJournal(text: string): ParsedJournal {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) throw new Error('An empty journal');
  const header = JSON.parse(lines[0]!) as JournalHeader;
  if (header.journal !== JOURNAL_VERSION) throw new Error(`A journal of version ${String(header.journal)}; this code reads version ${JOURNAL_VERSION}`);
  return { header, entries: lines.slice(1).map((line) => JSON.parse(line) as JournalEntry) };
}

export const inputs = (entries: readonly JournalEntry[]): JournalEntry[] => entries.filter((entry) => entry.dir === 'in');
export const outputs = (entries: readonly JournalEntry[]): JournalEntry[] => entries.filter((entry) => entry.dir === 'out');

/** Where finished journals go. The gateway hands each call's journal over once, at teardown. */
export interface JournalSink {
  /**
   * Whether the call's audio is to be handed over with each journal
   * (CALL_JOURNAL_AUDIO=on). Without it the gateway keeps no audio at all.
   */
  readonly keepsAudio?: boolean;
  /**
   * For a sink that keeps audio, both raw 8 kHz mu-law. `callerAudio`: the
   * caller's side of the call as Twilio sent it. `receptionistAudio`: every
   * frame sent to Twilio, in the order sent and with nothing between them;
   * the journal says when each was sent (receptionist-audio.ts).
   */
  write(journal: CallJournal, callerAudio?: Buffer, receptionistAudio?: Buffer): void | Promise<void>;
}

/** Injection token for the sink. Not provided: the gateway keeps no journal. */
export const CALL_JOURNAL_SINK = Symbol('CALL_JOURNAL_SINK');

/** Keeps journals in memory: for tests, the simulator and the fuzzer. */
export class MemoryJournalSink implements JournalSink {
  readonly journals: CallJournal[] = [];

  write(journal: CallJournal): void {
    this.journals.push(journal);
  }

  get last(): CallJournal | undefined {
    return this.journals.at(-1);
  }
}
