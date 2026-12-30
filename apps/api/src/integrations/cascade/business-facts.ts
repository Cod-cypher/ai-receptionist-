/**
 * What the business has told us about itself, as the reply model is given it, and the checks that hold a reply to it.
 *
 * Until 17 December 2026 the cascade prompts carried only the name, the areas, the services and the hours. The price,
 * the FAQ, the phone and the address were in the dashboard and never reached the model, so "How
 * much is a tow?" was answered "I can't quote a price from here" with a price saved. Everything the business has
 * written down is in the prompt now, and a price may be said when it is one the business wrote: never another.
 */

import type { BusinessFacts } from '@towai/shared';

import { renderOperatorNotes } from '../../conversation/prompt-builder';

/** The four every caller of the prompts has, and the rest where they are known. */
export type PromptFacts = Pick<BusinessFacts, 'name' | 'serviceAreas' | 'services' | 'businessHoursText'> & Partial<BusinessFacts>;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const ended = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The hours as a person says them: seven days round the clock is not read out day by day. */
export function hoursForPrompt(text: string | null | undefined): string | null {
  if (!text) return null;
  const days = text.split(/,\s*/);
  const allDay = /^\w+day: (?:00:00-(?:23:59|24:00|00:00))$/;
  return days.length === 7 && days.every((day) => allDay.test(day)) ? 'Open 24 hours, 7 days a week' : text;
}

/** THE BUSINESS, for a prompt: every fact that is set, and nothing about those that are not. */
export function businessBlock(facts: PromptFacts): string {
  const hours = hoursForPrompt(facts.businessHoursText);
  const lines = [
    'THE BUSINESS (everything the business has told you. Answer questions about it from here.)',
    `- Services: ${facts.services.length > 0 ? facts.services.join(', ') : 'towing and roadside help'}`,
    `- Areas served: ${facts.serviceAreas.length > 0 ? facts.serviceAreas.join(', ') : 'not listed'}`,
  ];
  if (hours) lines.push(`- Hours: ${hours}`);
  if (typeof facts.isOpenNow === 'boolean' && !/24 hours/.test(hours ?? '')) lines.push(`- Open right now: ${facts.isOpenNow ? 'yes' : 'no'}`);
  if (facts.pricingInfo?.trim()) lines.push(`- Prices: ${oneLine(facts.pricingInfo)}`);
  if (facts.phone) lines.push(`- Company phone: ${facts.phone}`);
  if (facts.address) lines.push(`- Address: ${oneLine(facts.address)}`);
  if (facts.website) lines.push(`- Website: ${facts.website}`);
  if (facts.emergencyContact) lines.push(`- Company emergency contact: ${facts.emergencyContact}`);
  const faq = (facts.faq ?? []).filter((entry) => entry.question?.trim() && entry.answer?.trim());
  if (faq.length > 0) {
    lines.push('- Common questions:');
    for (const entry of faq) lines.push(`  "${oneLine(entry.question)}" -> ${ended(oneLine(entry.answer))}`);
  }
  // Tone and wording only, fenced, as on the older paths: facts belong in the fields above and the FAQ.
  const notes = renderOperatorNotes(facts.businessInstructions ?? null);
  if (notes) lines.push(notes.trimEnd());
  return lines.join('\n');
}

/** Everything the business wrote that a reply may repeat. */
function written(facts: PromptFacts | null | undefined): string[] {
  if (!facts) return [];
  return [facts.pricingInfo ?? '', ...(facts.faq ?? []).map((entry) => entry.answer ?? '')].map(oneLine).filter(Boolean);
}

const CURRENCY = /[$£€₹]\s*\d|\b(?:pkr|usd|cad|gbp|eur|inr|aed|sar|rs\.?)\s*\d|\b\d[\d,]*(?:\.\d+)?\s*(?:rupees?|dollars?|bucks|pounds?|euros?|cents)\b/i;
const FREE = /\b(?:free of charge|no charge|at no cost|no extra (?:cost|charge)|it(?:'s| is) free|for free|won(?:'t| not) cost)\b/i;
/** A price spelled out: "ninety-five dollars". It cannot be checked against what is written, so it is asked for in figures. */
const SPELLED = /\b(?:ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b[^.?!]{0,25}\b(?:rupees?|dollars?|bucks|pounds?|euros?)\b/i;
/** A figure said as a price with no currency: "it'd cost about 150". */
const PRICED = /\b(?:costs?|prices?|charged?|charges|fees?|rates?|quote)\b\D{0,30}\d|\b\d[\d,.]*\s*(?:a|per|each|an|for (?:a|the))\s+(?:tow|mile|kilomet(?:er|re)|km|hour|jump|lockout)\b/i;

function figures(text: string): Set<number> {
  return new Set((text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((one) => Number(one.replace(/,/g, ''))));
}

/** The business has a price written down, in its prices or its FAQ. */
export function hasPrices(facts: PromptFacts | null | undefined): boolean {
  return written(facts).some((text) => CURRENCY.test(text) || FREE.test(text)) || Boolean(facts?.pricingInfo?.trim());
}

/** Why a sentence's price may not be said; null when it names none, or only figures the business wrote. */
export function priceFault(sentence: string, facts: PromptFacts | null | undefined): string | null {
  const texts = written(facts);
  if (FREE.test(sentence) && !texts.some((text) => FREE.test(text))) return 'says something is free, and the business has not said so';
  if (SPELLED.test(sentence)) return 'states a price in words: write it in figures, exactly as THE BUSINESS has it';
  if (!CURRENCY.test(sentence) && !PRICED.test(sentence)) return null;
  const known = new Set(texts.flatMap((text) => [...figures(text)]));
  const unknown = [...figures(sentence)].filter((one) => !known.has(one));
  if (unknown.length === 0) return null;
  return hasPrices(facts)
    ? 'states a price the business has not given: say only the prices in THE BUSINESS, as they are written, and never work one out'
    : 'states a price, and the business has given none: say the team will confirm it';
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'at', 'on', 'in', 'to', 'for', 'is', 'are', 'it', 'we', 'you', 'your', 'our', 'i', 'that', 'this', 'with', 'yes', 'no', 'be', 'do', 'can', 'will', "we'll", "we're", "you're", 'they', 'any', 'have', 'has']);
const telling = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOP.has(word));

/**
 * The sentence says what the business itself wrote ("The driver will call you before they arrive", from its FAQ), so it
 * is no promise of the model's own. Nearly every telling word of it must come from one thing the business wrote.
 */
export function saidByBusiness(sentence: string, facts: PromptFacts | null | undefined): boolean {
  const said = telling(sentence);
  if (said.length < 3) return false;
  return written(facts).some((text) => {
    const source = new Set(telling(text));
    return said.filter((word) => source.has(word)).length / said.length >= 0.8;
  });
}
