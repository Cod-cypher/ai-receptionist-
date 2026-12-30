import { describe, expect, it } from 'vitest';

import type { IntakeSnapshot } from '../../conversation/intake';
import { DEMO_FACTS } from '../../database/demo-business';
import { cascadeReplyPrompt, turnNote } from './cascade-prompt';

/**
 * The reply model words an answer and nothing else. What is saved, what is asked next and how many times are the
 * code's: a line here that gives the model any of it is how the two came to disagree on a call.
 */
const DUTIES = [/(?<!Never )ask (?:one|the next|for)\b/i, /next (?:thing|question|item)/i, /still (?:needed|missing)/i, /\bmore than once\b/i, /how (?:many|often)/i, /\bsaved\b/i, /take down/i, /CALL STATE/];

describe('what the reply model is told', () => {
  it('has no part of running the call in its instructions', () => {
    const prompt = cascadeReplyPrompt(DEMO_FACTS);
    for (const duty of DUTIES) expect(prompt).not.toMatch(duty);
    expect(prompt).toMatch(/never a question/i);
  });

  it('has none in its note, and is shown neither the details nor the question that comes after it', () => {
    const snapshot = { status: 'collecting', callbackRaised: false, ask: '', nextAction: 'ASK_SERVICE_TYPE', collected: { customerName: 'Michael', vehicleMake: 'Ford' } } as unknown as IntakeSnapshot;
    const note = turnNote(snapshot, { words: 'How long will it take?', answerOnly: true, turnKind: 'question' });
    for (const duty of DUTIES) expect(note).not.toMatch(duty);
    expect(note).not.toMatch(/Michael|Ford|word for word/);
    expect(note).toMatch(/Never ask a question/);
  });

  it('is given the details only to answer "what did I tell you?"', () => {
    const snapshot = { status: 'collecting', callbackRaised: false, ask: '', nextAction: 'ASK_SERVICE_TYPE', collected: { vehicleMake: 'Ford' } } as unknown as IntakeSnapshot;
    expect(turnNote(snapshot, { words: 'What did I tell you?', answerOnly: true, turnKind: 'question' })).toMatch(/Ford/);
  });
});
