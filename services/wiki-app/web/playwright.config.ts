import { defineConfig } from '@playwright/test';

// Runs against a real server (it also serves dist/). E2E_BASE_URL, E2E_EMAIL (editor), E2E_READER_EMAIL (non-editor).
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: { baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3100', trace: 'retain-on-failure', locale: 'es-MX' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
