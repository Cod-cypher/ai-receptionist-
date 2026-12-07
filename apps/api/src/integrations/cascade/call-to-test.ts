/**
 * Every real call becomes a test (C9, 5 December 2026). A cascade call that ends without a lead, or one flagged by hand
 * (`npm run cascade:call-test -- <call>`), is kept as one file, `from-calls/<call>.json` (CASCADE_CALL_TESTS_DIR):
 *  - its caller lines, for the scoreboard, each with the question it followed and the plan's action, labelled with what
 *    the call itself read the line as where it journalled one, else unlabelled; every label marked unsure, so the
 *    scoreboard reports these lines as a set of their own and they go in the CSV to correct (`unsureCsv`);
 *  - a rehearsal persona made from its transcript: how the caller talked (their lines), what they knew (the
 *    end-of-call pass's details where it ran, else the saves the caller's words support), and the lead it should have
 *    made. The rehearsal runs it as `call-<call>`.
 * The gateway keeps one when its journal is written (`keepCallTest`); off with CASCADE_CALL_TESTS=off.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { quoted, type FinalDetail } from './end-of-call';
import { readJournalCall } from './journal-call';
import { linesOfJournal } from './scoreboard/collect';
import { CALL_LINE_IDS_FROM, loadLines, sourceDir, type ScoreLine } from './scoreboard/score';
import type { AlsoKind, AnswerKind } from './understanding';

export const callTestsDir = (): string => process.env.CASCADE_CALL_TESTS_DIR || join(sourceDir(__dirname), 'from-calls');

export const EXPECTED_FIELDS = ['serviceType', 'customerName', 'location', 'vehicleMake', 'vehicleModel', 'vehicleType', 'vehicleMovable'] as const;
export type ExpectedField = (typeof EXPECTED_FIELDS)[number];

export interface CallPersona {
  id: string;
  name: string;
  persona: string;
  facts: string;
  /** Each a pattern, case ignored, the saved value must match. */
  expect: Partial<Record<ExpectedField, string>>;
  phone: { digits: string; callerId: boolean };
  /** A lead where the caller gave where the vehicle is; else a callback. */
  outcome: 'lead' | 'callback';
  readBack: boolean;
}

export type CallTestLine = Omit<ScoreLine, 'id'>;

export interface CallTest {
  call: string;
  /** Why it was kept: no lead (and how the call ended), or flagged. */
  why: string;
  made: string;
  lines: CallTestLine[];
  persona: CallPersona;
}

interface Entry {
  dir?: string;
  source?: string;
  name?: string;
  data?: Record<string, unknown>;
}

function entriesOf(file: string): Entry[] {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .flatMap((raw) => {
      try {
        return raw.trim() ? [JSON.parse(raw) as Entry] : [];
      } catch {
        return [];
      }
    });
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A pattern for a saved value: its first word of three letters or more ("Toyota", "Michael"), or the figures of a street number. */
function patternOf(field: ExpectedField, value: unknown): string | null {
  if (field === 'vehicleMovable') return typeof value === 'boolean' ? `^${value}$` : null;
  const words = String(value).match(/[A-Za-z0-9']+/g) ?? [];
  const number = words.find((word) => /^\d+(?:st|nd|rd|th)?$/i.test(word));
  if (field === 'location' && number) return escape(number.replace(/\D/g, ''));
  const word = words.find((one) => one.length >= 3 && !/^(the|and|it's|its|i'm|near|street|avenue|road)$/i.test(one));
  return word ? escape(word.toLowerCase()) : null;
}

/** What the end-of-call pass gave, if it ran on this call (journalled at teardown). */
export function journalledFinalDetails(file: string): FinalDetail[] | null {
  return finalDetailsOf(entriesOf(file));
}

function finalDetailsOf(entries: readonly Entry[]): FinalDetail[] | null {
  const ran = entries.find((entry) => entry.source === 'cascade' && entry.name === 'end of call');
  const details = (ran?.data as { details?: FinalDetail[] } | undefined)?.details;
  return Array.isArray(details) ? details : null;
}

/**
 * The test a call journal makes. `final`: the end-of-call pass's details, where it did not run on the call (an older
 * journal) and was run since; otherwise the journal's own are used.
 */
export function callTestOf(file: string, why: string, now: Date = new Date(), final?: readonly FinalDetail[] | null): CallTest {
  const call = readJournalCall(file);
  const entries = entriesOf(file);

  // The plan's action before each of the caller's lines, and what the call read each turn as.
  const actionOf = new Map<string, string>();
  const readAs = new Map<string, { answer: AnswerKind; also: AlsoKind }>();
  const turnOf = new Map<number, string>();
  let action = 'ASK_SERVICE_TYPE';
  for (const entry of entries) {
    const data = entry.data ?? {};
    if (entry.dir === 'in' && entry.source === 'result' && entry.name === 'callSession.applyIntakeOperation') {
      const planned = (data.value as { plan?: { action?: unknown } } | undefined)?.plan?.action;
      if (typeof planned === 'string') action = planned;
    }
    if (entry.source === 'cascade' && entry.name === 'words' && typeof data.words === 'string' && data.words.trim()) {
      if (!actionOf.has(data.words)) actionOf.set(data.words, action);
      if (typeof data.turn === 'number') turnOf.set(data.turn, data.words);
    }
    if (entry.source === 'text' && entry.name === 'understood' && typeof data.turn === 'number' && typeof data.answer === 'string') {
      const said = turnOf.get(data.turn);
      if (said) readAs.set(said, { answer: data.answer as AnswerKind, also: (typeof data.also === 'string' ? data.also : 'none') as AlsoKind });
    }
  }
  // A line the scoreboard has labelled already (`lines.json`) is not kept twice.
  const labelled = new Set(loadLines().map((line) => `${line.call}|${line.said}`));
  const lines: CallTestLine[] = linesOfJournal(file).filter((line) => !labelled.has(`${line.call}|${line.said}`)).map((line) => {
    const read = readAs.get(line.said);
    return {
      ...line,
      action: actionOf.get(line.said) ?? 'ASK_SERVICE_TYPE',
      expect: read ? { answer: [read.answer], also: [read.also] } : { answer: [], also: [] },
      unsure: read ? 'from a real call: labelled with what the call read it as, not checked' : 'from a real call: not labelled yet',
    };
  });

  // What the caller knew: the end-of-call pass's details where it ran (the whole call read, each detail's words in the
  // transcript), else the saves their own words support. Only what is sure is expected of the rehearsal: a detail the
  // pass took to be misheard ("Sudan" for a sedan) is what the caller knew, but not a value to hold the record to.
  const said = call.lines.filter((line) => line.who === 'caller');
  const details = final ?? finalDetailsOf(entries);
  const known: Partial<Record<ExpectedField, unknown>> = {};
  const sure = new Set<ExpectedField>();
  for (const field of EXPECTED_FIELDS) {
    if (details) {
      const fromPass = details.find((one) => one.field === field);
      if (!fromPass) continue;
      known[field] = field === 'vehicleMovable' ? /^y/i.test(fromPass.value) : fromPass.value;
      if (fromPass.sure) sure.add(field);
    } else if (call.saved[field] !== undefined && (typeof call.saved[field] === 'boolean' || quoted(String(call.saved[field]), call.lines))) {
      known[field] = call.saved[field];
      sure.add(field);
    }
  }
  const expect: Partial<Record<ExpectedField, string>> = {};
  for (const field of sure) {
    const pattern = patternOf(field, known[field]);
    if (pattern) expect[field] = pattern;
  }
  const lead = known.location !== undefined;
  const digits = (call.callerId ?? '').replace(/\D/g, '').slice(-10);
  const describe: Record<ExpectedField, (value: unknown) => string> = {
    serviceType: (value) => `You need: ${String(value)}.`,
    customerName: (value) => `Your name is ${String(value)}.`,
    location: (value) => `The vehicle is at ${String(value)}.`,
    vehicleMake: (value) => `The make is ${String(value)}.`,
    vehicleModel: (value) => `The model is ${String(value)}.`,
    vehicleType: (value) => `It is a ${String(value)}.`,
    vehicleMovable: (value) => (value ? 'It can still be moved.' : 'It cannot move.'),
  };
  const facts = [
    ...EXPECTED_FIELDS.filter((field) => known[field] !== undefined).map((field) => describe[field](known[field])),
    digits ? `The number you are calling from is ${digits}. That number is fine to call back on.` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const persona: CallPersona = {
    id: `call-${call.callId}`,
    name: `real call ${call.callId} (${why})`,
    persona: [
      'You are the caller of a real call, played again. Talk the way they did: as short, as plain, as off-topic at times. Their lines on the call, as the line heard them (some words misheard), were:',
      ...said.slice(0, 16).map((line, i) => `${i + 1}. "${line.text}"`),
      'Say the same kind of things, in your own words, in answer to what you are asked. Correct the receptionist if they get one of your details wrong.',
    ].join('\n'),
    facts: facts || 'You do not remember the details well.',
    expect,
    phone: { digits, callerId: true },
    outcome: lead ? 'lead' : 'callback',
    readBack: lead,
  };
  return { call: call.callId, why, made: now.toISOString(), lines, persona };
}

/**
 * Keeps a finished call as a test if it ended without a lead, or `flagged`. The file is written once: a call kept
 * already is not made again (its labels may have been corrected). Returns the file, or null if it was not kept.
 */
export function keepCallTest(file: string, options: { flagged?: boolean; dir?: string; final?: readonly FinalDetail[] | null } = {}): string | null {
  const call = readJournalCall(file);
  if (!call.lines.some((line) => line.who === 'caller')) return null;
  const lead = call.outcome === 'lead_created';
  if (lead && !options.flagged) return null;
  const dir = options.dir ?? callTestsDir();
  const out = join(dir, `${call.callId}.json`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  const test = callTestOf(file, options.flagged ? `flagged${lead ? '' : `, ${call.outcome ?? 'no outcome'}`}` : `no lead: ${call.outcome ?? 'no outcome'}`, new Date(), options.final);
  writeFileSync(out, `${JSON.stringify(test, null, 1)}\n`);
  return out;
}

/** Every call kept as a test, oldest first. */
export function loadCallTests(dir: string = callTestsDir()): CallTest[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as CallTest)
    .sort((a, b) => a.made.localeCompare(b.made));
}

/** The kept calls' lines, as scoreboard lines: numbered from `CALL_LINE_IDS_FROM`, each marked unsure. */
export function callTestLines(tests: readonly CallTest[] = loadCallTests()): ScoreLine[] {
  return tests.flatMap((test) => test.lines).map((line, i) => ({ ...line, id: CALL_LINE_IDS_FROM + i }));
}
