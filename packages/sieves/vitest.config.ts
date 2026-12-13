import { defineConfig } from 'vitest/config';
import { JUnitReporter, parseCLI } from 'vitest/node';

import { gateJunitReporters } from '../../tools/vitest-gate-junit.mjs';
import { isWholeSuite, wholeSuiteExperimental } from '../../tools/vitest-whole-suite.mjs';

/** Покрытие считает только прогон всего набора — та же причина, что у сервера (общий `coverage/.tmp`). */
const wholeSuite = isWholeSuite(process.argv.slice(2), parseCLI);

export default defineConfig({
  test: {
    // Чистая логика над строками и временными каталогами — среда node, без глобалов.
    environment: 'node',
    // Паритет с vitest 4 там, где vitest 5 сменил умолчания: моки сами не чистятся перед
    // каждым тестом, кэш преобразований на диске выключен (включает его отдельный замер),
    // вывод прогона — полный, а не minimal.
    clearMocks: false,
    fsModuleCache: false,
    // Весь набор пишет и отчёт ворот для блока «Тесты» (tools/vitest-gate-junit.mjs).
    reporters: ['default', ...gateJunitReporters(import.meta.url, { wholeSuite, JUnitReporter })],
    experimental: wholeSuiteExperimental(wholeSuite),
    // Отказ прогона посреди чужого mustfail в этой рабочей копии.
    globalSetup: ['../../tools/mutation-guard.mjs'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/**/*.test.ts'],
      enabled: wholeSuite,
      reporter: ['text-summary', 'html'],
      // Замер 30.10 (переезд механики сит): 98.9 / 96.2 / 97.2 / 98.7 — порог чуть ниже.
      thresholds: { statements: 98, branches: 95, functions: 97, lines: 98 },
    },
  },
});
