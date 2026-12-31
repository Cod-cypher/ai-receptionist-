import { describe, expect, it } from 'vitest';

import { endsMidPhrase } from './fragments';

describe('endsMidPhrase', () => {
  describe('real call 05cc3f4e: "You sound old, then." was held as half a line and answered "Go ahead."', () => {
    it.each([
      ['You sound old, then.'],
      ['You sound old then'],
      ['You sound old, bro.'],
      ['You sound old, though.'],
      ['Okay then.'],
      ['Alright, then.'],
      ['Go ahead then.'],
      ["I'll wait then."],
      ['So it is a tow, then?'],
      ['What should I do then?'],
      ['See you then.'],
    ])('a whole remark that ends in a tag word is not held: %s', (line) => {
      expect(endsMidPhrase(line)).toBe(false);
    });

    it.each([
      ['Then'],
      ['And then'],
      ['I turned left and then'],
      ['It started, but then'],
      ['So then.'],
      ['It was fine and just then'],
      ['If it starts then'],
    ])('"then" that leads on to more is still held: %s', (line) => {
      expect(endsMidPhrase(line)).toBe(true);
    });
  });

  describe('half lines of earlier real calls are still held', () => {
    it.each([
      ["It's moving, but it"], // df64611e
      ["It's it's"], // df64611e
      ['Yeah. So my name is.'], // 3cff23b0
      ["It's on the?"],
      ["I'm at the"],
      ['My name is'],
      ["It's got"], // 84f64230
      ['Tow it to'],
      ['Um, the'],
      ['The car is'],
      ['I need a tow because'],
    ])('%s', (line) => {
      expect(endsMidPhrase(line)).toBe(true);
    });
  });

  describe('whole lines of earlier real calls are still whole', () => {
    it.each([
      ['What did I say my name was?'], // 3cff23b0
      ["That's it."],
      ['Yes, it is.'],
      ['I need that to.'], // abfbb3e4: "too"
      ['I think so.'],
      ['I need a tow.'],
      ['Hello?'],
    ])('%s', (line) => {
      expect(endsMidPhrase(line)).toBe(false);
    });
  });
});
