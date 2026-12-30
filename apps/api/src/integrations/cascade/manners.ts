/**
 * The general rules every line of a call is held to, whatever it is about. Fixing one sentence of one call leaves the
 * same fault in the next one: these are checked on simulated calls (`cascade-manners.test.ts`) and on every real call
 * (`npm run call:layers`).
 *
 *  1. One question at a time.
 *  2. No question word for word twice (the read-back and "Still there?" aside).
 *  3. Not the same opening word on two turns running.
 *  4. Short: at most `MOST_WORDS` a turn, the read-back aside.
 *  5. No call-centre phrases.
 *  6. A number put right is said back (checked in `cascade-real-call-1cb61224.test.ts`, as it needs the record).
 *  7. Their word for their vehicle, never "the car" for a truck.
 *  8. "You're all set" only after they said yes to something.
 */

export interface SpokenTurn {
  /** What the caller said; empty for the greeting. */
  caller: string;
  /** What they heard after it, whole, an acknowledgement included. */
  said: string;
}

export const MOST_WORDS = 32;

const STIFF =
  /\b(?:I understand|I apologi[sz]e|apologies for|assist(?:ance)? (?:you|with)|happy to help|happy to assist|rest assured|at this time|please be advised|for your patience|inconvenience|valued|I can help you with that|unfortunately)\b/i;
const READ_BACK = /Did I get all that right\?|Is that right\?/;
const SAME_AGAIN = /^(?:still there|are you still there|is that right|is all that right|did i get all that right|what's the rest)\b/i;
const OPENING = /^(?:okay|got it|alright|right|mm-hm|sure|thanks|thank you|fair enough|you're right|let me see)\b/i;
const KIND = /\b(truck|van|minivan|suv|motorcycle|motorhome|rv)\b/i;

const questionsOf = (text: string) => (text.match(/[^.!?]+[.!?]+/g) ?? []).map((one) => one.trim()).filter((one) => one.endsWith('?'));

/** What breaks the rules in a call, each in a few words; empty for a call that keeps them. */
export function mannersFaults(turns: readonly SpokenTurn[]): string[] {
  const faults: string[] = [];
  const asked = new Set<string>();
  let opening = '';
  let kind: string | null = null;
  turns.forEach(({ caller, said }, i) => {
    kind = /\bnot a (?:truck|van|suv)/i.test(caller) ? kind : (KIND.exec(caller)?.[1]?.toLowerCase() ?? kind);
    if (!said.trim()) return;
    const at = `turn ${i}: "${said}"`;
    const questions = questionsOf(said);
    if (questions.length > 1) faults.push(`two questions at once, ${at}`);
    for (const question of questions) {
      const key = question.toLowerCase();
      if (!SAME_AGAIN.test(question) && asked.has(key)) faults.push(`the same question again, ${at}`);
      asked.add(key);
    }
    const first = OPENING.exec(said.trim())?.[0].toLowerCase() ?? '';
    if (first && first === opening) faults.push(`opens with "${first}" twice running, ${at}`);
    opening = first;
    if (!READ_BACK.test(said) && said.split(/\s+/).length > MOST_WORDS) faults.push(`${said.split(/\s+/).length} words, ${at}`);
    const stiff = STIFF.exec(said);
    if (stiff) faults.push(`"${stiff[0]}", ${at}`);
    if (kind && /\bthe car\b/i.test(said)) faults.push(`"the car" for a ${kind}, ${at}`);
    if (/\byou're all set\b/i.test(said) && !/\b(?:yes|yeah|yep|yup|correct|right|sure|ok|okay|perfect|good|great|\d{3})\b|that'?s it|uh-?huh|mm-?hm/i.test(caller)) faults.push(`"You're all set" without a yes, ${at}`);
  });
  return faults;
}

/** Written English the model falls into, as it is said. Only where the short form is always right. */
export function natural(text: string): string {
  return text
    // We do the towing, never the caller (real call bcdd5768: "Yes, you can tow it to a tire shop").
    .replace(/\b([Yy])ou can (tow|haul|winch|jump-?start|unlock) (?=it|your|the|that)/g, (_, y: string, does: string) => `${y === 'Y' ? 'We' : 'we'} can ${does} `)
    .replace(/\bI am (?=[a-z])/g, "I'm ")
    .replace(/\b(I|we|We|they|They|you|You) will (?=[a-z])/g, "$1'll ")
    .replace(/\b([Dd])o not (?=[a-z])/g, "$1on't ")
    .replace(/\b([Dd])oes not (?=[a-z])/g, "$1oesn't ")
    .replace(/\b([Cc])an ?not (?=[a-z])/g, "$1an't ")
    .replace(/\b([Ww])ill not (?=[a-z])/g, "$1on't ");
}
