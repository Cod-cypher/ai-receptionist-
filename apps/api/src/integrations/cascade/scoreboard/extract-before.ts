/**
 * The read of a caller's line as it was before the understanding step (commit 5cdc480, 4 December 2026): given the
 * question's name and the receptionist's last line, saving details only. Kept so the scoreboard can measure the
 * read as it ran on the real calls. Not used by the gateway.
 */

import { TOOL } from '../../realtime/realtime-tools';

export const EXTRACT_SYSTEM_BEFORE = [
  'You read one line a caller said to a towing company and save the details of the job in it.',
  `Save every detail the line gives with ${TOOL.UPDATE}, whether or not it answers the question they were asked: callers often answer an earlier question, or add something. The question and the receptionist's last words are there only to read short answers ("Michael." to "Who am I speaking with?").`,
  'What is wrong with the vehicle, in their words ("not moving", "won\'t start", "flat tire"), is the vehicleCondition.',
  'Save the details in the caller\'s words. List in inferredFields only a value they did not say themselves (they said "Corolla", you filled in "Toyota"); never one they said.',
  `If they ask for a person, or to be called back, call ${TOOL.CALLBACK}. If they clearly want to end the call, call ${TOOL.END}.`,
  'Never save a guess, a detail they did not say in this line, or an empty value. If the line gives no detail, reply with the single word: none.',
  '',
  'Examples (the receptionist had asked something else each time; the detail is saved all the same):',
  '- After "What year is it?": "Elm Street by the school." -> location "Elm Street by the school"',
  '- After "Where are you?": "Mazda Three." -> vehicleMake "Mazda", vehicleModel "Three" (as heard: never correct it)',
  '- After "What happened?": "Sarah." -> customerName "Sarah"',
  '- After "Where are you?": "It just won\'t start." -> vehicleCondition "won\'t start"',
  '- After "What\'s your name?": "Why do you need that?" -> none',
].join('\n');

/** The message the read was sent before: the question's name and the receptionist's last line. */
export function extractMessageBefore(action: string, lastSaid: string | null, words: string): string {
  const said = lastSaid ? `\nThe receptionist had just said: "${lastSaid}"` : '';
  return `The question they were answering: ${action}.${said}\nWhat they said: "${words}"`;
}
