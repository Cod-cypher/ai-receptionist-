import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { callTestLines, keepCallTest, loadCallTests } from './call-to-test';
import { CALL_LINE_IDS_FROM, setOf, sourceDir } from './scoreboard/score';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'call-test-'));
  made.push(dir);
  return dir;
}

/** A small cascade journal: two caller turns, the call's reading of one, the saves, and how it ended. */
function journal(dir: string, outcome: string, id = 'feedc0de'): string {
  let seq = 0;
  const entry = (dir_: string, source: string, name: string, data: unknown) => JSON.stringify({ seq: seq++, t: 1_000 + seq, dir: dir_, source, name, data });
  const result = (value: unknown) => entry('in', 'result', 'callSession.applyIntakeOperation', { value });
  const rows = [
    JSON.stringify({ journal: 1, callId: `${id}-0000-0000-0000-000000000000`, startedAt: 1_000, settings: { pipeline: 'cascade' } }),
    entry('in', 'twilio', 'start', { start: { customParameters: { callerNumber: '+18174098408' } } }),
    entry('out', 'call', 'callSession.appendAiTranscriptLine', { args: { text: 'Thanks for calling Liberty Towing. How can I help?' } }),
    result({ output: { state: { collected: { customerPhone: '+18174098408' } } }, plan: { action: 'ASK_SERVICE_TYPE' } }),
    entry('out', 'cascade', 'words', { turn: 1, words: 'Hi. How is it going?', final: true }),
    entry('out', 'call', 'callSession.applyIntakeOperation', { args: { op: { kind: 'caller_speech', text: 'Hi. How is it going?' } } }),
    entry('in', 'text', 'understood', { turn: 1, answer: 'none', also: 'small_talk', by: 'model' }),
    entry('out', 'call', 'callSession.appendAiTranscriptLine', { args: { text: 'Doing well. Where is the car right now?' } }),
    result({ output: { state: { collected: { customerPhone: '+18174098408', serviceType: 'tow' } } }, plan: { action: 'ASK_LOCATION' } }),
    entry('out', 'cascade', 'words', { turn: 2, words: 'My Toyota is stuck at 57th Street on Church Avenue.', final: true }),
    entry('out', 'call', 'callSession.applyIntakeOperation', { args: { op: { kind: 'caller_speech', text: 'My Toyota is stuck at 57th Street on Church Avenue.' } } }),
    // Saved, but never said by the caller: not taken as what they knew.
    result({ output: { state: { collected: { customerPhone: '+18174098408', serviceType: 'tow', location: '57th Street on Church Avenue', vehicleMake: 'Toyota', customerName: 'Sudan' } } }, plan: { action: 'ASK_VEHICLE' } }),
    entry('in', 'result', 'callSession.handleEvent', { value: { outcome } }),
  ];
  const file = join(dir, `${id}-0000-0000-0000-000000000000-1000.jsonl`);
  writeFileSync(file, `${rows.join('\n')}\n`);
  return file;
}

describe('every real call becomes a test (C9)', () => {
  it('keeps a call that ended without a lead: its lines for the scoreboard, its transcript as a rehearsal persona', () => {
    const journals = folder();
    const tests = folder();
    const kept = keepCallTest(journal(journals, 'callback_created'), { dir: tests });
    expect(kept).toBe(join(tests, 'feedc0de.json'));
    const [test] = loadCallTests(tests);
    expect(test!.why).toBe('no lead: callback_created');

    // The lines, with the question and the plan's action before each; labelled with the call's own reading, or not at all.
    expect(test!.lines.map((line) => [line.said, line.action, line.expect.answer, line.expect.also])).toEqual([
      ['Hi. How is it going?', 'ASK_SERVICE_TYPE', ['none'], ['small_talk']],
      ['My Toyota is stuck at 57th Street on Church Avenue.', 'ASK_LOCATION', [], []],
    ]);
    expect(test!.lines[1]!.question).toBe('Where is the car right now?');
    expect(test!.lines.every((line) => line.unsure)).toBe(true);

    // The persona: how they talked, what they knew (only what their words support: not the name "Sudan"), the lead it should make.
    const persona = test!.persona;
    expect(persona.id).toBe('call-feedc0de');
    expect(persona.persona).toContain('"My Toyota is stuck at 57th Street on Church Avenue."');
    expect(persona.facts).toContain('The vehicle is at 57th Street on Church Avenue.');
    expect(persona.facts).toContain('8174098408');
    expect(persona.facts).not.toContain('Sudan');
    expect(persona.expect).toEqual({ location: '57', vehicleMake: 'toyota' });
    expect(persona.phone).toEqual({ digits: '8174098408', callerId: true });
    expect(persona.outcome).toBe('lead');

    // In the scoreboard: a set of its own.
    const lines = callTestLines([test!]);
    expect(lines.map((line) => line.id)).toEqual([CALL_LINE_IDS_FROM, CALL_LINE_IDS_FROM + 1]);
    expect(setOf(lines[0]!)).toBe('calls');
    expect(setOf({ id: 3, call: '42eea36e' })).toBe('tuning');
    expect(setOf({ id: 3, call: 'df64611e' })).toBe('check');
  });

  it("takes what the caller knew from the end-of-call pass where it ran: an unsure detail is told to the caller, not expected; no location, a callback", () => {
    const journals = folder();
    const tests = folder();
    keepCallTest(journal(journals, 'callback_created'), {
      dir: tests,
      final: [
        { field: 'vehicleType', value: 'sedan', words: '2027 Sudan', sure: false },
        { field: 'vehicleMake', value: 'Toyota', words: 'My Toyota is stuck', sure: true },
      ],
    });
    const { persona } = loadCallTests(tests)[0]!;
    expect(persona.facts).toContain('It is a sedan.');
    expect(persona.expect).toEqual({ vehicleMake: 'toyota' });
    expect(persona.outcome).toBe('callback');
    expect(persona.readBack).toBe(false);
  });

  it('keeps a call that made a lead only when flagged, and never makes a kept one again', () => {
    const journals = folder();
    const tests = folder();
    const file = journal(journals, 'lead_created');
    expect(keepCallTest(file, { dir: tests })).toBeNull();
    const kept = keepCallTest(file, { dir: tests, flagged: true })!;
    expect(loadCallTests(tests)[0]!.why).toBe('flagged');
    // Its labels corrected by hand stay corrected.
    writeFileSync(kept, readFileSync(kept, 'utf8').replace('"why": "flagged"', '"why": "flagged, corrected"'));
    keepCallTest(file, { dir: tests, flagged: true });
    expect(loadCallTests(tests)[0]!.why).toBe('flagged, corrected');
  });
});

describe('kept beside the source when the API runs from dist (real call f26a19dd)', () => {
  it('maps a compiled folder to its source folder', () => {
    expect(sourceDir(String.raw`C:\app\apps\api\dist\integrations\cascade`)).toBe(String.raw`C:\app\apps\api\src\integrations\cascade`);
    expect(sourceDir('/app/apps/api/dist/integrations/cascade/scoreboard')).toBe('/app/apps/api/src/integrations/cascade/scoreboard');
    expect(sourceDir('/app/apps/api/src/integrations/cascade')).toBe('/app/apps/api/src/integrations/cascade');
  });
});
