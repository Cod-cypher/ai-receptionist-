/**
 * Rules a simulated call must keep that its journal alone cannot be held to:
 * they need to know what the caller actually said, in which stretch of
 * speech, and what the lead ought to hold. The script knows; a real call's
 * journal does not. So these run on simulated calls only, beside the rules
 * of invariants.ts, which read the journal and nothing else.
 *
 * WHICH RULE IS WHERE. Of the nine a call is asked to keep:
 *
 *   1  at most one heard reply to a caller turn            here: `one-reply-per-turn`
 *   2  no reply begins while the caller is speaking        invariants.ts: `starts-over-caller`
 *   3  no words put to a turn they were not said on        here: `words-in-the-wrong-turn`
 *   4  a correction is not lost                            here: `confirmed-details`
 *   5  a reply superseded before it played is not heard    invariants.ts: `superseded-heard`
 *   6  a provider's event sent twice makes nothing twice   here: `one-lead`, `line-written-twice`; invariants.ts: `transcript-order`
 *   7  a transcript that never comes does not break a call the fuzzer's own checks: no error, torn down, no timer left
 *   8  what a caller goes on to say does not disappear     here: `confirmed-details`; invariants.ts: `caller-line-lost`, `call-result`
 *   9  a lead says rightly what was confirmed              here: `confirmed-details`, `confirmed-without-a-yes`
 *
 * WHAT COUNTS AS ONE REPLY. A turn is often answered in more than one
 * message on purpose, and those are not a fault: a recorded "Got it." and
 * then the question; a save made in silence and then the reply to its
 * result; a question asked first and the answer saved after; the reply to a
 * yes the backend took, and then the read-back; a bare ack that is followed
 * up; a reply stopped for breaking a rule, and the one in its place; a reply
 * that failed, asked for again. What is a fault is the caller hearing two
 * first replies to one turn: the reply asked for when the turn ended, and
 * another asked for the same way or in its place. On a real call (be577e89)
 * both played, one after the other, and each asked for the make and model.
 */

import { TOOL } from '../../../realtime/realtime-tools';
import type { JournalEntry } from '../../../realtime/journal/call-journal';
import type { HeardPart, Scenario, SimulatedCall } from './simulated-call';

export type CallRuleName = 'one-reply-per-turn' | 'words-in-the-wrong-turn' | 'confirmed-details' | 'confirmed-without-a-yes' | 'one-lead' | 'line-written-twice';

export const CALL_RULE_NAMES: readonly CallRuleName[] = ['one-reply-per-turn', 'words-in-the-wrong-turn', 'confirmed-details', 'confirmed-without-a-yes', 'one-lead', 'line-written-twice'];

export interface CallViolation {
  rule: CallRuleName;
  /** The caller turn it is about, counted from 1, when it is about one. */
  turn?: number;
  message: string;
}

/** The reasons a turn's first reply is asked for under: two of these heard on one turn are two replies to it. */
const FIRST_REPLY = new Set(['caller-turn', 'speak-first', 'caller-words']);
/** A reply that is an acknowledgement and nothing else: a few words, and no question. */
const BARE_ACK = /^[^?]{1,24}$/;

const plain = (text: unknown): string =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const fields = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** Every way a stretch of the caller's speech may have been written down: as said, by the session's transcriber, by the live one. */
function writings(part: HeardPart): string[] {
  // Too short to place: "yes" is said on many turns.
  return everyWriting(part).filter((text) => text.split(' ').length >= 3);
}

/**
 * The same, however short. A sound that is not speech is scripted as a stage
 * direction ("(a truck going past)"): those are not words anyone wrote down,
 * and only what a transcriber made of the sound counts.
 */
function everyWriting(part: HeardPart): string[] {
  const direction = /^\(.*\)$/.test(part.text.trim());
  const all = [direction ? null : part.text, part.transcript, part.liveTranscript].filter((text): text is string => typeof text === 'string').map(plain);
  return [...new Set(all)].filter(Boolean);
}

/** The first two words of a writing, and its first three: what a running text that has not got to the end of it holds. */
function startsOf(written: string): string[] {
  const words = written.split(' ');
  return [2, 3].filter((count) => words.length > count).map((count) => words.slice(0, count).join(' '));
}

/** 1. At most one heard first reply to a caller turn. */
function oneReplyPerTurn(call: SimulatedCall): CallViolation[] {
  const heard = new Map<number, string[]>();
  for (const event of call.events) {
    if (event.type !== 'AI_RESPONSE') continue;
    const said = fields(event.payload);
    if (said.filler || said.greeting || !FIRST_REPLY.has(String(said.inReplyTo))) continue;
    if (!(Number(said.heardMs) > 0)) continue;
    // Stopped by the gateway itself for what it said, and replaced: the one in its place is the reply.
    if (said.stopped === 'guardrail' || said.stopped === 'redirected') continue;
    // "Got it." and nothing else: the gateway follows a bare ack up, and the two are one reply in two breaths.
    if (BARE_ACK.test(String(said.text ?? '').trim())) continue;
    const turn = typeof said.turn === 'number' ? said.turn : event.turn;
    heard.set(turn, [...(heard.get(turn) ?? []), `"${String(said.stopped ? said.heard : said.text)}" (${String(said.inReplyTo)}${said.stopped ? `, ${String(said.stopped)}` : ''})`]);
  }
  return [...heard.entries()]
    .filter(([, lines]) => lines.length > 1)
    .map(([turn, lines]) => ({ rule: 'one-reply-per-turn' as const, turn, message: `The caller heard ${lines.length} first replies to turn ${turn}: ${lines.join(', then ')}.` }));
}

/**
 * 3. Words quoted to the model for a turn, or kept as the turn's line, were
 * said on that turn. Words of an earlier turn in front of this turn's own
 * are a sentence joined up, and meant; words of a later turn, or an earlier
 * turn's words with none of this turn's own, are another turn's.
 */
function wordsInTheRightTurn(call: SimulatedCall): CallViolation[] {
  const turns = call.turns.filter((turn) => turn.committedAt !== null);
  const found: CallViolation[] = [];
  // `unanswered`: whether an earlier turn's words may stand alone for this one. They may when no reply had been
  // asked for that turn: what it said is still owed an answer, and a turn after it that turned out to hold no
  // words (a noise, a transcript that never came) is answered with them. On a real call (116f03e7) the turn
  // after a question was a click; the reply was for the click, and the question was never answered.
  const check = (what: string, text: unknown, turn: number, unanswered: (earlier: number) => boolean = () => false): void => {
    const quoted = plain(text);
    const own = turns[turn - 1];
    if (!quoted || !own) return;
    const ownWritings = own.parts.flatMap(writings);
    // Some of this turn's own words are enough: a running text is quoted as far as it had got. Its short ones
    // count here too ("Holloway Street." after "I'm at 3114"): too short to find on another turn, and plain on its own.
    const ownShort = own.parts.flatMap(everyWriting).filter((written) => written.split(' ').length >= 2);
    const hasOwn =
      ownWritings.length === 0 ||
      ownWritings.some((written) => quoted.includes(written) || startsOf(written).some((start) => quoted.includes(start))) ||
      ownShort.some((written) => quoted.includes(written));
    turns.forEach((other, index) => {
      if (index === turn - 1) return;
      for (const part of other.parts) {
        const written = writings(part).find((candidate) => quoted.includes(candidate) && !ownWritings.includes(candidate));
        if (!written) continue;
        const later = index > turn - 1;
        if (!later && (hasOwn || unanswered(index + 1))) continue;
        found.push({
          rule: 'words-in-the-wrong-turn',
          turn,
          message: `${what} for turn ${turn} is "${String(text)}", which has "${part.text}" in it: said on turn ${index + 1}${later ? ', after it' : `, and nothing said on turn ${turn} itself`}.`,
        });
        return;
      }
    });
  };
  // The turns a reply has been asked for so far, as the requests come.
  const askedFor = new Set<number>();
  for (const event of call.events) {
    if (event.type !== 'REPLY_REQUESTED') continue;
    const asked = fields(event.payload);
    if (typeof asked.said === 'string') check('The words quoted to the model', asked.said, event.turn, (earlier) => !askedFor.has(earlier));
    askedFor.add(event.turn);
  }
  for (const entry of call.journal?.entries ?? []) {
    const line = keptLine(entry);
    if (line && line.turn !== undefined) check('The line kept', line.text, line.turn);
  }
  return found;
}

/** A caller line as the gateway had the backend keep it, with the turn it was kept for. */
function keptLine(entry: JournalEntry): { text: string; turn: number | undefined } | null {
  if (entry.dir !== 'out' || entry.source !== 'call' || entry.name !== 'callSession.applyIntakeOperation') return null;
  const args = fields(fields(entry.data).args);
  const op = fields(args.op);
  if (op.kind !== 'caller_speech' || typeof op.text !== 'string') return null;
  const turn = fields(args.meta).callerTurn;
  return { text: op.text, turn: typeof turn === 'number' ? turn : undefined };
}

/** 6. One event from a provider sent twice writes one line. */
function lineWrittenOnce(call: SimulatedCall): CallViolation[] {
  const written = new Map<number, string[]>();
  for (const entry of call.journal?.entries ?? []) {
    const line = keptLine(entry);
    if (line && line.turn !== undefined) written.set(line.turn, [...(written.get(line.turn) ?? []), line.text]);
  }
  return [...written.entries()]
    .filter(([, lines]) => lines.length > 1)
    .map(([turn, lines]) => ({ rule: 'line-written-twice' as const, turn, message: `Turn ${turn} was written to the transcript ${lines.length} times: ${lines.map((line) => `"${line}"`).join(', ')}.` }));
}

/** 6. A call leaves one lead at most. */
function oneLead(call: SimulatedCall): CallViolation[] {
  const leads = call.events.filter((event) => event.type === 'LEAD_CREATED').length;
  return leads > 1 ? [{ rule: 'one-lead', message: `${leads} leads were made of one call.` }] : [];
}

/**
 * 4, 8, 9. A lead the caller said yes to holds what the caller last said:
 * a correction in place of what it corrected, the end of a sentence with
 * its start. Only for a call that got as far as that yes: one that ended
 * sooner has a lead that says it was not confirmed, and nothing is claimed
 * of its details.
 */
function confirmedDetails(call: SimulatedCall, scenario: Scenario): CallViolation[] {
  if (!call.finalContext.detailsConfirmed || !scenario.expect) return [];
  const values = call.finalContext.values as Record<string, unknown>;
  return Object.entries(scenario.expect.values)
    .filter(([key, wanted]) => plain(values[key]) !== plain(wanted))
    .map(([key, wanted]) => ({
      rule: 'confirmed-details' as const,
      message: `The caller confirmed the details, and the lead has ${key} = ${JSON.stringify(values[key] ?? null)} where they last said ${JSON.stringify(wanted)}.`,
    }));
}

/** 9. Details are marked confirmed only if the caller said the yes that confirms them, and the number only if they were asked. */
function confirmedByAYes(call: SimulatedCall, scenario: Scenario): CallViolation[] {
  if (!call.finalContext.detailsConfirmed) return [];
  const confirming = scenario.steps.flatMap((step, index) => {
    if (step.kind !== 'say') return [];
    const calls = [...(step.calls ?? []), ...(step.parts ?? []).flatMap((part) => part.calls ?? [])];
    return calls.some((made) => made.tool === TOOL.COMPLETE && made.args.callerConfirmed === true) ? [index] : [];
  });
  const said = new Set(call.segments.map((segment) => segment.step));
  // A caller with no yes in their script who is asked "did I get that right?" has not confirmed anything.
  if (confirming.some((index) => said.has(index))) return [];
  return [{ rule: 'confirmed-without-a-yes', message: 'The lead says the caller confirmed the details, and the caller never said the yes that confirms them.' }];
}

/** Every rule here that the call breaks. */
export function checkCall(call: SimulatedCall, scenario: Scenario, options: { only?: readonly CallRuleName[] } = {}): CallViolation[] {
  const all = [...oneReplyPerTurn(call), ...wordsInTheRightTurn(call), ...confirmedDetails(call, scenario), ...confirmedByAYes(call, scenario), ...oneLead(call), ...lineWrittenOnce(call)];
  return options.only ? all.filter((broken) => options.only!.includes(broken.rule)) : all;
}

export function describeCallViolation(broken: CallViolation): string {
  return `[${broken.rule}]${broken.turn !== undefined ? ` turn ${broken.turn}:` : ''} ${broken.message}`;
}
