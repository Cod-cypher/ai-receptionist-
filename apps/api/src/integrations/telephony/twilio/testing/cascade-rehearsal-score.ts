/**
 * How the rehearsal counts the questions a caller heard (`cascade-rehearsal.ts`), apart so that it can be tested
 * without running a rehearsal.
 */

export interface Asked {
  topics: string[];
  values: Record<string, unknown>;
  phoneConfirmed: boolean;
  /** The caller turn the line answered. */
  turn?: number;
}

/**
 * How often each topic was asked, as the scores count it (A4, 5 December 2026):
 *  - a question for where the vehicle is, put while a location is saved, asks for more of it ("Where on 27th Street…?"):
 *    counted as `location detail`, not as the location asked again (persona m failed on that);
 *  - a question the gateway put again only because the caller asked back or complained (`uncounted`, "turn:topic"): no
 *    ask, as the intake counts it (A1).
 */
export function countAsks(asked: readonly Asked[], uncounted: ReadonlySet<string> = new Set()): Map<string, number> {
  const counts = new Map<string, number>();
  for (const one of asked) {
    for (const raw of one.topics) {
      if (raw === 'details') continue;
      if (one.turn !== undefined && uncounted.has(`${one.turn}:${raw}`)) continue;
      const topic = raw === 'location' && one.values.location !== undefined && one.values.location !== null && one.values.location !== '' ? 'location detail' : raw;
      counts.set(topic, (counts.get(topic) ?? 0) + 1);
    }
  }
  return counts;
}

/** The asks the gateway journalled as put again uncounted, as "turn:topic". */
export function uncountedAsks(entries: ReadonlyArray<{ source: string; name: string; data?: unknown }>): Set<string> {
  const out = new Set<string>();
  for (const entry of entries) {
    if (entry.source !== 'cascade' || entry.name !== 'asked') continue;
    const data = entry.data as { turn?: number; topics?: string[]; uncounted?: boolean };
    if (data.uncounted && typeof data.turn === 'number') for (const topic of data.topics ?? []) out.add(`${data.turn}:${topic}`);
  }
  return out;
}

/**
 * Whether a line asking about the details is a read-back: it says something besides the question. Rehearsal o,
 * 5 December 2026: after "Yeah, but how soon will he call me back?" the read-back was asked again as "Is all that
 * right?", and that, the last, was judged as the read-back: wrong, for naming neither place nor vehicle.
 */
export function readsDetailsBack(text: string): boolean {
  const statements = text.split(/(?<=[.!?])\s+/).filter((sentence) => sentence.trim() && !sentence.trim().endsWith('?'));
  return statements.join(' ').trim().length > 0 || text.trim().length > 40;
}
