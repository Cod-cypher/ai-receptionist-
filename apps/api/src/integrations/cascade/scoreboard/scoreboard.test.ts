/**
 * The scoreboard's labels, its scoring, and its collector. The live scoring (`scoreboard.cli.ts --live`) is not run
 * here: it calls the model.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { understandByRules } from '../understanding';
import { linesOfJournal } from './collect';
import { alsoRight, answerRight, loadLines, readingAfter, readingBefore, tally, type Reading, type ScoreLine } from './score';

const ANSWERS = ['yes', 'no', 'option', 'detail', 'dont_know', 'none'];
const ALSO = ['question', 'complaint', 'small_talk', 'none'];

describe('the scoreboard labels', () => {
  const lines = loadLines();

  it('label every caller line of the real calls with what it should mean', () => {
    expect(lines.length).toBeGreaterThanOrEqual(320);
    expect(new Set(lines.map((line) => line.id)).size).toBe(lines.length);
    for (const line of lines) {
      expect(line.said.trim(), `#${line.id}`).not.toBe('');
      expect(line.action, `#${line.id}`).toMatch(/^(?:ASK_|CONFIRM_|AWAIT_|HANDLE_)/);
      expect(line.expect.answer.length, `#${line.id}`).toBeGreaterThan(0);
      for (const answer of line.expect.answer) expect(ANSWERS, `#${line.id}`).toContain(answer);
      for (const also of line.expect.also) expect(ALSO, `#${line.id}`).toContain(also);
    }
  });

  it('the clerk\'s fast path is never wrong on a line it reads', () => {
    let read = 0;
    for (const line of lines) {
      const rules = understandByRules(line.action, line.question, line.said);
      if (!rules) continue;
      read += 1;
      const reading = readingAfter(line, rules, {});
      expect(answerRight(line, reading) && alsoRight(line, reading), `#${line.id} "${line.said}" -> ${JSON.stringify(reading)}`).toBe(true);
    }
    expect(read).toBeGreaterThanOrEqual(30);
  });

  it('call abfbb3e4: "Yeah. I need that too." meant a tow; before, it was nothing, now it is the tow', () => {
    const line = lines.find((one) => one.call === 'abfbb3e4' && one.said === 'Yeah. I need that too.')!;
    expect(line.expect.means).toEqual({ serviceType: 'tow' });
    expect(answerRight(line, readingBefore(line, {}))).toBe(false);
    expect(answerRight(line, readingAfter(line, { answer: 'yes', also: 'none', by: 'model' }, {}))).toBe(true);
  });
});

describe('scoring', () => {
  const line = (expect: ScoreLine['expect'], extra: Partial<ScoreLine> = {}): ScoreLine => ({ id: 1, call: 'x', after: '', question: 'Is it a tow you need, or something else?', action: 'ASK_SERVICE_TYPE', said: 'Yeah.', expect, ...extra });
  const reading = (answer: Reading['answer'], slots: Record<string, unknown> = {}, also: Reading['also'] = 'none'): Reading => ({ answer, also, slots, by: 'model' });

  it('a line with a meaning is right only when the meaning was saved', () => {
    const tow = line({ answer: ['yes'], also: ['none'], means: { serviceType: 'tow' } });
    expect(answerRight(tow, reading('yes', { serviceType: 'tow' }))).toBe(true);
    expect(answerRight(tow, reading('yes'))).toBe(false);
    expect(answerRight(tow, reading('detail', { serviceType: 'Tow' }))).toBe(true);
    const maybe = line({ answer: ['yes', 'none'], also: ['small_talk'], means: { serviceType: 'tow' } });
    expect(answerRight(maybe, reading('none'))).toBe(true);
    expect(answerRight(maybe, reading('none', { location: 'x' }))).toBe(false);
  });

  it('any other line is right when the answer is one of the label\'s; also likewise', () => {
    const plain = line({ answer: ['no', 'dont_know'], also: ['complaint', 'question'] });
    expect(answerRight(plain, reading('dont_know'))).toBe(true);
    expect(answerRight(plain, reading('yes'))).toBe(false);
    expect(alsoRight(plain, reading('no', {}, 'question'))).toBe(true);
    expect(alsoRight(plain, reading('no', {}, 'none'))).toBe(false);
    expect(tally([plain], new Map([[1, reading('no', {}, 'complaint')]]))).toEqual({ lines: 1, answer: 1, also: 1, both: 1 });
  });

  it('reads before as the old read did: no yes to the service question, a yes to the number', () => {
    expect(readingBefore(line({ answer: ['yes'], also: ['none'] }), {}).answer).toBe('none');
    expect(readingBefore(line({ answer: ['yes'], also: ['none'] }, { action: 'CONFIRM_CALLBACK_NUMBER', question: 'Is this the best number?' }), {}).answer).toBe('yes');
    expect(readingBefore(line({ answer: ['detail'], also: ['none'] }, { said: 'At Main Street.' }), { location: 'Main Street' }).answer).toBe('detail');
  });
});

describe('the collector', () => {
  it('keeps each caller line with the last question heard, drops lines judged before they were finished', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scoreboard-'));
    const realtime = join(dir, 'aaaaaaaa-1.jsonl');
    const entry = (source: string, name: string, data: unknown) => JSON.stringify({ source, name, data });
    writeFileSync(
      realtime,
      [
        entry('call', 'callSession.appendAiTranscriptLine', { args: { text: 'Thanks for calling. How can I help?' } }),
        entry('call', 'callSession.judgeCallerLine', { args: { text: 'My car' } }),
        entry('call', 'callSession.judgeCallerLine', { args: { text: 'My car broke down.' } }),
        entry('call', 'callSession.appendAiTranscriptLine', { args: { text: 'Where are you right now?' } }),
        entry('call', 'callSession.appendAiTranscriptLine', { args: { text: 'Okay.' } }),
        entry('call', 'callSession.judgeCallerLine', { args: { text: 'Main Street.' } }),
      ].join('\n'),
    );
    expect(linesOfJournal(realtime)).toEqual([
      { call: 'aaaaaaaa', after: 'Thanks for calling. How can I help?', question: 'How can I help?', said: 'My car broke down.' },
      { call: 'aaaaaaaa', after: 'Okay.', question: 'Where are you right now?', said: 'Main Street.' },
    ]);
    const cascade = join(dir, 'bbbbbbbb-1.jsonl');
    writeFileSync(
      cascade,
      [
        entry('call', 'callSession.logCallEvent', { args: { type: 'AI_RESPONSE', payload: { kind: 'greeting', heard: 'How can I help?' } } }),
        entry('cascade', 'words', { turn: 1, words: 'Hi.' }),
        entry('call', 'callSession.logCallEvent', { args: { type: 'AI_RESPONSE', payload: { kind: 'filler', heard: 'Mm-hm.' } } }),
        entry('call', 'callSession.logCallEvent', { args: { type: 'AI_RESPONSE', payload: { kind: 'model', heard: 'Hi. Is it a tow you need, or something else?' } } }),
        entry('cascade', 'words', { turn: 2, words: 'Yeah.' }),
      ].join('\n'),
    );
    expect(linesOfJournal(cascade).map((one) => [one.question, one.said])).toEqual([
      ['How can I help?', 'Hi.'],
      ['Is it a tow you need, or something else?', 'Yeah.'],
    ]);
  });
});

describe('the check set and the unsure labels (D11, D12)', () => {
  it('sets the six most recent journals aside, and writes every unsure label to a CSV with a blank to correct', async () => {
    const { CHECK_SET_CALLS, inCheckSet, unsureCsv, loadLines: load } = await import('./score');
    const lines = load();
    expect(CHECK_SET_CALLS).toHaveLength(6);
    const check = lines.filter(inCheckSet);
    expect(check.length).toBeGreaterThan(0);
    expect(check.length).toBeLessThan(lines.length);
    const csv = unsureCsv(lines).trim().split('\r\n');
    expect(csv.length - 1).toBe(lines.filter((line) => line.unsure).length);
    expect(csv[0]).toContain('"your correction"');
    expect(csv[1]!.endsWith(',""')).toBe(true);
  });
});
