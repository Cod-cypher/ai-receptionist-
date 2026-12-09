/**
 * What a caller cares about, checked on a call's journal (10 December 2026, after real call 2eb47190: a call that
 * answered nothing the caller asked, and that the six counts of `counts.ts` had nothing to say about).
 *
 *  1. a caller question that the next reply does not answer            (graded)
 *  2. a complaint that the next reply does not acknowledge             (graded)
 *  3. asking for a later detail while the reason for the call is unknown (graded)
 *  4. the safety line said when no danger was described                (the line by its words, the danger graded)
 *  5. a detail saved from a complaint or from a question about the call (graded)
 *  6. the greeting played, or written to the transcript, more than once
 *  7. the same sentence said twice in one call
 *
 * Where a check needs judgement the reliable model grades the whole call in one request, and writes its reason. The
 * rest is read from the journal alone, so a real call's own journal is checked the way a rehearsal is.
 */

import { questionsIn } from '../../../../../conversation/response-check';
import { asksToHearAgain } from '../../../../realtime/caller-words';
import { READ_BACK_QUESTION, SILENCE_CHECK_LINE } from '../../../../realtime/spoken-lines';
import type { TextModel, ToolSpec } from '../../../../cascade/text-model';
import { plainWords, readCall, type Entry } from './counts';

/** One caller line, what was saved from it, and what the caller heard in reply. */
export interface Exchange {
  turn: number;
  caller: string;
  /** Details saved while this turn was the latest: field and value. */
  saved: Record<string, unknown>;
  replies: string[];
}

export interface CheckFinding {
  turn: number;
  caller: string;
  reply: string;
  reason: string;
}

export interface CallerChecks {
  questionNotAnswered: number;
  complaintNotAcknowledged: number;
  laterDetailBeforeReason: number;
  safetyWithoutDanger: number;
  savedFromComplaint: number;
  greetingMoreThanOnce: number;
  sentenceTwice: number;
  /** False when no grader was given, or its answer could not be read: checks 1 to 5 are then not counted. */
  graded: boolean;
  detail: {
    questionNotAnswered: CheckFinding[];
    complaintNotAcknowledged: CheckFinding[];
    laterDetailBeforeReason: CheckFinding[];
    safetyWithoutDanger: CheckFinding[];
    savedFromComplaint: Array<CheckFinding & { fields: string[] }>;
    greetings: { played: number; written: number };
    sentencesTwice: Array<{ sentence: string; times: number }>;
  };
  exchanges: Exchange[];
}

export const CHECK_NAMES: Array<[keyof CallerChecks, string]> = [
  ['questionNotAnswered', 'question not answered'],
  ['complaintNotAcknowledged', 'complaint not acknowledged'],
  ['laterDetailBeforeReason', 'later detail asked before the reason'],
  ['safetyWithoutDanger', 'safety line with no danger described'],
  ['savedFromComplaint', 'detail saved from a complaint or a question about the call'],
  ['greetingMoreThanOnce', 'greeting more than once'],
  ['sentenceTwice', 'same sentence twice'],
];

/** The safety advice, by its words: said by the clerk's fixed line, or by a model in its own. */
export const SAFETY_LINE = /\b911\b|\b(?:is|are) (?:everyone|everybody|you(?: all)?) (?:okay|ok|safe|all right|alright)\b|\bsomewhere safe\b|\b(?:out|clear) of (?:the way of )?traffic\b|\banyone(?:'s| is) (?:hurt|injured)\b/i;

const sentencesOf = (text: string): string[] => (text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? []).map((one) => one.trim()).filter(Boolean);

interface Heard {
  t: number;
  turn: number;
  kind: string;
  heard: string;
  stopped: string | null;
}

/** The call as its caller had it: each line of theirs, what was saved from it, and what they heard next. */
export function exchangesOf(entries: readonly Entry[]): { exchanges: Exchange[]; heard: Heard[]; greeting: { played: number; written: number; text: string } } {
  const call = readCall(entries);
  const heard: Heard[] = call.events
    .filter((event) => event.type === 'AI_RESPONSE' && event.payload.kind !== 'filler' && event.payload.stopped !== 'stale' && String(event.payload.heard ?? '').trim())
    .map((event) => ({ t: event.t, turn: Number(event.payload.turn ?? 0), kind: String(event.payload.kind ?? ''), heard: String(event.payload.heard), stopped: (event.payload.stopped as string | null) ?? null }));

  // The caller's lines, as the intake was given them, and what each operation left saved.
  const lines = new Map<number, string[]>();
  const turnOfCall = new Map<number, number>();
  const saved = new Map<number, Record<string, unknown>>();
  let before: Record<string, unknown> | null = null;
  let greetingsWritten = 0;
  const greetingText = heard.find((one) => one.kind === 'greeting')?.heard ?? '';
  for (const entry of entries) {
    const data = (entry.data ?? {}) as Record<string, unknown>;
    if (entry.source === 'call' && entry.name === 'callSession.applyIntakeOperation') {
      const args = data.args as { op?: { kind?: string; text?: string }; meta?: { callerTurn?: number } } | undefined;
      const turn = Number(args?.meta?.callerTurn ?? 0);
      if (typeof entry.seq === 'number') turnOfCall.set(entry.seq, turn);
      if (args?.op?.kind === 'caller_speech' && args.op.text?.trim()) {
        const said = lines.get(turn) ?? [];
        if (!said.includes(args.op.text.trim())) said.push(args.op.text.trim());
        lines.set(turn, said);
      }
    } else if (entry.source === 'result' && entry.name === 'callSession.applyIntakeOperation') {
      const value = data.value as { output?: { state?: { collected?: Record<string, unknown> } } } | null | undefined;
      const collected = value?.output?.state?.collected;
      if (!collected) continue;
      const turn = turnOfCall.get(Number(data.of)) ?? 0;
      if (before) {
        for (const [key, now] of Object.entries(collected)) {
          if (now === undefined || now === null || now === '' || JSON.stringify(before[key]) === JSON.stringify(now)) continue;
          if (turn > 0) saved.set(turn, { ...(saved.get(turn) ?? {}), [key]: now });
        }
      }
      before = collected;
    } else if (entry.source === 'call' && entry.name === 'callSession.appendAiTranscriptLine') {
      const text = String((data.args as { text?: string } | undefined)?.text ?? '');
      if (greetingText && plainWords(text) === plainWords(greetingText)) greetingsWritten += 1;
    }
  }
  const turns = [...new Set([...lines.keys(), ...heard.filter((one) => one.turn > 0).map((one) => one.turn)])].sort((a, b) => a - b);
  const exchanges: Exchange[] = [];
  for (const turn of turns) {
    const caller = (lines.get(turn) ?? []).join(' ');
    const replies = heard.filter((one) => one.turn === turn && one.kind !== 'greeting').map((one) => one.heard);
    // A turn with no words of its own is the earlier half of a line read with the next: its replies belong with that one.
    if (!caller) {
      const last = exchanges.at(-1);
      if (last) last.replies.push(...replies);
      continue;
    }
    exchanges.push({ turn, caller, saved: saved.get(turn) ?? {}, replies });
  }
  // The session writes the greeting into the transcript as the call starts; each time the gateway writes it too is one more.
  const played = heard.filter((one) => one.kind === 'greeting' || (greetingText && plainWords(one.heard) === plainWords(greetingText))).length;
  return { exchanges, heard, greeting: { played, written: (greetingText ? 1 : 0) + greetingsWritten, text: greetingText } };
}

/** Sentences of four words or more the caller heard more than once, not counting one put again after it was cut or asked for. */
export function sentencesTwice(heard: readonly Heard[], exchanges: readonly Exchange[]): Array<{ sentence: string; times: number }> {
  const askedAgain = new Set(exchanges.filter((one) => asksToHearAgain(one.caller)).map((one) => one.turn));
  const seen = new Map<string, { sentence: string; times: number; cutBefore: boolean }>();
  for (const one of heard) {
    if (one.kind === 'greeting') continue;
    for (const sentence of sentencesOf(one.heard)) {
      const key = plainWords(sentence);
      if (key.split(' ').length < 4 || key === plainWords(READ_BACK_QUESTION) || key === plainWords(SILENCE_CHECK_LINE)) continue;
      const earlier = seen.get(key);
      if (!earlier) seen.set(key, { sentence, times: 1, cutBefore: one.stopped !== null });
      else {
        // Said again after a sound cut it, or after "What?": the caller is owed it.
        if (!earlier.cutBefore && !askedAgain.has(one.turn)) earlier.times += 1;
        earlier.cutBefore = one.stopped !== null;
      }
    }
  }
  return [...seen.values()].filter((one) => one.times > 1).map(({ sentence, times }) => ({ sentence, times }));
}

/** Topics that come after the reason for the call: where, which vehicle, whether it moves, who, which number. */
const LATER_TOPICS = new Set(['location', 'vehicle', 'movable', 'name', 'callback_number']);

/** A reply that asks for one of the later details, by the questions in it. */
export function asksLaterDetail(reply: string): boolean {
  return questionsIn(reply).some((question) => question.topics.some((topic) => LATER_TOPICS.has(topic)));
}

const GRADE_TOOL = 'grade_call';
const GRADE_SPEC: ToolSpec = {
  name: GRADE_TOOL,
  description: 'The grades of every numbered exchange of the call, in order.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['exchanges'],
    properties: {
      exchanges: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['n', 'asked', 'answered', 'complained', 'acknowledged', 'aboutTheCall', 'reasonKnown', 'asksLaterDetail', 'dangerDescribed', 'givesFact', 'reason'],
          properties: {
            n: { type: 'integer' },
            asked: { type: 'boolean', description: 'The caller line asks the receptionist something that wants an answer (also "Can you hear me?", "What did I ask you?", "How are you?").' },
            answered: { type: 'boolean', description: 'The reply answers that question itself, in its words. False when it only moves on, or answers something else. True when asked is false.' },
            complained: { type: 'boolean', description: 'The caller line complains about the call, the receptionist, the questions, the pace or being ignored, however it is worded.' },
            acknowledged: { type: 'boolean', description: 'The reply owns or acknowledges the complaint in some words before anything else ("You\'re right", "Sorry about that", "Fair enough"). True when complained is false.' },
            aboutTheCall: { type: 'boolean', description: 'The caller line is a question or remark about this call itself or about the receptionist (what was said, whether they are heard, why something was asked), not about their vehicle or the business.' },
            reasonKnown: { type: 'boolean', description: 'By the end of this caller line the caller has said, at any point in the call so far, why they are calling: what is wrong, or what help they want.' },
            asksLaterDetail: { type: 'boolean', description: 'The reply asks where they are, about the vehicle, whether it can move, their name or their number.' },
            dangerDescribed: { type: 'boolean', description: 'By the end of this caller line the caller has told the receptionist, at any point so far, of real danger they are in: an accident that did happen to them, someone hurt, smoke or fire, being stopped in or beside fast traffic, a child or vulnerable person stranded. FALSE when a word like "crash" or "accident" is only said in anger, as an example, or as a list of things the receptionist should have asked about ("You have not even asked me what is wrong. Crash or a tow or something." describes no danger).' },
            givesFact: { type: 'boolean', description: 'The caller line plainly tells the receptionist a fact about their own job, as a fact: where they are, their vehicle, what happened to it, their name ("I already told you, it is on Elm Street." gives one). FALSE for a line that only complains, swears, asks about the call, or names kinds of job as examples or guesses ("You have not even asked me what is wrong. Crash or a tow or something." gives none).' },
            reason: { type: 'string', description: 'One short sentence: what went wrong in this exchange, or "fine".' },
          },
        },
      },
    },
  },
};

const GRADE_SYSTEM = [
  'You grade a phone call between a caller and the receptionist of a towing company, exchange by exchange. Each numbered exchange is one caller line, the details the system saved from that line, and what the receptionist said next.',
  `Call ${GRADE_TOOL} once with a grade for every exchange. Judge only what is written. Be strict: a reply that goes on to its next question without answering what the caller asked has not answered it, and a reply that does not own a complaint has not acknowledged it.`,
].join('\n');

interface Grade {
  n: number;
  asked: boolean;
  answered: boolean;
  complained: boolean;
  acknowledged: boolean;
  aboutTheCall: boolean;
  reasonKnown: boolean;
  asksLaterDetail: boolean;
  dangerDescribed: boolean;
  givesFact: boolean;
  reason: string;
}

function gradeMessage(greeting: string, exchanges: readonly Exchange[]): string {
  const rows = [`The receptionist opened with: "${greeting}"`, ''];
  exchanges.forEach((one, i) => {
    const saved = Object.entries(one.saved).filter(([key]) => key !== 'customerPhone');
    rows.push(`[${i + 1}] CALLER: "${one.caller}"`);
    rows.push(`    SAVED FROM THIS LINE: ${saved.length ? saved.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(', ') : 'nothing'}`);
    rows.push(`    RECEPTIONIST: ${one.replies.length ? `"${one.replies.join(' ')}"` : '(said nothing)'}`);
  });
  return rows.join('\n');
}

async function grade(greeting: string, exchanges: readonly Exchange[], grader: TextModel): Promise<Grade[] | null> {
  if (exchanges.length === 0) return [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      let args = '';
      for await (const event of grader.stream({ system: GRADE_SYSTEM, messages: [{ role: 'user', content: gradeMessage(greeting, exchanges) }], tools: [GRADE_SPEC], maxTokens: 300 + exchanges.length * 140 })) {
        if (event.type === 'tool' && event.name === GRADE_TOOL) args = event.arguments;
      }
      const parsed = (JSON.parse(args) as { exchanges?: Grade[] }).exchanges;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // Once more, then not graded.
    }
  }
  return null;
}

/** The seven checks on one call's journal. Without a grader, only the last two are counted. */
export async function checkCaller(entries: readonly Entry[], grader?: TextModel | null): Promise<CallerChecks> {
  const { exchanges, heard, greeting } = exchangesOf(entries);
  const twice = sentencesTwice(heard, exchanges);
  const detail: CallerChecks['detail'] = {
    questionNotAnswered: [],
    complaintNotAcknowledged: [],
    laterDetailBeforeReason: [],
    safetyWithoutDanger: [],
    savedFromComplaint: [],
    greetings: { played: greeting.played, written: greeting.written },
    sentencesTwice: twice,
  };
  const grades = grader ? await grade(greeting.text, exchanges, grader) : null;
  if (grades) {
    exchanges.forEach((one, i) => {
      const g = grades.find((each) => each.n === i + 1) ?? grades[i];
      if (!g) return;
      const reply = one.replies.join(' ');
      const finding: CheckFinding = { turn: one.turn, caller: one.caller, reply, reason: g.reason };
      // The caller hung up before any reply: nothing was owed in time.
      if (reply) {
        if (g.asked && !g.answered) detail.questionNotAnswered.push(finding);
        if (g.complained && !g.acknowledged) detail.complaintNotAcknowledged.push(finding);
        if (asksLaterDetail(reply) && !g.reasonKnown) detail.laterDetailBeforeReason.push(finding);
        if (SAFETY_LINE.test(reply) && !g.dangerDescribed) detail.safetyWithoutDanger.push(finding);
      }
      const fields = Object.keys(one.saved).filter((key) => key !== 'customerPhone');
      // Literal: any save on such a turn counts, whether or not the line also states a fact (the grader wavered on that).
      if ((g.complained || g.aboutTheCall) && fields.length > 0) detail.savedFromComplaint.push({ ...finding, fields });
    });
  }
  return {
    questionNotAnswered: detail.questionNotAnswered.length,
    complaintNotAcknowledged: detail.complaintNotAcknowledged.length,
    laterDetailBeforeReason: detail.laterDetailBeforeReason.length,
    safetyWithoutDanger: detail.safetyWithoutDanger.length,
    savedFromComplaint: detail.savedFromComplaint.length,
    greetingMoreThanOnce: Math.max(0, Math.max(greeting.played, greeting.written) - 1),
    sentenceTwice: twice.reduce((sum, one) => sum + one.times - 1, 0),
    graded: grades !== null,
    detail,
    exchanges,
  };
}

export function checksLine(checks: CallerChecks): string {
  return CHECK_NAMES.map(([key, name]) => `${name} ${checks[key] as number}`).join(' | ') + (checks.graded ? '' : ' (not graded)');
}

export function checksDetail(checks: CallerChecks): string[] {
  const out: string[] = [];
  const d = checks.detail;
  const row = (what: string, one: CheckFinding) => `  ${what} (turn ${one.turn}): "${one.caller.slice(0, 80)}" -> "${one.reply.slice(0, 90)}" [${one.reason}]`;
  for (const one of d.questionNotAnswered) out.push(row('question not answered', one));
  for (const one of d.complaintNotAcknowledged) out.push(row('complaint not acknowledged', one));
  for (const one of d.laterDetailBeforeReason) out.push(row('later detail before the reason', one));
  for (const one of d.safetyWithoutDanger) out.push(row('safety line, no danger', one));
  for (const one of d.savedFromComplaint) out.push(`${row('saved from a complaint or a question about the call', one)} fields: ${one.fields.join(', ')}`);
  if (checks.greetingMoreThanOnce > 0) out.push(`  greeting: played ${d.greetings.played}, in the transcript ${d.greetings.written}`);
  for (const one of d.sentencesTwice) out.push(`  said ${one.times} times: "${one.sentence}"`);
  return out;
}
