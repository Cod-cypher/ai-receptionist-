import { describe, expect, it } from 'vitest';

import { checkNote, compareFinal, END_OF_CALL_TOOL, endOfCallPass, markedSources, parseFinalDetails, quoted, sameDetail, type FinalDetail, type TranscriptLine } from './end-of-call';
import type { TextModel, TextModelEvent, TextModelRequest } from './text-model';

const LINES: TranscriptLine[] = [
  { who: 'receptionist', text: 'Thanks for calling Liberty Towing. How can I help?' },
  { who: 'caller', text: 'Yeah, my car broke down, I need a tow.' },
  { who: 'receptionist', text: 'Where is the car right now?' },
  { who: 'caller', text: "It's at 27th Street on Michael Avenue." },
  { who: 'receptionist', text: 'Got it. What make and model is it?' },
  { who: 'caller', text: "It's a Toyota Corolla. Sorry, the street is 37th, not 27th." },
  { who: 'receptionist', text: 'So that is 37th Street on Michael Avenue?' },
  { who: 'caller', text: 'Yes.' },
  { who: 'receptionist', text: 'And your name?' },
  { who: 'caller', text: 'Travis.' },
];

const detail = (field: FinalDetail['field'], value: string, words: string, sure = true): FinalDetail => ({ field, value, words, sure });

describe('end-of-call pass (C8)', () => {
  it('reads the tool arguments; a field given twice keeps the last; unknown fields are left out', () => {
    const parsed = parseFinalDetails(JSON.stringify({ details: [{ field: 'location', value: '27th Street', words: 'x', sure: true }, { field: 'location', value: '37th Street', words: 'y', sure: true }, { field: 'shoeSize', value: '9', words: 'z' }] }));
    expect(parsed).toEqual([detail('location', '37th Street', 'y')]);
    expect(parseFinalDetails('not json')).toBeNull();
    // A body style is never the make or the model.
    expect(parseFinalDetails(JSON.stringify({ details: [{ field: 'vehicleModel', value: 'sedan', words: '2027 sedan', sure: true }] }))).toEqual([]);
  });

  it('takes words as quoted only when they are in one line, or a line and the next (a read-back and its yes)', () => {
    expect(quoted('the street is 37th, not 27th', LINES)).toBe(true);
    expect(quoted('37th Street on Michael Avenue? Yes.', LINES)).toBe(true);
    expect(quoted('My name is Trevor', LINES)).toBe(false);
  });

  it("never takes a receptionist's question as the caller's words; drops the speaker labels the model copies; a quote of the caller ID stands for it", () => {
    // End-of-call run over the real journals, 5 December 2026: "a tow or something else?" and "What's going on with the car?" quoted as details.
    const asked: TranscriptLine[] = [
      { who: 'receptionist', text: 'Is it a tow you need, or something else?' },
      { who: 'caller', text: 'Hi, how are you?' },
    ];
    expect(quoted('a tow or something else?', asked)).toBe(false);
    // A read-back in two lines, then the yes.
    const readBack: TranscriptLine[] = [
      { who: 'receptionist', text: 'A tow for the Toyota Corolla at 67th Street.' },
      { who: 'receptionist', text: 'Is that right?' },
      { who: 'caller', text: 'Yeah, that is right.' },
    ];
    expect(quoted('A tow for the Toyota Corolla', readBack)).toBe(true);
    expect(quoted('A tow for the Toyota Corolla', [readBack[0]!, readBack[1]!, { who: 'caller', text: 'No, a Camry.' }])).toBe(false);
    expect(quoted('Caller: Travis.', LINES)).toBe(true);
    expect(quoted('Caller ID: +18174098408', LINES, '+18174098408')).toBe(true);
    expect(quoted('Caller ID: +18174098408', LINES)).toBe(false);
  });

  it('counts a shorter detail inside a longer one as the same, and numbers by their last ten figures', () => {
    expect(sameDetail('customerName', 'Trevor', 'Trevor Johnson')).toBe(true);
    expect(sameDetail('location', '37th Street on Michael Avenue', '37th St and Michael Ave')).toBe(true);
    expect(sameDetail('location', '27th Street on Michael Avenue', '37th Street on Michael Avenue')).toBe(false);
    expect(sameDetail('serviceType', 'towing', 'tow')).toBe(true);
    expect(sameDetail('customerPhone', '+18174098408', '817-409-8408')).toBe(true);
    expect(sameDetail('vehicleMovable', false, 'no')).toBe(true);
  });

  it('shows where the whole call differs from the saves: a correction missed, a detail never saved; an unquoted value is set aside', () => {
    const saved = { location: '27th Street on Michael Avenue', vehicleMake: 'Toyota', vehicleModel: 'Corolla', customerName: 'Travis', customerPhone: '+18174098408' };
    const details = [
      detail('location', '37th Street on Michael Avenue', '37th Street on Michael Avenue? Yes.'),
      detail('vehicleMake', 'Toyota', "It's a Toyota Corolla."),
      detail('vehicleModel', 'Corolla', "It's a Toyota Corolla."),
      detail('serviceType', 'tow', 'I need a tow.'),
      // Words that are not in the transcript: the model may not have it compared.
      detail('customerName', 'Trevor', 'My name is Trevor', false),
    ];
    const check = compareFinal(saved, details, LINES, true);
    expect(check.differences.map((one) => [one.field, one.saved, one.final])).toEqual([
      ['serviceType', null, 'tow'],
      ['location', '27th Street on Michael Avenue', '37th Street on Michael Avenue'],
    ]);
    expect(check.unquoted.map((one) => one.field)).toEqual(['customerName']);
    // The number came from the caller ID: the transcript not giving it is no difference.
    expect(check.differences.some((one) => one.field === 'customerPhone')).toBe(false);

    const sources = markedSources({ location: 'stated', vehicleMake: 'stated' }, check.differences);
    expect(sources.vehicleMake).toBe('stated');
    expect(sources.location).toMatch(/^check: saved "27th Street on Michael Avenue"; the whole call says "37th Street on Michael Avenue"/);
    const note = checkNote(check.differences)!;
    expect(note).toContain('Location: saved "27th Street on Michael Avenue"');
    expect(note).toContain('Service: nothing saved; the whole call says "tow"');
    expect(checkNote([])).toBeNull();
  });

  it('marks a saved detail the whole call does not support', () => {
    const check = compareFinal({ vehicleType: 'Sudan' }, [], LINES);
    expect(check.differences).toEqual([{ field: 'vehicleType', saved: 'Sudan', final: null, words: null, sure: true }]);
  });

  it('runs one request to the reliable model, with the whole transcript, and compares what it gives', async () => {
    const asked: TextModelRequest[] = [];
    const model: TextModel = {
      name: 'fake',
      async *stream(request: TextModelRequest): AsyncIterable<TextModelEvent> {
        asked.push(request);
        yield { type: 'tool', id: '1', name: END_OF_CALL_TOOL, arguments: JSON.stringify({ details: [{ field: 'location', value: '37th Street on Michael Avenue', words: 'the street is 37th, not 27th', sure: true }] }) };
      },
    };
    const check = await endOfCallPass(model, { lines: LINES, callerId: '+18174098408', saved: { location: '27th Street on Michael Avenue' } });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.messages[0]!.content).toContain('Caller: Travis.');
    expect(asked[0]!.messages[0]!.content).toContain('Caller ID: +18174098408');
    expect(check?.differences.map((one) => one.field)).toEqual(['location']);
    // A call where the caller said nothing is not read.
    expect(await endOfCallPass(model, { lines: [LINES[0]!], callerId: null, saved: {} })).toBeNull();
  });
});
