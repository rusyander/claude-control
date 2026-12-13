import { fileURLToPath } from 'node:url';

import { configDefaults, defineConfig } from 'vitest/config';
import { JUnitReporter, parseCLI } from 'vitest/node';

import { gateJunitReporters } from '../../tools/vitest-gate-junit.mjs';
import { isWholeSuite, wholeSuiteExperimental } from '../../tools/vitest-whole-suite.mjs';
import { coverageRunDir, pruneFinishedRuns } from './vitest.coverage-dir.ts';

const coverageRoot = fileURLToPath(new URL('./coverage', import.meta.url));

/**
 * `*.alone.test.ts` — проверки, чьи процессы видны любому соседнему поиску по `/proc` (закрытый
 * свой процесс делает чужую остановку «не доказанной»): общий параллельный прогон их не берёт,
 * их гонит отдельный проход `AGENTDECK_CORE_ALONE=1` — по одному файлу, без покрытия
 * (`tools/core-linux.mjs` после основного). Сейчас там только Linux-проверки.
 */
const alone = process.env.AGENTDECK_CORE_ALONE === '1';
const ALONE_FILES = 'src/**/*.alone.test.ts';

/** Покрытие считает только прогон всего набора — та же причина, что у сервера (общий `coverage/.tmp`). */
const wholeSuite = !alone && isWholeSuite(process.argv.slice(2), parseCLI);
// Свой каталог на прогон (vitest.coverage-dir.ts): общий `coverage/.tmp` параллельных прогонов
// стирался чужим стартом. `--coverage.reportsDirectory=…` из командной строки по-прежнему главнее.
if (wholeSuite) pruneFinishedRuns(coverageRoot);

export default defineConfig({
  test: {
    environment: 'node',
    // Паритет с vitest 4 там, где vitest 5 сменил умолчания: моки сами не чистятся перед
    // каждым тестом, кэш преобразований на диске выключен (включает его отдельный замер),
    // вывод прогона — полный, а не minimal.
    clearMocks: false,
    fsModuleCache: false,
    // Весь набор пишет и отчёт ворот для блока «Тесты» (tools/vitest-gate-junit.mjs).
    reporters: ['default', ...gateJunitReporters(import.meta.url, { wholeSuite, JUnitReporter })],
    experimental: wholeSuiteExperimental(wholeSuite),
    include: alone ? [ALONE_FILES] : ['src/**/*.test.ts', 'vitest.*.test.ts'],
    exclude: alone ? configDefaults.exclude : [...configDefaults.exclude, ALONE_FILES],
    fileParallelism: !alone,
    // Ядро гоняет настоящие процессы, git и живые стенды: на 15 воркерах (16 ядер) красных 5 → 32,
    // все лишние — таймауты от перегрузки процессора, на 8 — нет (замер 17.11). Локально — половина
    // ядер: панель и терминал запускают набор без потолка сессий Claude; в CI — умолчание vitest.
    maxWorkers: process.env.CI ? undefined : '50%',
    // Первым — отказ прогона посреди чужой живой мутации mustfail (её красное ничего не доказывает).
    // Последним — хранилище pnpm синтетики эталона (свой пин pnpm, своё хранилище): `pnpm install`
    // корня его не наполняет, и на чистой машине и в CI офлайн-установка синтетики падала.
    globalSetup: [
      '../../tools/mutation-guard.mjs',
      './vitest.temp-sandbox.ts',
      '../../tools/fixture-store.mjs',
    ],
    // Починка fs.rmSync (Node 23.0–24.13 на Windows молча не удаляет нелатинские пути) — в каждый
    // поток прогона до первого теста; главный процесс ставит её импортом из vitest.temp-sandbox.ts.
    setupFiles: ['./src/platform/fs-repair.ts'],
    // Тесты ядра поднимают настоящие процессы, git и журналы на диске; на Windows под общей
    // нагрузкой `pnpm test` пять секунд по умолчанию мало (тот же замер, что у сервера).
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/**/*.test.ts', 'src/**/*.types.ts', 'src/**/__fixtures__/**'],
      enabled: wholeSuite,
      reportsDirectory: coverageRunDir(coverageRoot),
      // `json` — карта для слияния Windows + Linux (`tools/core-coverage-merge.mjs`).
      reporter: ['text-summary', 'html', 'json'],
      // Красный прогон тоже отдаёт карту: слитый порог печатает цифры и падает по красному прогону.
      reportOnFailure: true,
      // Порога здесь НЕТ намеренно: часть кода исполняется только на одной ОС (exec-бит,
      // группы процессов, таблицы процессов Windows), и порог одной ОС краснел бы на чужих
      // ветках. Связывает СЛИТЫЙ порог `pnpm core:test:all` — `coverage-thresholds.json`
      // (85/80/85/85); он растёт с замером, вниз молча не опускается. `pnpm core:test`
      // отдельно лишь печатает цифры своей ОС.
    },
  },
});
