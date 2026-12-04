/**
 * Every caller line of every real call journal, with what the receptionist had said before it and the last question
 * the caller heard: the scoreboard's lines (`lines.json`). Both pipelines' journals are read:
 *  - realtime: the caller's line is `call/callSession.judgeCallerLine`, the receptionist's `callSession.appendAiTranscriptLine`;
 *  - cascade: the caller's line is `cascade/words`, the receptionist's an `AI_RESPONSE` that was heard (not a filler).
 * A line said again in the same call is kept once; a line that is only the start of the next one (the realtime path
 * judged a line before it was finished) is dropped.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { questionIn } from '../understanding';

export interface CollectedLine {
  /** The call's id: the first eight characters of the journal's name. */
  call: string;
  /** What the receptionist had said last before it (not a filler); empty before the greeting was heard. */
  after: string;
  /** The last question the caller heard, word for word; null if none had been asked. */
  question: string | null;
  /** The caller's words, as the call had them. */
  said: string;
}

interface Entry {
  source?: string;
  name?: string;
  data?: Record<string, unknown>;
}

const args = (data: Record<string, unknown> | undefined) => (data?.args ?? {}) as Record<string, unknown>;

/** The lines of one journal. */
export function linesOfJournal(path: string): CollectedLine[] {
  const call = basename(path).slice(0, 8);
  const rows: CollectedLine[] = [];
  const seen = new Set<string>();
  let after = '';
  let question: string | null = null;
  const heard = (text: string) => {
    after = text;
    question = questionIn(text) ?? question;
  };
  const entries = readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line) as Entry;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is Entry => entry !== null);
  const cascade = entries.some((entry) => entry.source === 'cascade');
  for (const { source, name, data } of entries) {
    if (source === 'call' && name === 'callSession.appendAiTranscriptLine') {
      const text = args(data).text;
      if (typeof text === 'string' && text) heard(text);
    }
    if (source === 'call' && name === 'callSession.logCallEvent') {
      const a = args(data);
      const payload = (a.payload ?? {}) as Record<string, unknown>;
      if (a.type === 'AI_RESPONSE' && payload.kind !== 'filler' && typeof payload.heard === 'string' && payload.heard) heard(payload.heard);
    }
    let text: unknown = null;
    if (cascade && source === 'cascade' && name === 'words') text = data?.words;
    else if (!cascade && source === 'call' && name === 'callSession.judgeCallerLine') text = args(data).text;
    if (typeof text === 'string' && text.trim() && !seen.has(text)) {
      seen.add(text);
      rows.push({ call, after, question, said: text });
    }
  }
  // The start of a line judged before the rest of it came: only the whole line is the caller's.
  return rows.filter((row, i) => {
    const next = rows[i + 1];
    return !(next && next.said !== row.said && next.said.startsWith(row.said) && next.after === row.after);
  });
}

/** The lines of every journal in the places given (files or directories), oldest journal first. */
export function collectLines(places: readonly string[]): CollectedLine[] {
  const files = places.flatMap((place) =>
    statSync(place).isDirectory()
      ? readdirSync(place)
          .filter((name) => name.endsWith('.jsonl'))
          .map((name) => join(place, name))
      : [place],
  );
  files.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
  return files.flatMap(linesOfJournal);
}
