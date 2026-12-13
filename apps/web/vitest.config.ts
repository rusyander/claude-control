import { fileURLToPath } from 'node:url';

import { configDefaults, defineConfig, mergeConfig } from 'vitest/config';
import { JUnitReporter, parseCLI } from 'vitest/node';

import { gateJunitReporters } from '../../tools/vitest-gate-junit.mjs';
import { filesNeedingIsolation, sharedModulesAllowed } from '../../tools/vitest-isolation.mjs';
import { isWholeSuite, wholeSuiteExperimental } from '../../tools/vitest-whole-suite.mjs';

import viteConfig from './vite.config.ts';

/**
 * Общий для сессии предел `VITEST_MAX_WORKERS=8` (его ставит `~/.claude/settings.json`) этому
 * набору только мешает: с умолчанием vitest (ядра − 1) он идёт 21 с вместо 34 с при тех же
 * статусах и покрытии. Vitest читает переменную уже после загрузки этого файла, поэтому её
 * достаточно убрать здесь; ручной предел — флагом `--maxWorkers`.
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

/**
 * Без изоляции модулей (tools/vitest-isolation.mjs): импорт и преобразование дерева модулей —
 * основная часть времени набора, а не сами тесты. Файлы, подменяющие модули, идут отдельным
 * проектом с изоляцией; `AGENTDECK_VITEST_ISOLATE=1` возвращает её всем.
 */
const TESTS = ['src/**/*.test.{ts,tsx}'];
const isolatedFiles = sharedModulesAllowed()
  ? filesNeedingIsolation(fileURLToPath(new URL('.', import.meta.url)))
  : null;

/**
 * Конфиг тестов фронта.
 *
 * Собирается поверх `vite.config.ts`, а не заводится отдельно: оттуда
 * подхватываются алиасы (`@shared`, `@features`, …) и настройки SCSS. Тот же
 * приём использует `.storybook/main.ts` — иначе список алиасов пришлось бы
 * держать в трёх местах и однажды они разъедутся.
 */
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      // Пока покрыта чистая логика — разбор текста, сборка разметки, сторы.
      // Ей браузер не нужен, а без jsdom прогон остаётся быстрым.
      environment: 'node',
      // Паритет с vitest 4 там, где vitest 5 сменил умолчания: моки сами не чистятся перед
      // каждым тестом, вывод прогона — полный, а не minimal.
      clearMocks: false,
      // Кэш преобразований на диске (node_modules/.vitest-cache): повторный прогон набора не
      // компилирует заново то, что не менялось, — 24,0 → 17,7 с по замеру 17.11.2026. Ключ —
      // содержимое модуля, файлы конфига, имена плагинов, lockfile и провайдер покрытия, так что
      // правка модуля или его зависимости в кэш не попадает. `define` и опции плагинов в ключ не
      // входят: завели их от переменных окружения — `npx vitest --clearCache`. Сам кэш не
      // чистится, кроме смены lockfile. `AGENTDECK_VITEST_FS_CACHE=0` выключает.
      fsModuleCache: process.env.AGENTDECK_VITEST_FS_CACHE !== '0',
      // Весь набор пишет и отчёт ворот для блока «Тесты» (tools/vitest-gate-junit.mjs).
      reporters: ['default', ...gateJunitReporters(import.meta.url, { wholeSuite, JUnitReporter })],
      experimental: wholeSuiteExperimental(wholeSuite),
      // Отказ прогона посреди чужого mustfail в этой рабочей копии.
      globalSetup: ['../../tools/mutation-guard.mjs'],
      // Проект с `extends: true` дописывает свой include к корневому, а не заменяет его: при
      // разбиении на проекты корневой пуст, иначе изолированный проект взял бы весь набор.
      include: isolatedFiles ? [] : TESTS,
      projects: isolatedFiles
        ? [
            { extends: true, test: { name: 'isolated', include: isolatedFiles } },
            {
              extends: true,
              test: {
                name: 'shared',
                include: TESTS,
                exclude: [...configDefaults.exclude, ...isolatedFiles],
                isolate: false,
                setupFiles: ['./vitest.shared-boundary.ts'],
                // Поток живёт весь прогон и держит модули всех своих файлов: потолок кучи
                // ловит утечку памяти падением, а не своп машины. Пик потока по замеру
                // `--logHeapUsage` (17.11.2026) — 197 МБ; умолчание Node здесь — ~4 ГБ.
                execArgv: ['--max-old-space-size=1024'],
              },
            },
          ]
        : undefined,
      coverage: {
        provider: 'v8',
        // Логика живёт в model/ и lib/. Разметка, витрина и типы к покрытию
        // отношения не имеют: их проверяют Storybook и функциональные прогоны.
        include: ['src/**/model/**', 'src/shared/lib/**', 'src/shared/api/**'],
        exclude: ['src/**/*.test.{ts,tsx}', 'src/**/*.types.ts', 'src/**/*.stories.tsx'],
        // Считается в каждом прогоне всего набора: порог — часть гейта, а не
        // отдельный режим. Уровень зафиксирован по замеру 06.09.2026 (52,9 / 56,9 /
        // 50,0 / 52,4): падение ниже делает `pnpm test` красным, рост — повод поднять порог.
        enabled: wholeSuite,
        reporter: ['text-summary', 'html'],
        thresholds: { statements: 52, branches: 56, functions: 49, lines: 52 },
      },
    },
  }),
);
