import { describe, expect, it } from 'vitest';

import { restatesDetails } from './summary-check';

const state = {
  collected: { serviceType: 'tow', location: 'Saint Michael Avenue', vehicleMake: 'Toyota', vehicleModel: 'Corolla', vehicleMovable: false, customerName: 'Michael', customerPhone: '+18174098408' },
  vehicleYear: undefined,
} as never;

describe('restatesDetails (brief F: only the read-back says the details back)', () => {
  it('finds the summaries the model said on the replayed calls', () => {
    // Replayed call d16a64b4, turn 8.
    expect(restatesDetails("I've got the tow and Saint Michael Avenue, and that the car won't move.", state)).not.toBeNull();
    expect(restatesDetails('You said you need a tow on Saint Michael Avenue for the Toyota Corolla.', state)).not.toBeNull();
    expect(restatesDetails('So you are on Saint Michael Avenue with the Corolla.', state)).not.toBeNull();
  });

  it('lets one detail named on its own through, and the questions the clerk asks with one', () => {
    expect(restatesDetails('Thanks, Michael.', state)).toBeNull();
    expect(restatesDetails('What year is the Corolla?', state)).toBeNull();
    expect(restatesDetails('Got it, Saint Michael Avenue.', state)).toBeNull();
    expect(restatesDetails('Is it a tow you need, or something else?', state)).toBeNull();
    expect(restatesDetails('Thanks, Michael, what year is the Corolla?', state)).toBeNull();
  });

  it('says nothing with no state, or nothing saved', () => {
    expect(restatesDetails('A tow for the Corolla on Saint Michael Avenue.', null)).toBeNull();
    expect(restatesDetails('A tow for the Corolla on Saint Michael Avenue.', { collected: {}, vehicleYear: undefined } as never)).toBeNull();
  });
});
