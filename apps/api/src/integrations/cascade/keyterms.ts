/**
 * Key terms sent to Deepgram on the cascade path (Nova-3's `keyterm` prompting, B6, 5 December 2026). Until now none
 * were sent: the transcriber had no idea it was hearing calls to a towing company, and wrote "sedan" as "Sudan", "it's
 * a Corolla" as "Itzaqrola" and "not moving" as "Vishnuort Movin" (real calls, scoreboard labels #79, #76, #310).
 *
 * The words callers use for the details the call takes: the help they need, the road, the vehicle; and the business's
 * own name and service areas. Kept short: Deepgram takes at most 500 tokens of key terms, and advises a focused list.
 */

import type { BusinessFacts } from '@towai/shared';

/** What callers need. */
export const SERVICE_TERMS = ['tow', 'tow truck', 'flatbed', 'jump start', 'flat tire', 'spare tire', 'lockout', 'locked out', 'winch out', 'dead battery', "won't start", 'broke down', 'overheated', 'out of gas', 'roadside assistance'] as const;

/** Where they are. */
export const ROAD_TERMS = ['street', 'avenue', 'boulevard', 'highway', 'interstate', 'freeway', 'exit', 'mile marker', 'northbound', 'southbound', 'eastbound', 'westbound', 'intersection', 'parking lot', 'gas station'] as const;

/** What they drive: the makes and models most often towed in North America, and the kinds of vehicle. */
export const VEHICLE_TERMS = [
  'Toyota', 'Honda', 'Ford', 'Chevrolet', 'Chevy', 'Nissan', 'Hyundai', 'Kia', 'Jeep', 'Dodge', 'GMC', 'Subaru', 'Mazda', 'Volkswagen', 'BMW', 'Mercedes', 'Lexus', 'Tesla', 'Chrysler',
  'Corolla', 'Camry', 'RAV4', 'Tacoma', 'Civic', 'Accord', 'CR-V', 'F-150', 'Silverado', 'Equinox', 'Altima', 'Sentra', 'Rogue', 'Elantra', 'Sonata', 'Tucson', 'Sorento', 'Sportage', 'Cherokee', 'Wrangler', 'Charger', 'Outback', 'Escape', 'Explorer',
  'sedan', 'SUV', 'pickup', 'minivan',
] as const;

/** Deepgram's ceiling on key terms, kept well under its 500 tokens. */
export const MAX_KEYTERMS = 100;

/** The key terms for a call to this business: its name and service areas first, then the fixed lists. */
export function cascadeKeyterms(facts?: Pick<BusinessFacts, 'name' | 'serviceAreas'> | null): string[] {
  const own = [facts?.name ?? '', ...(facts?.serviceAreas ?? [])].map((term) => term.trim()).filter((term) => term.length > 1 && term.length <= 60);
  const all = [...own, ...SERVICE_TERMS, ...ROAD_TERMS, ...VEHICLE_TERMS];
  const seen = new Set<string>();
  return all.filter((term) => !seen.has(term.toLowerCase()) && seen.add(term.toLowerCase())).slice(0, MAX_KEYTERMS);
}
