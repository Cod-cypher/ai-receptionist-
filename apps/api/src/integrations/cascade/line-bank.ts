/**
 * The cascade pipeline's fixed lines (greetings, fillers) as audio, made once
 * and kept.
 *
 * A fixed line is the same words every call, so paying the voice for it on
 * every call, and waiting for it, buys nothing. Each is synthesised once in
 * the call voice, held in memory for the calls of this process and written to
 * the line store, so the next start of the API reads it back from disk and
 * asks the voice for nothing.
 */

import { Logger } from '@nestjs/common';

import type { LineStore, LineVoice } from '../realtime/line-store';
import type { CascadeVoice } from './voice';

/**
 * The voice the line store keys its directory on, from a voice's `name`
 * (`elevenlabs:<model>:<voiceId>`): a take is only right for calls in the
 * same model and voice. A name of another shape is kept whole as the voice,
 * so it still gets a directory of its own.
 */
export function lineVoiceOf(voiceName: string): LineVoice {
  const parts = voiceName.split(':');
  const voice = parts.at(-1);
  if (parts.length >= 3 && voice) return { voice, model: parts.slice(1, -1).join(':') };
  return { voice: voiceName, model: parts[0] ?? 'unknown' };
}

export class LineBank {
  private readonly held = new Map<string, Buffer>();
  private readonly logger = new Logger('LineBank');

  constructor(
    private readonly voice: Pick<CascadeVoice, 'synthesize' | 'name'>,
    private readonly store: LineStore | null,
  ) {}

  /** The audio of exactly this line, or null when it has not been made: from memory, else from the store. */
  get(text: string): Buffer | null {
    const held = this.held.get(text);
    if (held) return held;
    const stored = this.store?.read(text) ?? null;
    if (stored) this.held.set(text, stored);
    return stored;
  }

  has(text: string): boolean {
    return this.get(text) !== null;
  }

  /**
   * Makes every line not already held. One at a time, so start-up does not
   * spend the voice's concurrency that the first call may need. A line that
   * fails is logged and left out, never thrown: the call goes on without it,
   * and it is tried again at the next start.
   */
  async make(texts: readonly string[]): Promise<void> {
    for (const text of texts) {
      if (this.has(text)) continue;
      try {
        const audio = await this.voice.synthesize(text);
        if (audio.length === 0) throw new Error('the voice gave no audio');
        this.held.set(text, audio);
        this.store?.write(text, audio);
      } catch (error) {
        this.logger.warn(`The line "${text}" could not be made in ${this.voice.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
