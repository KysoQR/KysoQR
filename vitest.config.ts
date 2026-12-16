import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Same `@/*` alias as tsconfig.json, so route handlers can be tested too.
  resolve: { alias: { '@': fileURLToPath(new URL('./', import.meta.url)) } },
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
    exclude: ['node_modules/**', '.next/**'],
    // Tests never read the host's deploy settings: CI keeps PUBLIC_BASE_URL
    // (and a VPS keeps TRUSTED_IP_HEADER) as variables, which would change
    // the payOS return URLs and the rate-limit keys under test. Empty means
    // unset for both readers; a test that needs one sets it with vi.stubEnv.
    env: { PUBLIC_BASE_URL: '', TRUSTED_IP_HEADER: '' },
  },
});
