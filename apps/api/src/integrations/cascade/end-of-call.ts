/**
 * The end-of-call pass (C8, 5 December 2026). When a call ends, the reliable model reads the whole transcript once and
 * writes the final details, each with the words in the transcript that support it. Turn by turn, a detail is saved from
 * one line, heard once; read whole, a correction two turns later or a read-back the caller said yes to settles it.
 *
 * Nothing the pass finds replaces a saved detail. Where it differs from what was saved turn by turn (a different value,
 * a value never saved, a saved value the transcript does not support), the lead keeps both and the field is marked for a
 * human to check (`markedSources`, `checkNote`). A final value whose supporting words are not in the transcript is set
 * aside unread (`unquoted`): the model may not invent a detail and have it compared.
 */

import { normalisedWords } from './scoreboard/hearing-score';
import type { TextModel, ToolSpec } from './text-model';

export const FINAL_FIELDS = ['customerName', 'customerPhone', 'serviceType', 'location', 'destination', 'vehicleYear', 'vehicleMake', 'vehicleModel', 'vehicleType', 'vehicleMovable', 'vehicleCondition'] as const;
export type FinalField = (typeof FINAL_FIELDS)[number];

/** Read by the pass, never compared: the caller's description of what is wrong is free text, said many ways. */
const NOT_COMPARED: ReadonlySet<FinalField> = new Set(['vehicleCondition']);

export interface TranscriptLine {
  who: 'caller' | 'receptionist';
  text: string;
}

export interface FinalDetail {
  field: FinalField;
  value: string;
  /** The words in the transcript that support it. */
  words: string;
  /** False where the transcript's words were taken to mean something else (a mis-hearing). */
  sure: boolean;
}

export interface EndOfCallDifference {
  field: FinalField;
  /** Saved turn by turn; null if nothing was. */
  saved: string | null;
  /** The whole-call read; null if it found nothing the transcript supports. */
  final: string | null;
  words: string | null;
  sure: boolean;
}

export interface EndOfCallCheck {
  details: FinalDetail[];
  /** Final values whose words are not in the transcript: set aside. */
  unquoted: FinalDetail[];
  differences: EndOfCallDifference[];
}

export const END_OF_CALL_TOOL = 'final_details';

export const END_OF_CALL_SYSTEM = [
  'A call to a towing company has ended. You are given its whole transcript as speech-to-text heard it, mistakes and all. Write down the final details of the job, each with the words in the transcript that support it, by calling final_details once.',
  'Rules:',
  '- Only details the caller gave. One the caller never gave, or said they do not know, is left out: never guess one, and never take one from a question the receptionist asked.',
  '- Give every detail the caller did give, even one said in passing: whether the vehicle can move, the help they need, the kind of vehicle.',
  '- Where the caller corrected a detail, or gave more of it later, give the final, fullest version.',
  '- A detail the receptionist said back and the caller said yes to is supported by that line.',
  '- words: copied exactly from one Caller line, without the "Caller:" label, the shortest part that shows the detail; or, for a detail the receptionist said back and the caller said yes to, from that Receptionist line.',
  '- Words that cannot be made out as a detail at all are left out.',
  '- Where the words make no sense for the detail (a mis-hearing: "Sudan" for a car, "toast" for a tow), give what was most likely meant and set sure to false.',
  '- customerPhone: a number the caller said or confirmed. The caller ID is theirs only if they said yes to it.',
  '- vehicleMovable: "yes" if the vehicle can be driven or moved, "no" if it cannot.',
  '- serviceType: the help needed in a few words: "tow", "jump start", "flat tire", "lockout", "fuel delivery", "winch out".',
  '- vehicleYear: four figures. vehicleType: car, sedan, SUV, pickup, van, motorcycle, truck: a body style is the vehicleType, never the make or the model.',
].join('\n');

export const END_OF_CALL_TOOLS: readonly ToolSpec[] = [
  {
    name: END_OF_CALL_TOOL,
    description: 'The final details of the job, read from the whole call.',
    parameters: {
      type: 'object',
      properties: {
        details: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string', enum: [...FINAL_FIELDS] },
              value: { type: 'string' },
              words: { type: 'string', description: 'Copied exactly from one line of the transcript.' },
              sure: { type: 'boolean' },
            },
            required: ['field', 'value', 'words', 'sure'],
          },
        },
      },
      required: ['details'],
    },
  },
];

export function endOfCallMessage(lines: readonly TranscriptLine[], callerId: string | null): string {
  const transcript = lines.map((line) => `${line.who === 'caller' ? 'Caller' : 'Receptionist'}: ${line.text}`).join('\n');
  return `${callerId ? `Caller ID: ${callerId}\n\n` : ''}Transcript:\n${transcript}`;
}

const BODY_STYLE = /^(?:car|sedan|suv|pickup|pickup truck|truck|van|minivan|coupe|hatchback|wagon|motorcycle|bike)$/i;

/** The tool's arguments, as final details; null if unreadable. A detail without a known field or a value is left out. */
export function parseFinalDetails(args: string): FinalDetail[] | null {
  try {
    const parsed = JSON.parse(args) as { details?: unknown };
    if (!Array.isArray(parsed.details)) return null;
    const out: FinalDetail[] = [];
    for (const raw of parsed.details as Array<Record<string, unknown>>) {
      const field = raw?.field as FinalField;
      const value = typeof raw?.value === 'string' ? raw.value.trim() : '';
      if (!FINAL_FIELDS.includes(field) || !value) continue;
      // A body style given as the make or the model (end-of-call run: "2027 sedan." as both): it is the vehicle's type.
      if ((field === 'vehicleMake' || field === 'vehicleModel') && BODY_STYLE.test(value)) continue;
      // The last of a field stands: a model that gave one twice settled on the second.
      const at = out.findIndex((one) => one.field === field);
      const detail = { field, value, words: typeof raw.words === 'string' ? raw.words.trim() : '', sure: raw.sure !== false };
      if (at >= 0) out[at] = detail;
      else out.push(detail);
    }
    return out;
  } catch {
    return null;
  }
}

const YES = /^(?:yes|yeah|yep|yup|correct|right|that's right|that is right|exactly|uh-huh|mm-hm)\b/i;

/**
 * Whether the quoted words are the caller's: every word of them in one caller line; or in a line the receptionist said
 * back and the caller's yes to it, the line after (a read-back confirmed). A question the receptionist asked is never
 * the caller's words (end-of-call run, 5 December 2026: "a tow or something else?" quoted as the service). The speaker
 * labels the model copies with the words ("Caller: Lucas.") are not words of the line. With `callerId`, a quote of the
 * caller ID shown with the transcript stands for it.
 */
export function quoted(words: string, lines: readonly TranscriptLine[], callerId: string | null = null): boolean {
  const unlabelled = words.replace(/\b(?:caller id|caller|receptionist)\s*:/gi, ' ');
  if (callerId && /\bcaller id\s*:/i.test(words) && unlabelled.replace(/\D/g, '').endsWith(callerId.replace(/\D/g, '').slice(-10))) return true;
  const wanted = normalisedWords(unlabelled);
  if (wanted.length === 0) return false;
  const sets = lines.map((line) => new Set(normalisedWords(line.text)));
  return lines.some((line, i) => {
    if (line.who === 'caller') return wanted.every((word) => sets[i]!.has(word));
    // The caller's next line, past the receptionist's own that follow ("A tow for the Corolla at 67th Street." "Is that right?").
    let next = i + 1;
    while (lines[next]?.who === 'receptionist') next += 1;
    if (!lines[next] || !YES.test(lines[next]!.text.trim())) return false;
    return wanted.every((word) => sets[i]!.has(word) || sets[next]!.has(word));
  });
}

const FILLER = new Set(['a', 'an', 'the', 'on', 'at', 'in', 'near', 'of', 'and', 'by', 'to', 'is', 'it', 'its', 'my', 'i', 'im', 'from', 'just', 'um', 'uh', 'off', 'located', 'there', 'thats', 'like', 'some', 'kind', 'need', 'needs', 'want', 'with', 'for']);
const SAME_WORD: Record<string, string> = { saint: 'st', street: 'st', ave: 'avenue', rd: 'road', dr: 'drive', blvd: 'boulevard', hwy: 'highway', towing: 'tow', towed: 'tow', tire: 'tyre', tires: 'tyre', tyres: 'tyre', flat: 'tyre', jumpstart: 'jump', jump: 'jump', start: 'jump', boost: 'jump' };

function contentWords(text: string): string[] {
  return normalisedWords(text)
    .map((word) => SAME_WORD[word] ?? word)
    .filter((word) => !FILLER.has(word));
}

function yesNo(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  const said = String(value).trim().toLowerCase();
  if (/^(yes|true|movable|drivable|it can)/.test(said)) return true;
  if (/^(no|false|not|can't|cannot|won't)/.test(said)) return false;
  return null;
}

/** Whether a saved detail and the whole-call read say the same thing: the shorter's words all in the longer's ("Trevor" in "Trevor Johnson"). */
export function sameDetail(field: FinalField, saved: unknown, final: string): boolean {
  if (field === 'vehicleMovable') return yesNo(saved) === yesNo(final);
  if (field === 'customerPhone') {
    const a = String(saved).replace(/\D/g, '').slice(-10);
    const b = final.replace(/\D/g, '').slice(-10);
    return a.length > 0 && a === b;
  }
  const a = contentWords(String(saved));
  const b = contentWords(final);
  if (a.length === 0 || b.length === 0) return a.length === b.length;
  const [shorter, longer] = a.length <= b.length ? [a, new Set(b)] : [b, new Set(a)];
  return shorter.every((word) => longer.has(word));
}

function shown(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return String(value);
}

/**
 * The whole-call read set against what was saved turn by turn. `callerIdFromCaller`: the saved number is the caller ID
 * (never said), so the transcript not supporting it is no difference.
 */
export function compareFinal(saved: Readonly<Record<string, unknown>>, details: readonly FinalDetail[], lines: readonly TranscriptLine[], callerIdFromCaller = false, callerId: string | null = null): EndOfCallCheck {
  const kept = details.filter((one) => quoted(one.words, lines, one.field === 'customerPhone' ? callerId : null));
  const unquoted = details.filter((one) => !kept.includes(one));
  const differences: EndOfCallDifference[] = [];
  for (const field of FINAL_FIELDS) {
    if (NOT_COMPARED.has(field)) continue;
    // A field whose whole-call value was set aside is not judged either way.
    if (unquoted.some((one) => one.field === field)) continue;
    const before = shown(saved[field]);
    const after = kept.find((one) => one.field === field) ?? null;
    if (before === null && after === null) continue;
    if (before !== null && after !== null && sameDetail(field, saved[field], after.value)) continue;
    if (before !== null && after === null && field === 'customerPhone' && callerIdFromCaller) continue;
    differences.push({ field, saved: before, final: after?.value ?? null, words: after?.words ?? null, sure: after?.sure ?? true });
  }
  return { details: kept, unquoted, differences };
}

const LABEL: Record<FinalField, string> = {
  customerName: 'Name',
  customerPhone: 'Callback number',
  serviceType: 'Service',
  location: 'Location',
  destination: 'Destination',
  vehicleYear: 'Year',
  vehicleMake: 'Make',
  vehicleModel: 'Model',
  vehicleType: 'Vehicle type',
  vehicleMovable: 'Can move',
  vehicleCondition: 'Condition',
};

function both(difference: EndOfCallDifference): string {
  const saved = difference.saved === null ? 'nothing saved' : `saved "${difference.saved}"`;
  const final = difference.final === null ? 'the whole call does not support it' : `the whole call says "${difference.final}"${difference.words ? ` (from: "${difference.words}")` : ''}${difference.sure ? '' : ', unsure'}`;
  return `${saved}; ${final}`;
}

/** The lead's field sources, each field the pass disagreed on marked for a human to check, with both values. */
export function markedSources(sources: Readonly<Record<string, string>>, differences: readonly EndOfCallDifference[]): Record<string, string> {
  const out: Record<string, string> = { ...sources };
  for (const difference of differences) out[difference.field] = `check: ${both(difference)}`;
  return out;
}

/** The note added to the lead: each field to check, both values. Null when the pass agreed throughout. */
export function checkNote(differences: readonly EndOfCallDifference[]): string | null {
  if (differences.length === 0) return null;
  return ['Check by hand: reading the whole call gave a different answer for these.', ...differences.map((one) => `- ${LABEL[one.field]}: ${both(one)}.`)].join('\n');
}

export interface EndOfCallInput {
  lines: readonly TranscriptLine[];
  callerId: string | null;
  /** What was saved turn by turn: the slot values, and the vehicle's year. */
  saved: Readonly<Record<string, unknown>>;
  /** The saved number is the caller ID, not said. */
  callerIdFromCaller?: boolean;
}

/** Runs the pass: one request to `model`, its details checked against the transcript and compared. Null if the model gave none. */
export async function endOfCallPass(model: TextModel, input: EndOfCallInput, signal?: AbortSignal): Promise<EndOfCallCheck | null> {
  if (!input.lines.some((line) => line.who === 'caller')) return null;
  const request = {
    system: END_OF_CALL_SYSTEM,
    messages: [{ role: 'user' as const, content: endOfCallMessage(input.lines, input.callerId) }],
    tools: [...END_OF_CALL_TOOLS],
    maxTokens: 700,
    ...(signal ? { signal } : {}),
  };
  let details: FinalDetail[] | null = null;
  for await (const event of model.stream(request)) {
    if (event.type === 'tool' && event.name === END_OF_CALL_TOOL) details = parseFinalDetails(event.arguments) ?? details;
  }
  return details ? compareFinal(input.saved, details, input.lines, input.callerIdFromCaller, input.callerId) : null;
}
