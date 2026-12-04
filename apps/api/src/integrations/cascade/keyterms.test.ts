import { describe, expect, it } from 'vitest';

import { MAX_KEYTERMS, cascadeKeyterms } from './keyterms';

describe('the key terms sent to Deepgram on the cascade path (B6)', () => {
  it("puts the business's name and service areas first, then the words of the trade, once each", () => {
    const terms = cascadeKeyterms({ name: 'Liberty Towing', serviceAreas: ['Dallas', 'Fort Worth', 'dallas'] });
    expect(terms.slice(0, 3)).toEqual(['Liberty Towing', 'Dallas', 'Fort Worth']);
    for (const term of ['tow', 'flatbed', 'jump start', 'exit', 'mile marker', 'Toyota', 'Corolla', 'sedan', 'SUV']) expect(terms).toContain(term);
    expect(new Set(terms.map((term) => term.toLowerCase())).size).toBe(terms.length);
    expect(terms.length).toBeLessThanOrEqual(MAX_KEYTERMS);
  });

  it('has the words of the trade with no business known', () => {
    expect(cascadeKeyterms()).toContain('tow truck');
  });
});
