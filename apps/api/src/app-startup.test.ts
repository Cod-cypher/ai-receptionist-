/**
 * The API is built and started on every voice pipeline, the way it is run
 * (`nest build`, then `node dist/main.js`), and must reach "Listening".
 *
 * Unit tests never build the app, and vitest's compiler emits no decorator
 * metadata: a type-only import of an injected service passed every test and
 * stopped the API from starting on every pipeline (found by hand on
 * 3 December 2026). This is the test that would have caught it.
 *
 * Keys are placeholders, set over anything in .env, so nothing is spent and
 * nothing real is called; the database and Redis need not be up (their
 * errors are logged, and the API still listens). Takes about a minute.
 * SKIP_STARTUP_TEST=1 skips it.
 */

import { execSync, spawn } from 'node:child_process';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

const API = resolve(__dirname, '..');
const PIPELINES = ['gather', 'stream', 'chatgpt', 'cascade'] as const;
const START_LIMIT_MS = 60_000;

/** Placeholder keys: every pipeline's start-up check is met, and no provider is reached with a real key. */
const PLACEHOLDERS: Record<string, string> = {
  OPENAI_API_KEY: 'sk-startup-test',
  DEEPGRAM_API_KEY: 'startup-test',
  OPENROUTER_API_KEY: 'startup-test',
  ELEVENLABS_API_KEY: 'startup-test',
  ELEVENLABS_VOICE_ID: 'startup-test',
  ANTHROPIC_API_KEY: 'startup-test',
  TYPESAFE_API_KEY: 'startup-test',
  AI_REALTIME_LINES_DIR: 'off',
  NODE_ENV: 'development',
};

const run = process.env.SKIP_STARTUP_TEST ? describe.skip : describe;

/** Starts the built API on `pipeline`; resolves with what it printed once it listens, rejects if it exits or stalls first. */
function start(pipeline: string, port: number): Promise<string> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, ['dist/main.js'], { cwd: API, env: { ...process.env, ...PLACEHOLDERS, VOICE_PIPELINE: pipeline, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) failed(error);
      else done(output);
    };
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      if (/Listening on port/.test(output)) finish(null);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', (code) => finish(new Error(`the API on ${pipeline} exited (${code}) before listening:\n${output.slice(-3_000)}`)));
    const timer = setTimeout(() => finish(new Error(`the API on ${pipeline} did not listen within ${START_LIMIT_MS / 1000} s:\n${output.slice(-3_000)}`)), START_LIMIT_MS);
  });
}

run('the API starts on every voice pipeline', () => {
  beforeAll(() => {
    execSync('npm run build', { cwd: API, stdio: 'pipe' });
  }, 300_000);

  for (const [i, pipeline] of PIPELINES.entries()) {
    it(`starts and listens with VOICE_PIPELINE=${pipeline}`, async () => {
      const output = await start(pipeline, 39_100 + i);
      expect(output).toMatch(/Listening on port/);
      // Nest's own words for a provider it could not build: the failure this test is for.
      expect(output).not.toMatch(/Nest can't resolve dependencies/);
    }, START_LIMIT_MS + 10_000);
  }
});
