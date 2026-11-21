/**
 * One seeded random generator behind every delay and every choice of a
 * simulated call, so a call can be run again exactly from its seed.
 *
 * `Math.random` is never used: a race the fuzzer finds has to come back the
 * same way the next time its seed is run, on any machine.
 */

/** A span to draw from, both ends included. */
export interface Range {
  min: number;
  max: number;
}

/**
 * mulberry32: a 32-bit generator, small and fast, and good enough to spread
 * delays over a range. Returns numbers from 0 up to, not including, 1.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a of a label, for giving each fork a stream of its own. */
function hash(label: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i += 1) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export class Seeded {
  private readonly random: () => number;
  /** Numbers drawn so far: two runs that drew the same count took the same path. */
  drawn = 0;

  constructor(readonly seed: number) {
    this.random = mulberry32(seed);
  }

  /** The next number, from 0 up to, not including, 1. */
  next(): number {
    this.drawn += 1;
    return this.random();
  }

  /** A whole number from `min` to `max`, both included. */
  between(min: number, max: number): number {
    const low = Math.ceil(Math.min(min, max));
    const high = Math.floor(Math.max(min, max));
    const roll = this.next();
    return high <= low ? low : low + Math.floor(roll * (high - low + 1));
  }

  /** A whole number within `range`. */
  in(range: Range): number {
    return this.between(range.min, range.max);
  }

  /** Any number within `range`, not only a whole one: for a factor, such as a speed. */
  float(range: Range): number {
    return range.min + this.next() * (range.max - range.min);
  }

  /**
   * True with probability `p`. A number is drawn whatever `p` is, so turning
   * a switch on or off does not move every draw after it.
   */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /** One of `list`. Throws on an empty list: there is nothing to pick. */
  pick<T>(list: readonly T[]): T {
    if (list.length === 0) throw new Error('Nothing to pick from');
    return list[Math.min(list.length - 1, Math.floor(this.next() * list.length))]!;
  }

  /**
   * A generator of its own for one concern (the model's delays, the caller's
   * pauses), from this seed and the label, not from how many numbers have
   * been drawn here. A change to one concern then leaves the others' draws
   * where they were.
   */
  fork(label: string): Seeded {
    return new Seeded((this.seed ^ hash(label)) >>> 0);
  }
}
