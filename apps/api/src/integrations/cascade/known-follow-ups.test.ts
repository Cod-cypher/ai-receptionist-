import { describe, expect, it } from 'vitest';

import { locationAnswer, numberYes, serviceAnswer } from './known-follow-ups';

describe('known follow-ups (brief D)', () => {
  it('takes a plain service answer, greeting and problem included, and nothing that says where', () => {
    expect(serviceAnswer("Hi, I need a tow. My car won't start.")).toBe(true);
    expect(serviceAnswer('I need a tow.')).toBe(true);
    expect(serviceAnswer('My battery is dead.')).toBe(true);
    expect(serviceAnswer('I need a tow on Main Street.')).toBe(false);
    expect(serviceAnswer('Can you send a tow truck?')).toBe(false);
    expect(serviceAnswer("I've been waiting forever, this is ridiculous.")).toBe(false);
  });

  it('takes a location the rules call complete by a rule, without its lead-in, and nothing vague', () => {
    expect(locationAnswer("I'm at 3114 Holloway Street.")).toBe('3114 Holloway Street');
    expect(locationAnswer('3114 Holloway Street')).toBe('3114 Holloway Street');
    expect(locationAnswer('On the highway.')).toBeNull();
    expect(locationAnswer('Saint Michael Avenue.')).toBeNull();
    expect(locationAnswer("I'm at 3114 Holloway Street. It's a Honda.")).toBeNull();
    expect(locationAnswer('Where do you need me to be?')).toBeNull();
  });

  it('takes a yes to the number in a few more words, but not one with another number or a doubt', () => {
    expect(numberYes("Yeah, that's the best number.")).toBe(true);
    expect(numberYes('Yes, this number is fine.')).toBe(true);
    expect(numberYes('Yes.')).toBe(true);
    expect(numberYes('Yes, but call my cell instead.')).toBe(false);
    expect(numberYes('Yeah, 817 555 1234.')).toBe(false);
    expect(numberYes('No.')).toBe(false);
  });
});
