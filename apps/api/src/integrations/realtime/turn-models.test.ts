import { describe, expect, it } from 'vitest';

import { SILERO_WINDOW, type SileroStream, type SileroWindow } from '../audio/silero-vad';
import type { SmartTurnResult } from '../audio/smart-turn';
import { ASK_AFTER_QUIET_MS, TurnListener, turnModelsPayload, type SmartTurnRunner } from './turn-models';

/** A Silero stream that says, window by window, what the test scripts: gathering 160-sample frames into windows of 256 as the real one does. */
function scriptedSilero(probabilities: () => number): SileroStream {
  let filled = 0;
  let index = 0;
  return {
    push: async (samples: Float32Array) => {
      const out: SileroWindow[] = [];
      filled += samples.length;
      while (filled >= SILERO_WINDOW) {
        filled -= SILERO_WINDOW;
        out.push({ index: index++, probability: probabilities(), ms: 0.4 });
      }
      return out;
    },
    close: () => undefined,
  } as unknown as SileroStream;
}

/** Smart Turn as the test says, keeping what it was given. */
function scriptedSmartTurn(probability = 0.9) {
  const given: Float32Array[] = [];
  const runner: SmartTurnRunner = {
    predict: async (turn) => {
      given.push(turn);
      return { probability, complete: probability > 0.5, featuresMs: 70, inferenceMs: 140 } satisfies SmartTurnResult;
    },
  };
  return { runner, given };
}

const FRAME = new Uint8Array(160).fill(0x00);

/** Feeds `ms` of audio from `atMs`, a 20 ms frame at a time, the windows it completes said to be speech or not. */
async function feed(listener: TurnListener, state: { speech: boolean; atMs: number }, ms: number, speech: boolean): Promise<void> {
  state.speech = speech;
  for (let i = 0; i < ms / 20; i += 1) {
    await listener.frame(FRAME, state.atMs);
    state.atMs += 20;
  }
}

describe('the turn listener', () => {
  it('asks Smart Turn once the quiet after speech reaches 200 ms, of the whole turn so far at 16 kHz', async () => {
    const state = { speech: false, atMs: 0 };
    const { runner, given } = scriptedSmartTurn();
    const listener = new TurnListener(scriptedSilero(() => (state.speech ? 0.95 : 0.02)), runner);
    await feed(listener, state, 960, true);
    await feed(listener, state, 160, false);
    expect(given).toHaveLength(0);
    await feed(listener, state, 160, false);
    expect(given).toHaveLength(1);
    // Every sample so far, doubled. 30 windows of speech end at 960 ms; the seventh quiet window ends at
    // 1 184 ms, inside the frame that ends at 1 200 ms: the turn so far is 1.2 s.
    expect(given[0]!.length).toBe(1_200 * 16);

    const turn = listener.turnEnded(1_900);
    expect(turn.speechMs).toBeGreaterThanOrEqual(928);
    expect(turn.asked).toHaveLength(1);
    expect(turn.asked[0]!.quietMs).toBeGreaterThanOrEqual(ASK_AFTER_QUIET_MS);
    expect(turn.asked[0]!.result?.probability).toBe(0.9);
  });

  it('asks again at the next quiet when the caller goes on, and not again in the same quiet', async () => {
    const state = { speech: false, atMs: 0 };
    const { runner, given } = scriptedSmartTurn(0.2);
    const listener = new TurnListener(scriptedSilero(() => (state.speech ? 0.95 : 0.02)), runner);
    await feed(listener, state, 640, true);
    await feed(listener, state, 1_000, false);
    await feed(listener, state, 640, true);
    await feed(listener, state, 1_000, false);
    expect(given).toHaveLength(2);
    expect(given[1]!.length).toBeGreaterThan(given[0]!.length);
  });

  it('does not ask after a click, or before any speech', async () => {
    const state = { speech: false, atMs: 0 };
    const { runner, given } = scriptedSmartTurn();
    const listener = new TurnListener(scriptedSilero(() => (state.speech ? 0.95 : 0.02)), runner);
    await feed(listener, state, 600, false);
    await feed(listener, state, 40, true);
    await feed(listener, state, 600, false);
    expect(given).toHaveLength(0);
  });

  it('starts each turn afresh where OpenAI ended the one before', async () => {
    const state = { speech: false, atMs: 0 };
    const { runner, given } = scriptedSmartTurn();
    const listener = new TurnListener(scriptedSilero(() => (state.speech ? 0.95 : 0.02)), runner);
    await feed(listener, state, 640, true);
    await feed(listener, state, 400, false);
    listener.turnEnded(state.atMs);
    await feed(listener, state, 640, true);
    await feed(listener, state, 400, false);
    const second = listener.turnEnded(state.atMs);
    expect(given).toHaveLength(2);
    // Only this turn's audio: it began at 1 040 ms, with nothing of the turn before.
    expect(given[1]!.length).toBeGreaterThan(640 * 16);
    expect(given[1]!.length).toBeLessThanOrEqual(1_040 * 16);
    expect(second.asked).toHaveLength(1);
  });

  it('records each turn counted back from OpenAI\'s end of it', () => {
    expect(
      turnModelsPayload({
        speechMs: 960,
        lastSpeechAtMs: 1_000,
        endedAtMs: 1_900,
        asked: [
          { atMs: 1_224, quietMs: 224, turnMs: 1_224, result: { probability: 0.9134, complete: true, featuresMs: 70.4, inferenceMs: 139.6 }, answeredAtMs: 1_460 },
          { atMs: 1_800, quietMs: 224, turnMs: 1_800 },
        ],
      }),
    ).toEqual({
      speechMs: 960,
      lastSpeechBeforeEndMs: 900,
      asked: [
        { beforeEndMs: 676, quietMs: 224, turnMs: 1_224, probability: 0.913, complete: true, featuresMs: 70, inferenceMs: 140, answeredBeforeEndMs: 440 },
        { beforeEndMs: 100, quietMs: 224, turnMs: 1_800, pending: true },
      ],
    });
  });
});
