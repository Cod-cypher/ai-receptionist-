/**
 * The kind of a caller line, for the audio rehearsal's count of fillers that do not fit: kept by the line's words in
 * `turn-kinds.json`, so a real call's lines are labelled once and can be corrected by hand. Lines not there yet are
 * labelled by the reliable model (`labelLines`) and added.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { TextModel } from '../../../../cascade/text-model';
import { sourceDir } from '../../../../cascade/scoreboard/score';
import { plainWords, type TurnKind } from './counts';

const KINDS: readonly TurnKind[] = ['answer', 'question', 'complaint', 'greeting', 'line_check', 'correction', 'other', 'no_words'];
const file = (): string => join(sourceDir(__dirname), 'turn-kinds.json');

let cache: Record<string, TurnKind> | null = null;

function load(): Record<string, TurnKind> {
  if (!cache) cache = existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Record<string, TurnKind>) : {};
  return cache;
}

export function kindOfLine(words: string): TurnKind | undefined {
  return load()[plainWords(words)];
}

const SYSTEM = `You label what a caller's line is, on a phone call to a towing company's receptionist. For each numbered line answer with one word:
answer      it answers the question it was asked, or gives a detail (a place, a vehicle, a name, a number, yes, no, "I don't know")
question    it asks the receptionist something (also small talk that asks, "How are you?")
complaint   it complains about the receptionist, the questions, the pace or being repeated to, even when worded as a question
greeting    only a greeting ("Hi.", "Hello.")
line_check  only about whether they can be heard ("Can you hear me?", "Hello? Are you there?")
correction  it says something the receptionist has is wrong, and gives what is right
other       anything else: a remark, half a sentence, chat that asks nothing
Reply with the numbers and labels only, one a line: "1 answer".`;

/** Labels the lines not labelled yet, with the reliable model, and keeps them. Returns how many were added. */
export async function labelLines(lines: ReadonlyArray<{ said: string; question?: string | null }>, model: TextModel): Promise<number> {
  const known = load();
  const fresh = [...new Map(lines.filter((line) => line.said.trim() && !known[plainWords(line.said)]).map((line) => [plainWords(line.said), line])).values()];
  if (fresh.length === 0) return 0;
  const content = fresh.map((line, i) => `${i + 1}. ${line.question ? `(asked: "${line.question}") ` : ''}"${line.said}"`).join('\n');
  let text = '';
  for await (const event of model.stream({ system: SYSTEM, messages: [{ role: 'user', content }], tools: [], maxTokens: 20 + fresh.length * 8 })) if (event.type === 'text') text += event.text;
  let added = 0;
  for (const row of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)[.:)]?\s+([a-z_]+)/i.exec(row);
    const line = match ? fresh[Number(match[1]) - 1] : undefined;
    const kind = match?.[2]?.toLowerCase() as TurnKind | undefined;
    if (!line || !kind || !KINDS.includes(kind)) continue;
    known[plainWords(line.said)] = kind;
    added += 1;
  }
  if (added > 0 && !process.env.TURN_KINDS_READ_ONLY) writeFileSync(file(), `${JSON.stringify(Object.fromEntries(Object.entries(known).sort(([a], [b]) => a.localeCompare(b))), null, 1)}\n`);
  return added;
}
