import { configDefaults, defineConfig } from 'vitest/config';
import { JUnitReporter, parseCLI } from 'vitest/node';

import { gateJunitReporters } from '../../tools/vitest-gate-junit.mjs';
import { isWholeSuite, wholeSuiteExperimental } from '../../tools/vitest-whole-suite.mjs';

/**
 * Общий для сессии предел `VITEST_MAX_WORKERS=8` (его ставит `~/.claude/settings.json`) этому
 * набору только мешает: с умолчанием vitest (ядра − 1) он идёт 407 с вместо 747 с при тех же
 * статусах и покрытии. Vitest читает переменную уже после загрузки этого файла, поэтому её
 * достаточно убрать здесь; ручной предел — флагом `--maxWorkers`. Ядро свой '50%' держит:
 * на всех ядрах у него таймауты.
 */
delete process.env.VITEST_MAX_WORKERS;

/**
 * Прогон всего набора, а не его части. Покрытие и его пороги — про весь набор:
 * часть (файлы в аргументах, `-t`) порог не проходит по определению, а два
 * одновременных прогона с покрытием делят `coverage/.tmp` и валят друг друга
 * ENOENT («Something removed the coverage directory»). Поэтому часть набора
 * покрытие не считает; `--coverage.enabled` в командной строке сильнее.
 */
const wholeSuite = isWholeSuite(process.argv.slice(2), parseCLI);

export default defineConfig({
  test: {
    // Тесты домена — чистая логика над временными каталогами, без сети,
    // поэтому среда node и без глобалов.
    environment: 'node',
    // Паритет с vitest 4 там, где vitest 5 сменил умолчания: моки сами не чистятся перед
    // каждым тестом, кэш преобразований на диске выключен (включает его отдельный замер),
    // вывод прогона — полный, а не minimal.
    clearMocks: false,
    fsModuleCache: false,
    // Весь набор пишет и отчёт ворот для блока «Тесты» (tools/vitest-gate-junit.mjs).
    reporters: ['default', ...gateJunitReporters(import.meta.url, { wholeSuite, JUnitReporter })],
    experimental: wholeSuiteExperimental(wholeSuite),
    include: ['src/**/*.test.ts'],
    // layer-b-guards.test.ts держит рабочую копию группы в дереве (`.layer-b-<pid>`, temp ничего бы не
    // доказал); соседний прогон в той же копии собирал её `*.test.ts` как свои и падал «x is not defined».
    exclude: [...configDefaults.exclude, 'src/**/.layer-b-*/**'],
    // Всё временное — в один каталог прогона, который уходит целиком (`vitest.temp-sandbox.ts`).
    // Первым — отказ прогона посреди чужого mustfail в этой рабочей копии (tools/mutation-guard.mjs).
    globalSetup: ['../../tools/mutation-guard.mjs', './vitest.temp-sandbox.ts'],
    // Починка fs.rmSync (Node 23.0–24.13 на Windows молча не удаляет нелатинские пути) — в каждый
    // поток прогона до первого теста; главный процесс ставит её импортом из vitest.temp-sandbox.ts.
    setupFiles: ['./src/lib/fs-repair.ts'],
    // Пятисекундный срок по умолчанию рассчитан на чистую логику, а десятки
    // тестов здесь поднимают настоящий репозиторий: `git init`, коммиты,
    // копии. В одиночку набор укладывается, но `pnpm test` гонит веб и сервер
    // разом, и на Windows под этой нагрузкой git не успевал — гейт краснел
    // таймаутами там, где кода не трогали. Настоящее зависание срок ловит
    // по-прежнему, просто позже.
    testTimeout: 20_000,
    // Хукам тот же срок, и по той же причине: `git init` с коммитами живёт как
    // раз в `beforeEach`, а срок хука поднимался отдельно от срока теста и
    // остался десятисекундным. Из-за этого гейт краснел набором, который менялся
    // от прогона к прогону («Hook timed out in 10000ms»), — а такой красный не
    // отличить от настоящего, и цена ему та же: прогон перестают читать.
    hookTimeout: 20_000,
    coverage: {
      provider: 'v8',
      // Считаем покрытие по доменам и утилитам — там живёт логика. Точки входа
      // (index, routes) — это склейка, её проверяют функциональные прогоны.
      include: ['src/domains/**', 'src/lib/**', 'src/shared/**'],
      // Фикстуры — данные, не код: без исключения v8 пытается разобрать .jsonl и шумит PARSE_ERROR.
      // Встроенные промпты — ровно тот же случай: `catalog/*.md` уезжает модели текстом.
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.types.ts',
        // Объявления типов к `.mjs` — не код: v8 разбирает их как JS и шумит PARSE_ERROR.
        'src/**/*.d.mts',
        'src/**/__fixtures__/**',
        'src/domains/prompts/catalog/**',
        // Шаблоны чата llama-server — Jinja, уезжают серверу моделей файлом.
        'src/domains/local-models/data/templates/**',
      ],
      // Считается в каждом прогоне всего набора: порог — часть гейта, а не
      // отдельный режим. Уровень зафиксирован по замеру 06.09.2026 (86,3 / 78,1 /
      // 88,6 / 89,1): падение ниже делает `pnpm test` красным, рост — повод поднять порог.
      enabled: wholeSuite,
      reporter: ['text-summary', 'html'],
      thresholds: { statements: 85, branches: 77, functions: 88, lines: 88 },
    },
  },
});
