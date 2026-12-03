/**
 * The schedule fuzzer: many simulated calls through the real gateway, every
 * delay drawn from a seed, each call's journal checked against the rules that
 * must hold on every call.
 *
 * A timing race is an ordering of events nobody thought of. On the phone each
 * one costs a real call to find, and cannot be made to happen again. Here a
 * seed is an ordering: a rule broken under seed N is broken under seed N
 * every time, and its journal is written out to be read and replayed.
 *
 *   npm run call:fuzz                  200 seeds, as in `npm test`
 *   npm run call:fuzz -- --seeds 5000  more of them
 *   npm run call:fuzz -- --seed 137    one seed, with what it broke in full
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { serializeJournal, type JournalEntry } from '../../../realtime/journal/call-journal';
import { CALL_RULE_NAMES, checkCall, describeCallViolation, type CallRuleName, type CallViolation } from './call-invariants';
import { checkInvariants, describeViolation, type RuleName, type Violation } from './invariants';
import { ALL_SCENARIOS } from './more-scenarios';
import { REALISTIC_SCENARIOS, inPieces } from './realistic-scenarios';
import { Seeded } from './seeded';
import {
  DEFAULT_TIMINGS,
  FLAKY_TRANSCRIBER,
  HARSH,
  MEASURED_TIMINGS,
  MEASURED_TRANSCRIBER,
  OBEDIENT,
  SCENARIOS,
  STEADY_TRANSCRIBER,
  UNRULY,
  WIDE_TIMINGS,
  runSimulatedCall,
  type Scenario,
  type SimulatedCall,
  type SimulationOptions,
} from './simulated-call';

const SEEDS = Number(process.env.CALL_FUZZ_SEEDS ?? 200);
const ONE_SEED = process.env.CALL_FUZZ_SEED === undefined ? null : Number(process.env.CALL_FUZZ_SEED);
/** A file to write every broken rule of every seed to, the known faults too: for reading a long run. Not set: the first few are in the failure. */
const REPORT = process.env.CALL_FUZZ_REPORT ?? '';
/**
 * How long the caller may hear nothing after their turn when no filler lines
 * are available. With fillers, a slow reply is covered within 5 s. Without
 * them the gateway has nothing to say, and gives the model 6 × 5 s before it
 * ends the call as a failure: that is the bound it keeps.
 */
const NO_FILLER_DEAD_AIR_MS = 30_500;

const isOut = (entry: JournalEntry | undefined, target: string, name: string) => entry !== undefined && entry.dir === 'out' && entry.source === target && entry.name === name;
const dataOf = (entry: JournalEntry) => (entry.data ?? {}) as Record<string, unknown>;
/** The backend operation a `callSession.applyIntakeOperation` entry carries, by kind. */
const opKind = (entry: JournalEntry) => (isOut(entry, 'call', 'callSession.applyIntakeOperation') ? ((dataOf(entry).args as { op?: { kind?: string } }).op?.kind ?? null) : null);

/**
 * Faults that are known, reproduced here, and not yet fixed. A call that
 * breaks a rule only in one of these ways does not fail the run; the count is
 * printed every time so it cannot be forgotten. Each is kept as a named call
 * under "faults reproduced, not yet fixed" as well: when one is fixed, that
 * test says so, and its entry here is to be taken out.
 *
 * `applies` says whether a broken rule is this fault and no other, from the
 * journal: a rule broken some other way still fails the run.
 */
const OPEN_FAULTS: Array<{ rule: RuleName; key: string; what: string; applies: (entries: readonly JournalEntry[], violation: Violation) => boolean }> = [
  // None open. The filler over a caller who went on (lead 17, found 25 November 2026) was put right the same day,
  // after a real call (ada4611e) had three of them: no recorded line starts while OpenAI hears the caller speaking,
  // or while the line is loud with them and OpenAI has not said so yet (`isSounding`).
  {
    // Lead 19, found 26 November 2026 when calls with replies made ahead of time were first drawn (seed 672; no reply
    // was made ahead on the turn in question). A reply is stopped for what it says, the one asked for in its place
    // fails at OpenAI, and the retry saves in silence: nothing is said to the caller for a little over five seconds.
    rule: 'dead-air',
    key: 'lead-19',
    what: 'nothing said for five seconds when the reply after a stopped one fails and its retry saves in silence',
    applies: (entries, violation) => {
      const before = entries.filter((entry) => entry.seq < violation.at && entry.t >= violation.t - 6_000);
      const failed = before.some((entry) => isIn(entry, 'model', 'onResponseDone') && (dataOf(entry).response as { status?: string } | undefined)?.status === 'failed');
      return failed && before.some((entry) => entry.dir === 'in' && entry.source === 'timer' && entry.name === 'retry');
    },
  },
];

/**
 * The same, for the rules only the script can check (call-invariants.ts).
 * Each was found on 25 November 2026 by the calls added that day: lines said
 * in pieces, the delays of real calls, a provider's events late or twice.
 * None is the simulator's doing, and none was put right here: that day's
 * work was the simulator, and the gateway was left as it was.
 */
const OPEN_CALL_FAULTS: Array<{ rule: CallRuleName; key: string; what: string; applies: (call: SimulatedCall, broken: CallViolation, options: SimulationOptions) => boolean }> = [
  // None open. Leads 15, 16 and 18 were put right on 25 November 2026; each is kept below as the seeds that showed it.
];

/** Where the journal of a call that broke a rule is written. */
const OUT_DIR = join(tmpdir(), 'call-fuzz');

/** How the model behaves: as told, as the real one has on real calls, or as on a bad day with the session under it failing too. */
const MODELS = ['obedient', 'misbehaving', 'harsh'] as const;

/**
 * What a seed stands for besides its delays, so that a seed alone names the
 * call. The scenario and the model go round in turn, so the first seeds (as
 * many as there are scenarios, three times over) are every scenario with
 * every model. Everything else is drawn from the seed: whether delays come
 * from what real calls showed or from what is physically possible, whether
 * filler lines are available, whether a live transcriber listens and how
 * well, whether the next question is asked before the save, who judges the
 * caller's lines, whether the greeting is a recording, whether a gate admits
 * the stream, the tenant's limits, what Twilio and the backend do wrong, and
 * whether the caller answers a reply they heard only the start of.
 *
 * The harsh model comes with a harsh line and backend: marks held up and
 * saves slow more often than not, and half the time a backend that fails
 * three operations in a hundred.
 */
export function callFor(seed: number): { scenario: Scenario; model: (typeof MODELS)[number]; options: SimulationOptions; label: string } {
  const scenario = ALL_SCENARIOS[seed % ALL_SCENARIOS.length]!;
  const model = MODELS[Math.floor(seed / ALL_SCENARIOS.length) % MODELS.length]!;
  const harsh = model === 'harsh';
  const draw = new Seeded(seed).fork('call');

  const wide = draw.chance(0.4);
  const fillers = !draw.chance(0.2);
  const live = draw.pick(['none', 'none', 'steady', 'flaky'] as const);
  const speakFirst = draw.chance(0.3);
  const judge = draw.chance(0.4) ? ('rules' as const) : ('none' as const);
  const recordedGreeting = draw.chance(0.3);
  const lateMarks = draw.chance(harsh ? 0.5 : 0.15);
  const slowSaves = draw.chance(harsh ? 0.6 : 0.25);
  const timeLimit = draw.chance(0.08) ? draw.between(15, 60) : undefined;
  const maxTurns = draw.chance(0.08) ? draw.between(3, 6) : undefined;
  const backendFails = harsh && draw.chance(0.5);
  const waitsOutCutOffs = draw.chance(0.5);
  const gate = draw.chance(0.2);
  // A second start, which Twilio is documented never to send. Only where no gate is looking the call up: with one,
  // a start that arrives while it does opens a second session, which is known and kept as a test of its own below.
  const startAgainAfter = !gate && draw.chance(0.1) ? draw.between(1, 4_000) : undefined;
  // Drawn last, so every draw above is what it was before this could be: the same seed is the same call, unless this is drawn.
  const liveLines = live !== 'none' && draw.chance(0.5);
  // After those: a wait after answers to questions people think over, and names asked to be spelled.
  const patienceMs = draw.chance(0.5) ? draw.between(300, 900) : 0;
  const spellNames = draw.chance(0.5);

  // What a real call does that the simulator's first calls did not, from a generator of its own: nothing above moves.
  //  - the delays real calls measured, with the turn detector's word reaching the gateway late (`MEASURED_TIMINGS`);
  //  - one of the eight whole towing calls in place of the short ones (never among the first seeds, which go
  //    through every short call with every model);
  //  - lines said in pieces, with pauses of 300 ms to 2 s between them;
  //  - a provider's event sent twice, never sent, or out of its order;
  //  - what each provider says beside its words, written to the journal.
  const real = new Seeded(seed).fork('realism');
  const measured = real.chance(0.5);
  const wholeCall = real.chance(0.3) && seed >= ALL_SCENARIOS.length * MODELS.length;
  const whichCall = real.between(0, REALISTIC_SCENARIOS.length - 1);
  const pieces = real.chance(0.4);
  const providerFaults = real.chance(0.3);
  const providerMeta = real.chance(0.5);
  const base = wholeCall ? REALISTIC_SCENARIOS[whichCall]! : scenario;
  const drawn = pieces ? inPieces(base, real.fork('pieces')) : base;
  const behaviour = harsh ? HARSH : model === 'misbehaving' ? UNRULY : OBEDIENT;
  const transcriber = live === 'flaky' ? { ...(measured ? MEASURED_TRANSCRIBER : {}), ...FLAKY_TRANSCRIBER } : measured ? MEASURED_TRANSCRIBER : STEADY_TRANSCRIBER;

  // Replies made ahead of time, from a generator of its own: nothing above moves. They need the reply that asks the
  // next question first, a live transcriber, and the providers' positions; a call drawn for them is given all three.
  const ahead = new Seeded(seed).fork('predict');
  const predict = ahead.chance(0.25) ? ahead.pick(['end', 'speech'] as const) : null;
  // Half of those say it as soon as the gateway's own detector is sure, or the turn has ended.
  const guarded = predict !== null && ahead.chance(0.5);

  const options: SimulationOptions = {
    seed,
    misbehaviour: providerFaults ? { ...behaviour, duplicateTranscript: 0.15, missingTranscript: 0.08 } : behaviour,
    timings: measured ? MEASURED_TIMINGS : wide ? WIDE_TIMINGS : DEFAULT_TIMINGS,
    fillers,
    ...(live === 'none' ? {} : { liveWords: providerFaults ? { ...transcriber, staleInterim: 0.15, duplicateFinal: 0.15 } : transcriber }),
    ...(providerMeta ? { providerMeta } : {}),
    ...(speakFirst ? { speakFirst } : {}),
    ...(judge === 'rules' ? { judge } : {}),
    ...(recordedGreeting ? { recordedGreeting } : {}),
    ...(lateMarks ? { twilio: { lateMark: 0.06 } } : {}),
    ...(slowSaves ? { slowSaves: 0.6 } : {}),
    ...(timeLimit !== undefined ? { maxCallSeconds: timeLimit } : {}),
    ...(maxTurns !== undefined ? { flow: { maxTurns } } : {}),
    ...(backendFails ? { backendFailure: 0.03 } : {}),
    ...(waitsOutCutOffs ? { callerWaitsOutCutOffs: true } : {}),
    ...(gate ? { gate } : {}),
    ...(startAgainAfter !== undefined ? { repeatedStartAfterMs: startAgainAfter } : {}),
    ...(liveLines ? { transcript: 'deepgram' as const } : {}),
    ...(patienceMs > 0 ? { patienceMs } : {}),
    ...(spellNames ? { spellNames } : {}),
    ...(guarded ? { release: 'guarded' as const } : {}),
    ...(predict ? { predict, speakFirst: true, providerMeta: true, ...(live === 'none' ? { liveWords: STEADY_TRANSCRIBER } : {}) } : {}),
  };
  const label = [
    `seed ${seed}: ${drawn.name}`,
    `${model} model`,
    `${measured ? "a real call's" : wide ? 'wide' : 'usual'} timings`,
    providerFaults ? 'provider events twice, missing or out of order' : '',
    providerMeta ? 'provider metadata' : '',
    fillers ? 'fillers' : 'no fillers',
    live === 'none' ? '' : `a ${live} live transcriber`,
    speakFirst ? 'speak first' : '',
    judge === 'rules' ? 'the rules as judge' : '',
    recordedGreeting ? 'a recorded greeting' : '',
    lateMarks ? 'late marks' : '',
    slowSaves ? 'slow saves' : '',
    timeLimit !== undefined ? `a ${timeLimit} s limit` : '',
    maxTurns !== undefined ? `${maxTurns} turns at most` : '',
    backendFails ? 'a backend that fails' : '',
    waitsOutCutOffs ? 'a caller who waits out a cut-off reply' : '',
    gate ? 'a stream gate' : '',
    startAgainAfter !== undefined ? `a second start after ${startAgainAfter} ms` : '',
    liveLines ? "the live transcriber's lines kept" : '',
    patienceMs > 0 ? `${patienceMs} ms patience` : '',
    spellNames ? 'names spelled' : '',
    predict ? `replies made ahead (${predict}${guarded ? ', said early' : ''})` : '',
  ]
    .filter(Boolean)
    .join(', ');
  return { scenario: drawn, model, options, label };
}

const labelFor = (seed: number) => callFor(seed).label;

/**
 * The rules of call-invariants.ts a call of this model is held to. Every
 * one, for a model that does as it is told. A model that says "Got it." and
 * saves nothing, or whose reply fails as it saves, can leave a lead without
 * what the caller said, and that is the model's doing as much as the
 * gateway's: how often is measured (lead 14, below), and is not a rule.
 */
const callRulesFor = (model: (typeof MODELS)[number]): readonly CallRuleName[] => (model === 'obedient' ? CALL_RULE_NAMES : CALL_RULE_NAMES.filter((rule) => rule !== 'confirmed-details'));

async function run(
  seed: number,
  forced: Partial<SimulationOptions> = {},
): Promise<{ call: SimulatedCall; violations: Violation[]; open: Violation[]; problems: string[]; callBroken: CallViolation[]; callOpen: Array<{ broken: CallViolation; what: string; rule: CallRuleName }> }> {
  const drawn = callFor(seed);
  const { scenario, model } = drawn;
  const options: SimulationOptions = { ...drawn.options, ...forced };
  const call = await runSimulatedCall(scenario, options);
  const problems: string[] = [];
  if (call.endedBy === 'limit') problems.push('the call was still up at the time limit');
  if (!call.tornDown) problems.push('the call was never torn down');
  if (call.timersLeft > 0) problems.push(`${call.timersLeft} timer(s) still armed after the call`);
  if (call.sessionsOpened > 1) problems.push(`${call.sessionsOpened} realtime sessions were opened for one call`);
  if (call.sessionsLeftOpen > 0) problems.push(`${call.sessionsLeftOpen} realtime session(s) never closed`);
  for (const error of call.errors) problems.push(`error: ${error}`);
  const entries = call.journal?.entries ?? [];
  const found = call.journal ? checkInvariants(entries, options.fillers === false ? { deadAirMs: NO_FILLER_DEAD_AIR_MS } : {}) : [];
  if (!call.journal) problems.push('no journal came back');
  const isOpen = (violation: Violation) => OPEN_FAULTS.some((fault) => fault.rule === violation.rule && fault.applies(entries, violation));
  // What only the script can check: what the caller said, on which turn, and what the lead should hold.
  const allBroken = checkCall(call, scenario, { only: callRulesFor(model) });
  const known = (broken: CallViolation) => OPEN_CALL_FAULTS.find((fault) => fault.rule === broken.rule && fault.applies(call, broken, options));
  const callOpen = allBroken.flatMap((broken) => {
    const fault = known(broken);
    return fault ? [{ broken, what: fault.what, rule: fault.rule }] : [];
  });
  return { call, violations: found.filter((v) => !isOpen(v)), open: found.filter(isOpen), problems, callBroken: allBroken.filter((broken) => !known(broken)), callOpen };
}

function keep(seed: number, call: SimulatedCall): string | null {
  if (!call.journal) return null;
  mkdirSync(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `seed-${seed}.jsonl`);
  writeFileSync(file, serializeJournal(call.journal));
  return file;
}

const scenarioNamed = (name: string): Scenario => ALL_SCENARIOS.find((scenario) => scenario.name === name)!;
const trail = (call: SimulatedCall, type: string) => call.events.filter((event) => event.type === type).map((event) => event.payload as Record<string, unknown>);
const isIn = (entry: JournalEntry, source: string, name: string) => entry.dir === 'in' && entry.source === source && entry.name === name;
/** What a call breaks of the rules named, in the rules' own words, or nothing. */
const breaks = (call: SimulatedCall, only: RuleName[]) => checkInvariants(call.journal!.entries, { only }).map(describeViolation).join('\n\n');

/**
 * Faults the fuzzer found, each kept as the call that showed it. They ran
 * outside the seed numbering above (a scenario, a seed and a model chosen by
 * hand), so they are named here in full.
 */
describe('faults the fuzzer found', () => {
  it('says one goodbye: a retry for a failed reply is dropped once another reply has answered', async () => {
    // A reply failed and its retry was set for 1.5 s later. Another reply
    // answered the turn first and the call began ending; the retry then fired
    // and asked for a second goodbye, which the caller heard, and the line
    // stayed open about 4 s longer.
    const call = await runSimulatedCall(SCENARIOS.find((s) => s.name === 'correction-over-read-back')!, { seed: 2, misbehaviour: UNRULY });
    const broken = checkInvariants(call.journal!.entries, { only: ['one-goodbye', 'line-left-open', 'asked-after-ending'] });
    expect(broken.map(describeViolation).join('\n\n')).toBe('');
  });

  it('says one goodbye when a failed reply\'s retry comes due just after the goodbye is asked for', async () => {
    // A reply failed, and its retry was set for 1.5 s later. Inside that
    // 1.5 s the tenant's time limit ended the call and the goodbye was asked
    // for. Only a reply starting cleared the retry, and the goodbye had not
    // started when it fired: it asked for a `retry-goodbye`, which was let
    // through as a goodbye, and the caller was told goodbye twice. A retry
    // is now dropped as soon as any newer reply is asked for.
    const call = await runSimulatedCall(scenarioNamed('plain-tow'), { seed: 145, misbehaviour: { failedResponse: 0.25 }, maxCallSeconds: 30 });
    expect(breaks(call, ['one-goodbye'])).toBe('');
  });

  it('replaces a third reply stopped for breaking a rule, as it does the first two (lead 4)', async () => {
    // The model names a price, then an arrival time, then a price again. The
    // first stop asked it to recover in its own words and the second for a
    // fixed line; `checkGuardrails` had no third branch, so the third stopped
    // the reply and asked for nothing. The caller heard "That'll" and then
    // silence, until "Still there?" seven seconds on. The caller here waits
    // out a reply that is cut off, as a person does; the first scripted
    // callers answered the question they had heard two words of, which hid it.
    // From the second stop on, the fixed line is now asked for every time.
    const call = await runSimulatedCall(scenarioNamed('plain-tow'), { seed: 9, misbehaviour: { guardrailLine: 0.35 }, callerWaitsOutCutOffs: true });
    const third = call.events.findIndex((event) => event.type === 'GUARDRAIL_TRIPPED' && Number((event.payload as Record<string, unknown>).attempt) >= 3);
    expect(third).toBeGreaterThan(-1);
    expect(call.events.slice(third).find((event) => event.type === 'REPLY_REQUESTED')?.payload).toMatchObject({ reason: 'guardrail-fallback' });
    expect(breaks(call, ['dead-air'])).toBe('');
  });

  it('ends a call at the tenant\'s maximum length also when the backend fails to end it', async () => {
    // The limit timer fires once. `callTooLong` asked the backend to end the
    // call and, when that failed, returned: no goodbye, no hang-up, and no
    // second try. A 20-second limit, and the call ran its full minute. The
    // goodbye is now said and the line closed whatever the backend answers.
    const call = await runSimulatedCall(scenarioNamed('plain-tow'), { seed: 1, maxCallSeconds: 20, backendFailure: 1, backendFailureOf: ['end'] });
    expect(call.endedBy).toBe('receptionist');
    expect(call.receptionist.filter((line) => line.inReplyTo === 'time-limit-goodbye').map((line) => line.stopped)).toEqual([null]);
    expect(breaks(call, ['past-the-limit', 'line-left-open', 'one-goodbye', 'after-ending', 'asked-after-ending'])).toBe('');
  });

  it('goes on checking a quiet line after one silence could not be counted', async () => {
    // The silence timer fired and the backend failed to count the silence.
    // `handleSilence` returned on the failure without arming the timer
    // again, and nothing else would: the line stayed open and silent until
    // the caller gave up, half a minute later. The caller is now checked on
    // all the same, and the call ends when they stay silent.
    const call = await runSimulatedCall(scenarioNamed('no-answer'), { seed: 1, backendFailure: 0.5, backendFailureOf: ['silence'] });
    const failed = call.journal!.entries.filter((entry) => isIn(entry, 'result', 'callSession.applyIntakeOperation') && typeof dataOf(entry).error === 'string');
    expect(failed.length).toBeGreaterThan(0);
    expect(call.receptionist.filter((line) => line.inReplyTo === 'silence-check').length).toBeGreaterThan(0);
    expect(call.endedBy).toBe('receptionist');
    expect(breaks(call, ['left-in-silence', 'line-left-open'])).toBe('');
  });

  it('asks for nothing but the goodbye once the call is ending, also after a tool call that could not be used (lead 12)', async () => {
    // The turn limit ends the call while the reply to the last turn is a
    // tool call whose arguments cannot be read. Its result is an error and
    // not "the call has ended", so `runTools` asked for an ordinary
    // `tool-results` reply: asked for after the ending, dropped when it
    // started, and counted as owed, so the line stayed open for 14 s after
    // the goodbye had played. A save the backend fails on went the same
    // way; that one did not turn up in 600 seeds. Results that come back
    // once the call is ending are now returned with no reply asked for.
    // First seen on seed 85. Which seed gets as far as an unusable tool call after the ending moves when the timing
    // of a turn does (it did on 25 November 2026, with the longer wait for a late transcript): the first that does.
    const found = async () => {
      for (let seed = 85; seed < 185; seed += 1) {
        // The transcript of the last turn later than the wait for it: the reply is asked for from the audio, and the
        // call ends on the line while that reply is being made, as it did here before the wait was made longer.
        const tried = await runSimulatedCall(scenarioNamed('plain-tow'), { seed, misbehaviour: { garbledToolCall: 0.4 }, flow: { maxTurns: 4 }, timings: { transcriptMs: { min: 1_400, max: 1_700 } } });
        const close = tried.journal!.entries.findIndex((entry) => isOut(entry, 'model', 'addNote') && String(dataOf(entry).text).startsWith('REQUIRED ACTION: CLOSE'));
        const after = tried.journal!.entries.some(
          (entry) => close > -1 && entry.seq > close && isOut(entry, 'model', 'submitToolResults') && (dataOf(entry).results as Array<{ output?: Record<string, unknown> }>).some((result) => result.output && 'error' in result.output),
        );
        if (after) return tried;
      }
      throw new Error('no seed from 85 to 184 has an unusable tool call after the call began ending');
    };
    const call = await found();
    const entries = call.journal!.entries;
    const ending = entries.findIndex((entry) => isOut(entry, 'model', 'addNote') && String(dataOf(entry).text).startsWith('REQUIRED ACTION: CLOSE'));
    const unusable = entries.filter(
      (entry) => entry.seq > ending && isOut(entry, 'model', 'submitToolResults') && (dataOf(entry).results as Array<{ output?: Record<string, unknown> }>).some((result) => result.output && 'error' in result.output),
    );
    expect(ending).toBeGreaterThan(-1);
    expect(unusable.length).toBeGreaterThan(0);
    expect(unusable.map((entry) => dataOf(entry).request).every((request) => request === null)).toBe(true);
    expect(breaks(call, ['asked-after-ending', 'line-left-open', 'one-goodbye'])).toBe('');
  });

  it('asks again for a greeting that failed with the greeting\'s words (lead 5)', async () => {
    // The greeting is asked for with one-off instructions that hold its
    // words. The reply failed; 1.5 s later it was asked for again as a bare
    // `retry`, with no instructions and no note pinned yet, and the model
    // greeted the caller in words of its own. The retry of a greeting now
    // carries the greeting's instructions, and what it says is the greeting.
    const call = await runSimulatedCall(scenarioNamed('plain-tow'), { seed: 2, misbehaviour: UNRULY });
    const entries = call.journal!.entries;
    const requests = entries.filter((entry) => isOut(entry, 'model', 'requestResponse')).map((entry) => dataOf(entry).request as { reason?: string; instructions?: string });
    const firstDone = entries.find((entry) => isIn(entry, 'model', 'onResponseDone'))!;
    expect([requests[0]?.reason, (dataOf(firstDone).response as { status: string }).status, requests[1]?.reason]).toEqual(['greeting', 'failed', 'retry']);
    expect(requests[1]!.instructions ?? '').toContain('Thanks for calling Liberty Towing. How can I help?');
    expect(call.receptionist[0]).toMatchObject({ text: 'Thanks for calling Liberty Towing. How can I help?', greeting: true, stopped: null });
  });

  it('logs a line as written in another script only when it was (lead 8)', async () => {
    // "- It's a  Honda Civic." has a dash in front and two spaces in it, and
    // every letter of it is Latin. `inLatinScript` also tidies spacing and
    // leading punctuation, and `resolveLine` took any difference from what
    // it was given as another script. It now asks whether anything in
    // another script was there to take out.
    const call = await runSimulatedCall(scenarioNamed('heard-badly'), { seed: 1 });
    const logged = trail(call, 'TRANSCRIPT_DROPPED').filter((dropped) => dropped.reason === 'script');
    expect(logged.some((dropped) => /ہائی/.test(String(dropped.text)))).toBe(true);
    expect(logged.filter((dropped) => !/(?!\p{Script=Latin})\p{L}/u.test(String(dropped.text)))).toEqual([]);
    // The line goes on tidied all the same.
    expect(call.ops.map((record) => record.op).filter((op) => op.kind === 'caller_speech').map((op) => (op as { text: string }).text)).toContain("It's a Honda Civic.");
  });

  it('does not record what one reply\'s stop cut off as heard to the end, and sends it again (lead 9)', async () => {
    // A question is still playing when the model starts another reply by
    // itself, which names a price. Stopping that reply (`stopSpeaking` with
    // `only`) clears everything Twilio holds, the rest of the question too.
    // It forgot no marks and did nothing about the question: Twilio sent the
    // question's marks back, each was counted as audio played, and the
    // question was recorded and written to the transcript as said in full,
    // 0.6 s short of its end. The marks are now forgotten and the rest of
    // the question is sent again behind the clear.
    // The stop this is about: a reply stopped while another item's audio was still waiting to play, and that audio
    // sent again behind the clear. First seen on seed 3; which seed draws it moves when a turn's timing does (it did
    // on 25 November 2026, with the sound of listening played sooner): the first of forty that does.
    const sentAgainOn = (entries: readonly JournalEntry[]) =>
      entries
        .filter((entry) => isOut(entry, 'twilio', 'clear') && isOut(entries[entry.seq - 1], 'model', 'truncate'))
        .filter((clear) => {
          const next = entries[clear.seq + 1];
          return next !== undefined && isOut(next, 'twilio', 'media') && dataOf(next).item !== dataOf(entries[clear.seq - 1]!).itemId && next.t === clear.t;
        });
    let call: SimulatedCall | undefined;
    for (let seed = 1; seed <= 40 && !call; seed += 1) {
      const tried = await runSimulatedCall(scenarioNamed('hesitant-caller'), { seed, misbehaviour: { guardrailLine: 0.3, speaksUnasked: 0.3 } });
      if (sentAgainOn(tried.journal!.entries).length > 0) call = tried;
    }
    expect(call, 'a call on which one reply is stopped while another still has audio to play').toBeDefined();
    expect(breaks(call!, ['heard-in-full', 'after-stop', 'said-twice', 'one-voice', 'marks'])).toBe('');
  });

  it('measures a reply\'s wait from the turn it answers (lead 11)', async () => {
    // The caller says "Okay." a few seconds into the read-back, which plays
    // on. Its audio was still arriving from the model when that "Okay." turn
    // ended, and the next piece of it was taken for the reply to the turn
    // (`sendAudio` read only that a turn was waiting): the read-back's wait
    // was recorded as 10 ms, and the turn's own wait as over. Only a reply
    // begun since the turn ended, and not asked for before it, now ends the
    // turn's wait and carries its figure.
    const call = await runSimulatedCall(scenarioNamed('uh-huh-over-replies'), { seed: 1 });
    const entries = call.journal!.entries;
    const turns = entries.filter((entry) => isIn(entry, 'model', 'onCallerTurn'));
    const waits = trail(call, 'AI_RESPONSE')
      .filter((line) => !line.filler && typeof line.afterTurnMs === 'number')
      .map((line) => {
        const named = entries.find((entry) => isIn(entry, 'model', 'onSpokenText') && String(line.text).startsWith(String(dataOf(entry).text)))!;
        const first = entries.find((entry) => isOut(entry, 'twilio', 'media') && dataOf(entry).item === dataOf(named).itemId)!;
        const turn = turns.findLast((ended) => ended.seq < first.seq)!;
        return { said: String(line.text).slice(0, 40), recorded: line.afterTurnMs, firstAudioAfterItsTurn: first.t - turn.t };
      });
    expect(waits.length).toBeGreaterThanOrEqual(6);
    expect(waits.filter((wait) => wait.recorded !== wait.firstAudioAfterItsTurn)).toEqual([]);
  });

  it('covers the wait for the reply to a turn that ended while the reply before it was still arriving (lead 11)', async () => {
    // What lead 11 cost the caller. They spoke over a question that played
    // on; when their turn ended, more of that question's audio arrived and
    // was taken for the reply to the turn. The turn's wait was closed and its
    // filler cancelled, so nothing covered the wait for the real reply: five
    // seconds of silence once the question had played out. Found by the
    // fuzzer, with a model and a backend that both misbehave. The question's
    // audio no longer ends the wait, and the stall clock, which used to stop
    // when the real reply started, now runs until the caller hears it.
    const call = await runSimulatedCall(scenarioNamed('wants-a-callback'), { seed: 453, misbehaviour: HARSH, speakFirst: true, judge: 'rules', backendFailure: 0.03 });
    expect(breaks(call, ['dead-air'])).toBe('');
  });

  it('covers the wait on a turn the caller finished while a reply they had heard none of was on its way', async () => {
    // "Hi, I need a tow. My car won't start." A second later, without
    // waiting to be asked: "I'm at 3114 Holloway Street." The first line was
    // still being saved (a reply that says nothing, and the model is slow
    // over it), so the second sentence started a hold on a reply the caller
    // had heard none of, and when it ended it was taken for a brief overlap
    // of that reply: the turn was put aside. No state was read for it, no
    // filler armed, and the recorded ack refused while a turn was put aside:
    // the caller heard nothing for 5 s after their second sentence, 8 s
    // after their first, and then the next question twice. A turn that ends
    // with nothing of that reply heard, and nothing of it there to send, is
    // now an ordinary turn.
    const call = await runSimulatedCall(scenarioNamed('keeps-talking'), { seed: 1, misbehaviour: { lateToolCall: 1 } });
    const entries = call.journal!.entries;
    const unheard = entries.filter((entry) => {
      const args = dataOf(entry).args as { type?: string; payload?: { nothingHeard?: boolean; resumedMs?: number } } | undefined;
      return isOut(entry, 'call', 'callSession.logCallEvent') && args?.type === 'HOLD_RESUMED' && args.payload?.nothingHeard === true && args.payload.resumedMs === 0;
    });
    expect(unheard.length).toBeGreaterThan(0);
    // The turn that ends such a hold has its state read at once, as any turn has.
    for (const resumed of unheard) {
      const turn = entries.find((entry) => entry.seq > resumed.seq && isIn(entry, 'model', 'onCallerTurn'))!;
      const read = entries.find((entry) => entry.seq > turn.seq && opKind(entry) === 'state');
      expect(read && read.t - turn.t).toBeLessThan(50);
    }
    expect(breaks(call, ['dead-air'])).toBe('');
    // And the question after the address is asked once.
    expect(call.receptionist.filter((line) => /What's the make and model\?/.test(line.text) && !line.stopped)).toHaveLength(1);
  });

  it('holds back a reply that starts once the caller is already talking (lead 1)', async () => {
    // An obedient model, the usual timings. The caller says "Uh-huh." over a
    // question and then begins their answer while the reply to the "uh-huh"
    // is asked for and not started. Nothing was playing when their speech was
    // reported, so no hold was made (`interrupt` returns), and when the reply
    // started 650 ms into their sentence nothing held it back: it played to
    // its end over them. A reply whose first audio comes while the caller is
    // talking is now held from that instant, as one they began to talk over,
    // and given up when they go on: here 650 ms later, with none of it heard.
    const call = await runSimulatedCall(scenarioNamed('uh-huh-over-replies'), { seed: 7 });
    expect(breaks(call, ['starts-over-caller'])).toBe('');
    // Since the reply to a turn speaks first and saves after (30 November 2026) no reply begins over the
    // caller on this seed, so nothing is given up for it. Where one does, it is given up unheard.
    const given = trail(call, 'AI_INTERRUPTED').filter((cut) => cut.begunOver === true);
    for (const cut of given) expect(cut).toEqual(expect.objectContaining({ heard: '', via: 'gauge' }));
    // Their answer is saved and the next question asked, once.
    expect(call.finalContext.values).toMatchObject({ location: '3114 Holloway Street' });
    expect(call.receptionist.filter((line) => /What's the make and model\?/.test(line.text) && !line.stopped)).toHaveLength(1);
  });

  it('begins no ending on a call that is already over, when a save is reported done just after the caller hangs up', async () => {
    // The caller hangs up 322 ms into a save; the reply that holds it is
    // reported done 3 ms later, as the session closes. The save still went to
    // the backend behind the hang-up, the backend answered that the call had
    // ended, and the ending was begun on a call already torn down: the closing
    // note pinned on a closed session, and the end timer going off 20 s after
    // the call. `beginEnding` now does nothing on a closed session. Found by
    // the fuzzer at 1,000 seeds (seed 422).
    const call = await runSimulatedCall(scenarioNamed('keeps-talking'), {
      seed: 422,
      misbehaviour: HARSH,
      timings: WIDE_TIMINGS,
      fillers: true,
      recordedGreeting: true,
      slowSaves: 0.6,
      callerWaitsOutCutOffs: true,
      gate: true,
    });
    const entries = call.journal!.entries;
    const hungUp = entries.find((entry) => isIn(entry, 'twilio', 'stop'));
    // Whether this call still gets as far as a reply reported done after the
    // hang-up depends on its timing, which every change to the gateway moves:
    // the rule is asserted either way, and the gateway's own test of the same
    // name holds the path itself.
    reached(Boolean(hungUp && entries.some((entry) => entry.seq > hungUp.seq && isIn(entry, 'model', 'onResponseDone'))), 'no reply is reported done after the hang-up any more');
    expect(breaks(call, ['after-teardown'])).toBe('');
  });

  it('gives up a save asked for after a reply that never begins, and answers the turns after it (seed 680)', async () => {
    // The harsh model never began the save asked for after "And your name?": the save stayed pending, every turn
    // after it waited on it, and the caller heard only "One moment." every five seconds to the end of the call.
    const { violations } = await run(680);
    expect(violations.filter((violation) => violation.rule === 'dead-air').map(describeViolation).join('\n')).toBe('');
  });

  it('covers the wait for a reply that has started and is saying nothing', async () => {
    // The model takes four seconds over a save. The recorded "Alright." was
    // played as the tool call began, and after it the caller heard nothing
    // for over five seconds: the stall clock that would play "One moment."
    // ran only while a reply had not started, and this one had. It now runs
    // until the caller hears the reply: here "One moment." is played five
    // seconds after the "Alright.", just ahead of the question.
    const call = await runSimulatedCall(scenarioNamed('plain-tow'), { seed: 16, misbehaviour: UNRULY });
    expect(breaks(call, ['dead-air'])).toBe('');
    // The filler that covers it is a stall line, on the turn the save was made on.
    // The slow save on this call is now the one that begins 51 s in (it was the one 22 s in): the questions are
    // worded otherwise and there is one more of them, the year, so the same seed draws its delays for other replies.
    const entries = call.journal!.entries;
    const save = entries.find((entry) => isIn(entry, 'model', 'onToolCallStarted') && entry.t - entries[0]!.t > 51_000)!;
    const next = entries.filter((entry) => entry.seq > save.seq && isOut(entry, 'call', 'fillers.next')).map((entry) => (dataOf(entry).args as { kind: string }).kind);
    expect(next.slice(0, 2)).toEqual(['detail', 'stall']);
  });
});

/* -------------------------------------------------------------------------- */
/*  Faults reproduced, not yet fixed                                          */
/* -------------------------------------------------------------------------- */

/** What a call shows of one known fault: the broken rule's own account of it, or nothing. */
function showing(call: SimulatedCall, key: string, options: { deadAirMs?: number } = {}): string {
  const fault = OPEN_FAULTS.find((known) => known.key === key)!;
  const entries = call.journal!.entries;
  return checkInvariants(entries, { only: [fault.rule], ...options })
    .filter((violation) => fault.applies(entries, violation))
    .map(describeViolation)
    .join('\n\n');
}

/**
 * For a test that is expected to fail. Such a test passes for as long as its
 * last assertion fails, whatever the reason: so before that assertion, the
 * call has to be shown to have got as far as the fault. When it has not (the
 * simulator has drifted, or the scenario was changed), the test returns
 * early, does not fail, and is reported for it.
 */
function reached(condition: boolean, what: string): boolean {
  // eslint-disable-next-line no-console
  if (!condition) console.warn(`A fault's reproduction no longer gets as far as the fault: ${what}`);
  return condition;
}

/** How long the caller made sound while audio sent to Twilio was still playing, between two entries. Twilio plays in order and at the speed of speech; a clear drops the rest. */
function callerSoundUnderPlaybackMs(entries: readonly JournalEntry[], from = 0, to = Infinity): number {
  let playingUntil = 0;
  let ms = 0;
  for (const entry of entries) {
    if (entry.seq > to) break;
    const data = dataOf(entry);
    if (isOut(entry, 'twilio', 'media')) playingUntil = Math.max(playingUntil, entry.t) + Number(data.bytes) / 8;
    else if (isOut(entry, 'twilio', 'clear')) playingUntil = entry.t;
    else if (entry.seq >= from && isIn(entry, 'twilio', 'media') && Number(data.rms) >= 250 && playingUntil > entry.t) ms += Number(data.bytes) / 8;
  }
  return ms;
}

/**
 * Faults found by reading the gateway or by the fuzzer, each reproduced here
 * as one call, and not fixed: the gateway is being restructured, and nothing
 * it does may change meanwhile. Every test says what the gateway should do
 * and is expected to fail (`it.fails`). When a fault is fixed its test stops
 * failing and is reported: turn it into an ordinary test, move it under
 * "faults the fuzzer found", and take its entry out of OPEN_FAULTS.
 *
 * "Lead n" is the number the fault had in the list it was first reported in.
 *
 *   CALL_FUZZ_SHOW_FAULTS=1 npx vitest run <this file> -t "not yet fixed"
 *
 * runs them as ordinary tests, so each prints what it breaks today.
 */
const unfixed = process.env.CALL_FUZZ_SHOW_FAULTS === '1' ? it : it.fails;

describe('faults reproduced, not yet fixed', () => {
  // No longer reached on this seed since 30 November 2026: a reply that spoke first and was stopped for
  // breaking a rule is no longer followed by a save of its own beside its replacement, and a sound of
  // listening is due 2.5 s after a recorded acknowledgement. The fault is still listed as open (OPEN_FAULTS):
  // the same failure after a retry may be reached another way.
  it('says something within five seconds when the reply after a stopped one fails and its retry saves in silence (lead 19; no longer reached on this seed)', async () => {
    const drawn = callFor(672);
    const call = await runSimulatedCall(drawn.scenario, drawn.options);
    expect(breaks(call, ['dead-air'])).toBe('');
  });

  it('gives a caller who broke off mid-sentence a moment to go on, when their words arrive within the wait for them', async () => {
    const call = await runSimulatedCall(scenarioNamed('hesitant-caller'), { seed: 2 });
    expect(trail(call, 'OVERLAP_DECIDED').filter((decided) => decided.unfinished === true)).toHaveLength(1);
  });

  // Put right on 25 November 2026 by another road: a transcript that has not come when the wait for the words is up
  // is waited for a little longer (`WORDS_LATE_MS`), so words 20 ms late are words in time, and take the path that
  // gives the caller their moment to go on.
  it('gives them the same moment when their words arrive just after that wait (lead 2, fixed)', async () => {
    // "Sorry, I'm on the" is transcribed 520 ms after the turn, 20 ms after
    // the wait for the words gave up and the reply was asked for without
    // them. The words then go the caller-words way (`wordsKnown`), which
    // asks for "Sorry, on the what?" at once: the 1.2 s the caller is given
    // to go on (`waitForMore`) is only on the path that had the words in time.
    const call = await runSimulatedCall(scenarioNamed('hesitant-caller'), { seed: 1 });
    const asked = trail(call, 'REPLY_REQUESTED').filter((request) => request.turn === 2);
    // No reply is asked for without the words and then asked for again with them.
    expect(asked.some((request) => request.reason === 'caller-turn' && request.said === undefined)).toBe(false);
    expect(asked.some((request) => request.reason === 'caller-words')).toBe(false);
    expect(trail(call, 'OVERLAP_DECIDED').filter((decided) => decided.unfinished === true && decided.turn === 2)).toHaveLength(1);
  });

  // Not reached on this seed since 25 November 2026: a reply the caller has heard none of, and has said 650 ms
  // over the making of, is given up when they stop, and is not sent into their quiet. The check itself, which
  // reads the length of their speech alone, is as it was.
  it('records the caller as talked over only when something played while they spoke (lead 3; no longer reached on this seed)', async () => {
    // The caller starts "Highway 10." while "Sorry, on the what?" is being
    // generated and nothing of it has been heard: the reply is held back,
    // and sent once they have been quiet for 300 ms. The hold stays, marked
    // as resumed, until the model reports the end of their speech 250 ms
    // later; that report measures the whole of it (1.6 s), and the check for
    // "carried on and talked over them" reads the length alone.
    const call = await runSimulatedCall(scenarioNamed('hesitant-caller'), { seed: 8 });
    const entries = call.journal!.entries;
    const recorded = entries.filter((entry) => isOut(entry, 'call', 'callSession.logCallEvent') && (dataOf(entry).args as { type: string }).type === 'TALKED_OVER');
    if (!reached(recorded.length > 0, 'nothing is recorded as talked over any more')) return;
    for (const event of recorded) {
      const stopped = entries.findLast((entry) => entry.seq < event.seq && isIn(entry, 'model', 'onSpeechStopped'))!;
      const started = entries.findLast((entry) => entry.seq < stopped.seq && isIn(entry, 'model', 'onSpeechStarted'))!;
      expect(callerSoundUnderPlaybackMs(entries, started.seq, stopped.seq)).toBeGreaterThan(0);
    }
  });

  unfixed('keeps the words of a turn that were reported before the turn itself (lead 6; not an order OpenAI sends them in)', async () => {
    // The words reserve a line, are written at once without their turn, and
    // the line is gone when the turn arrives: the turn reserves a second one,
    // which nothing will ever fill. Eight seconds later it times out, is
    // recorded as a dropped transcript, and puts "nothing" in place of the
    // words the gateway had; every line said meanwhile waits behind it.
    const call = await runSimulatedCall(scenarioNamed('plain-tow'), { seed: 1, misbehaviour: { transcriptBeforeTurn: 1 } });
    expect(trail(call, 'TRANSCRIPT_DROPPED').filter((dropped) => dropped.reason === 'timeout')).toEqual([]);
  });

  unfixed('checks on a quiet caller even when a mark never comes back (lead 7; Twilio is not known to lose one)', async () => {
    // The last mark of "Where are you right now?" is lost. The reply is
    // never counted as played, so it is "still playing" for good: the
    // silence timer is never armed, no filler may play, and its transcript
    // line and every line behind it wait for the end of the call. The
    // caller, who has gone quiet, is never checked on.
    // First seen on seed 3. Which mark is lost moves with every draw before it: the first seed of forty on which the
    // caller is left in silence is the one held to.
    const left = (tried: SimulatedCall) => checkInvariants(tried.journal!.entries, { only: ['left-in-silence'] }).map(describeViolation).join('\n');
    let shown: SimulatedCall | undefined;
    for (let seed = 1; seed <= 40 && !shown; seed += 1) {
      const tried = await runSimulatedCall(scenarioNamed('goes-quiet'), { seed, twilio: { lostMark: 0.04 } });
      if (tried.lostMarks.length > 0 && left(tried) !== '') shown = tried;
    }
    if (!reached(shown !== undefined, 'no lost mark leaves a caller in silence on any of forty seeds')) return;
    expect(left(shown!)).toBe('');
  });

  unfixed('does not take the caller\'s answer for an interruption of a question whose last mark never came back (lead 7)', async () => {
    // The same lost mark on a caller who goes on talking: the question had
    // played to its end when they answered, and nothing was playing under a
    // word they said. The gateway still counts it as playing, so the answer
    // is an interruption: the question is recorded as cut off, and the ask
    // is taken back as never heard.
    // First seen on seed 6; the first seed of forty on which a mark is lost, the caller speaks over nothing, and an
    // interruption is recorded all the same.
    let shown: SimulatedCall | undefined;
    for (let seed = 1; seed <= 40 && !shown; seed += 1) {
      const tried = await runSimulatedCall(scenarioNamed('plain-tow'), { seed, twilio: { lostMark: 0.03 } });
      if (tried.lostMarks.length > 0 && callerSoundUnderPlaybackMs(tried.journal!.entries) === 0 && trail(tried, 'AI_INTERRUPTED').length > 0) shown = tried;
    }
    if (!reached(shown !== undefined, 'no lost mark makes an interruption of an answer on any of forty seeds')) return;
    expect(trail(shown!, 'AI_INTERRUPTED')).toEqual([]);
  });

  // Not reached on this seed since 25 November 2026 (the longer wait for a late transcript means no reply is asked
  // for and then dropped as it starts here). The fault itself is as it was: a reply dropped as it starts leaves no line.
  it('keeps a record of every reply the model put words to, also one dropped as it started (lead 10; no longer reached on this seed)', async () => {
    // Lead 10 was that a reply dropped as out of date is never settled when
    // the call ends before its response is done, so no AI_RESPONSE is
    // recorded for it. The first half is so, and changes nothing: a reply
    // dropped as it starts has every word and every byte turned away before
    // it is kept (`dropIfStale` comes first in both handlers), so settling
    // it records nothing either. Here the dropped reply's response is done
    // a minute before the call ends, and "Okay. What's the nearest exit,
    // cross" is in no AI_RESPONSE all the same: the trail holds twelve
    // replies' worth of words from the model and eleven lines.
    const call = await runSimulatedCall(scenarioNamed('hesitant-caller'), {
      seed: 1,
      misbehaviour: { deltasAfterCancel: 1 },
      timings: { firstAudioMs: { min: 20, max: 60 }, lateCancelMs: { min: 400, max: 500 } },
    });
    const entries = call.journal!.entries;
    const worded = new Set(entries.filter((entry) => isIn(entry, 'model', 'onSpokenText')).map((entry) => dataOf(entry).itemId));
    const dropped = entries.filter((entry) => isOut(entry, 'model', 'cancelResponse') && dataOf(entry).keepQueued === true);
    if (!reached(dropped.length > 0 && call.endedBy === 'receptionist', 'no reply is dropped as it starts any more')) return;
    expect(trail(call, 'AI_RESPONSE').filter((line) => !line.filler)).toHaveLength(worded.size);
  });

  unfixed('opens one realtime session for a stream, also when its start arrives twice while the gate is looking the call up (lead 13; Twilio sends it once)', async () => {
    // The guard against a repeated start reads the call id, which is set
    // only once the gate has answered. A second start 2 ms after the first
    // passes it: two sessions are opened, both greet the caller at once, and
    // the first is never closed.
    const call = await runSimulatedCall(scenarioNamed('plain-tow'), { seed: 1, gate: true, repeatedStartAfterMs: 2 });
    expect([call.sessionsOpened, call.sessionsLeftOpen]).toEqual([1, 0]);
  });

});

/**
 * Lead 14: in the misbehaving sweep about 99% of calls still reached a lead.
 * Is that the gateway holding up, or the simulator going easy on it?
 *
 *   CALL_FUZZ_MEASURE=1 npx vitest run <this file> -t "how much"
 *
 * runs the three callers that go through to a read-back, sixty seeds each,
 * with the model behaving in each of several ways, and prints for each how
 * many calls left any lead, how many ended with the details confirmed, and
 * how many of those had every detail right. Not part of `npm test`: it
 * measures, and asserts nothing.
 */
describe.skipIf(process.env.CALL_FUZZ_MEASURE !== '1')('how much of a misbehaving call\'s success is the simulator\'s (lead 14)', () => {
  /** The callers who go through to the read-back and say yes to it. */
  const CALLERS = ['plain-tow', 'correction-over-read-back', 'hesitant-caller'];
  /** The details a lead is judged on. "Right" is what an obedient model leaves saved for the same caller. */
  const DETAILS = ['serviceType', 'location', 'vehicleMake', 'vehicleModel', 'vehicleType', 'vehicleCondition', 'customerName'];
  const KINDS: Array<[string, Partial<typeof HARSH>, Partial<SimulationOptions>]> = [
    ['obedient', OBEDIENT, {}],
    ['misbehaving (UNRULY), as in the sweep', UNRULY, {}],
    // A live call always has a judge: the rules at the least. Without one, a yes the model does not save is nobody's to take.
    ['misbehaving, with the rules as judge, as on a live call', UNRULY, { judge: 'rules' }],
    ['misbehaving, with the rules as judge, and the next question asked first', UNRULY, { judge: 'rules', speakFirst: true }],
    ['misbehaving, and the caller waits out a cut-off reply', UNRULY, { callerWaitsOutCutOffs: true }],
    ['harsh: twice as unruly, and the session slow, erring and sometimes down', HARSH, {}],
    ['harsh, with the session itself kept up', { ...HARSH, sessionDrops: 0, neverStarts: 0, dropsInGoodbye: 0 }, {}],
    ['misbehaving, and one detail in ten is never saved', { ...UNRULY, skipsSave: 0.1 }, {}],
    ['misbehaving, and a save cut short is taken as made', { ...UNRULY, forgetsCutSave: 1 }, {}],
  ];

  it('counts leads, confirmed leads and leads with every detail right, by what the model does wrong', async () => {
    const seeds = 60;
    const rows: string[] = [];
    for (const [name, misbehaviour, extra] of KINDS) {
      // What an obedient model leaves saved for the same caller, under the same settings: a judge words some details its own way.
      const expected = new Map<string, Record<string, unknown>>();
      for (const scenario of CALLERS) expected.set(scenario, (await runSimulatedCall(scenarioNamed(scenario), { seed: 1, ...extra })).finalContext.values as Record<string, unknown>);
      let calls = 0;
      let leads = 0;
      let confirmed = 0;
      let right = 0;
      let failures = 0;
      for (const scenario of CALLERS) {
        for (let seed = 1; seed <= seeds; seed += 1) {
          const call = await runSimulatedCall(scenarioNamed(scenario), { seed, misbehaviour, ...extra });
          calls += 1;
          if (call.lead) leads += 1;
          if (call.endedBy === 'failure') failures += 1;
          if (!call.finalContext.detailsConfirmed) continue;
          confirmed += 1;
          const values = call.finalContext.values as Record<string, unknown>;
          if (DETAILS.every((key) => values[key] === expected.get(scenario)![key])) right += 1;
        }
      }
      const share = (n: number) => `${((100 * n) / calls).toFixed(1)}%`;
      rows.push(`${name}: ${calls} calls, a lead ${share(leads)}, details confirmed ${share(confirmed)}, confirmed with every detail right ${share(right)}, ended as a failure ${share(failures)}`);
    }
    // eslint-disable-next-line no-console
    console.log(rows.join('\n'));
  }, 900_000);
});

/**
 * What the calls of 25 November 2026 found: lines said in pieces, the delays
 * of real calls, providers' events late or twice. Each is the gateway's own
 * doing and is kept here as the seed that shows it; none was put right that
 * day, which was for the simulator alone. Each test says what should be so,
 * and is expected to fail until it is (`unfixed`): when one starts passing
 * it says so, and its entry in `OPEN_FAULTS` or `OPEN_CALL_FAULTS` goes.
 */
describe('faults the real-call simulation found, not yet fixed', () => {
  const brokenOf = async (seed: number) => {
    const { violations, open, callBroken, callOpen } = await run(seed);
    return { journal: [...violations, ...open].map((v) => v.rule), call: [...callBroken, ...callOpen.map(({ broken }) => broken)].map((b) => b.rule) };
  };

  // Put right on 25 November 2026 (`overlapHeard`): words put aside as said over a reply are not answered again once
  // a reply made after they were said has been heard.
  it('asks a question once, also of a caller whose first word was said over the reply before it (lead 15, fixed)', async () => {
    // First seen on seed 89: "It's", two seconds, "a Honda Civic.". The "It's" fell on the end of the reply before
    // and was put aside as a brief overlap. "a Honda Civic." was answered ("Got it. And who am I speaking with?"),
    // and then the "It's" was answered too: "And who am I speaking with?", a second time. Seeds 89 and 361 no
    // longer go that way (their calls changed on 25 November 2026); seed 740 still does.
    for (const seed of [89, 361, 740]) expect((await brokenOf(seed)).call, `seed ${seed}`).not.toContain('one-reply-per-turn');
  });

  // Put right on 25 November 2026 (`withholdIfOutrun`): a reply asked for before the caller's latest turn is kept
  // back while that turn waits for its own, and given up when its own is asked for. Seeds 279, 566 and 869 showed it.
  it('plays no reply to the turn before once the caller has gone on and their next turn has begun (lead 18, fixed)', async () => {
    // Seed 869: "My name", two seconds, "is Jacob.". The wait given to "My name" ran out and its reply was asked
    // for; they went on a quarter of a second later. "What's your name?" was played after "is Jacob.", and then
    // the reply to "is Jacob." as well.
    for (const seed of [279, 566, 869]) expect((await brokenOf(seed)).call, `seed ${seed}`).not.toContain('one-reply-per-turn');
  });

  // Put right on 25 November 2026 for a transcriber that gives no positions too (`LiveWords.arrived`): words whose
  // stretch began before the turn are put to no turn, and no live words are quoted for it.
  it("quotes to the model, for a turn, the words said on that turn: not the turn before's, settled late (lead 16, fixed)", async () => {
    // Seed 207: a truck goes past, and neither transcriber makes a word of it. The live transcriber's settled text
    // of the line before ("I'm at 3114 Holloway Street.") arrives during it, and is quoted as what the caller just said.
    for (const seed of [97, 142, 207, 473, 762]) expect((await brokenOf(seed)).call, `seed ${seed}`).not.toContain('words-in-the-wrong-turn');
  });

  // Put right on 25 November 2026: a settled text that comes twice for one stretch of audio is kept once, and each word
  // is read from where it was said (`LiveWords.place`, `between`). Kept here as the seed that showed it.
  it("has each of the live transcriber's words once in what it quotes, also when a settled text arrives twice (lead 16, fixed)", async () => {
    // Seed 387: was quoted as "I'm at 5532 I'm at 5532 Big River Drive. Big River Drive. Big River".
    expect((await brokenOf(387)).call).not.toContain('words-in-the-wrong-turn');
  });

  // Put right on 25 November 2026 (`playFiller`, `isSounding`). Kept as the seeds that showed it.
  it('plays no filler line over a caller who has gone on with their sentence (lead 17, fixed)', async () => {
    // Seed 88: "Um, hi," 700 ms, "my car,". The filler for the first turn used to start once they were talking again.
    expect((await brokenOf(88)).journal).not.toContain('starts-over-caller');
    expect((await brokenOf(376)).journal).not.toContain('starts-over-caller');
  });
});

describe('the schedule fuzzer', () => {
  it('draws every scenario with every model from the first seeds, and names each call by its seed alone', () => {
    const drawn = new Set<string>();
    for (let seed = 0; seed < ALL_SCENARIOS.length * MODELS.length; seed += 1) {
      const { scenario, model } = callFor(seed);
      drawn.add(`${scenario.name} | ${model}`);
    }
    expect(drawn.size).toBe(ALL_SCENARIOS.length * MODELS.length);
    expect(callFor(137)).toEqual(callFor(137));
    expect(labelFor(137)).toContain('seed 137: ');
  });

  it.skipIf(ONE_SEED !== null)(
    `holds every rule on ${SEEDS} simulated calls`,
    async () => {
      const broken: string[] = [];
      const byRule = new Map<string, number[]>();
      const stillOpen = new Map<string, number[]>();
      const endings = new Map<string, number>();
      const everything: string[] = [];
      let leads = 0;
      let simulatedMs = 0;
      for (let seed = 0; seed < SEEDS; seed += 1) {
        const { call, violations, open, problems: found, callBroken, callOpen } = await run(seed);
        // A rule only the script can check is named by its rule, so the count is by rule; what it said is in the report.
        const problems = [...found, ...new Set(callBroken.map((broken) => `[${broken.rule}]`))];
        if (REPORT) {
          everything.push(...callBroken.map((broken) => `${labelFor(seed)}\n${describeCallViolation(broken)}`));
          everything.push(...callOpen.map(({ broken }) => `${labelFor(seed)}\n(known) ${describeCallViolation(broken)}`));
        }
        for (const { what } of callOpen) {
          const seeds = stillOpen.get(what) ?? [];
          if (!seeds.includes(seed)) seeds.push(seed);
          stillOpen.set(what, seeds);
        }
        endings.set(call.endedBy, (endings.get(call.endedBy) ?? 0) + 1);
        if (call.lead) leads += 1;
        simulatedMs += call.simulatedMs;
        for (const violation of open) {
          const fault = OPEN_FAULTS.find((known) => known.rule === violation.rule && known.applies(call.journal?.entries ?? [], violation))!;
          const seeds = stillOpen.get(fault.what) ?? [];
          if (!seeds.includes(seed)) seeds.push(seed);
          stillOpen.set(fault.what, seeds);
        }
        if (REPORT) {
          everything.push(
            ...[...violations, ...open].map((v) => `${labelFor(seed)}\n${OPEN_FAULTS.some((f) => f.rule === v.rule && f.applies(call.journal?.entries ?? [], v)) ? '(known) ' : ''}${describeViolation(v)}`),
            ...problems.map((problem) => `${labelFor(seed)}\n${problem}`),
          );
        }
        if (violations.length === 0 && problems.length === 0) continue;
        for (const violation of violations) {
          const seeds = byRule.get(violation.rule) ?? [];
          if (!seeds.includes(seed)) seeds.push(seed);
          byRule.set(violation.rule, seeds);
        }
        for (const problem of problems) {
          const seeds = byRule.get(problem) ?? [];
          seeds.push(seed);
          byRule.set(problem, seeds);
        }
        // The first few in full; the rest are in the count.
        if (broken.length < 5) {
          const file = keep(seed, call);
          broken.push(
            [
              labelFor(seed),
              ...problems.map((p) => `  ${p}`),
              ...callBroken.slice(0, 3).map((b) => `  ${describeCallViolation(b)}`),
              ...violations.slice(0, 3).map((v) => `  ${describeViolation(v).replace(/\n/g, '\n  ')}`),
              file ? `  journal: ${file}` : '',
              `  again: npm run call:fuzz -- --seed ${seed}`,
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }
      }
      if (REPORT) writeFileSync(REPORT, `${everything.join('\n\n')}\n`);
      const summary = [...byRule.entries()].map(([rule, seeds]) => `${rule}: ${seeds.length} call(s), seeds ${seeds.slice(0, 12).join(', ')}${seeds.length > 12 ? ', …' : ''}`);
      // eslint-disable-next-line no-console
      console.log(
        `${SEEDS} simulated calls, ${Math.round(simulatedMs / 60_000)} min of call: ended by ${[...endings.entries()].map(([by, n]) => `${by} ${n}`).join(', ')}; ${leads} left a lead`,
      );
      for (const fault of [...OPEN_FAULTS, ...OPEN_CALL_FAULTS]) {
        const seeds = stillOpen.get(fault.what) ?? [];
        // eslint-disable-next-line no-console
        if (seeds.length > 0) console.log(`Known and still open (${fault.rule}): ${fault.what}. ${seeds.length} of ${SEEDS} calls, seeds ${seeds.slice(0, 12).join(', ')}${seeds.length > 12 ? ', …' : ''}`);
      }
      expect([...summary, ...broken].join('\n\n')).toBe('');
    },
    Math.max(60_000, SEEDS * 1_500),
  );

  /**
   * Every call here has its replies made ahead of time while the caller is
   * still speaking, and said as soon as the gateway's own detector is sure
   * they have finished (AI_REALTIME_PREDICT=speech, AI_REALTIME_RELEASE=
   * guarded): the one setting under which a reply begins before the turn it
   * answers has ended. The same calls as above, the same rules.
   *
   * A model that starts replies nobody asked for (`harsh`) is counted and
   * not held to them here. OpenAI is set to start none (`create_response:
   * false`), and with these settings forced on every call such a model
   * breaks rules that have nothing to do with saying a reply early:
   *   - lead 20 (seeds 209, 226; also with `release: 'commit'`): the model
   *     starts a reply of its own while a reply made ahead is being said;
   *     the save asked for after it never starts, and the turns after it
   *     get no reply at all, only the fillers;
   *   - leads 21 and 22 (seeds 272, 284; also with no reply made ahead): a
   *     request after the call was torn down, and a second goodbye.
   */
  const EARLY_SEEDS = Math.min(SEEDS, 300);
  it.skipIf(ONE_SEED !== null)(
    `holds every rule on ${EARLY_SEEDS} simulated calls whose replies are made ahead and said early`,
    async () => {
      const broken: string[] = [];
      const harsh: number[] = [];
      const outcomes = new Map<string, number>();
      for (let seed = 1; seed <= EARLY_SEEDS; seed += 1) {
        const live = callFor(seed).options.liveWords;
        const { call, violations, problems, callBroken } = await run(seed, {
          predict: process.env.CALL_FUZZ_EARLY_PREDICT === 'off' ? 'off' : 'speech',
          release: process.env.CALL_FUZZ_EARLY_RELEASE === 'commit' ? 'commit' : 'guarded',
          speakFirst: true,
          providerMeta: true,
          ...(live ? {} : { liveWords: STEADY_TRANSCRIBER }),
        });
        for (const event of call.events) {
          if (event.type !== 'TURN_TIMING') continue;
          const said = (event.payload as { prediction?: { outcome?: string; early?: boolean; reason?: string } }).prediction;
          if (!said) continue;
          const key = said.outcome === 'released' ? (said.early ? 'said early and kept' : 'said at the end of the turn') : said.early ? `said early and stopped (${said.reason})` : `thrown away unsaid (${said.reason})`;
          outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
        }
        const all = [...problems, ...violations.map((violation) => `[${violation.rule}] ${violation.message}`), ...callBroken.map((violation) => `[${violation.rule}] ${violation.message}`)];
        if (all.length > 0 && callFor(seed).model === 'harsh') {
          harsh.push(seed);
        } else if (all.length > 0) {
          keep(seed, call);
          broken.push(`seed ${seed} (${labelFor(seed)}):\n  ${all.slice(0, 4).join('\n  ')}`);
        }
      }
      // eslint-disable-next-line no-console
      console.log(`${EARLY_SEEDS} calls with replies made ahead and said early: ${[...outcomes.entries()].map(([what, n]) => `${what} ${n}`).join('; ') || 'no reply was made ahead'}`);
      // eslint-disable-next-line no-console
      if (harsh.length > 0) console.log(`Known and still open (leads 20 to 22), with a model that starts replies nobody asked for: ${harsh.length} of ${EARLY_SEEDS} calls, seeds ${harsh.slice(0, 12).join(', ')}`);
      expect(broken.slice(0, 8).join('\n\n')).toBe('');
    },
    Math.max(60_000, EARLY_SEEDS * 1_500),
  );

  /**
   * Every call here has its turns ended by the gateway itself
   * (AI_REALTIME_ENDPOINT=own): the scripted session detects nothing, and
   * Silero and Smart Turn are stood in for. The same calls as above, every
   * rule of the journal and of the script; providers say where they place
   * the caller's words, which the gate needs. CALL_FUZZ_OWN_SEEDS for more.
   */
  const OWN_SEEDS = Number(process.env.CALL_FUZZ_OWN_SEEDS ?? 100);
  it.skipIf(ONE_SEED !== null || OWN_SEEDS <= 0)(
    `holds every rule on ${OWN_SEEDS} simulated calls whose turns the gateway ends itself`,
    async () => {
      const broken: string[] = [];
      const byRule = new Map<string, number[]>();
      let leads = 0;
      for (let seed = 0; seed < OWN_SEEDS; seed += 1) {
        const { call, violations, problems, callBroken } = await run(seed, { endpoint: 'own', providerMeta: true });
        if (call.lead) leads += 1;
        const all = [...problems, ...violations.map((violation) => `[${violation.rule}] ${violation.message}`), ...callBroken.map((violation) => `[${violation.rule}] ${violation.message}`)];
        if (all.length === 0) continue;
        for (const rule of new Set([...violations.map((v) => v.rule), ...callBroken.map((v) => v.rule), ...problems.map(() => 'problem')])) byRule.set(rule, [...(byRule.get(rule) ?? []), seed]);
        if (broken.length < 8) {
          keep(seed, call);
          broken.push(`seed ${seed} (${labelFor(seed)}, own turn ends):\n  ${all.slice(0, 4).join('\n  ')}`);
        }
      }
      // eslint-disable-next-line no-console
      console.log(`${OWN_SEEDS} calls with our own turn ends: ${leads} left a lead; ${[...byRule.entries()].map(([rule, seeds]) => `${rule}: ${seeds.length} (seeds ${seeds.slice(0, 10).join(', ')})`).join('; ') || 'no rule broken'}`);
      expect(broken.join('\n\n')).toBe('');
    },
    Math.max(60_000, OWN_SEEDS * 1_500),
  );

  it.skipIf(ONE_SEED === null)('holds every rule on the one seed asked for', async () => {
    const seed = ONE_SEED!;
    // CALL_FUZZ_OWN=1: the seed as the own-turn-ends run plays it.
    const own = process.env.CALL_FUZZ_OWN === '1';
    const { call, violations: fresh, open, problems, callBroken: freshCall, callOpen } = await run(seed, own ? { endpoint: 'own', providerMeta: true } : undefined);
    // Asked for by number, a seed shows everything it breaks, the known faults too.
    const violations = [...fresh, ...open].sort((a, b) => a.at - b.at);
    const callBroken = [...freshCall, ...callOpen.map(({ broken }) => broken)];
    const file = keep(seed, call);
    // The caller's side of it, stretch by stretch, and the turns the turn detector made of them: what was said, and when.
    const said = call.segments.map((part) => `  ${(part.beganAt / 1000).toFixed(2)}-${(part.endedAt / 1000).toFixed(2)} s  "${part.text}"`);
    const turns = call.turns.map(
      (turn, index) =>
        `  turn ${index + 1}: last sound ${turn.lastSoundAt}, detector decided ${turn.decidedAt}, gateway told ${turn.stoppedAt ?? '-'}, committed ${turn.committedAt ?? '-'}, transcript ${turn.transcriptAt ?? '-'}, reply asked for ${turn.requestedAt ?? '-'}: ${turn.parts.map((part) => `"${part.text}"`).join(' + ') || '(no words)'}`,
    );
    const report = [
      labelFor(seed),
      `ended by the ${call.endedBy} after ${(call.simulatedMs / 1000).toFixed(1)} s`,
      file ? `journal: ${file}` : '',
      'the caller said:',
      ...said,
      'the turns made of it (ms into the call):',
      ...turns,
      ...problems,
      ...callBroken.map(describeCallViolation),
      ...violations.map(describeViolation),
    ].filter(Boolean);
    // eslint-disable-next-line no-console
    console.log(report.join('\n'));
    expect(violations.map(describeViolation).concat(problems, callBroken.map(describeCallViolation)).join('\n\n')).toBe('');
  });
});
