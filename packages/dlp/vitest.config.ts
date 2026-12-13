import { defineConfig } from 'vitest/config';
import { JUnitReporter, parseCLI } from 'vitest/node';

import { gateJunitReporters } from '../../tools/vitest-gate-junit.mjs';
import { isWholeSuite, wholeSuiteExperimental } from '../../tools/vitest-whole-suite.mjs';

/** Покрытие считает только прогон всего набора — та же причина, что у сервера (общий `coverage/.tmp`). */
const wholeSuite = isWholeSuite(process.argv.slice(2), parseCLI);

export default defineConfig({
  test: {
    // Чистая логика над строками и одним временным каталогом — среда node, без глобалов.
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
    // Починка fs.rmSync (Node 23.0–24.13 на Windows молча не удаляет нелатинские пути) — до
    // первого теста: временные каталоги тестов в профиле с кириллицей иначе остаются.
    setupFiles: ['../fs-repair/src/install.mjs'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // Объявления типов к `.mjs` — не код: v8 разбирает их как JS и шумит PARSE_ERROR.
      exclude: ['src/**/*.test.ts', 'src/**/*.d.mts'],
      enabled: wholeSuite,
      reporter: ['text-summary', 'html'],
      // Замер 28.10.2026 при переезде из сервера (86,4 / 76,0 / 91,8 / 91,3): ниже — красный
      // `pnpm test`, рост — повод поднять порог.
      thresholds: { statements: 86, branches: 75, functions: 91, lines: 91 },
    },
  },
});
