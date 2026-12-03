/**
 * Runs a recorded call through the voice gateway again, and says whether the
 * gateway did the same things.
 *
 * A journal (`journal/call-journal.ts`) holds everything a call received and
 * everything the gateway did. The gateway decides from its inputs and the
 * clock and nothing else, so a gateway built like the recorded one, given
 * the same inputs at the same times, must produce the same outputs. Here
 * Twilio, the model, the live transcriber and the backend are stubs that
 * know nothing but the journal: they hand its inputs back and make no
 * decision of their own.
 *
 * WHEN EACH INPUT IS GIVEN
 *
 * The journal gives the order of entries and the time of each. It does not
 * say which entries were written in one turn of the event loop. So an input
 * is given at its place in the journal: once the replay has written every
 * entry the recording has before it, and not later.
 *
 *  - From outside the gateway's code, as soon as that place is reached. Two
 *    inputs with nothing between them in the recording are given one straight
 *    after the other; otherwise the gateway's promises are let run first.
 *  - A promise the gateway is waiting on (a backend result, the transcriber
 *    opening) is settled at its place too: at once when the recording has it
 *    at the same instant as the entry before it, as a fake that answers at
 *    once does, and from outside when time passed first.
 *  - If the gateway is about to write an entry where the recording has an
 *    input, the input is given first. On the recorded call it came in the
 *    middle of the gateway's own work, and it does again.
 *  - A socket that answers inside a call made to it does so here: the close
 *    that a fake socket reports from inside `close()`, and the marks a fake
 *    player reports from inside a `clear`.
 *
 * THE CLOCK
 *
 * `Date` is vitest's fake, set to the time of each input as it is given, and
 * to the recorded time of each entry as the gateway writes it. Timers are
 * kept here and not by vitest: on a real call a timer fires a few
 * milliseconds after it is due, and a clock that fired it on the dot would
 * part from the recording at once. A timer fires when the journal says one
 * fired. One the recording never fired is fired when it falls due, so that
 * it shows as a difference.
 *
 * WHERE A REPLAY IS EXACT, AND WHERE IT CANNOT BE
 *
 * A call recorded on a faked clock (a test, a simulated call, the fuzzer)
 * replays entry for entry, to the millisecond. The journal leaves three
 * things unsaid, and each is a place where a replay can part from a
 * recording without the gateway having changed:
 *
 *  - When the clock was read. The gateway reads `Date.now()` in the middle
 *    of its work, between two entries. On a real clock the millisecond can
 *    turn over between an entry and the read after it; here the read gets
 *    the entry's time. The outputs, their order and their data come out the
 *    same, but a duration the gateway worked out (`askedMs`, `endpointMs`)
 *    can be a millisecond out: on 7 of 12 short calls recorded on the real
 *    clock, one figure was. `clockSlackMs` in `compareJournals` allows for
 *    it. It ends when the gateway reads the clock once for each input.
 *  - Whether an input came from inside a call the gateway made. Marks at
 *    the same instant as the `clear` before them may have been reported
 *    from inside it (a fake player) or just after (Twilio); the gateway
 *    counts the first as heard and not the second. `marksInsideClear`.
 *  - Where a turn of the event loop ended. An input the recording has
 *    straight after an entry is given straight after it, though on the
 *    recorded call the gateway's promises may have run on first, as far as
 *    they could without writing anything. No difference has come of this.
 *
 * Only ever run under vitest.
 */

import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

import type { CallSessionService } from '../../../../call-session/call-session.service';
import type { BusinessConfigService } from '../../../../modules/businesses/business-config.service';
import type { Filler } from '../../../realtime/filler-bank';
import {
  CallJournal,
  MemoryJournalSink,
  type JournalEntry,
  type JournalInputSource,
  type JournalOutputTarget,
  type ParsedJournal,
} from '../../../realtime/journal/call-journal';
import type {
  CallerSpeechTiming,
  CallerTranscriptMeta,
  RealtimeConversation,
  RealtimeConversationCallbacks,
  RealtimeResponseSummary,
} from '../../../realtime/openai-realtime-conversation';
import type { SttHealth, SttMomentMeta, SttProvider, SttResultMeta, SttSession, SttSessionCallbacks } from '../../../stt/stt-provider.interface';
import type { SmartTurnResult } from '../../../audio/smart-turn';
import type { OwnTurnModels } from '../../../realtime/turn-models';
import { RealtimeVoiceGateway } from '../realtime-voice.gateway';

/* -------------------------------------------------------------------------- */
/*  Comparing two journals                                                    */
/* -------------------------------------------------------------------------- */

export interface CompareOptions {
  /**
   * Leaves out the audio frames and playback marks sent to Twilio, for a
   * call whose frames cannot be put back in the same order: what was asked
   * of the model and of the backend is still compared, in order.
   */
  decisionsOnly?: boolean;
  /**
   * How far a time may be out and still count as the same: an entry's own
   * time, and a duration inside its data (a number under a name ending in
   * `Ms`). 0, the default, is exact. For a call recorded on a real clock,
   * where the gateway can read the clock a millisecond later than the entry
   * before it was written, and the journal does not say so.
   */
  clockSlackMs?: number;
}

export interface JournalDifference {
  /** Where the two part, counted in the entries compared: outputs and timer firings. */
  index: number;
  /** Missing when the recording had nothing more. */
  recorded?: JournalEntry;
  /** Missing when the replay did nothing more. */
  replayed?: JournalEntry;
}

export interface JournalComparison {
  same: boolean;
  firstDifference?: JournalDifference;
  /** How many entries of each were compared, and how many matched from the start. */
  counts: { recorded: number; replayed: number; matched: number };
}

/** The entries a comparison looks at: what the gateway did, and which timers fired. */
function compared(entries: readonly JournalEntry[], options: CompareOptions): JournalEntry[] {
  return entries
    .filter((entry) => {
      if (entry.dir === 'in') return entry.source === 'timer';
      if (options.decisionsOnly && entry.source === 'twilio' && (entry.name === 'media' || entry.name === 'mark')) return false;
      return true;
    })
    .map(withoutShadowModels);
}

/**
 * What Silero VAD and Smart Turn made of a turn (TURN_TIMING `turnModels`)
 * is left out of the comparison: they listen in shadow, no decision reads
 * them, and a replay has no models to make it again.
 */
function withoutShadowModels(entry: JournalEntry): JournalEntry {
  if (entry.source !== 'call' || entry.name !== 'callSession.logCallEvent') return entry;
  const args = (entry.data as { args?: { type?: unknown; payload?: Record<string, unknown> } } | undefined)?.args;
  if (args?.type !== 'TURN_TIMING' || !args.payload || !('turnModels' in args.payload)) return entry;
  const { turnModels: _shadow, ...payload } = args.payload;
  return { ...entry, data: { ...(entry.data as object), args: { ...args, payload } } };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A name that holds a length of time in milliseconds: `stateMs`, `ms`. */
const NAMES_A_DURATION = /(?:Ms|^ms)$/;

/**
 * Where two pieces of journal data first differ, as a path (`payload.turn`),
 * or null when they are the same. A journal read from a file has been through
 * JSON and one still in memory has not: a name with no value is the same as
 * a name that is not there.
 */
function dataDifference(a: unknown, b: unknown, slackMs: number, path = ''): string | null {
  if (a === b) return null;
  if (typeof a === 'number' && typeof b === 'number') {
    const name = path.slice(path.lastIndexOf('.') + 1);
    return slackMs > 0 && NAMES_A_DURATION.test(name) && Math.abs(a - b) <= slackMs ? null : path || '(the value)';
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path || '(the list)'}.length`;
    for (let i = 0; i < a.length; i += 1) {
      const inner = dataDifference(a[i], b[i], slackMs, `${path}[${i}]`);
      if (inner) return inner;
    }
    return null;
  }
  if (isRecord(a) && isRecord(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const inner = dataDifference(a[key], b[key], slackMs, path ? `${path}.${key}` : key);
      if (inner) return inner;
    }
    return null;
  }
  // Absent and null are told apart only where one side has a value.
  if ((a === undefined || a === null) && (b === undefined || b === null)) return null;
  return path || '(the value)';
}

/** What differs between two entries at the same place, in words; null when nothing does. */
function entryDifference(recorded: JournalEntry, replayed: JournalEntry, options: CompareOptions): string | null {
  const slack = options.clockSlackMs ?? 0;
  if (recorded.dir !== replayed.dir || recorded.source !== replayed.source || recorded.name !== replayed.name) {
    return `the recording has ${label(recorded)} here, the replay ${label(replayed)}`;
  }
  const where = dataDifference(recorded.data, replayed.data, slack);
  if (where) return `the data differs at ${where}`;
  if (Math.abs(recorded.t - replayed.t) > slack) return `the time differs: recorded at ${recorded.t}, replayed at ${replayed.t} (${signed(replayed.t - recorded.t)} ms)`;
  return null;
}

/**
 * Whether a replay did what the recording did: the same outputs (to Twilio,
 * to the model, to the backend) with the same data at the same times, and
 * the same timers firing, all in the same order. Inputs other than timers
 * are not compared: they were given, not done.
 */
export function compareJournals(recorded: readonly JournalEntry[], replayed: readonly JournalEntry[], options: CompareOptions = {}): JournalComparison {
  const a = compared(recorded, options);
  const b = compared(replayed, options);
  let matched = 0;
  while (matched < a.length && matched < b.length && entryDifference(a[matched]!, b[matched]!, options) === null) matched += 1;
  const counts = { recorded: a.length, replayed: b.length, matched };
  if (matched === a.length && matched === b.length) return { same: true, counts };
  return {
    same: false,
    firstDifference: { index: matched, ...(a[matched] ? { recorded: a[matched] } : {}), ...(b[matched] ? { replayed: b[matched] } : {}) },
    counts,
  };
}

const signed = (ms: number) => (ms >= 0 ? `+${ms}` : String(ms));

/** An entry by what it is: "the model requestResponse output", "the filler timer". */
function label(entry: JournalEntry): string {
  if (entry.dir === 'in') return entry.source === 'timer' ? `the ${entry.name} timer firing` : `the ${entry.source} ${entry.name} input`;
  return `the ${entry.source} ${entry.name} output`;
}

/** One entry on one line: when, counted from the start of the call, what, and its data cut to a readable length. */
function line(entry: JournalEntry, startedAt: number): string {
  const data = JSON.stringify(entry.data ?? {});
  const what = entry.dir === 'in' ? `<- ${entry.source} ${entry.name}` : `-> ${entry.source} ${entry.name}`;
  return `${signed(entry.t - startedAt).padStart(8)} ms  #${entry.seq}  ${what}  ${data.length > 220 ? `${data.slice(0, 220)}...` : data}`;
}

/**
 * Where a replay first parted from its recording, for a person reading a
 * failed replay: the entries both agreed on just before, then the entry the
 * recording has and the one the replay made instead, and what differs
 * between them. One line when the two are the same.
 */
export function describeDifference(
  recorded: readonly JournalEntry[],
  replayed: readonly JournalEntry[],
  options: CompareOptions & { before?: number; notes?: readonly string[] } = {},
): string {
  const comparison = compareJournals(recorded, replayed, options);
  const { counts } = comparison;
  if (comparison.same) {
    return `The replay did what the recording did: ${counts.recorded} outputs and timer firings, in the same order, with the same data${
      options.clockSlackMs ? ` (times within ${options.clockSlackMs} ms)` : ' at the same times'
    }.`;
  }
  const difference = comparison.firstDifference!;
  const startedAt = recorded[0]?.t ?? replayed[0]?.t ?? 0;
  const agreed = compared(recorded, options).slice(Math.max(0, difference.index - (options.before ?? 3)), difference.index);
  const lines = [
    `The replay parted from the recording at entry ${difference.index + 1} of the ${counts.recorded} compared (outputs and timer firings${
      options.decisionsOnly ? ', audio frames and marks left out' : ''
    }); the replay made ${counts.replayed}.`,
  ];
  if (agreed.length > 0) {
    lines.push('Both did, just before:');
    for (const entry of agreed) lines.push(`    ${line(entry, startedAt)}`);
  } else if (difference.index === 0) {
    lines.push('Nothing came before it.');
  }
  lines.push(`Recorded:  ${difference.recorded ? line(difference.recorded, startedAt) : 'nothing more: the recording ends here'}`);
  lines.push(`Replayed:  ${difference.replayed ? line(difference.replayed, startedAt) : 'nothing more: the replay stopped here'}`);
  if (difference.recorded && difference.replayed) lines.push(`So: ${entryDifference(difference.recorded, difference.replayed, options)}.`);
  else if (difference.recorded) lines.push(`So: the replay never made ${label(difference.recorded)}.`);
  else if (difference.replayed) lines.push(`So: the replay made ${label(difference.replayed)}, which the recording does not have.`);
  for (const note of options.notes ?? []) lines.push(`Note: ${note}`);
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/*  Replaying                                                                 */
/* -------------------------------------------------------------------------- */

export interface ReplayOptions {
  /**
   * How long after it was due a timer may have fired on the recorded call
   * and still be the one the replay has waiting. A real timer fires late by
   * as long as the process was busy. Default 250 ms.
   */
  timerLateMs?: number;
  /**
   * How long before it was due: a real timer runs on another clock than
   * `Date.now()`, and can fire a millisecond or two early by it. Default 2 ms.
   */
  timerEarlyMs?: number;
  /**
   * Whether marks the recording has straight after a `clear`, at the same
   * instant, are reported from inside the `clear`, as the player of the eval
   * harness and of a simulated call reports them. True by default. Twilio
   * itself reports them later, and its journals do not have them there.
   */
  marksInsideClear?: boolean;
}

export interface ReplayResult {
  recorded: ParsedJournal;
  /** The journal the gateway kept of the replay. */
  replayed: CallJournal;
  /** Of the recorded entries against the replayed, exact and in full. */
  comparison: JournalComparison;
  /**
   * Where the stubs could not follow the journal: a call the recording has
   * no answer for, an input that had nobody to be given to. Each of these
   * also shows as a difference; these say why.
   */
  notes: string[];
}

/** One turn of the event loop, on the real clock: every promise that can run does. */
const realSetImmediate = setImmediate;
const tick = () => new Promise<void>((resolve) => realSetImmediate(resolve));

/** Turns of the event loop an input is waited for before it is given out of place. */
const PATIENCE = 3;
/** Turns let pass at the end, for the teardown to finish. */
const SETTLE_TICKS = 10;

/** The calls whose answer holds audio, kept in the journal as its length. */
const ANSWERS_WITH_AUDIO: ReadonlySet<string> = new Set(['greetings.get', 'greetings.record', 'fillers.next']);

/** `{ bytes: n }`, wherever it is found, back into n bytes of audio. Their value is never looked at. */
function withAudio(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withAudio);
  if (!isRecord(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === 'bytes' && typeof value.bytes === 'number') return Buffer.alloc(value.bytes);
  return Object.fromEntries(keys.map((key) => [key, withAudio(value[key])]));
}

type InputKind = 'event' | 'settle' | 'timer';

/** A result and the transcriber's opening settle a promise; a timer is fired; everything else is handed to a callback. */
function kindOf(entry: JournalEntry): InputKind {
  if (entry.source === 'timer') return 'timer';
  if (entry.source === 'result') return 'settle';
  if (entry.source === 'stt' && (entry.name === 'opened' || entry.name === 'openFailed')) return 'settle';
  return 'event';
}

/** The gateway under replay: it has no audio, and is told how loud each frame was. */
class ReplayGateway extends RealtimeVoiceGateway {
  level = 0;

  protected override loudness(): number {
    return this.level;
  }
}

/** A timer the gateway has armed. Fired by the replay, never by a clock. */
class ReplayTimer {
  constructor(
    readonly id: number,
    readonly due: number,
    readonly run: () => void,
  ) {}

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  hasRef(): boolean {
    return true;
  }

  refresh(): this {
    return this;
  }

  [Symbol.toPrimitive](): number {
    return this.id;
  }
}

/** Twilio's end of the stream: takes what is sent, and says only what the journal has it say. */
class ReplaySocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  closed = false;

  constructor(private readonly replay: Replay) {
    super();
  }

  send(data: string): void {
    if (data.startsWith('{"event":"clear"')) this.replay.insideClear();
  }

  close(): void {
    if (this.closed) return;
    this.shut();
    this.replay.insideClose();
  }

  shut(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

class Replay {
  readonly notes: string[] = [];
  /** The journal the gateway is keeping, from its first entry on. */
  live: CallJournal | null = null;

  private readonly inputs: JournalEntry[];
  /** The recorded entries by `seq`: what the recording has at each place. */
  private readonly bySeq = new Map<number, JournalEntry>();
  /** For each input, the place among the inputs of the first timer firing at or after it; -1 for none. */
  private readonly timerFrom: number[];
  /** The next input to give. */
  private next = 0;
  /** Inputs given out of turn, by `seq`: the answer of a collaborator that answers at once, a promise settled early. */
  private readonly given = new Set<number>();
  private now: number;
  private lost = false;

  private timers: ReplayTimer[] = [];
  private timerIds = 0;

  /** The recorded calls to each collaborator, in order, and the result of each by the call's `seq`. */
  private readonly calls = new Map<string, JournalEntry[]>();
  private readonly results = new Map<number, JournalEntry>();
  private readonly asked = new Map<string, number>();
  /** Promises the gateway is waiting on, by the `seq` of the input that settles each. */
  private readonly waiting = new Map<number, (entry: JournalEntry) => void>();

  /** The transcriber's openings the recording has, in order. */
  private readonly openings: JournalEntry[];
  private readonly reportsOpen: boolean;
  private opened = 0;
  private transcriber: SttSessionCallbacks | null = null;
  private model: RealtimeConversationCallbacks | null = null;

  private readonly frames = new Map<number, Buffer>();
  private readonly socket = new ReplaySocket(this);

  // A call whose turns the gateway ended itself (`settings.endpoint: 'own'`).
  /** Where the gateway takes Silero's windows: handed the recorded ones at their places. */
  private windowsTo: ((list: ReadonlyArray<{ endMs: number; probability: number }>) => void) | null = null;
  /** Smart Turn's asks still out, oldest first: each is answered by the next recorded answer. */
  private readonly asks: Array<{ resolve: (result: SmartTurnResult) => void; reject: (error: Error) => void }> = [];
  /** The recorded health entries of the live transcriber, by `seq`. */
  private readonly healths: JournalEntry[];
  private readonly gateway: ReplayGateway;
  readonly sink = new MemoryJournalSink();

  constructor(
    recorded: ParsedJournal,
    private readonly options: Required<ReplayOptions>,
  ) {
    const { entries, header } = recorded;
    this.now = header.startedAt;
    this.inputs = entries.filter((entry) => entry.dir === 'in');
    this.timerFrom = new Array<number>(this.inputs.length + 1).fill(-1);
    for (let i = this.inputs.length - 1; i >= 0; i -= 1) this.timerFrom[i] = this.inputs[i]!.source === 'timer' ? i : this.timerFrom[i + 1]!;
    for (const entry of entries) {
      this.bySeq.set(entry.seq, entry);
      if (entry.dir === 'out' && entry.source === 'call') this.calls.set(entry.name, [...(this.calls.get(entry.name) ?? []), entry]);
      if (entry.dir === 'in' && entry.source === 'result' && isRecord(entry.data) && typeof entry.data.of === 'number') this.results.set(entry.data.of, entry);
    }
    this.openings = this.inputs.filter((entry) => entry.source === 'stt' && kindOf(entry) === 'settle');
    // A call recorded with the moment each socket opened: the sessions say so, and the audio waits for it.
    this.reportsOpen = this.inputs.some((entry) => entry.source === 'stt' && entry.name === 'socketOpen');
    this.healths = this.inputs.filter((entry) => entry.source === 'stt' && entry.name === 'health');

    const { settings } = header;
    // A conversation is told a recorded greeting as the model's own words only
    // if it can take one. The journal does not say whether the recorded one
    // could, except by having been told.
    const takesMessages = entries.some((entry) => entry.dir === 'out' && entry.source === 'model' && entry.name === 'addAssistantMessage');
    // The same for taking an unheard reply out of the conversation: a call recorded before it could, never did.
    const forgets = entries.some((entry) => entry.dir === 'out' && entry.source === 'model' && entry.name === 'forget');
    const fillers = { next: (): Filler | null => this.answerAtOnce('fillers.next') };
    this.gateway = new ReplayGateway(
      {
        applyIntakeOperation: () => this.answer('callSession.applyIntakeOperation'),
        logCallEvent: () => this.answer('callSession.logCallEvent'),
        appendAiTranscriptLine: () => this.answer('callSession.appendAiTranscriptLine'),
        handleEvent: () => this.answer('callSession.handleEvent'),
        judgeReply: () => this.answer('callSession.judgeReply'),
        judgeCallerLine: () => this.answer('callSession.judgeCallerLine'),
      } as unknown as CallSessionService,
      { load: () => this.answer('businessConfig.load') } as unknown as BusinessConfigService,
      ({ callbacks, manualTurns }) => {
        this.model = callbacks;
        return conversation(takesMessages, manualTurns ?? false, forgets);
      },
      settings.fillers ? { ...fillers, forCall: () => fillers } : undefined,
      settings.judge ? { judgeOverlap: () => this.answer('judge.judgeOverlap') } : undefined,
      settings.gate ? { admit: () => this.answer('gate.admit') } : undefined,
      settings.greetings
        ? { get: () => this.answerAtOnce('greetings.get'), record: () => this.answer<Filler | null>('greetings.record') }
        : undefined,
      settings.wordsWaitMs,
      settings.liveWords ? this.transcriberStub() : null,
      settings.speakFirst,
      this.sink,
      settings.transcript ?? 'openai',
      { patienceMs: settings.patienceMs ?? 0, spellNames: settings.spellNames ?? false, ...(settings.endpoint === 'own' ? { endpoint: 'own' as const } : {}) },
      settings.endpoint === 'own' ? { forOwnCall: () => this.ownModels() } : undefined,
    );
  }

  /** Silero and Smart Turn for a call whose turns the gateway ended itself: what they said is in the journal. */
  private ownModels(): OwnTurnModels {
    return {
      frame: (_mulaw, _atMs, windows) => {
        this.windowsTo = windows;
      },
      ask: () => new Promise<SmartTurnResult>((resolve, reject) => this.asks.push({ resolve, reject })),
      close: () => undefined,
    };
  }

  /**
   * The live transcriber's health as the recording had it at this place: the
   * health entry about to be written, or, once it has been, the last written.
   * The gateway asks twice on one tick: once to write it, once to judge it.
   */
  private recordedHealth(): SttHealth | undefined {
    const at = this.written();
    const entry = this.healths.find((health) => health.seq === at) ?? [...this.healths].reverse().find((health) => health.seq < at);
    if (!entry || !isRecord(entry.data)) return undefined;
    const data = entry.data;
    const count = (key: string) => (typeof data[key] === 'number' ? (data[key] as number) : null);
    return { backlogBytes: count('backlogBytes'), sentMs: count('sentMs') ?? 0, heardMs: count('heardMs'), behindMs: count('behindMs'), ready: data.ready === true };
  }

  /* ---------------------------- the whole call ---------------------------- */

  async run(): Promise<void> {
    vi.setSystemTime(this.now);
    this.gateway.handleConnection(this.socket as never);

    let waited = 0;
    while (this.next < this.inputs.length) {
      if (this.turn(waited >= (this.lost ? 1 : PATIENCE))) {
        waited = 0;
        continue;
      }
      if (this.next >= this.inputs.length) break;
      await tick();
      waited += 1;
    }
    for (let i = 0; i < SETTLE_TICKS; i += 1) await tick();
  }

  private written(): number {
    return this.live?.entries.length ?? 0;
  }

  /** The next input not yet given, or undefined when there is none. */
  private upNext(): JournalEntry | undefined {
    while (this.next < this.inputs.length && this.given.has(this.inputs[this.next]!.seq)) this.next += 1;
    return this.inputs[this.next];
  }

  /**
   * From outside the gateway's code: gives every input whose place in the
   * journal has come. `anyway`: the first one is given though its place has
   * not come, because waiting longer will not bring it. True if any was given.
   */
  private turn(anyway: boolean): boolean {
    let any = false;
    for (let entry = this.upNext(); entry; entry = this.upNext()) {
      if (this.written() < entry.seq) {
        if (!anyway) break;
        if (!this.lost) {
          this.notes.push(
            `The replay fell behind the recording: it had written ${this.written()} entries where the recording has ${entry.seq} before ${label(entry)} (#${entry.seq}). That input, and those after it, were given all the same.`,
          );
        }
        this.lost = true;
      }
      anyway = false;
      this.next += 1;
      this.give(entry);
      any = true;
    }
    return any;
  }

  /** Gives one input, its time on the clock. */
  private give(entry: JournalEntry): void {
    this.fireUnrecorded(entry);
    const kind = kindOf(entry);
    if (kind === 'timer') {
      this.fire(entry);
      return;
    }
    this.setClock(entry.t);
    if (kind === 'event') this.hand(entry);
    else if (!this.settle(entry)) {
      this.notes.push(
        entry.source === 'result'
          ? `The recording has a result of ${entry.name} (#${entry.seq}) that the replay never asked for.`
          : `The recording has the live transcriber ${entry.name} (#${entry.seq}); the replay never opened one.`,
      );
    }
  }

  /* --------------------------- the journal, watched ----------------------- */

  /** Whether `journal` is the replay's own: the first to be written in while the replay runs. */
  private mine(journal: CallJournal): boolean {
    this.live ??= journal;
    return this.live === journal;
  }

  /** The gateway is about to write an entry. */
  beforeWrite(journal: CallJournal, dir: 'in' | 'out', source: string, name: string): void {
    if (!this.mine(journal)) return;
    // The recording has an input at exactly this place: it came before what
    // is about to be written, so it comes first here too.
    for (let entry = this.upNext(); entry && entry.seq === this.written(); entry = this.upNext()) {
      this.next += 1;
      this.give(entry);
    }
    // The gateway's work took time on the recorded call, and none here.
    const expected = this.bySeq.get(this.written());
    if (expected && expected.dir === dir && expected.source === source && expected.name === name) this.setClock(expected.t);
  }

  /** The gateway has written an entry. */
  afterWrite(journal: CallJournal): void {
    if (this.mine(journal)) this.settleDue();
  }

  /**
   * Settles the promises whose place has come with no time passed: the
   * recording has the answer at the same instant as the entry before it, as
   * from a collaborator that answers without waiting on anything.
   */
  private settleDue(): void {
    for (let entry = this.upNext(); entry; entry = this.upNext()) {
      if (kindOf(entry) !== 'settle' || entry.seq > this.written() || entry.t > this.now || !this.waiting.has(entry.seq)) return;
      this.next += 1;
      this.settle(entry);
    }
  }

  private settle(entry: JournalEntry): boolean {
    const waiting = this.waiting.get(entry.seq);
    this.given.add(entry.seq);
    if (!waiting) return false;
    this.waiting.delete(entry.seq);
    waiting(entry);
    return true;
  }

  /* ------------------------------- the clock ------------------------------ */

  /** Moves the clock on to `t`. Never back: an entry is never earlier than the one before it. */
  private setClock(t: number): void {
    if (t <= this.now) return;
    this.now = t;
    vi.setSystemTime(t);
  }

  /** In place of `setTimeout` while the replay runs. */
  readonly setTimeout = (callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): ReplayTimer => {
    const timer = new ReplayTimer(++this.timerIds, this.now + Math.max(0, Number(ms) || 0), () => callback(...args));
    this.timers.push(timer);
    return timer;
  };

  /** In place of `clearTimeout`. True if the timer was one of the replay's. */
  clearTimeout(timer: unknown): boolean {
    if (!(timer instanceof ReplayTimer)) return false;
    this.timers = this.timers.filter((other) => other !== timer);
    return true;
  }

  /** The timer due first; of two due together, the one armed first. */
  private earliest(): ReplayTimer | undefined {
    let first: ReplayTimer | undefined;
    for (const timer of this.timers) if (!first || timer.due < first.due) first = timer;
    return first;
  }

  private runTimer(timer: ReplayTimer, at: number): void {
    this.timers = this.timers.filter((other) => other !== timer);
    this.setClock(at);
    timer.run();
  }

  /** The recording has a timer firing here: the one due first fires, at the recorded time. */
  private fire(entry: JournalEntry): void {
    const timer = this.earliest();
    if (!timer || timer.due > entry.t + this.options.timerEarlyMs) {
      this.notes.push(
        `The recording has the ${entry.name} timer firing at ${entry.t} (#${entry.seq}); the replay had ${timer ? `none due before ${timer.due}` : 'no timer armed'}.`,
      );
      return;
    }
    this.runTimer(timer, entry.t);
  }

  /**
   * Before an input is given: fires the timers that fell due before it and
   * that the recording did not fire, as a clock would have. A timer the
   * recording fires within `timerLateMs` of when this one was due is that
   * timer, late, and is left for its entry.
   */
  private fireUnrecorded(entry: JournalEntry): void {
    const isTimer = entry.source === 'timer';
    for (let timer = this.earliest(); timer && timer.due <= entry.t; timer = this.earliest()) {
      const firing = isTimer ? entry : this.inputs[this.timerFrom[this.next] ?? -1];
      if (firing && firing.t <= timer.due + this.options.timerLateMs) return;
      // Due at this very instant, with something else recorded first: left for the next input.
      if (!isTimer && timer.due === entry.t) return;
      this.runTimer(timer, timer.due);
    }
  }

  /* ----------------------------- the backend ------------------------------ */

  /** The recorded result of the call being made now: the nth call of a name is answered by the nth recorded. */
  private recordedResult(name: string): { known: boolean; result?: JournalEntry } {
    const n = this.asked.get(name) ?? 0;
    this.asked.set(name, n + 1);
    const call = this.calls.get(name)?.[n];
    if (!call) {
      this.notes.push(`The replay made call ${n + 1} to ${name}; the recording has ${n}. It was left unanswered.`);
      return { known: false };
    }
    return { known: true, result: this.results.get(call.seq) };
  }

  private static value(entry: JournalEntry): unknown {
    const data = isRecord(entry.data) ? entry.data : {};
    if (typeof data.error === 'string') throw new Error(data.error);
    return ANSWERS_WITH_AUDIO.has(entry.name) ? withAudio(data.value) : data.value;
  }

  /**
   * A call to a collaborator, answered when the journal says it was. One the
   * recording has no answer for (it was still out when the call ended, or the
   * recording never made it) is never answered.
   */
  private answer<T>(name: string): Promise<T> {
    const { result } = this.recordedResult(name);
    if (!result) return new Promise<T>(() => undefined);
    return new Promise<T>((resolve, reject) => {
      const settle = (entry: JournalEntry) => {
        try {
          resolve(Replay.value(entry) as T);
        } catch (error) {
          reject(error);
        }
      };
      // Its place has gone by already: the replay asked late, and is answered now.
      if (this.given.has(result.seq)) settle(result);
      else {
        this.waiting.set(result.seq, settle);
        this.settleDue();
      }
    });
  }

  /** A call to a collaborator that answers at once: its recorded result, now. */
  private answerAtOnce(name: string): Filler | null {
    const { result } = this.recordedResult(name);
    if (!result) return null;
    this.given.add(result.seq);
    return Replay.value(result) as Filler | null;
  }

  /* ------------------------------- Twilio --------------------------------- */

  /** The socket has been told to close. A fake socket reports the close from inside the call; the recording shows whether this one did. */
  insideClose(): void {
    const entry = this.upNext();
    if (!entry || entry.source !== 'twilio' || entry.name !== 'close' || entry.seq !== this.written() || entry.t > this.now) return;
    this.next += 1;
    this.socket.emit('close');
  }

  /** The socket has been told to drop its audio. A fake player reports the dropped marks from inside the call. */
  insideClear(): void {
    if (!this.options.marksInsideClear) return;
    for (let entry = this.upNext(); entry; entry = this.upNext()) {
      if (entry.source !== 'twilio' || entry.name !== 'mark' || entry.seq !== this.written() || entry.t > this.now) return;
      this.next += 1;
      this.hand(entry);
    }
  }

  private fromTwilio(message: unknown): void {
    this.socket.emit('message', Buffer.from(JSON.stringify(message)));
  }

  /** A frame of the caller's audio as Twilio sends it: the recorded length, of silence. */
  private frame(bytes: number): Buffer {
    let frame = this.frames.get(bytes);
    if (!frame) {
      frame = Buffer.from(JSON.stringify({ event: 'media', media: { payload: Buffer.alloc(bytes).toString('base64') } }));
      this.frames.set(bytes, frame);
    }
    return frame;
  }

  /* ------------------------- handing an input over ------------------------ */

  /** Hands an input to whoever the gateway is listening to for it. */
  private hand(entry: JournalEntry): void {
    const data = isRecord(entry.data) ? entry.data : {};
    const text = (key: string) => (typeof data[key] === 'string' ? (data[key] as string) : undefined);
    // What the provider said beside what the call uses, on a journal that has
    // it: handed on as recorded, so the replay's own journal reads as the
    // recording does. The gateway decides nothing by it, and a journal from
    // before it was kept has none and replays as it did.
    const meta = isRecord(data.meta) ? data.meta : undefined;

    if (entry.source === 'twilio') {
      switch (entry.name) {
        case 'start':
          this.fromTwilio({
            event: 'start',
            ...(text('streamSid') ? { streamSid: text('streamSid') } : {}),
            start: { ...(text('callSid') ? { callSid: text('callSid') } : {}), customParameters: data.customParameters ?? {} },
          });
          return;
        case 'media':
          this.gateway.level = Number(data.rms) || 0;
          this.socket.emit('message', this.frame(Number(data.bytes) || 0));
          return;
        case 'mark':
          this.fromTwilio({ event: 'mark', ...(text('name') ? { mark: { name: text('name') } } : {}) });
          return;
        case 'stop':
          this.fromTwilio({ event: 'stop' });
          return;
        case 'close':
          this.socket.shut();
          this.socket.emit('close');
          return;
        case 'error':
          this.socket.emit('error', new Error(text('message') ?? 'error'));
          return;
        default:
          this.notes.push(`The recording has a Twilio input the replay does not know: ${entry.name} (#${entry.seq}).`);
          return;
      }
    }

    if (entry.source === 'turns') {
      switch (entry.name) {
        case 'window':
          this.windowsTo?.([{ endMs: Number(data.endMs), probability: Number(data.p) }]);
          return;
        case 'smartTurn':
          this.asks.shift()?.resolve({ probability: Number(data.probability), complete: Boolean(data.complete), featuresMs: 0, inferenceMs: Number(data.ms) || 0 });
          return;
        case 'smartTurnFailed':
          this.asks.shift()?.reject(new Error(text('message') ?? 'failed'));
          return;
        // Written by the gateway itself, from the windows: nothing to hand it.
        case 'speechStarted':
        case 'speechStopped':
          return;
        default:
          this.notes.push(`The recording has a turn models' input the replay does not know: ${entry.name} (#${entry.seq}).`);
          return;
      }
    }

    if (entry.source === 'model') {
      const to = this.model;
      if (!to) {
        this.notes.push(`The recording has the model's ${entry.name} (#${entry.seq}) before the replay had opened a conversation.`);
        return;
      }
      switch (entry.name) {
        case 'onSpeechStarted':
          return meta ? to.onSpeechStarted(meta as CallerSpeechTiming) : to.onSpeechStarted();
        case 'onSpeechStopped':
          return meta ? to.onSpeechStopped?.(data.durationMs as number, meta as CallerSpeechTiming) : to.onSpeechStopped?.(data.durationMs as number);
        case 'onCallerTurn':
          return to.onCallerTurn(data.itemId as string);
        case 'onCommitFailed':
          return to.onCommitFailed?.(data.reason as string);
        case 'onCallerTranscript':
          return meta
            ? to.onCallerTranscript(data.itemId as string, (data.text ?? null) as string, meta as unknown as CallerTranscriptMeta)
            : to.onCallerTranscript(data.itemId as string, (data.text ?? null) as string);
        case 'onResponseStarted':
          return to.onResponseStarted(data.responseId as string, Boolean(data.requested), text('reason'), text('tag'));
        case 'onToolCallStarted':
          return to.onToolCallStarted?.(data.responseId as string, (data.name ?? null) as string | null);
        case 'onAudio':
          return to.onAudio(data.itemId as string, Buffer.alloc(Number(data.bytes) || 0));
        case 'onSpokenText':
          return to.onSpokenText(data.itemId as string, data.text as string);
        case 'onResponseDone':
          return to.onResponseDone(data.response as RealtimeResponseSummary);
        case 'onUsage':
          return to.onUsage?.({ kind: data.kind as 'response' | 'transcription', usage: data.usage });
        case 'onError':
          return to.onError(new Error(text('message') ?? 'error'));
        case 'onClose':
          return to.onClose?.();
        default:
          this.notes.push(`The recording has a model input the replay does not know: ${entry.name} (#${entry.seq}).`);
          return;
      }
    }

    const to = this.transcriber;
    if (!to) {
      this.notes.push(`The recording has the live transcriber's ${entry.name} (#${entry.seq}); the replay never opened one.`);
      return;
    }
    switch (entry.name) {
      case 'onSpeechStarted':
        return meta ? to.onSpeechStarted?.(meta as SttMomentMeta) : to.onSpeechStarted?.();
      case 'onInterimTranscript':
        return meta ? to.onInterimTranscript?.(data.text as string, meta as SttResultMeta) : to.onInterimTranscript?.(data.text as string);
      case 'onSettledSegment':
        return meta ? to.onSettledSegment?.(data.text as string, meta as SttResultMeta) : to.onSettledSegment?.(data.text as string);
      case 'onFinalTranscript': {
        const confidence = typeof data.confidence === 'number' ? data.confidence : undefined;
        return meta ? to.onFinalTranscript(data.text as string, confidence, meta as SttResultMeta) : to.onFinalTranscript(data.text as string, confidence);
      }
      case 'onUtteranceEnd':
        return meta ? to.onUtteranceEnd?.(meta as SttMomentMeta) : to.onUtteranceEnd?.();
      case 'onError':
        return to.onError(new Error(text('message') ?? 'error'));
      case 'onClose':
        return to.onClose?.();
      // Written by the gateway itself, once a second; what it reads is `recordedHealth`.
      case 'health':
        return;
      // The socket opened: from where the audio kept for it was sent is the recording's, not chosen again.
      case 'socketOpen':
        return to.onOpen?.({ openedAt: entry.t - (typeof data.openedMsAgo === 'number' ? data.openedMsAgo : 0), ...(typeof data.keepFromMs === 'number' ? { keepFromMs: data.keepFromMs } : {}) });
      default:
        this.notes.push(`The recording has a transcriber input the replay does not know: ${entry.name} (#${entry.seq}).`);
    }
  }

  /* --------------------------- the transcriber ---------------------------- */

  /** A live transcriber that opens, or fails to, when the journal says it did, and reports what the journal has it report. */
  private transcriberStub(): SttProvider {
    const session: SttSession = { ...(this.reportsOpen ? { reportsOpen: true } : {}), write: () => undefined, finish: () => Promise.resolve(), finalize: () => undefined, health: () => this.recordedHealth() ?? { backlogBytes: null, sentMs: 0, heardMs: null, behindMs: null, ready: false }, close: () => undefined };
    return {
      name: 'replay',
      open: (options) => {
        this.transcriber = options.callbacks;
        const opening = this.openings[this.opened];
        this.opened += 1;
        if (!opening) return new Promise<SttSession>(() => undefined);
        return new Promise<SttSession>((resolve, reject) => {
          const settle = (entry: JournalEntry) => {
            if (entry.name === 'opened') resolve(session);
            else reject(new Error(isRecord(entry.data) && typeof entry.data.message === 'string' ? entry.data.message : 'could not open'));
          };
          if (this.given.has(opening.seq)) settle(opening);
          else {
            this.waiting.set(opening.seq, settle);
            this.settleDue();
          }
        });
      },
    };
  }
}

/** The model's end: takes whatever is asked of it and does nothing. What the model did is in the journal. */
function conversation(takesMessages: boolean, manualTurns: boolean, forgets: boolean): RealtimeConversation {
  const nothing = () => undefined;
  return {
    appendAudio: nothing,
    ...(manualTurns ? { commit: nothing } : {}),
    requestResponse: nothing,
    submitToolResults: nothing,
    addNote: nothing,
    ...(takesMessages ? { addAssistantMessage: nothing } : {}),
    cancelResponse: nothing,
    truncate: nothing,
    ...(forgets ? { forget: nothing } : {}),
    close: nothing,
  };
}

/**
 * Replays a recorded call: a gateway built from the journal's settings is
 * given the journal's inputs, each at its recorded place and time, and what
 * it does is compared with what the recording did.
 *
 * It takes over `Date`, `setTimeout` and `clearTimeout` while it runs, and
 * puts the real ones back when it is done, also when it fails: one replay at
 * a time, and nothing else running beside it.
 */
export async function replayJournal(recorded: ParsedJournal, options: ReplayOptions = {}): Promise<ReplayResult> {
  const replay = new Replay(recorded, {
    timerLateMs: options.timerLateMs ?? 250,
    timerEarlyMs: options.timerEarlyMs ?? 2,
    marksInsideClear: options.marksInsideClear ?? true,
  });

  // The gateway makes its journal itself and hands it over only when the
  // call is over. The replay has to know, entry by entry, how far it has
  // got, so the journal's two ways in are watched for as long as it runs.
  const journal = CallJournal.prototype;
  const { input, output } = journal;
  const timers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    journal.input = function (this: CallJournal, source: JournalInputSource, name: string, data?: unknown): number {
      replay.beforeWrite(this, 'in', source, name);
      const seq = input.call(this, source, name, data);
      replay.afterWrite(this);
      return seq;
    };
    journal.output = function (this: CallJournal, target: JournalOutputTarget, name: string, data?: unknown): number {
      replay.beforeWrite(this, 'out', target, name);
      const seq = output.call(this, target, name, data);
      replay.afterWrite(this);
      return seq;
    };
    globalThis.setTimeout = replay.setTimeout as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((timer?: unknown) => {
      if (!replay.clearTimeout(timer)) timers.clearTimeout(timer as NodeJS.Timeout);
    }) as typeof clearTimeout;

    await replay.run();
  } finally {
    journal.input = input;
    journal.output = output;
    globalThis.setTimeout = timers.setTimeout;
    globalThis.clearTimeout = timers.clearTimeout;
    vi.useRealTimers();
  }

  const replayed = replay.sink.last ?? replay.live;
  if (!replayed) throw new Error('The gateway kept no journal of the replay: it has to take a journal sink as its eleventh argument.');
  return { recorded, replayed, comparison: compareJournals(recorded.entries, replayed.entries), notes: replay.notes };
}
