/**
 * The live transcriber's connection, opened for a call when Twilio's voice
 * webhook arrives, a second or two before the call's media stream starts.
 *
 * Opened at the stream's start, the connection took that long and more to
 * be ready (on a real call, 151e1a32, it still was not after 2 s), and the
 * caller's first words came 2.4 to 3.3 s behind them. Opened at the webhook,
 * the time Twilio takes to set the stream up is spent opening it.
 *
 * Nothing is sent on it until the call takes it: its socket opens and waits,
 * kept alive by the provider. A connection not taken within `keepMs` (a
 * stream that never came, or was refused) is closed.
 */

import { Logger } from '@nestjs/common';

import type { SttOpened, SttProvider, SttSession, SttSessionCallbacks, SttSessionOptions } from '../stt/stt-provider.interface';

export const STT_PREOPENER = Symbol('STT_PREOPENER');

/** How long a connection opened at the webhook waits for its call's stream. */
export const PREOPEN_KEEP_MS = 20_000;

/** The settings every live transcriber is opened with: the call's audio as Twilio sends it. */
const CALL_AUDIO = { encoding: 'mulaw', sampleRate: 8000, language: 'en' } as const;

interface Opened {
  session: Promise<SttSession>;
  /** Whom its events go to: nobody until a call takes it. */
  target: SttSessionCallbacks | null;
  /** When its socket opened, if it has. */
  opened: SttOpened | null;
  /** It closed or failed before it was taken: of no use. */
  dead: boolean;
  timer: ReturnType<typeof setTimeout>;
}

export class SttPreopener {
  private readonly logger = new Logger('SttPreopener');
  private readonly waiting = new Map<string, Opened>();

  constructor(
    private readonly provider: SttProvider,
    private readonly keepMs = PREOPEN_KEEP_MS,
  ) {}

  /** At the voice webhook: a connection is opened for the call `callSid`, to be taken by its stream. */
  open(callSid: string, extra: { keyterms?: readonly string[] } = {}): void {
    if (!callSid || this.waiting.has(callSid)) return;
    const entry = {} as Opened;
    // Its events go to the call once it has taken it; before that only whether it opened, or died, is kept.
    const relay: SttSessionCallbacks = {
      onSpeechStarted: (meta) => entry.target?.onSpeechStarted?.(meta),
      onInterimTranscript: (text, meta) => entry.target?.onInterimTranscript?.(text, meta),
      onSettledSegment: (text, meta) => entry.target?.onSettledSegment?.(text, meta),
      onFinalTranscript: (text, confidence, meta) => entry.target?.onFinalTranscript(text, confidence, meta),
      onUtteranceEnd: (meta) => entry.target?.onUtteranceEnd?.(meta),
      onError: (error) => {
        if (entry.target) entry.target.onError(error);
        else entry.dead = true;
      },
      onClose: () => {
        if (entry.target) entry.target.onClose?.();
        else entry.dead = true;
      },
      onOpen: (opened) => {
        if (entry.target) entry.target.onOpen?.(opened);
        else entry.opened = opened;
      },
    };
    entry.target = null;
    entry.opened = null;
    entry.dead = false;
    entry.session = this.provider.open({ ...CALL_AUDIO, ...(extra.keyterms?.length ? { keyterms: extra.keyterms } : {}), callbacks: relay });
    entry.session.catch(() => {
      entry.dead = true;
    });
    entry.timer = setTimeout(() => {
      if (this.waiting.get(callSid) !== entry) return;
      this.waiting.delete(callSid);
      void entry.session.then((session) => session.close()).catch(() => undefined);
    }, this.keepMs);
    entry.timer.unref?.();
    this.waiting.set(callSid, entry);
  }

  /**
   * The provider a call's live transcriber opens with: its first connection
   * is the one opened at the call's webhook, when there is one still good,
   * and every one after (a new connection for one that stalled) is opened
   * as before.
   */
  forCall(callSid: string | null): SttProvider {
    let first = true;
    return {
      name: this.provider.name,
      open: (options: SttSessionOptions) => {
        const entry = first && callSid ? this.take(callSid) : null;
        first = false;
        if (!entry) return this.provider.open(options);
        entry.target = options.callbacks;
        // Opened before the call took it: the call hears of it now, once it has its session.
        const opened = entry.opened;
        if (opened) void Promise.resolve().then(() => entry.target?.onOpen?.(opened));
        return entry.session;
      },
    };
  }

  private take(callSid: string): Opened | null {
    const entry = this.waiting.get(callSid);
    if (!entry) return null;
    this.waiting.delete(callSid);
    clearTimeout(entry.timer);
    if (entry.dead) {
      void entry.session.then((session) => session.close()).catch(() => undefined);
      this.logger.warn(`The live transcriber opened for call ${callSid} at its webhook closed before the call took it; opening another`);
      return null;
    }
    return entry;
  }

  /** Connections waiting for their call: for tests. */
  get size(): number {
    return this.waiting.size;
  }
}
