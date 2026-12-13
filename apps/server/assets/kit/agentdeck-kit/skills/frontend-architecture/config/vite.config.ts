// Reference Vite config of the frontend doctrine (Vite 8.3). Adapt plugins/aliases to the project.
// Install with the project's manager: vite @vitejs/plugin-react
// Aliases are declared here and in tsconfig.base.json `paths` — keep the two lists in sync
// (no paths plugin needed: Vite resolves these itself).
import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const fromRoot = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  // React Compiler (when the project enables it — quality.md §Optimisation):
  //   react({ babel: { plugins: [['babel-plugin-react-compiler', {}]] } })
  plugins: [react()],
  resolve: {
    alias: {
      '@': fromRoot('./src'),
      '@shared': fromRoot('./src/shared'),
      '@entities': fromRoot('./src/entities'),
      '@features': fromRoot('./src/features'),
      '@pages': fromRoot('./src/pages'),
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rolldownOptions: {
      experimental: {
        // Rolldown 1.2 (Vite 8.3) turns this pass on by default and moves modules shared by every
        // importer of a lazy route into the entry chunk: a measured entry grew 228 → 389 kB gzip.
        // Off, routes load lazily again (227.8 kB). Re-measure the entry chunk on every Vite upgrade.
        chunkOptimization: { avoidRedundantChunkLoads: false },
      },
    },
  },
  server: { port: 5173 },
});
