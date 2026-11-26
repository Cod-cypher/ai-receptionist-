import { describe, expect, it } from 'vitest';

import { knownMake, knownModel, namedIn, readVehicle } from './vehicle-names';

describe('what a make and a model name', () => {
  it('gives a model said alone its make, and says the make was not given', () => {
    expect(readVehicle(undefined, 'Corolla')).toEqual({ known: true, make: 'Toyota', model: 'Corolla', makeGiven: false });
  });

  it('replaces a make that is no make with the make of a known model (real call d16a64b4)', () => {
    // "Pizza Corolla" was saved, read back and sent to the towing team.
    expect(readVehicle('Pizza', 'Corolla')).toEqual({ known: true, make: 'Toyota', model: 'Corolla', makeGiven: false });
  });

  it('keeps a known make and its known model as they are saved', () => {
    expect(readVehicle('Toyota', 'Corolla')).toEqual({ known: true, make: 'Toyota', model: 'Corolla', makeGiven: true });
    expect(readVehicle('honda', 'civic')).toEqual({ known: true, make: 'Honda', model: 'Civic', makeGiven: true });
    expect(readVehicle('Ford', 'F-150')).toEqual({ known: true, make: 'Ford', model: 'F-150', makeGiven: true });
  });

  it('keeps a numbered model after a known make, where no list could hold them all', () => {
    expect(readVehicle('Peterbilt', '579')).toEqual({ known: true, make: 'Peterbilt', model: '579', makeGiven: true });
    // One that is on no list.
    expect(readVehicle('Kenworth', 'T800')).toEqual({ known: true, make: 'Kenworth', model: 'T800', makeGiven: true });
  });

  it('keeps a known make and drops a model that is not one', () => {
    const read = readVehicle('Honda', 'Zebra');
    expect(read).toEqual({ known: true, make: 'Honda', makeGiven: true });
    expect(read).not.toHaveProperty('model');
  });

  it('knows nothing of words that name no vehicle', () => {
    expect(readVehicle('Pizza', 'Zebra')).toEqual({ known: false, said: 'Pizza Zebra' });
    expect(readVehicle(undefined, undefined)).toEqual({ known: false, said: '' });
  });

  it('saves a make said another way as the make it is', () => {
    expect(readVehicle('Chevy', 'Silverado')).toEqual({ known: true, make: 'Chevrolet', model: 'Silverado', makeGiven: true });
    expect(knownMake('VW')).toBe('Volkswagen');
    expect(knownMake('Pizza')).toBeNull();
  });

  it('reads a make and a model sent together in the model field', () => {
    expect(readVehicle(undefined, 'Toyota Corolla')).toEqual({ known: true, make: 'Toyota', model: 'Corolla', makeGiven: true });
    expect(namedIn('a grey Honda Civic')).toEqual({ make: 'Honda', model: 'Civic', makeGiven: true });
  });

  it('reads a model written without its hyphen, and fills in its make', () => {
    expect(readVehicle(undefined, 'F150')).toEqual({ known: true, make: 'Ford', model: 'F-150', makeGiven: false });
    expect(knownModel('crv')).toEqual({ make: 'Honda', model: 'CR-V' });
  });

  it('takes a bare number for a model in its own field, and never from the middle of other words', () => {
    expect(readVehicle('Chrysler', '300')).toEqual({ known: true, make: 'Chrysler', model: '300', makeGiven: true });
    expect(namedIn('300 Main Street')).toBeNull();
  });

  it('keeps the make as said where two makes share the name of a model', () => {
    expect(readVehicle('Ram', 'Dakota')).toMatchObject({ make: 'Ram', model: 'Dakota', makeGiven: true });
    expect(readVehicle('Dodge', 'Dakota')).toMatchObject({ make: 'Dodge', model: 'Dakota', makeGiven: true });
  });
});
