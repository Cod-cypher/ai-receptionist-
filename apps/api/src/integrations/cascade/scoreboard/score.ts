/**
 * The scoreboard of the understanding step: every caller line of the real calls (`lines.json`, from `collect.ts`),
 * labelled with what it should mean as a reply to the question it followed, and the reading of it by the read as it
 * was before the understanding step and as it is now.
 *
 * A line is labelled with the answers that are right for it (more than one where they mean the same: "It's stuck." to
 * "Does it roll and steer, or is it stuck where it is?" is the option, a no or a detail), what the caller also did
 * (asked, complained, made small talk, or none), and, where the answer is a choice, what it means: a yes to "Is it a
 * tow you need, or something else?" means a tow. Lines whose meaning is not clear from their words carry `unsure`.
 *
 * Scoring:
 *  - answer: a line with a meaning is right only when that meaning was saved (the tow, the vehicle that cannot move);
 *    "none", where the label allows it, is right when nothing was saved. Any other line is right when the reading's
 *    answer is one of the label's.
 *  - also: the reading's is one of the label's.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { asksToHearAgain, classifyCallerWords, readYesNo, saysDoesNotKnow, saysUnsure } from '../../realtime/caller-words';
import { saysSomethingElse, serviceNamed } from '../service-words';
import { meaningOf, understandByRules, type AlsoKind, type AnswerKind, type Understanding } from '../understanding';

export interface ScoreLine {
  id: number;
  call: string;
  /** What the receptionist had said last; empty when the greeting was not journalled. */
  after: string;
  /** The last question the caller heard. */
  question: string | null;
  /** The plan's question at the time (`NextAction`). */
  action: string;
  said: string;
  expect: {
    answer: AnswerKind[];
    also: AlsoKind[];
    /** What the answer means, when it is a choice: `{ serviceType: 'tow' }`, `{ vehicleMovable: false }`, `{ somethingElse: true }`. */
    means?: Record<string, unknown>;
  };
  /** Why the label is not certain, for the person to check. */
  unsure?: string;
}

/** What a read made of a line. */
export interface Reading {
  answer: AnswerKind;
  option?: string;
  also: AlsoKind;
  /** What was saved from it, the meaning of a yes or a choice included; `somethingElse` for "something else". */
  slots: Record<string, unknown>;
  by: 'rules' | 'model' | 'words';
}

/**
 * The source folder of a compiled file's folder: the API runs from `dist/`, where the JSON kept beside the code is not
 * copied (real call f26a19dd, 8 December 2026: the call was not kept as a test, for want of `lines.json` in `dist/`).
 */
export function sourceDir(dir: string): string {
  return dir.replace(/([\\/])dist([\\/])/, '$1src$2');
}

/** The labelled lines (`lines.json`). */
export function loadLines(): ScoreLine[] {
  return JSON.parse(readFileSync(join(sourceDir(__dirname), 'lines.json'), 'utf8')) as ScoreLine[];
}

function meansMatch(means: Record<string, unknown>, slots: Record<string, unknown>): boolean {
  return Object.entries(means).every(([key, value]) => {
    const got = slots[key];
    if (key === 'serviceType' && typeof got === 'string') return got === value || serviceNamed(got) === value;
    return got === value;
  });
}

export function answerRight(line: ScoreLine, reading: Reading): boolean {
  const { means, answer } = line.expect;
  if (means) return meansMatch(means, reading.slots) || (answer.includes('none') && reading.answer === 'none' && Object.keys(reading.slots).length === 0);
  return answer.includes(reading.answer);
}

export function alsoRight(line: ScoreLine, reading: Reading): boolean {
  return line.expect.also.includes(reading.also);
}

export interface Tally {
  lines: number;
  answer: number;
  also: number;
  both: number;
}

export function tally(lines: readonly ScoreLine[], readings: ReadonlyMap<number, Reading>): Tally {
  const scored = lines.filter((line) => readings.has(line.id));
  const right = (test: (line: ScoreLine, reading: Reading) => boolean) => scored.filter((line) => test(line, readings.get(line.id)!)).length;
  return {
    lines: scored.length,
    answer: right(answerRight),
    also: right(alsoRight),
    both: right((line, reading) => answerRight(line, reading) && alsoRight(line, reading)),
  };
}

/**
 * The check set (D11, 5 December 2026): the lines of the six most recent journals on this machine at the time, set
 * aside and never used for tuning. Reported apart from the rest (the tuning set); the wrong lines listed for tuning are
 * the tuning set's only. A fixed list: lines of later calls join the tuning set. Note: the round of 4 December tuned on
 * all the lines, these included, before they were set aside.
 */
export const CHECK_SET_CALLS: readonly string[] = ['abfbb3e4', 'df64611e', '151e1a32', 'f2024525', '6cbdb924', 'd16a64b4'];

/** Whether a line is in the check set. */
export const inCheckSet = (line: Pick<ScoreLine, 'call'>) => CHECK_SET_CALLS.includes(line.call);

/** Lines kept from calls since (C9, `call-to-test.ts`) are numbered from here: a set of their own, their labels unchecked. */
export const CALL_LINE_IDS_FROM = 100_000;

/** Which set a line is in: tuning, check, or calls (kept from a real call, labels not yet checked). */
export const setOf = (line: Pick<ScoreLine, 'id' | 'call'>): 'tuning' | 'check' | 'calls' => (line.id >= CALL_LINE_IDS_FROM ? 'calls' : inCheckSet(line) ? 'check' : 'tuning');

/** One line of the unsure labels' file, for the person to correct (D12): a CSV field, quoted. */
export const csvField = (value: string) => `"${value.replace(/"/g, '""')}"`;

/** The labels marked unsure, as a CSV to correct: the line, the question it followed, the label, why, and a blank. */
export function unsureCsv(lines: readonly ScoreLine[]): string {
  const rows = [['id', 'call', 'set', 'question it followed', 'caller said', 'my label: answer', 'my label: also', 'my label: means', 'why unsure', 'your correction'].map(csvField).join(',')];
  for (const line of lines.filter((one) => one.unsure)) {
    rows.push(
      [String(line.id), line.call, setOf(line), line.question ?? '', line.said, line.expect.answer.join(' | '), line.expect.also.join(' | '), line.expect.means ? JSON.stringify(line.expect.means) : '', line.unsure ?? '', '']
        .map(csvField)
        .join(','),
    );
  }
  return `${rows.join('\r\n')}\r\n`;
}

export const percent = (part: number, whole: number) => (whole === 0 ? '-' : `${((100 * part) / whole).toFixed(1)}%`);

/** What else the caller did, by the old word classes (`classifyCallerWords`): a line check is a question. */
export function alsoByWords(words: string): AlsoKind {
  const kind = classifyCallerWords(words);
  if (kind === 'question' || kind === 'line_check') return 'question';
  if (kind === 'complaint') return 'complaint';
  if (kind === 'small_talk') return 'small_talk';
  return 'none';
}

/**
 * The reading before the understanding step (commit 5cdc480): the read saved details in the caller's words, and the
 * clerk's word rules read "I don't know", "something else", and a yes or a no to every question but the one of what
 * help they need (real call abfbb3e4: a yes to "Is it a tow you need, or something else?" was nothing).
 */
export function readingBefore(line: ScoreLine, saved: Record<string, unknown>): Reading {
  const words = line.said;
  const also = alsoByWords(words);
  const yesNo = readYesNo(words);
  if (Object.keys(saved).length > 0) return { answer: 'detail', also, slots: { ...saved }, by: 'words' };
  if (saysDoesNotKnow(words) || saysUnsure(words)) return { answer: 'dont_know', also, slots: {}, by: 'words' };
  if (line.action === 'ASK_SERVICE_TYPE' && saysSomethingElse(words)) return { answer: 'option', option: 'something else', also, slots: { somethingElse: true }, by: 'words' };
  if ((yesNo === 'yes' || yesNo === 'no') && line.action !== 'ASK_SERVICE_TYPE') {
    // The yes or no as the old clerk took it: the number, the read-back, the vehicle moving, no more of the location.
    const slots: Record<string, unknown> = line.action === 'ASK_VEHICLE_MOVABLE' ? { vehicleMovable: yesNo === 'yes' } : {};
    return { answer: yesNo, also, slots, by: 'words' };
  }
  return { answer: 'none', also, slots: {}, by: 'words' };
}

/**
 * The line as a call reads it with no model: the clerk's rules (`understandByRules`), and a bare "What?", "Huh" or
 * "Pardon?", which a call's first guess reads for certain as asking to hear the question again (`firstGuess` in
 * `verdict.ts`), so that no understanding is asked for it. The scoreboard sent those to the model, which called them
 * no question, and counted wrong three lines no call gets wrong (324 lines, 30 December 2026).
 */
export function readOnACall(line: Pick<ScoreLine, 'action' | 'question' | 'said'>): Understanding | null {
  return understandByRules(line.action, line.question, line.said) ?? (asksToHearAgain(line.said) ? { answer: 'none', also: 'question', by: 'rules' } : null);
}

/**
 * The reading now: the clerk's rules where they are certain, else the model's `understand_reply` (settled), with what
 * the save saved and what the answer means. "None" from a line the save took a detail from is a detail: the detail is
 * saved and the plan moves on, whatever the understanding said.
 */
export function readingAfter(line: ScoreLine, understood: Understanding | null, saved: Record<string, unknown>): Reading {
  const savedSome = Object.keys(saved).length > 0;
  const given: Understanding = understood ?? { answer: savedSome ? 'detail' : 'none', also: 'none', by: 'model' };
  const reading: Understanding = given.answer === 'none' && savedSome ? { ...given, answer: 'detail' } : given;
  const slots: Record<string, unknown> = { ...saved };
  const meaning = meaningOf(line.action, line.question, reading, line.said);
  if (meaning?.kind === 'save') Object.assign(slots, meaning.slots);
  if (meaning?.kind === 'something_else') slots.somethingElse = true;
  return { answer: reading.answer, ...(reading.option ? { option: reading.option } : {}), also: reading.also, slots, by: reading.by };
}
