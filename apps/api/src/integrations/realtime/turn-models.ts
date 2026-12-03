/**
 * Two open models listening beside a call, in shadow: nothing a caller
 * hears depends on them, and nothing reads what they say except the turn's
 * timing record (TURN_TIMING `turnModels`) and the offline measures.
 *
 *   Silero VAD   speech or not, every 32 ms of the caller's 8 kHz audio.
 *   Smart Turn   has the caller finished? Asked when Silero has heard about
 *                200 ms of quiet after speech, of the whole turn so far (its
 *                last 8 s, at 16 kHz); asked again at the next such quiet if
 *                the caller goes on.
 *
 * A turn here is what OpenAI's detector makes one: from the end of the turn
 * before to the end of this one. Smart Turn runs in a worker thread, so its
 * tens of milliseconds never hold up a frame of this call or any other;
 * Silero's runs are inside onnxruntime's own threads.
 *
 * `TurnListener` is the logic, given the models; `TurnModelsShadow` is the
 * same for a live call, with its failures kept to itself.
 */

import { join } from 'node:path';
import { existsSync } from 'node:fs';

import { Logger } from '@nestjs/common';

import { Upsample8kTo16k, mulawToFloat } from '../audio/resample';
import { SILERO_WINDOW_MS, SileroVad, type SileroStream, type SileroWindow } from '../audio/silero-vad';
import { SmartTurnWorker, type SmartTurnResult } from '../audio/smart-turn';
import { turnModelsDir } from '../audio/fetch-turn-models';

/** Injection token: the provider of a shadow per call, or null when they are off. */
export const REALTIME_TURN_MODELS = Symbol('REALTIME_TURN_MODELS');

/** A window at or above this is speech (Silero's own default threshold). */
export const SPEECH_PROBABILITY = 0.5;
/** A window below this is quiet; between the two, neither (Silero's neg_threshold: threshold - 0.15). */
export const QUIET_PROBABILITY = 0.35;
/** Quiet after speech before Smart Turn is asked: seven windows, 224 ms, the first count of whole windows past 200 ms. */
export const ASK_AFTER_QUIET_MS = 200;
/** Speech a turn must have held before its quiet is worth asking about: three windows, not a click. */
export const SPEECH_BEFORE_ASKING_MS = 96;
/** The most of a turn kept: Smart Turn looks at the last 8 s, and a little more is kept than that. */
const KEPT_SAMPLES = 10 * 16_000;

/** One time Smart Turn was asked about a turn. Positions are in the caller's audio, in ms. */
export interface SmartTurnAsked {
  /** Where the quiet reached `ASK_AFTER_QUIET_MS`: the end of the window that took it there. */
  atMs: number;
  /** The quiet by then, since the end of the last speech window. */
  quietMs: number;
  /** How much of the turn was given: its length, before Smart Turn's own cut to 8 s. */
  turnMs: number;
  /** Filled in when it answers. */
  result?: SmartTurnResult;
  /** Where the caller's audio had got to when the answer came (live calls only). */
  answeredAtMs?: number;
  /** Silero heard speech again before the answer came (live calls only): the answer is about a turn that went on. */
  resumedBeforeAnswer?: true;
  error?: string;
}

/** What the two models made of one turn. */
export interface TurnModelsOfTurn {
  /** Silero speech in the turn, in ms (windows at or above `SPEECH_PROBABILITY`). */
  speechMs: number;
  /** The end of its last speech window, or null when it heard none. */
  lastSpeechAtMs: number | null;
  /** Where OpenAI ended the turn, by the caller's audio received then. */
  endedAtMs: number;
  asked: SmartTurnAsked[];
}

/** What a model runner must do: Smart Turn, in a worker or in this thread. */
export interface SmartTurnRunner {
  predict(turn: Float32Array): Promise<SmartTurnResult>;
}

/**
 * The listening logic. Fed every frame of the caller's audio and told when
 * OpenAI ends a turn; asks Smart Turn at each quiet after speech.
 */
export class TurnListener {
  private readonly upsample = new Upsample8kTo16k();
  private chunks: Float32Array[] = [];
  private kept = 0;
  /** Where the Silero stream's audio begins in the caller's audio. */
  private origin: number | null = null;
  private turn: TurnModelsOfTurn;
  private quietMs = 0;
  /** Smart Turn may be asked at the next quiet: speech has come since it was last asked. */
  private armed = false;
  /** Asks not yet answered. */
  private readonly unanswered = new Set<SmartTurnAsked>();

  constructor(
    private readonly silero: SileroStream,
    private readonly smartTurn: SmartTurnRunner,
    /** Where the caller's audio has got to: read when an answer comes. Offline, nothing. */
    private readonly now: (() => number) | null = null,
    /** Called with every Silero window, for measures that want them all. */
    private readonly onWindow?: (window: SileroWindow & { endMs: number }) => void,
  ) {
    this.turn = this.newTurn(0);
  }

  /**
   * One frame of the caller's 8 kHz μ-law, and where it begins. Resolves once
   * Silero has judged the windows it completes and any Smart Turn asked of
   * them has answered: live calls do not wait for it; offline tools do.
   */
  frame(mulaw: Uint8Array, atMs: number): Promise<void> {
    if (this.origin === null) this.origin = atMs;
    const samples = mulawToFloat(mulaw);
    this.keep(this.upsample.push(samples));
    return this.silero.push(samples).then((windows) => this.judged(windows));
  }

  /** OpenAI has ended the turn: what the models made of it, and a new turn begins. Asks still out fill in the record they belong to. */
  turnEnded(atMs: number): TurnModelsOfTurn {
    const done = this.turn;
    done.endedAtMs = atMs;
    this.turn = this.newTurn(atMs);
    this.chunks = [];
    this.kept = 0;
    this.quietMs = 0;
    this.armed = false;
    return done;
  }

  private newTurn(atMs: number): TurnModelsOfTurn {
    return { speechMs: 0, lastSpeechAtMs: null, endedAtMs: atMs, asked: [] };
  }

  private keep(samples: Float32Array): void {
    this.chunks.push(samples);
    this.kept += samples.length;
    while (this.kept - (this.chunks[0]?.length ?? 0) >= KEPT_SAMPLES) this.kept -= this.chunks.shift()!.length;
  }

  private turnSoFar(): Float32Array {
    const out = new Float32Array(this.kept);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  private async judged(windows: readonly SileroWindow[]): Promise<void> {
    const asks: Promise<void>[] = [];
    for (const window of windows) {
      const endMs = (this.origin ?? 0) + (window.index + 1) * SILERO_WINDOW_MS;
      this.onWindow?.({ ...window, endMs });
      const turn = this.turn;
      if (window.probability >= SPEECH_PROBABILITY) {
        turn.speechMs += SILERO_WINDOW_MS;
        turn.lastSpeechAtMs = endMs;
        this.quietMs = 0;
        this.armed = true;
        for (const asked of this.unanswered) asked.resumedBeforeAnswer = true;
      } else if (window.probability < QUIET_PROBABILITY && turn.lastSpeechAtMs !== null) {
        this.quietMs += SILERO_WINDOW_MS;
        if (this.armed && this.quietMs >= ASK_AFTER_QUIET_MS && turn.speechMs >= SPEECH_BEFORE_ASKING_MS) {
          this.armed = false;
          asks.push(this.ask(turn, endMs));
        }
      }
    }
    await Promise.all(asks);
  }

  private async ask(turn: TurnModelsOfTurn, atMs: number): Promise<void> {
    const samples = this.turnSoFar();
    const asked: SmartTurnAsked = { atMs, quietMs: this.quietMs, turnMs: Math.round(samples.length / 16) };
    turn.asked.push(asked);
    this.unanswered.add(asked);
    try {
      asked.result = await this.smartTurn.predict(samples);
    } catch (error) {
      asked.error = error instanceof Error ? error.message : String(error);
    }
    this.unanswered.delete(asked);
    if (this.now) asked.answeredAtMs = this.now();
  }
}

/** A turn's record as TURN_TIMING carries it: figures counted back from OpenAI's end of the turn, rounded. */
export function turnModelsPayload(turn: TurnModelsOfTurn): Record<string, unknown> {
  const before = (atMs: number) => Math.round(turn.endedAtMs - atMs);
  return {
    speechMs: turn.speechMs,
    ...(turn.lastSpeechAtMs !== null ? { lastSpeechBeforeEndMs: before(turn.lastSpeechAtMs) } : {}),
    asked: turn.asked.map((asked) => ({
      beforeEndMs: before(asked.atMs),
      quietMs: asked.quietMs,
      turnMs: asked.turnMs,
      ...(asked.result
        ? {
            probability: Math.round(asked.result.probability * 1_000) / 1_000,
            complete: asked.result.complete,
            featuresMs: Math.round(asked.result.featuresMs),
            inferenceMs: Math.round(asked.result.inferenceMs),
          }
        : asked.error
          ? { error: asked.error }
          : { pending: true }),
      ...(asked.answeredAtMs !== undefined ? { answeredBeforeEndMs: before(asked.answeredAtMs) } : {}),
      ...(asked.resumedBeforeAnswer ? { resumedBeforeAnswer: true } : {}),
    })),
  };
}

/** The shadow on a live call: never throws, and once anything fails it stops listening for the rest of the call. */
export class TurnModelsShadow {
  private readonly listener: TurnListener;
  private failed = false;

  constructor(
    private readonly silero: SileroStream,
    smartTurn: SmartTurnRunner,
    now: () => number,
    onWindow?: (window: SileroWindow & { endMs: number }) => void,
  ) {
    this.listener = new TurnListener(silero, smartTurn, now, onWindow);
  }

  frame(mulaw: Uint8Array, atMs: number): void {
    if (this.failed) return;
    try {
      this.listener.frame(mulaw, atMs).catch(() => {
        this.failed = true;
      });
    } catch {
      this.failed = true;
    }
  }

  /** What the models made of the turn OpenAI has just ended; null once they have failed. */
  turnEnded(atMs: number): TurnModelsOfTurn | null {
    if (this.failed) return null;
    return this.listener.turnEnded(atMs);
  }

  close(): void {
    this.silero.close();
  }
}

/**
 * The models for a call whose turns the gateway ends itself
 * (AI_REALTIME_ENDPOINT=own, kernel/own-turns.ts): Silero's verdict on every
 * 32 ms of the caller's audio, handed back as it comes, and Smart Turn asked
 * on demand about any stretch of the last ten seconds. What to make of them
 * is the machine's; this only runs them.
 */
export interface OwnTurnModels {
  /** One frame of the caller's 8 kHz μ-law, beginning at `atMs`; `windows` is given each 32 ms it completes, in order. */
  frame(mulaw: Uint8Array, atMs: number, windows: (list: ReadonlyArray<{ endMs: number; probability: number }>) => void): void;
  /** Smart Turn on the caller's audio from `fromMs` to `toMs` (it looks at the last 8 s of it). */
  ask(fromMs: number, toMs: number): Promise<SmartTurnResult>;
  close(): void;
}

/** The caller's audio kept for Smart Turn: a little more than it looks at. */
const OWN_KEPT_MS = 10_000;

class OwnListener implements OwnTurnModels {
  private readonly logger = new Logger('TurnModels');
  private readonly upsample = new Upsample8kTo16k();
  private readonly kept: Array<{ atMs: number; samples: Float32Array }> = [];
  private origin: number | null = null;
  private failed = false;

  constructor(
    private readonly silero: SileroStream,
    private readonly smartTurn: SmartTurnRunner,
  ) {}

  frame(mulaw: Uint8Array, atMs: number, windows: (list: ReadonlyArray<{ endMs: number; probability: number }>) => void): void {
    if (this.failed) return;
    if (this.origin === null) this.origin = atMs;
    const samples = mulawToFloat(mulaw);
    this.kept.push({ atMs, samples: this.upsample.push(samples) });
    while (this.kept.length > 0 && atMs - this.kept[0]!.atMs > OWN_KEPT_MS) this.kept.shift();
    const origin = this.origin;
    this.silero.push(samples).then(
      (judged) => {
        if (judged.length > 0) windows(judged.map((window) => ({ endMs: origin + (window.index + 1) * SILERO_WINDOW_MS, probability: window.probability })));
      },
      (error: unknown) => {
        this.failed = true;
        this.logger.warn(`Silero failed on a call, and its turns are opened by the live words alone from here: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
  }

  ask(fromMs: number, toMs: number): Promise<SmartTurnResult> {
    const parts = this.kept.filter((part) => part.atMs >= fromMs && part.atMs < toMs).map((part) => part.samples);
    const audio = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      audio.set(part, at);
      at += part.length;
    }
    return this.smartTurn.predict(audio);
  }

  close(): void {
    this.silero.close();
  }
}

/** The models, loaded once for the process; a shadow made from them for each call. */
export class TurnModels {
  private constructor(
    private readonly vad: SileroVad,
    private readonly smartTurn: SmartTurnWorker,
  ) {}

  /** Loads both from `dir`, or returns null, saying why, when they cannot be. */
  static async load(dir = turnModelsDir(), threads = 2): Promise<TurnModels | null> {
    const logger = new Logger('TurnModels');
    const silero = join(dir, 'silero_vad.onnx');
    const smartTurn = join(dir, 'smart-turn-v3.2-cpu.onnx');
    if (!existsSync(silero) || !existsSync(smartTurn)) {
      logger.warn(`AI_REALTIME_TURN_MODELS=shadow, but the models are not in ${dir}: run npm run models:fetch. Calls go on without them.`);
      return null;
    }
    try {
      const made = new TurnModels(await SileroVad.load(silero), await SmartTurnWorker.start(smartTurn, threads));
      logger.log('Silero VAD and Smart Turn v3.2 are listening to each call in shadow: nothing a caller hears depends on them.');
      return made;
    } catch (error) {
      logger.warn(`The turn models could not be loaded, and calls go on without them: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** `onWindow`: each of Silero's verdicts, as it comes (the gateway keeps where it heard speech, `keepFrom`). */
  forCall(now: () => number, onWindow?: (window: SileroWindow & { endMs: number }) => void): TurnModelsShadow {
    return new TurnModelsShadow(this.vad.stream(), this.smartTurn, now, onWindow);
  }

  /** For a call whose turns the gateway ends itself (AI_REALTIME_ENDPOINT=own). */
  forOwnCall(): OwnTurnModels {
    return new OwnListener(this.vad.stream(), this.smartTurn);
  }
}

/** What the gateway is given: something that makes a shadow for a call, and the models for a call it ends the turns of. */
export type TurnModelsProvider = Partial<Pick<TurnModels, 'forCall' | 'forOwnCall'>>;
