import { describe, expect, it } from 'vitest';

import { LISTENING_SOUND, LISTENING_SOUND_EVERY_MS, listeningSoundDue } from './listening-sounds';
import { FILLER_LINES } from '../realtime/filler-bank';

const moment = { now: 20_000, turn: 3, last: null, action: 'ASK_LOCATION', hazard: false };

describe('a sound of listening', () => {
  it('is due in the first pause of an unfinished answer', () => {
    expect(listeningSoundDue(moment)).toBe(true);
  });

  it('is not due twice in six seconds', () => {
    expect(listeningSoundDue({ ...moment, turn: 4, last: { at: 20_000 - LISTENING_SOUND_EVERY_MS + 1, turn: 3 } })).toBe(false);
    expect(listeningSoundDue({ ...moment, turn: 4, last: { at: 20_000 - LISTENING_SOUND_EVERY_MS, turn: 3 } })).toBe(true);
  });

  it('is not due twice running with no new speech from the caller between', () => {
    expect(listeningSoundDue({ ...moment, last: { at: 1_000, turn: 3 } })).toBe(false);
  });

  it('is never due when the next thing said is the safety advice, or their words speak of danger', () => {
    expect(listeningSoundDue({ ...moment, action: 'HANDLE_SAFETY' })).toBe(false);
    expect(listeningSoundDue({ ...moment, hazard: true })).toBe(false);
  });

  it('is a line the bank records', () => {
    expect(Object.values(FILLER_LINES).flat()).toContain(LISTENING_SOUND);
  });
});
