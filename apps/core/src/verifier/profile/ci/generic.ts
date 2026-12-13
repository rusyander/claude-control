import { createHash } from 'node:crypto';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import type { DetectedCheck } from '../profile.types.ts';
import type { CiCommand, CiDropped } from './ci.types.ts';
import { matchWords, normaliseBinary, type CiPartial } from './match.ts';
import { testRunnerOf } from './runner.ts';
import { classifyCiCommand } from './classify.ts';

export { classifyCiCommand, type CiVerdict } from './classify.ts';

/**
 * Команды CI без своей проверки → проверки `ci:` и названные отказы. Класс — `test-runner`, если
 * команда гоняет раннер тестов (`runner.ts`), иначе строжайший `static`.
 */
export function genericFromCi(
  unmatched: readonly CiCommand[],
  reports: ReadonlyMap<CiCommand, NonNullable<CheckEntry['filter']>['kind']> = new Map(),
  partial: ReadonlyMap<CiCommand, CiPartial> = new Map(),
  scriptOf: (unit: string, script: string) => string | undefined = () => undefined,
): {
  checks: DetectedCheck[];
  dropped: CiDropped[];
  /** Проверки тестов без узкого прогона и без повтора упавших по имени — с причиной (F9). */
  notes: CiDropped[];
} {
  const seen = new Map<string, CheckEntry>();
  const checks: DetectedCheck[] = [];
  const dropped: CiDropped[] = [];
  const notes: CiDropped[] = [];
  for (const cmd of unmatched) {
    const verdict = classifyCiCommand(cmd.argv);
    if (verdict.kind === 'setup') continue;
    if (verdict.kind === 'drop') {
      dropped.push({ file: cmd.file, command: cmd.text, why: verdict.why });
      continue;
    }
    // Окружение шага — часть проверки: тот же argv с `X=1` и без него — две проверки CI. Без env
    // id прежний, записи старых профилей остаются своими.
    const env = cmd.env && Object.keys(cmd.env).length > 0 ? cmd.env : undefined;
    const envText = env
      ? `\0env\0${Object.keys(env)
          .sort()
          .map((k) => `${k}=${env[k]}`)
          .join('\0')}`
      : '';
    const id = `ci:${createHash('sha256')
      .update(`${cmd.cwd}\0${cmd.argv.join('\0')}${envText}`)
      .digest('hex')
      .slice(0, 8)}`;
    const twin = seen.get(id);
    if (twin) {
      // Тот же шаг в двух заданиях — срок по большему бюджету.
      if (cmd.timeoutMs && cmd.timeoutMs > (twin.timeoutMs ?? 0)) twin.timeoutMs = cmd.timeoutMs;
      continue;
    }
    const bin = cmd.argv[0] as string;
    const runner = testRunnerOf(cmd.argv);
    // Разбор вывода без узкого прогона: раннер узнан в команде или у снятой проверки пакетов.
    const report = runner?.filter ? undefined : (runner?.report ?? reports.get(cmd));
    // Повтор флаки по имени — только у раннера, узнанного в самой команде (F9); снятая проверка
    // пакетов (`pnpm -r test`) повтора не строит: команда — скрипт, раннер за ней не виден.
    const perPackage = runner?.filter || runner?.retry ? undefined : partial.get(cmd);
    // Единицы селектора, есть повтор или нет: по ним итог судит замыкание (rr-l-01 e192c730).
    const selects = partial.get(cmd)?.units;
    const split = perPackage ? packageRetry(perPackage, scriptOf) : undefined;
    for (const why of split?.notes ?? []) notes.push({ file: cmd.file, command: cmd.text, why });
    const retry = runner?.filter ? undefined : (runner?.retry ?? split?.retry);
    if (runner && !runner.filter && !retry && !split)
      notes.push({
        file: cmd.file,
        command: cmd.text,
        why: `no flaky retry of the failed tests: ${runner.noRetry ?? 'runner form not supported'}`,
      });
    const entry: CheckEntry = {
      id,
      class: runner ? 'test-runner' : 'static',
      argv: noBail(cmd.argv),
      cwd: cmd.cwd,
      unit: 'project',
      requiredAt: [],
      baseDependent: false,
      ...(runner?.filter ? { filter: runner.filter } : {}),
      ...(report ? { report } : {}),
      ...(retry ? { retry } : {}),
      inputs: [],
      ...(env ? { env } : {}),
      ...(cmd.timeoutMs ? { timeoutMs: cmd.timeoutMs } : {}),
      envAllow: ['CI'],
      // Скрипт репозитория (`./scripts/x.sh`) — файл дерева, уже в ключе; инструмент — только из PATH.
      tools: /[/\\]/.test(bin) ? [] : [normaliseBinary(bin)],
      artifacts: [],
      needs: [],
      ...(selects ? { selects: [...selects] } : {}),
      source: 'detected',
    };
    seen.set(id, entry);
    checks.push({
      entry,
      role: runner ? 'test' : 'static',
      match: { kind: 'argv', words: matchWords(cmd.argv), root: cmd.cwd },
    });
  }
  return { checks, dropped, notes };
}

/**
 * Рекурсивный прогон pnpm (`-r`, `--recursive`, `--filter`/`-F`) по умолчанию бросает остальные
 * пакеты при первом упавшем ((d) rr-l-01): красные недоигранных пакетов не названы и не сосчитаны,
 * повтор по имени и свидетельство другого прогона судили бы по половине набора, а срок учился бы
 * на обрезанной длительности. Вердикт CI тот же (любой упавший — красный), поэтому проверка идёт с
 * `--no-bail`: каждый выбранный пакет доходит до своего итога. id — от команды CI как есть.
 */
function noBail(argv: readonly string[]): string[] {
  if (normaliseBinary(argv[0] ?? '') !== 'pnpm') return [...argv];
  const recursive = argv.some((a, i) => i > 0 && /^(-r|--recursive|--filter|-F)(=|$)/.test(a));
  if (!recursive || argv.some((a) => /^--(no-)?bail(=|$)/.test(a))) return [...argv];
  return [argv[0] as string, '--no-bail', ...argv.slice(1)];
}

/** Флаг «без покрытия» повтора по раннеру — как у повтора команды CI (F9): покрытие узкого прогона ложно. */
const NO_COVERAGE: Partial<Record<NonNullable<CheckEntry['filter']>['kind'], string>> = {
  vitest: '--coverage.enabled=false',
  jest: '--coverage=false',
};

/**
 * Повтор по пакетам (F10 c): команда CI `pnpm -r --filter … test` гоняет скрипт каждого выбранного
 * члена, повтор упавшего теста — узкий прогон члена (`memberExec`: `{units}` = пакет файла, `{files}`
 * от его каталога) без покрытия. Повторяемы только члены, чей скрипт — сам раннер в штатной форме:
 * иначе флаги скрипта (`--config`, свой репортёр) повтор потерял бы. Остальные названы заметкой.
 */
function packageRetry(
  p: CiPartial,
  scriptOf: (unit: string, script: string) => string | undefined,
): { retry?: NonNullable<CheckEntry['retry']>; notes: string[] } {
  const notes: string[] = [];
  const units: string[] = [];
  for (const u of p.units) {
    const body = scriptOf(u, p.script)?.trim();
    const own = body === undefined ? null : testRunnerOf(body.split(/\s+/));
    if (own?.filter?.kind === p.filter.kind) units.push(u);
    else
      notes.push(
        `no flaky retry of the failed tests in package ${u}: its ${p.script} script ${body === undefined ? 'is not read' : `\`${body}\` is not the plain ${p.filter.kind} runner`}`,
      );
  }
  if (units.length === 0) return { notes };
  const at = p.filter.argv.lastIndexOf('-t');
  const off = NO_COVERAGE[p.filter.kind];
  const argv =
    off && at >= 0
      ? [...p.filter.argv.slice(0, at), off, ...p.filter.argv.slice(at)]
      : p.filter.argv;
  const from = p.filter.filesFrom ? { filesFrom: p.filter.filesFrom } : {};
  return { retry: { kind: p.filter.kind, argv, ...from, units }, notes };
}
