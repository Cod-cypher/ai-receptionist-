import { describe, expect, it } from 'vitest';

import { validateEnv } from '../../config/configuration';
import { DEFAULT_CASCADE_SETTINGS } from './cascade-constants';

/** The extra wait after Smart Turn says complete (CASCADE_TURN_HOLD_MS): in use unless it is switched off. */
describe('CASCADE_TURN_HOLD_MS', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    VOICE_PIPELINE: 'cascade',
    DEEPGRAM_API_KEY: 'test',
    OPENAI_API_KEY: 'test',
    CASCADE_VOICE_PROVIDER: 'local',
  };

  it('is 650 ms when unset or left blank', () => {
    expect(validateEnv(base).CASCADE_TURN_HOLD_MS).toBe(650);
    expect(validateEnv({ ...base, CASCADE_TURN_HOLD_MS: '' }).CASCADE_TURN_HOLD_MS).toBe(650);
    expect(DEFAULT_CASCADE_SETTINGS.turnHoldMs).toBe(650);
  });

  it('is switched off by 0, and takes another length', () => {
    expect(validateEnv({ ...base, CASCADE_TURN_HOLD_MS: '0' }).CASCADE_TURN_HOLD_MS).toBe(0);
    expect(validateEnv({ ...base, CASCADE_TURN_HOLD_MS: '500' }).CASCADE_TURN_HOLD_MS).toBe(500);
  });

  it('refuses a length that is no whole number of milliseconds up to 1,500', () => {
    expect(() => validateEnv({ ...base, CASCADE_TURN_HOLD_MS: '5000' })).toThrow();
    expect(() => validateEnv({ ...base, CASCADE_TURN_HOLD_MS: 'soon' })).toThrow();
  });
});
