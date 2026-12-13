// Reference Vitest config of the frontend doctrine (Vitest 5.1 + Vite 8.3).
// Install with the project's manager: vitest @vitest/coverage-v8 jsdom @testing-library/react
// @testing-library/jest-dom
// Built on top of vite.config.ts, never a second copy: aliases and plugins come from one place.
// Importing it WITH its extension (allowImportingTsExtensions in tsconfig.base.json) keeps Vite 8.3
// from printing its configLoader notice on every run.
import { defineConfig, mergeConfig } from 'vitest/config';
import { parseCLI } from 'vitest/node';

import viteConfig from './vite.config.ts';
import { isWholeSuite, wholeSuiteExperimental } from './vitest-whole-suite.mjs';

// Coverage and dependency records belong to a whole-suite run only (vitest-whole-suite.mjs);
// `--coverage.enabled` on the command line still wins.
const wholeSuite = isWholeSuite(process.argv.slice(2), parseCLI);

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      // A logic-only package (no DOM) → 'node': no jsdom start-up per file.
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./vitest.setup.ts'], // import '@testing-library/jest-dom'
      // Pinned, not inherited, so the next major cannot flip them unseen. `true` is the Vitest 5
      // default; a project moving from Vitest 4 pins `false` until its suite is proven without it.
      clearMocks: true,
      // On-disk transform cache: a repeat run skips unchanged modules (−24…26 % on a measured web
      // suite). The key covers module content, config files, plugin names, the lockfile and the
      // coverage provider — NOT `define` or plugin options: derive those from env and run
      // `vitest --clearCache` after changing them. The cache never prunes itself. Off in CI (cold
      // runner) and with TEST_FS_CACHE=0.
      fsModuleCache: !process.env.CI && process.env.TEST_FS_CACHE !== '0',
      // Vitest 5 defaults to 'minimal', which hides the per-file lines and the duration breakdown.
      reporters: ['default'],
      experimental: wholeSuiteExperimental(wholeSuite),
      coverage: {
        provider: 'v8',
        enabled: wholeSuite,
        reporter: ['text-summary', 'html'],
      },
    },
  }),
);
