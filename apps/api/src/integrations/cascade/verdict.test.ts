import { describe, expect, it } from 'vitest';

import { fillerFor, firstGuess, fromUnderstanding, noFairChance, restFromCut, wantsAnswer } from './verdict';
import type { Understanding } from './understanding';

const Q = "What's the make and model?";
const model = (answer: Understanding['answer'], also: Understanding['also'] = 'none', more: Partial<Understanding> = {}): Understanding => ({ answer, also, by: 'model', ...more });

describe('one verdict per turn (real call 6ab9104e)', () => {
  it('a bare "Hi" is a greeting, whoever reads it; a line check needs words about hearing', () => {
    expect(firstGuess('ASK_SERVICE_TYPE', null, 'Hi.')).toMatchObject({ kind: 'greeting', bare: true });
    expect(firstGuess('ASK_SERVICE_TYPE', null, 'Hello?')).toMatchObject({ kind: 'greeting' });
    expect(firstGuess('ASK_SERVICE_TYPE', null, 'Can you hear me?')).toMatchObject({ kind: 'line_check' });
    expect(fromUnderstanding(model('none', 'question', { did: 'line_check' }), 'Hi.')).toMatchObject({ kind: 'greeting', bare: true });
    expect(fromUnderstanding(model('none', 'question', { did: 'line_check' }), 'Hello? Anyone?').kind).toBe('greeting');
    expect(fromUnderstanding(model('none', 'question', { did: 'line_check' }), 'Are you still there?').kind).toBe('line_check');
  });

  it('a question mark alone decides nothing: the guess is unsure, and the understanding overrules it', () => {
    const said = "I don't know. I'm in a strange place in life?";
    const guess = firstGuess('ASK_CUSTOMER_NAME', 'And who am I speaking with?', 'Michael?');
    expect(guess.confidence).toBeLessThan(0.8);
    const verdict = fromUnderstanding(model('dont_know', 'none'), said);
    expect(verdict).toMatchObject({ kind: 'answer', answered: 'dont_know', by: 'model' });
    expect(fillerFor(verdict)).toBe('turn');
  });

  it('a complaint gets no filler, and is no fair chance to answer; small talk is', () => {
    const complaint = fromUnderstanding(model('none', 'complaint'), 'Why did you repeat that?');
    expect(complaint).toMatchObject({ kind: 'complaint', about: 'repetition', answered: null });
    expect(fillerFor(complaint)).toBeNull();
    expect(noFairChance(complaint)).toBe(true);
    expect(wantsAnswer(complaint)).toBe(true);
    const chat = fromUnderstanding(model('none', 'small_talk'), 'Nice weather out here.');
    expect(noFairChance(chat)).toBe(false);
    expect(wantsAnswer(chat)).toBe(true);
    // A complaint that also answers is a fair chance used.
    expect(noFairChance(fromUnderstanding(model('detail', 'complaint'), 'I already told you, a Honda Civic.'))).toBe(false);
    // "Why did you repeat that?" is a question by its words: guessed a complaint, unsure, for the understanding to confirm.
    expect(firstGuess('ASK_VEHICLE', Q, 'Why did you repeat that?')).toMatchObject({ kind: 'complaint', about: 'repetition' });
    expect(firstGuess('ASK_VEHICLE', Q, 'Why did you repeat that?').confidence).toBeLessThan(0.8);
  });

  it('no words is no filler; an answer is the sound of listening; a question the sound of thinking', () => {
    expect(fillerFor(firstGuess('ASK_VEHICLE', Q, ''))).toBeNull();
    expect(fillerFor(firstGuess('ASK_VEHICLE', Q, 'A Honda Civic.'))).toBe('turn');
    expect(fillerFor(fromUnderstanding(model('none', 'question'), 'How long will it take?'))).toBe('question');
    expect(fillerFor(firstGuess('ASK_VEHICLE', Q, 'Hi.'))).toBeNull();
  });
});

describe('a reply cut by a wordless sound is said again from the sentence it was cut in', () => {
  const text = "I understand, and I'll keep it short. What's the make and model?";
  it('from the start of the cut sentence', () => {
    expect(restFromCut(text, 'I understand, and')).toBe(text);
    expect(restFromCut(text, "I understand, and I'll keep it short. What's the")).toBe("What's the make and model?");
    expect(restFromCut(text, '')).toBe(text);
  });
  it('nothing when all of it was heard', () => {
    expect(restFromCut(text, text)).toBe('');
  });
});
