/**
 * The two questions every stranded caller asks, and what the receptionist
 * says to each.
 *
 * It cannot give an arrival time: that depends on which truck is free, which
 * is the dispatcher's to decide. It can only give a price the business has
 * configured. On a real call it met both with "I can't confirm that on this
 * call", after a tool lookup that took two model round trips, and the caller
 * asked again. A person would say at once what they cannot tell you and what
 * will happen instead. These lines are that, and they are written here rather
 * than left to the model so that they never promise a time or a price.
 *
 * They are said the way the person at the front desk would say them: "from
 * here" and "the team", not "on this line", which sounds like a phone system.
 * Each is short enough to come before the next question in the same breath,
 * as in the prompt's example: the answer, then "Where are you right now?".
 *
 * Whatever is promised here is put on the lead (`lead-notes.ts`), so that the
 * towing team keeps the promise.
 */

export type AskedAbout = 'eta' | 'price';

export const ETA_ANSWER = "I don't have an ETA from here, but the team will call you with one as soon as they've got it.";

export const PRICE_ANSWER = "I can't quote a price from here. The team will confirm it with you before anything's done.";

/** What the towing team is told to do about each, on the lead. */
export const ASKED_NOTE: Record<AskedAbout, string> = {
  eta: 'Caller asked how long it will take: call them with an estimate.',
  price: 'Caller asked the price: confirm it with them before any work starts.',
};

const ETA = /\b(?:how (?:long|soon|quick(?:ly)?|fast)|when (?:will|can|would|are|is)|what time|eta|how many minutes)\b/i;
const PRICE = /\b(?:how much|what(?:'s| is| will| does| would)[^.?!]{0,30}\b(?:cost|charge|price|fee|rate)|cost me|the (?:price|cost|fee|charge|rate)|a quote|pricing)\b/i;

/**
 * "What time do you close?", "When are you open?", "How long have you been in business?", "When do I pay?": about the
 * company, and not about when someone gets there. Until 17 December 2026 they were told "I don't have an ETA".
 */
const ABOUT_THE_COMPANY = /\b(?:open(?:ing)?|opens|clos(?:e|es|ed|ing)|hours of|your hours|business|pay(?:ing|ment)?)\b/i;
const ABOUT_ARRIVAL = /\b(?:arriv\w*|get (?:here|there|to me)|be (?:here|there)|coming|come|truck|driver|someone|somebody|take|wait)\b/i;

/** What a line the caller spoke asks about, by its words. The judge adds what these miss. */
export function askedAbout(text: string): AskedAbout[] {
  const asked: AskedAbout[] = [];
  if (ETA.test(text) && !(ABOUT_THE_COMPANY.test(text) && !ABOUT_ARRIVAL.test(text))) asked.push('eta');
  if (PRICE.test(text)) asked.push('price');
  return asked;
}

/** The same answers, for a caller who asks again: never the first one word for word. */
export const ETA_ANSWER_AGAIN = "Like I said, I don't have an arrival time from here: the team will call you with one.";
export const PRICE_ANSWER_AGAIN = 'Like I said, the team will confirm the price with you before anything is done.';

/**
 * What a line asks about that is owed an answer whatever else the line holds: a question in it about the arrival
 * time or the price, among details, a correction or a complaint. `askedAbout` reads the whole line; this reads it a
 * sentence at a time, so "I don't know how long I've been here" is not a question about the truck.
 *
 * Real call 1486ee4b (1 January 2027): "It's 404 555-0137. And how long until the truck gets here?" was met with the
 * read-back, and the question, asked on five lines, was never answered: the clerk's own lines (the read-back, the
 * slow-down, the goodbye) said nothing to it.
 */
export function owedAnswers(text: string): AskedAbout[] {
  const owed = new Set<AskedAbout>();
  for (const sentence of text.split(/(?<=[.?!])\s+/)) {
    const asks = sentence.trim().endsWith('?');
    const about = askedAbout(sentence);
    const short = sentence.trim().split(/\s+/).length <= 4;
    // Asked, or told of having asked ("I asked how long until the truck gets to me.").
    if (about.includes('eta') && (ABOUT_ARRIVAL.test(sentence) || (asks && short))) owed.add('eta');
    if (about.includes('price') && asks) owed.add('price');
  }
  return [...owed];
}
