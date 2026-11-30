/**
 * Downloads the two open turn models into `.cache/models` (or
 * TURN_MODELS_DIR), checking each against the SHA-256 it was tested with.
 *
 *   npm run models:fetch
 *
 * Free: two files from GitHub and Hugging Face, about 11 MB, nothing sent.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const TURN_MODEL_FILES = [
  {
    file: 'silero_vad.onnx',
    url: 'https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx',
    sha256: 'f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31',
  },
  {
    file: 'smart-turn-v3.2-cpu.onnx',
    url: 'https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx',
    sha256: '2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f',
  },
] as const;

/** Where the models are kept: TURN_MODELS_DIR, or `.cache/models` in apps/api. */
export function turnModelsDir(): string {
  return resolve(process.env.TURN_MODELS_DIR ?? join(__dirname, '..', '..', '..', '.cache', 'models'));
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function main(): Promise<void> {
  const dir = turnModelsDir();
  mkdirSync(dir, { recursive: true });
  for (const model of TURN_MODEL_FILES) {
    const path = join(dir, model.file);
    if (existsSync(path) && sha256(readFileSync(path)) === model.sha256) {
      console.log(`✓ ${model.file} already there`);
      continue;
    }
    const response = await fetch(model.url);
    if (!response.ok) throw new Error(`${model.file}: HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    const got = sha256(data);
    if (got !== model.sha256) throw new Error(`${model.file}: SHA-256 ${got}, expected ${model.sha256}. Not saved.`);
    writeFileSync(path, data);
    console.log(`✓ ${model.file} (${(data.length / 1e6).toFixed(1)} MB)`);
  }
  console.log(`\nIn ${dir}`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
