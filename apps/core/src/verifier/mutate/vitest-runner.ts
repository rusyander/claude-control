import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathFlavour, samePath } from '../../platform/paths.ts';
import { runTool } from '../../platform/run-tool.ts';
import { readBytesSync, pathExists } from '../../platform/safe-io/files.ts';
import { removeVerified } from '../../platform/safe-io/remove.ts';
import { WHOLE_SPEC } from './derive.ts';
import type { TestRunContext, TestRunner, TestRunOutcome } from './mutate.types.ts';

/**
 * Раннер мутанта по умолчанию — vitest (формат плана mustfail: `test` = имя для `-t`, `spec` = файл;
 * `test` = `WHOLE_SPEC` — весь файл без `-t`: план из диффа имён тестов не знает).
 * Итог читается из json-отчёта, а не из строк консоли: «убит» значит «названный тест упал на своём
 * утверждении», и это видно только по статусу самого теста. Файл, что не собрался (импорт,
 * синтаксис), — не убийство (тот же довод, что у red-before, P94): мутант назван выжившим с причиной.
 */

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
let reportSeq = 0;

export interface VitestRunnerOptions {
  /** Путь к `vitest.mjs`; по умолчанию — ближайший `node_modules/vitest` вверх от корня плана. */
  entry?: string;
  /**
   * Каталог пакета, из которого идёт vitest (его `vitest.config`: алиасы, include, окружение);
   * `spec` строки — от корня плана, раннер передаёт его путём от этого каталога. Нет — корень плана.
   */
  cwd?: string;
  extraArgs?: string[];
  timeoutMs?: number;
}

/**
 * Признаки исхода «не прогнан» (`timedOut`, `timeUp` — типы в `mutate.types.ts`) читают по этой
 * функции, а не по тексту `reason`: в нём бывают имена тестов и вывод vitest — текст делегата.
 */
export function notRunFlag(outcome: TestRunOutcome, flag: 'timedOut' | 'timeUp'): boolean {
  return outcome.kind === 'not-run' && outcome[flag] === true;
}

/** Исход «не прогнан по сроку ступени»: ряд за сроком или прогон, убитый урезанным остатком. */
export function timeUpOutcome(reason: string): TestRunOutcome {
  return { kind: 'not-run', reason, timeUp: true };
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `-t` vitest 4 сверяет с полным именем через пробел, vitest 5 — через « > »; план пишет путь
 * «a > b > it» (AGENTS §Tests block). Разделитель берёт обе формы — тот же, что у `selectionArgs`.
 */
export function namePattern(test: string): string {
  return test.split(' > ').map(escapeRegExp).join('(?: > | )');
}

const FIXTURE_DIR = /^(__fixtures__|__mocks__|fixtures)$/;
const VITEST_MARKS = [
  ...['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `vitest.config.${ext}`),
  join('node_modules', 'vitest', 'vitest.mjs'),
];

/**
 * Пакет теста: каталог с `package.json` вверх от файла, не выше корня плана. В монорепо pnpm vitest
 * лежит у пакета (`apps/core/node_modules/vitest`), а не у корня — оттуда его и искать, и из него
 * запускать. Пакет внутри фикстуры (`__fixtures__/demo/package.json`) не берётся: без конфига
 * настоящего пакета (алиасы, globals) базовый прогон красный, и это ложный отказ делегату. Первым
 * идёт пакет со своим vitest (конфиг или `node_modules/vitest`), иначе ближайший; нет — сам корень.
 */
export function packageOf(root: string, spec: string): string {
  let nearest: string | undefined;
  let dir = dirname(join(root, spec));
  for (;;) {
    const rel = relative(root, dir);
    // Сам корень плана тоже кандидат (F-80): в нём лежит свой vitest, а вложенный `package.json`
    // без него не должен его заслонять.
    // Каталог с именем `..x` внутри корня — каталог, а не выход из корня (F-361, F-362).
    if (rel === '..' || rel.startsWith(`..${pathFlavour().sep}`) || isAbsolute(rel)) break;
    const inFixture = rel.split(/[\\/]/).some((part) => FIXTURE_DIR.test(part));
    if (!inFixture && pathExists(join(dir, 'package.json'))) {
      if (VITEST_MARKS.some((mark) => pathExists(join(dir, mark)))) return dir;
      nearest ??= dir;
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return nearest ?? root;
}

export function findVitestEntry(root: string): string | undefined {
  let dir = root;
  for (;;) {
    const entry = join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (pathExists(entry)) return entry;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

interface JsonAssertion {
  ancestorTitles?: string[];
  title?: string;
  status?: string;
}
interface JsonFile {
  status?: string;
  message?: string;
  name?: string;
  assertionResults?: JsonAssertion[];
}

/**
 * Файл отчёта — тот самый файл: по реальному пути, регистр свёрнут там, где его не различает
 * том (P52 `samePath`).
 */
function sameFile(reported: string | undefined, wanted: string): boolean {
  return reported !== undefined && samePath(resolve(reported), resolve(wanted));
}

function statusOf(status: string | undefined): 'passed' | 'failed' | 'skipped' {
  if (status === 'passed' || status === 'failed') return status;
  return 'skipped';
}

/**
 * Итоги названного теста из json-отчёта vitest. Путь — целиком или путь describe, что его покрывает
 * (от внешнего describe, AGENTS §Tests block); хвост « > имя» не годится: тест-сосед с тем же листом
 * в другом describe убил бы мутанта вместо названного.
 */
export function parseVitestReport(
  json: string,
  test: string,
  exit: number | null,
  onlyFile?: string,
): TestRunOutcome {
  let report: { testResults?: JsonFile[] };
  try {
    report = JSON.parse(json) as { testResults?: JsonFile[] };
  } catch {
    return { kind: 'not-run', reason: 'the vitest json report cannot be parsed' };
  }
  const tests: { path: string; status: 'passed' | 'failed' | 'skipped' }[] = [];
  const fileErrors: string[] = [];
  for (const file of report.testResults ?? []) {
    if (onlyFile !== undefined && !sameFile(file.name, onlyFile)) continue;
    const own = file.assertionResults ?? [];
    if (file.status === 'failed' && !own.some((a) => a.status === 'failed'))
      fileErrors.push(`${file.name ?? '?'}: ${(file.message ?? '').split('\n')[0] ?? ''}`);
    for (const a of own) {
      const path = [...(a.ancestorTitles ?? []), a.title ?? ''].join(' > ');
      if (test !== WHOLE_SPEC && path !== test && !path.startsWith(`${test} > `)) continue;
      tests.push({ path, status: statusOf(a.status) });
    }
  }
  return { kind: 'ran', tests, fileErrors, exit };
}

export function vitestRunner(options: VitestRunnerOptions = {}): TestRunner {
  return {
    async run(row, ctx: TestRunContext): Promise<TestRunOutcome> {
      const entry = options.entry ?? findVitestEntry(ctx.root);
      if (entry === undefined)
        return {
          kind: 'not-run',
          reason: `vitest not found in node_modules above ${ctx.root}`,
        };
      reportSeq += 1;
      const report = join(ctx.scratchDir, `report-${reportSeq}.json`);
      // Отчёт под тем же именем мог оставить мёртвый прогон: vitest, упавший до записи, судился бы по нему.
      const cleared = removeVerified(report);
      if (!cleared.removed)
        return {
          kind: 'not-run',
          reason: `the old report ${report} was not removed: ${cleared.reason}`,
        };
      const cwd = options.cwd ?? ctx.root;
      const rawSpec = options.cwd
        ? relative(options.cwd, join(ctx.root, row.spec)).split('\\').join('/')
        : row.spec;
      // Файл с именем на «-» vitest принял бы за опцию (F-363); фильтр `./имя` он читает как путь.
      const spec = rawSpec.startsWith('-') ? `./${rawSpec}` : rawSpec;
      const run = await runTool(
        process.execPath,
        [
          entry,
          'run',
          spec,
          '--coverage.enabled=false',
          // Одним элементом: имя теста на «--» отдельным значением читалось бы как опция (F-364).
          ...(row.test === WHOLE_SPEC ? [] : [`--testNamePattern=${namePattern(row.test)}`]),
          '--reporter=json',
          `--outputFile=${report}`,
          ...(options.extraArgs ?? []),
        ],
        {
          cwd,
          env: ctx.env,
          acceptNonZero: true,
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        },
      );
      if (!run.ok) {
        return {
          kind: 'not-run',
          reason: `vitest: ${run.reason}`,
          ...(run.timedOut ? { timedOut: true as const } : {}),
        };
      }
      const json = readBytesSync(report);
      if (!('value' in json)) {
        const tail = `${run.stdout}\n${run.stderr}`.trim().split('\n').slice(-5).join(' | ');
        return { kind: 'not-run', reason: `vitest wrote no report (exit ${run.code}): ${tail}` };
      }
      // Фильтр `./-имя` — подстрока пути: отчёт читается только по названному файлу, не по соседу (F-363).
      return parseVitestReport(
        json.value.toString('utf8'),
        row.test,
        run.code,
        rawSpec.startsWith('-') ? join(cwd, rawSpec) : undefined,
      );
    },
  };
}
