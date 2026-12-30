import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // A simulated call costs real processor time: about a second alone, more than vitest's 5 s when the whole
    // suite runs beside it. A test stopped at 5 s goes on running and breaks the test after it ("Timers are not
    // mocked"). The limit is on the machine, not on the receptionist.
    testTimeout: 30_000,
  },
  resolve: {
    alias: {
      '@towai/shared': resolve(__dirname, '../../packages/shared/src/index.ts'),
    },
  },
});
