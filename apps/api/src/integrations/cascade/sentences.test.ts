import { describe, expect, it } from 'vitest';

import { SentenceCutter } from './sentences';

/** Pushes `parts` as a stream would, and returns every sentence cut, the rest at the end included. */
function cutAll(parts: string[]): string[] {
  const cutter = new SentenceCutter();
  const out = parts.flatMap((part, i) => cutter.push(part, i === 0));
  const rest = cutter.flush();
  return rest ? [...out, rest] : out;
}

describe('SentenceCutter', () => {
  it('cuts a reply into sentences as they are finished', () => {
    const cutter = new SentenceCutter();
    expect(cutter.push('Got it. What ')).toEqual(['Got it.']);
    expect(cutter.push('year is the ')).toEqual([]);
    expect(cutter.push('F-150? ')).toEqual(['What year is the F-150?']);
    expect(cutter.flush()).toBeNull();
  });

  it('ends a sentence after a number, and does not loop on it (fuzz seed 229 stopped the whole process here)', () => {
    // The reply of seed 229, in the parts it streamed in.
    const parts = ["So that's a ", 'tow for the ', 'Ford F-150 Truck ', 'at Highway 10. ', 'A driver will ', 'be there in ', '20 minutes. Okay. '];
    expect(cutAll(parts)).toEqual(["So that's a tow for the Ford F-150 Truck at Highway 10.", 'A driver will be there in 20 minutes.', 'Okay.']);
    expect(cutAll(["You're at exit 42. What's the make?"])).toEqual(["You're at exit 42.", "What's the make?"]);
  });

  it('keeps abbreviations and decimals inside their sentence', () => {
    expect(cutAll(["I'm on St. Louis Avenue near Dr. Smith's office. ", 'Is that right?'])).toEqual(["I'm on St. Louis Avenue near Dr. Smith's office.", 'Is that right?']);
    expect(cutAll(['It costs about 3.5 times more. Okay.'])).toEqual(['It costs about 3.5 times more.', 'Okay.']);
    // An abbreviation at the end of what has come so far: held until more comes.
    const cutter = new SentenceCutter();
    expect(cutter.push('Meet at St. ')).toEqual([]);
    expect(cutter.push('Louis Street. Thanks. ')).toEqual(['Meet at St. Louis Street.', 'Thanks.']);
  });

  it('keeps a closing quote or bracket with its sentence', () => {
    expect(cutAll(['She said "tow it." Then ', 'hung up.'])).toEqual(['She said "tow it."', 'Then hung up.']);
  });

  it('may say a long first clause before its sentence ends', () => {
    const cutter = new SentenceCutter();
    expect(cutter.push('I understand that the car will not start this morning, and ', true)).toEqual(['I understand that the car will not start this morning,']);
  });
});
