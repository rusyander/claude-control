import { join } from 'node:path';
import type { HookVerdict, StepCtx } from '../../conductor/run/run.types.ts';
import { unitBaseOf } from '../../conductor/units/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { git } from '../../platform/git/run.ts';
import { fileSize, pathExists, readBytesSync } from '../../platform/safe-io/files.ts';
import {
  addedLines,
  addedLinesOfNewFile,
  findVitestEntry,
  isTimeUpResult,
  judgeDiffMutants,
  MAX_DIFF_MUTANTS,
  MutateRefusal,
  noneApplied,
  notRunFlag,
  packageOf,
  planFromAdded,
  runPlan,
  timeUpOutcome,
  vitestRunner,
  VITEST_SPEC,
  type AddedLine,
  type MutantResult,
  type RunPlanOptions,
  type TestRunner,
} from '../../verifier/mutate/index.ts';
import type { MutantPlanRow } from '@agentdeck/contracts/core/records';

/**
 * Ступень L4 работы делегата (этап 18, §3.5): делегат написал или поменял тесты vitest — мутанты
 * в его строках кода (генератор и прогон — `verifier/mutate`, второго мутатора нет) бьются его же
 * тестами. Выживший мутант — находка: тест, который ничего не утверждает, — главная дыра слабой
 * модели. Находка и красный без мутации — отказ шага (`delegated-weak-test`), он ведёт к повтору на
 * D (`delegated-failure`). Ступени нечего судить (тестов vitest нет, строк для мутации нет, vitest
 * не найден у пакета теста, ни один мутант не наложился, мутатор занят другим прогоном, задача
 * кончилась или ход ждал дольше `L4_WAIT_LIMIT_MS`) — факт с причиной, не отказ: повтор на D этого
 * не исправит. vitest ищется и запускается из пакета теста (`packageOf`): в монорепо его
 * `vitest.config` и `node_modules` — у пакета, не у корня копии. Цена ограничена: строк плана не
 * больше `L4_ROW_CAP`, прогон vitest — не дольше пяти минут, ожидание хода — в факте `queuedMs`.
 */

export const WEAK_TEST_SIGNAL = 'delegate-weak-test';
const GIT_MS = 30_000;
const SHOWN = 3;
/** Больше этого новый файл вне индекса не читается на строки мутации (F-191). */
export const MAX_NEW_FILE_BYTES = 1024 * 1024;

/**
 * Строки, добавленные копией от базы единицы: отслеживаемые правки и новые файлы вне индекса.
 * Новый файл, что не прочитан (больше предела, ссылка, сбой чтения), не пропадает молча: он назван
 * в `skipped` — иначе тест или код выше предела читался бы как «тестов нет» (F-47, F-212).
 */
async function addedSinceBase(
  copyDir: string,
  base: string,
): Promise<{ added: AddedLine[]; skipped: string[] }> {
  const call = { timeoutMs: GIT_MS };
  const diff = await git(
    copyDir,
    ['-c', 'core.quotepath=false', 'diff', '-U0', '--no-color', '--no-renames', base, '--'],
    call,
  );
  const others = await git(copyDir, ['ls-files', '--others', '--exclude-standard', '-z'], call);
  const out = addedLines(diff.stdout);
  const skipped: string[] = [];
  const tooBig = (file: string): string => `new file over 1 MiB not read: ${file}`;
  for (const file of others.stdout.split('\0').filter(Boolean)) {
    const size = fileSize(join(copyDir, file));
    if (!('value' in size)) {
      skipped.push(`new file not read: ${file}: ${'unknown' in size ? size.unknown : 'vanished'}`);
      continue;
    }
    if (size.value > MAX_NEW_FILE_BYTES) {
      skipped.push(tooBig(file));
      continue;
    }
    const body = readBytesSync(join(copyDir, file));
    if (!('value' in body)) {
      skipped.push(`new file not read: ${file}: ${'unknown' in body ? body.unknown : 'vanished'}`);
      continue;
    }
    // Файл мог вырасти между размером и чтением (F-211): предел держит и прочитанное.
    if (body.value.length > MAX_NEW_FILE_BYTES) skipped.push(tooBig(file));
    else out.push(...addedLinesOfNewFile(file, body.value.toString('utf8')));
  }
  return { added: out, skipped };
}

/** База единицы, от которой копия выросла: L3 и L4 судят правку делегата от неё. */
export function copyBaseOf(task: LiveTask, unitId: string): string | { unknown: string } {
  const unit = task.state.units[unitId];
  if (!unit) return { unknown: 'unit is not in the live task' };
  const units = Object.entries(task.state.units).map(([id, u]) => ({ unitId: id, ...u }));
  const base = unitBaseOf(unit, units, task.state.created?.repos ?? []);
  if ('unknown' in base) return base;
  return base.kind === 'base' ? base.sha : base.branch;
}

/**
 * Ворота очереди L4: `admit` — причина не идти (файлы не тронуты) или `null`. Спрашиваются в начале
 * хода и каждые `pollMs`, пока ход ждёт: предел ожидания и конец задачи снимают ждущего сразу, а
 * не когда до него дойдёт очередь.
 */
export interface TurnGate {
  admit?: (waitedMs: number) => string | null;
  now?: () => number;
  pollMs?: number;
}

const TURN_POLL_MS = 1000;

/**
 * Ступени L4 ядра — по одной: прогон мутантов держит замок процесса (`runPlan`), и второй шаг,
 * пришедший к L4 одновременно, получил бы отказ «a mutant run is already going» — и чужую вину (повтор на D навсегда).
 * Ход, которому ворота отказали (задача кончилась, ждал дольше предела), — отказ «занято»: прогона
 * не было, файлы не тронуты, ступень называет его фактом «не прогнана». Ушедший из очереди ход
 * место в ней не освобождает раньше времени: следующий всё равно ждёт идущий прогон.
 */
let queue: Promise<unknown> = Promise.resolve();
export function runPlanInTurn(
  rows: MutantPlanRow[],
  options: RunPlanOptions,
  gate: TurnGate = {},
): Promise<MutantResult[]> {
  const now = gate.now ?? Date.now;
  const queued = now();
  const ask = (): string | null => gate.admit?.(now() - queued) ?? null;
  let left = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const work = (): Promise<MutantResult[]> => {
    clearInterval(timer);
    if (left) return Promise.resolve([]);
    const stop = ask();
    if (stop !== null) return Promise.reject(new MutateRefusal(stop, { busy: true }));
    return runPlan(rows, options);
  };
  const turn = queue.then(work, work);
  queue = turn.catch(() => undefined);
  return new Promise<MutantResult[]>((resolve, reject) => {
    if (gate.admit) {
      timer = setInterval(() => {
        const stop = ask();
        if (stop === null) return;
        left = true;
        clearInterval(timer);
        reject(new MutateRefusal(stop, { busy: true }));
      }, gate.pollMs ?? TURN_POLL_MS);
      timer.unref?.();
    }
    turn.then(resolve, reject);
  });
}

/** Предел ожидания хода L4: дольше — ступень не прогнана, а не ждёт весь чужой прогон. */
export const L4_WAIT_LIMIT_MS = 30 * 60_000;
/** Предел строк плана (мутант × тест): число мутантов урезается под число тестов делегата. */
export const L4_ROW_CAP = 20;
/** Один прогон vitest на ступени L4: тест делегата — один файл, зависший мутант не держит 15 мин. */
const L4_RUN_TIMEOUT_MS = 5 * 60_000;
/**
 * Срок всей ступени L4 на ходу (F-192): с первого прогона. Ряды позже срока не прогоняются — факт
 * «не прогнана — время», не отказ: ждущие за ходом получают частичный итог раньше своего предела
 * ожидания (`L4_WAIT_LIMIT_MS`), а не после 20 прогонов по 5 минут.
 */
export const L4_RUN_BUDGET_MS = 10 * 60_000;
/** Причина для рядов за сроком; признак «за сроком» структурный (`timeUp`), по тексту ряды не узнаются. */
const TIME_UP = 'not run — time';

/**
 * Раннер в сроке ступени: срок стартует с первого вызова; за ним ряд не запускается (исход
 * `timeUp`), а прогон vitest получает остаток срока, не больше обычного предела одного прогона.
 * Прогон, убитый УРЕЗАННЫМ остатком (`timedOut` при `left < L4_RUN_TIMEOUT_MS`), — тоже за сроком:
 * ни красный тест, ни выживший мутант (F-21, F-22). `enter` зовётся перед ходом очереди: время от
 * него до первого прогона — ожидание за чужим прогоном, оно срок не тратит (F-127).
 */
function budgetOf(
  clock: () => number,
  budgetMs: number,
): { wrap: (base: (limitMs: number) => TestRunner) => TestRunner; enter: () => void } {
  let deadline: number | undefined;
  let idleFrom: number | undefined;
  return {
    enter: () => {
      if (deadline !== undefined) idleFrom = clock();
    },
    wrap: (base) => ({
      run: async (row, ctx) => {
        deadline ??= clock() + budgetMs;
        if (idleFrom !== undefined) {
          deadline += clock() - idleFrom;
          idleFrom = undefined;
        }
        const left = deadline - clock();
        if (left <= 0) return timeUpOutcome(TIME_UP);
        const got = await base(Math.min(L4_RUN_TIMEOUT_MS, left)).run(row, ctx);
        return left < L4_RUN_TIMEOUT_MS && notRunFlag(got, 'timedOut')
          ? timeUpOutcome(TIME_UP)
          : got;
      },
    }),
  };
}

const mutantKey = (r: MutantResult): string => `${r.row.file}\0${r.row.find}\0${r.row.replace}`;

/**
 * Итог для суда: ряды за сроком в него не идут, а мутант, у которого такой ряд есть и убившего
 * теста нет, не судится «выжившим» по прочим: не успевший тест мог его убить (F-128). Красный без
 * мутации (`baseline-red`) остаётся: он от срока не зависит.
 */
function withoutLate(results: readonly MutantResult[]): MutantResult[] {
  const late = new Set(results.filter(isTimeUpResult).map(mutantKey));
  const killed = new Set(results.filter((r) => r.outcome === 'killed').map(mutantKey));
  return results.filter(
    (r) =>
      !isTimeUpResult(r) &&
      !(r.outcome === 'survived' && late.has(mutantKey(r)) && !killed.has(mutantKey(r))),
  );
}

const spanOf = (ms: number): string =>
  ms < 1000
    ? `${Math.round(ms)} ms`
    : ms < 60_000
      ? `${Math.round(ms / 1000)} s`
      : `${Math.round(ms / 60_000)} min`;

/** Ход очереди: задача кончилась, пока ждала, или ожидание вышло за предел — не идти. */
function admitTurn(task: LiveTask, waitedMs: number, limitMs: number): string | null {
  if (task.state.ended !== null) return `task ended (${task.state.ended}) while queued for L4`;
  if (waitedMs > limitMs)
    return `waited ${spanOf(waitedMs)} in the L4 queue (limit ${spanOf(limitMs)})`;
  return null;
}

const segments = (path: string): string[] => path.split('/').slice(0, -1);
const shared = (a: string[], b: string[]): number => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
};

export interface L4Budget {
  /** Строки правки без тестов, что в предел не вошли. */
  added: AddedLine[];
  /** Мутантов на план: строк плана (мутант × прогоняемый тест) не больше `L4_ROW_CAP`. */
  cap: number;
  /** Тесты сверх предела: не прогоняются, названы фактом. */
  dropped: string[];
}

/**
 * Бюджет L4: строк плана — не больше `L4_ROW_CAP`. Считаются только тесты, чей пакет vitest
 * прогонит (`runnable`): тест пакета без vitest строк не стоит и предел другим не урезает. Тестов
 * больше предела — мутант один, а прогоняются тесты, ближе всех по каталогу к изменённому коду;
 * прочие названы, не прогнаны. Выживший тогда судится по прогнанным — отказ на безопасной стороне.
 */
export function l4Budget(
  added: readonly AddedLine[],
  runnable: (spec: string) => boolean,
): L4Budget {
  const specs = [...new Set(added.map((a) => a.file))].filter(
    (f) => VITEST_SPEC.test(f) && runnable(f),
  );
  const code = [...new Set(added.map((a) => a.file))]
    .filter((f) => !VITEST_SPEC.test(f))
    .map(segments);
  const near = (spec: string): number => Math.max(0, ...code.map((c) => shared(c, segments(spec))));
  const ranked = specs
    .map((spec, i) => ({ spec, i, near: near(spec) }))
    .sort((a, b) => b.near - a.near || a.i - b.i);
  const dropped = new Set(ranked.slice(L4_ROW_CAP).map((r) => r.spec));
  // Сверх предела мутант один в любом случае: floor(предел / тестов) там уже 0 или 1.
  return {
    added: added.filter((a) => !dropped.has(a.file)),
    cap: Math.min(
      MAX_DIFF_MUTANTS,
      Math.max(1, Math.floor(L4_ROW_CAP / Math.max(1, specs.length))),
    ),
    dropped: specs.filter((s) => dropped.has(s)),
  };
}

export interface MutateRung {
  facts: Record<string, unknown>;
  refusal?: Extract<HookVerdict, { ok: false }>;
}

const refuse = (reason: string): MutateRung => ({
  facts: { mutate: 'refused' },
  refusal: { ok: false, stop: 'step', code: 'delegated-weak-test', reason },
});

/**
 * Сбой прогона мутантов → итог ступени. «Занято» (другой прогон процесса или дерева, файлы не
 * тронуты) — делегат ни при чём: факт «не прогнана». Прочие отказы мутатора (журнал не читается,
 * файл не вернулся) и любые иные сбои — копия могла остаться подменённой: отказ, кусок переделывает D.
 */
export function mutatorFailure(error: unknown): MutateRung {
  if (error instanceof MutateRefusal && error.busy)
    return { facts: { mutate: `not run: ${error.message}` } };
  const text = error instanceof Error ? error.message : String(error);
  return refuse(`delegate tests not checked by mutants (L4): ${text}`);
}

/**
 * L4 над копией шага, отданного делегату. Сбой git или мутатора — отказ с причиной: ступень не
 * зелёная. Пакеты тестов идут по одному; пакет, что не прогнался (vitest не найден, ход не допущен),
 * назван в фактах (`notRun`), а итог прогнанных пакетов судится как обычно: выживший или красный без
 * мутации в одном пакете — отказ, даже если другой не прогнался.
 */
export async function delegatedMutateRung(
  task: LiveTask,
  s: StepCtx,
  deps: {
    now?: () => number;
    pollMs?: number;
    waitLimitMs?: number;
    /** Срок всей ступени на ходу, мс (`L4_RUN_BUDGET_MS`) и его часы (по умолчанию `Date.now`). */
    budgetMs?: number;
    budgetNow?: () => number;
    /**
     * Прогон теста пакета; по умолчанию vitest пакета (граница процесса). `limitMs` — предел
     * следующего прогона: меньший из предела одного прогона и остатка срока ступени (F-210).
     */
    runnerFor?: (entry: string, pkg: string, limitMs: () => number) => TestRunner;
  } = {},
): Promise<MutateRung> {
  if (!s.copyDir) return { facts: {} };
  const copyDir = s.copyDir;
  const base = copyBaseOf(task, s.unitId);
  if (typeof base !== 'string') return { facts: { mutate: `not run: ${base.unknown}` } };
  let added: AddedLine[];
  let skipped: string[];
  try {
    ({ added, skipped } = await addedSinceBase(copyDir, base));
  } catch (error) {
    return refuse(`delegate tests not checked by mutants (L4): ${String(error)}`);
  }
  const budget = l4Budget(added, (spec) => findVitestEntry(packageOf(copyDir, spec)) !== undefined);
  const cap = budget.cap;
  const plan = planFromAdded(budget.added, cap, (file) => {
    const body = readBytesSync(join(copyDir, file));
    return 'value' in body ? body.value.toString('utf8') : undefined;
  });
  // Непрочитанный новый файл — не «тестов нет»: факт называет его, а не отсутствие (F-47).
  const nothing = (why: string): MutateRung => ({
    facts: { mutate: skipped.length > 0 ? `not run: ${skipped.join('; ')}` : why },
  });
  if (plan.specs.length === 0) return nothing('no delegate vitest tests');
  if (plan.rows.length === 0) return nothing('no mutable code line among the delegate lines');
  // Пакет теста без vitest (F-98): мутант кода ЭТОГО пакета судится только его тестами — тест другого
  // пакета с чужим кодом ничего не утверждает, и «выживший» был бы ложным отказом. Такой пакет назван.
  const noVitest = new Set(
    plan.specs
      .map((spec) => packageOf(copyDir, spec))
      .filter((p) => findVitestEntry(p) === undefined),
  );
  // Пакет кода без vitest, спеки которого в нём нет, а тест лежит в другом (F-214), судится так же:
  // чужой тест ничего об этом коде не утверждает.
  const withoutOwnVitest = (pkg: string): boolean =>
    noVitest.has(pkg) ||
    (pathExists(join(pkg, 'package.json')) && findVitestEntry(pkg) === undefined);
  const crossJudged = (row: MutantPlanRow): boolean => {
    const codePkg = packageOf(copyDir, row.file);
    return withoutOwnVitest(codePkg) && codePkg !== packageOf(copyDir, row.spec);
  };
  const groups = new Map<string, MutantPlanRow[]>();
  for (const row of plan.rows) {
    if (crossJudged(row)) continue;
    const pkg = packageOf(copyDir, row.spec);
    groups.set(pkg, [...(groups.get(pkg) ?? []), row]);
  }
  const results: MutantResult[] = [];
  const notRun: string[] =
    budget.dropped.length > 0
      ? [
          `${budget.dropped.length} tests over the row cap ${L4_ROW_CAP}: ${budget.dropped.join(', ')}`,
        ]
      : [];
  notRun.push(...skipped);
  let queuedMs = 0;
  // Ворота спрашиваются и пока ход ждёт — в факт идёт последнее ожидание хода, не сумма опросов.
  // Предел ожидания — один на ход делегата: ожидания пакетов, отстоявших раньше, идут в счёт
  // следующего, иначе каждый пакет заново ждал бы полный предел.
  let waited: number;
  const gate: TurnGate = {
    now: deps.now,
    pollMs: deps.pollMs,
    admit: (waitedMs) => {
      waited = waitedMs;
      return admitTurn(task, queuedMs + waitedMs, deps.waitLimitMs ?? L4_WAIT_LIMIT_MS);
    },
  };
  let mutatorRefusal: MutateRung | undefined;
  const budgetMs = deps.budgetMs ?? L4_RUN_BUDGET_MS;
  const budgetClock = budgetOf(deps.budgetNow ?? Date.now, budgetMs);
  let timeUpRows = 0;
  for (const [pkg, rows] of groups) {
    const entry = findVitestEntry(pkg);
    if (entry === undefined) {
      notRun.push(`vitest not found from ${pkg}`);
      continue;
    }
    waited = 0;
    try {
      let limit = L4_RUN_TIMEOUT_MS;
      const given = deps.runnerFor?.(entry, pkg, () => limit);
      const runner = budgetClock.wrap((limitMs) => {
        limit = limitMs;
        return given ?? vitestRunner({ entry, cwd: pkg, timeoutMs: limitMs });
      });
      budgetClock.enter();
      const got = await runPlanInTurn(rows, { root: copyDir, runner }, gate);
      // Ряды за сроком (F-192) помечены структурно: «не прогнан по времени» — не выживший и не красный.
      const late = got.filter(isTimeUpResult);
      results.push(...got);
      timeUpRows += late.length;
      if (late.length > 0)
        notRun.push(`${late.length} rows of ${pkg}: ${TIME_UP} (L4 budget ${spanOf(budgetMs)})`);
    } catch (error) {
      const failed = mutatorFailure(error);
      if (failed.refusal) {
        // Копия могла остаться подменённой — дальше не идти; находки прогнанных пакетов — в причине.
        mutatorRefusal = failed;
        queuedMs += waited;
        break;
      }
      notRun.push(String(failed.facts.mutate).replace(/^not run: /, ''));
    }
    queuedMs += waited;
  }
  // Факты очереди и пропусков — при любом итоге: ожидание дольше секунды и непрогнанные пакеты.
  const extra: Record<string, unknown> = {
    ...(queuedMs >= 1000 ? { queuedMs } : {}),
    ...(cap < MAX_DIFF_MUTANTS ? { mutantCap: cap } : {}),
  };
  const judged = withoutLate(results);
  const verdict = judgeDiffMutants(plan, judged);
  const findings = [
    ...verdict.baselineRed.map((r) => `delegate test ${r.spec} red without a mutant: ${r.detail}`),
    ...verdict.survived
      .slice(0, SHOWN)
      .map(
        (m) => `mutant ${m.key} \`${m.from.trim()}\` → \`${m.to.trim()}\` survived: ${m.detail}`,
      ),
  ];
  const signal = (): void => {
    task.append({
      kind: 'signal',
      actor: 'core',
      unitId: s.unitId,
      stepId: s.stepId,
      data: {
        signal: WEAK_TEST_SIGNAL,
        severity: 'warn',
        subject: s.unitId,
        detail: findings.join('\n'),
      },
    });
  };
  if (mutatorRefusal?.refusal) {
    // Сбой мутатора в позднем пакете не прячет находки пакетов, прогнанных до него: причина — обе.
    if (findings.length > 0) signal();
    return {
      facts: { ...mutatorRefusal.facts, ...extra },
      refusal: {
        ...mutatorRefusal.refusal,
        reason: [mutatorRefusal.refusal.reason, ...findings].join('; '),
      },
    };
  }
  if (noneApplied(verdict)) {
    const why = [
      ...notRun,
      ...(judged.length > 0 || notRun.length === 0 ? ['no mutant applied'] : []),
    ];
    return {
      facts: { mutate: `not run: ${why.join('; ')}`, mutants: plan.mutants.length, ...extra },
    };
  }
  const facts = {
    mutate:
      verdict.survived.length > 0 || verdict.baselineRed.length > 0
        ? 'red'
        : timeUpRows > 0 || skipped.length > 0
          ? 'partial'
          : 'green',
    mutants: plan.mutants.length,
    killed: verdict.killed,
    survived: verdict.survived.length,
    ...(notRun.length > 0 ? { notRun } : {}),
    ...extra,
  };
  if (findings.length === 0) return { facts };
  signal();
  return {
    facts,
    refusal: {
      ok: false,
      stop: 'step',
      code: 'delegated-weak-test',
      reason: `delegate tests (L4, ${plan.specs.filter((spec) => !noVitest.has(packageOf(copyDir, spec))).join(', ')}): ${findings.join('; ')}`,
    },
  };
}
