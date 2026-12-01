import { defineConfig } from 'vitest/config';

// The customer-erase test switches triggers off table by table (ALTER TABLE takes a lock that conflicts with ordinary writes). Run beside other
// test files it can deadlock with them, so it has its own group that starts after all the others have finished.
export default defineConfig({
  test: {
    globalSetup: ['./test/globalSetup.ts'],
    testTimeout: 20_000,
    hookTimeout: 60_000,
    projects: [
      { extends: true, test: { name: 'main', include: ['test/**/*.test.ts', 'web/src/**/*.test.ts'], exclude: ['test/eraseCustomer.test.ts', '**/node_modules/**'], sequence: { groupOrder: 1 } } },
      { extends: true, test: { name: 'exclusive', include: ['test/eraseCustomer.test.ts'], sequence: { groupOrder: 2 } } },
    ],
  },
});
