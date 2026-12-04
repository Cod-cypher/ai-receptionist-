/**
 * npm run cascade:collect -- [journal dir or files...] [--out file]
 * Writes every caller line of the real call journals, with the question it followed (`collect.ts`). With no place
 * given: CALL_JOURNAL_DIR.
 */

import { writeFileSync } from 'node:fs';

import { collectLines } from './collect';

const argv = process.argv.slice(2);
const outAt = argv.indexOf('--out');
const out = outAt >= 0 ? argv[outAt + 1] : undefined;
const places = argv.filter((arg, i) => !arg.startsWith('--') && i !== outAt + 1);
const where = places.length > 0 ? places : process.env.CALL_JOURNAL_DIR ? [process.env.CALL_JOURNAL_DIR] : [];
if (where.length === 0) throw new Error('No journals: give a file or directory, or set CALL_JOURNAL_DIR.');
const lines = collectLines(where);
const json = JSON.stringify(lines, null, 1);
if (out) writeFileSync(out, `${json}\n`);
else console.log(json);
console.error(`${lines.length} caller lines from ${new Set(lines.map((line) => line.call)).size} calls`);
