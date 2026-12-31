/**
 * AssemblyAI streaming speech recognition (its v3 WebSocket API).
 *
 * An optional transcriber beside Deepgram (CASCADE_STT_PROVIDER=assemblyai). On 40 recorded caller turns it heard 65
 * of 74 important words to Deepgram's 61, and gave its first text a little sooner (31 December 2026). Deepgram stays
 * the default.
 *
 * A raw socket, as for Deepgram: mu-law is passed straight through, and the protocol is a handful of JSON messages
 * (assemblyai.com/docs/api-reference/streaming-api, read 31 December 2026, and one session watched that day):
 *
 *   server  Begin          the session is ready: only now is audio taken
 *           SpeechStarted  a turn has begun, before its first words
 *           Turn           the turn so far (`end_of_turn` false), each one in place of the last; then the turn settled
 *                          (`end_of_turn` true). It ends a turn by itself after a quiet, or when told to.
 *           Termination    the last message, after `Terminate`
 *           Error          `error_code` and `error`, then the socket closes
 *   client  binary         raw mu-law, 20 to 1000 ms a message
 *           UpdateConfiguration, ForceEndpoint (end the turn now), Terminate
 *
 * What it does not give: where its words lie in the audio it was sent. Its word times begin at 0 with the turn's first
 * word, whatever quiet came before (a turn after 600 ms of silence had its first word at 0), so no result carries a
 * position and nothing is placed in the call's audio by them.
 */

import WebSocket from 'ws';

import type { SttHealth, SttProvider, SttResultMeta, SttSession, SttSessionOptions, SttWord } from './stt-provider.interface';

export interface AssemblyAiOptions {
  apiKey: string;
  /** `speech_model`: assemblyai-stt-3-7-realtime unless another is named (ASSEMBLYAI_STT_MODEL). */
  model?: string;
}

/**
 * The cheaper of its two realtime models: on the 40 turns it got the same words right as the Agent model
 * (assemblyai-stt-3-7-realtime-agent), whose running words come about 0.4 s sooner.
 */
export const ASSEMBLYAI_DEFAULT_MODEL = 'assemblyai-stt-3-7-realtime';
const URL = 'wss://streaming.assemblyai.com/v3/ws';
/**
 * AssemblyAI takes 20 to 1000 ms of audio a message and asks for 50 to 100. A call's frames are 20 ms, the least it
 * takes: two go in one message, 40 ms, which costs the words 20 ms at most.
 */
const MESSAGE_BYTES = 320;
/** Key terms it takes: 100 at most, each of 50 characters at most (more terms is an error; a longer one is ignored). */
const KEYTERMS_MOST = 100;
const KEYTERM_LONGEST = 50;
/** Audio kept while the session is not ready: 30 s of it. A session that never begins must not grow this without limit. */
const PENDING_MOST_BYTES = 240_000;

interface AssemblyWord {
  text?: string;
  confidence?: number;
}

interface AssemblyMessage {
  type?: string;
  turn_order?: number;
  end_of_turn?: boolean;
  transcript?: string;
  words?: AssemblyWord[];
  error_code?: number;
  error?: string;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The key terms as AssemblyAI takes them: no blanks, none twice, none too long, 100 at most. */
export function assemblyKeyterms(terms: readonly string[] | undefined): string[] {
  const kept: string[] = [];
  for (const term of terms ?? []) {
    const one = term.trim();
    if (!one || one.length > KEYTERM_LONGEST || kept.includes(one)) continue;
    kept.push(one);
    if (kept.length === KEYTERMS_MOST) break;
  }
  return kept;
}

/**
 * What AssemblyAI said of one turn beside its text: how sure it is of each word, and of the text (the mean of them),
 * and whether the turn is settled. No positions: see the head of this file.
 */
export function assemblyResultMeta(message: unknown, settled: boolean, forced: boolean): SttResultMeta {
  const given = typeof message === 'object' && message !== null ? (message as AssemblyMessage).words : undefined;
  const words = Array.isArray(given)
    ? given.flatMap((one: unknown): SttWord[] => {
        if (typeof one !== 'object' || one === null || typeof (one as AssemblyWord).text !== 'string') return [];
        const word = one as AssemblyWord;
        return [{ word: word.text!, ...(isCount(word.confidence) ? { confidence: word.confidence } : {}) }];
      })
    : [];
  const sure = words.flatMap((word) => (isCount(word.confidence) ? [word.confidence] : []));
  return {
    ...(sure.length > 0 ? { confidence: sure.reduce((sum, one) => sum + one, 0) / sure.length } : {}),
    isFinal: settled,
    ...(settled ? { speechFinal: true, fromFinalize: forced } : {}),
    ...(words.length > 0 ? { words } : {}),
  };
}

class AssemblyAiSession implements SttSession {
  /** Says when it is ready (`onOpen`): at AssemblyAI's `Begin`, not when the socket opens. */
  readonly reportsOpen = true;
  /** AssemblyAI has said `Begin`: audio is taken from here. */
  private begun = false;
  private closed = false;
  /** Audio given before `Begin`, in the order given: sent the moment it begins. */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** Audio given and not yet a whole message: under 40 ms of it. */
  private part: Buffer = Buffer.alloc(0);
  private sentBytes = 0;
  /** Audio given while the buffer for it was full, or after the socket had gone. */
  private droppedBytes = 0;
  /** The turn that is open has been announced (`onSpeechStarted`). */
  private speaking = false;
  /** The running text last passed on: AssemblyAI repeats a text as its sense of the turn's end changes. */
  private lastInterim = '';
  /** The last turn settled: with some models a turn is sent settled twice, plain and then formatted. */
  private settledOrder: number | null = null;
  /** The turn was told to end (`finalize`), and its settled text has not come yet. */
  private forced = false;
  /** An error has been passed on: the close that follows it is not a second one. */
  private told = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly options: SttSessionOptions,
    private readonly apiKey: string,
  ) {
    socket.on('message', (raw, isBinary) => {
      if (!isBinary) this.handleMessage(raw);
    });

    socket.on('error', (error) => {
      // Closed by us while it was still connecting: `ws` calls that an error, and it is not one.
      if (!this.closed) this.fail(error instanceof Error ? error.message : String(error));
    });

    socket.on('close', (code: number, reason: Buffer) => {
      const ours = this.closed;
      this.closed = true;
      // 1008 is a refusal (the key, or the account's limit); 3000 and up are AssemblyAI's own errors.
      if (!ours && (code === 1008 || code >= 3000)) this.fail(describe(code, reason?.toString() ?? ''));
      this.options.callbacks.onClose?.();
    });
  }

  /** An error for the listener, once, and never with the key in it. */
  private fail(why: string): void {
    if (this.told) return;
    this.told = true;
    this.options.callbacks.onError(new Error(`AssemblyAI: ${why.split(this.apiKey).join('[key]')}`));
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: AssemblyMessage;
    try {
      message = JSON.parse(raw.toString()) as AssemblyMessage;
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const callbacks = this.options.callbacks;

    if (message.type === 'Begin') {
      if (this.begun) return;
      this.begun = true;
      // The words to listen for, first: they hold for the audio that follows.
      const terms = assemblyKeyterms(this.options.keyterms);
      if (terms.length > 0) this.socket.send(JSON.stringify({ type: 'UpdateConfiguration', keyterms_prompt: terms }));
      for (const chunk of this.pending) this.take(chunk);
      this.pending = [];
      this.pendingBytes = 0;
      callbacks.onOpen?.({ openedAt: Date.now() });
      return;
    }

    if (message.type === 'Error' || isCount(message.error_code)) {
      this.fail(describe(message.error_code, message.error ?? ''));
      return;
    }

    // Fires before the turn's first words: the signal barge-in depends on. Its time is not passed on (see the head of this file).
    if (message.type === 'SpeechStarted') {
      this.speechStarted();
      return;
    }

    if (message.type !== 'Turn') return;
    const text = typeof message.transcript === 'string' ? message.transcript.trim() : '';

    if (!message.end_of_turn) {
      if (!text || text === this.lastInterim) return;
      this.speechStarted();
      this.lastInterim = text;
      callbacks.onInterimTranscript?.(text, assemblyResultMeta(message, false, false));
      return;
    }

    // The turn has ended, by its own quiet or because it was told to: settled and final are one moment here.
    const forced = this.forced;
    this.forced = false;
    this.speaking = false;
    this.lastInterim = '';
    const again = isCount(message.turn_order) && message.turn_order === this.settledOrder;
    if (isCount(message.turn_order)) this.settledOrder = message.turn_order;
    // A turn told to end with nothing said in it comes back empty: there is nothing to pass on.
    if (!text || again) return;
    const meta = assemblyResultMeta(message, true, forced);
    if (this.droppedBytes > 0) meta.droppedMs = this.droppedBytes / 8;
    callbacks.onSettledSegment?.(text, meta);
    callbacks.onFinalTranscript(text, meta.confidence, meta);
    callbacks.onUtteranceEnd?.();
  }

  private speechStarted(): void {
    if (this.speaking) return;
    this.speaking = true;
    this.options.callbacks.onSpeechStarted?.();
  }

  /** Audio for AssemblyAI, in messages of 40 ms: what is short of one waits for the next frame. */
  private take(chunk: Buffer): void {
    this.part = this.part.length > 0 ? Buffer.concat([this.part, chunk]) : chunk;
    while (this.part.length >= MESSAGE_BYTES) {
      this.send(this.part.subarray(0, MESSAGE_BYTES));
      this.part = this.part.subarray(MESSAGE_BYTES);
    }
  }

  /** What is short of a whole message, sent as it is: before the turn is told to end, or the session. */
  private flush(): void {
    if (this.part.length === 0) return;
    // Under 20 ms is refused (error 3007): filled out with mu-law silence to the least it takes.
    const least = MESSAGE_BYTES / 2;
    this.send(this.part.length >= least ? this.part : Buffer.concat([this.part, Buffer.alloc(least - this.part.length, 0xff)]));
    this.part = Buffer.alloc(0);
  }

  private send(message: Buffer): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(message);
      this.sentBytes += message.length;
    } else this.droppedBytes += message.length;
  }

  write(chunk: Buffer): void {
    if (this.closed) return;
    if (this.begun) return this.take(chunk);
    if (this.pendingBytes + chunk.length <= PENDING_MOST_BYTES) {
      this.pending.push(chunk);
      this.pendingBytes += chunk.length;
    } else this.droppedBytes += chunk.length;
  }

  /**
   * AssemblyAI's `ForceEndpoint`: it ends the turn now and sends it settled, and the session goes on. With nothing
   * said in the turn it answers with an empty one, which is not passed on: nothing here waits for the answer.
   */
  finalize(): void {
    if (!this.begun || this.closed || this.socket.readyState !== WebSocket.OPEN) return;
    this.flush();
    this.forced = true;
    this.socket.send(JSON.stringify({ type: 'ForceEndpoint' }));
  }

  /**
   * How the connection is keeping up. AssemblyAI does not say how far into the audio it has got (its times are not
   * of the audio sent), so it is never judged behind by that: what is waiting in the socket is what shows a stall.
   */
  health(): SttHealth {
    return {
      backlogBytes: this.begun ? this.socket.bufferedAmount : null,
      sentMs: this.sentBytes / 8,
      heardMs: null,
      behindMs: null,
      ready: this.begun && !this.closed && this.pending.length === 0,
    };
  }

  /** Ends the session: AssemblyAI settles what is left, says `Termination` and closes. It bills a session until it ends. */
  async finish(): Promise<void> {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    if (this.begun) this.flush();
    this.socket.send(JSON.stringify({ type: 'Terminate' }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'Terminate' }));
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) this.socket.close();
  }
}

/** An error or a close as AssemblyAI gave it, with what it means where that is known. */
function describe(code: number | undefined, text: string): string {
  const said = text.trim();
  // Its words for this are "Too many concurrent sessions"; what it counts is new sessions a minute (5 on a free account).
  if (/too many/i.test(said)) return `${code ?? 'error'} ${said}: the account's limit on new sessions a minute was reached`;
  if (code === 1008) return `1008 ${said || 'refused'}: the key or the account was not accepted`;
  return `${code ?? 'error'}${said ? ` ${said}` : ''}`;
}

export class AssemblyAiSttProvider implements SttProvider {
  readonly name = 'assemblyai';

  constructor(private readonly options: AssemblyAiOptions) {}

  async open(sessionOptions: SttSessionOptions): Promise<SttSession> {
    const params = new URLSearchParams({
      speech_model: this.options.model || ASSEMBLYAI_DEFAULT_MODEL,
      encoding: 'pcm_mulaw',
      sample_rate: String(sessionOptions.sampleRate),
    });
    // The key as it is, with no "Bearer" before it.
    const socket = new WebSocket(`${URL}?${params.toString()}`, { headers: { Authorization: this.options.apiKey } });
    return new AssemblyAiSession(socket, sessionOptions, this.options.apiKey);
  }
}
