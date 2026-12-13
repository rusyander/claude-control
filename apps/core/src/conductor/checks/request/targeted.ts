import type {
  CheckAnswer,
  CheckEntry,
  CheckRecord,
  CheckRegistry,
  CheckRequest,
  Verdict,
} from '@agentdeck/contracts/core/records';
import { currentOs, type OsKind } from '../../../platform/os-kind.ts';
import { afterRecord, retryEntry } from '../../../verifier/flaky/index.ts';
import { argvFor } from '../../../verifier/run/argv.ts';
import type { FlakyPlan } from '../../../verifier/flaky/flaky.types.ts';
import { covers } from '../../../verifier/key/index.ts';
import { quarantineNote } from './flaky.ts';
import { flagLike } from './helpers.ts';
import { move, requested } from './journal.ts';
import type { Gathered, Held, ServiceState } from './request.types.ts';
import { runOnce, type RetryTarget } from './run-once.ts';

type Failing = CheckRecord['failing'];

/**
 * Пакеты повтора (F10 c): шаблон повтора по пакетам (`retry.units`) идёт в пакете упавшего теста —
 * тесты делятся по единице, чей каталог держит файл (самый длинный). Тест без файла или в единице вне
 * `units` не повторяется — его называет ответ. Без `units` — одна группа, argv как у прежнего повтора.
 * Тот же раздел — у повтора на дереве базы (F12, `conductor/outcomes/base-retry.ts`).
 */
export function retryGroups(
  registry: CheckRegistry['units'],
  entry: CheckEntry,
  targets: Failing,
): { groups: { target?: RetryTarget; tests: Failing }[]; skipped: Failing } {
  const units = entry.filter === undefined ? entry.retry?.units : undefined;
  if (!units) return { groups: targets.length > 0 ? [{ tests: targets }] : [], skipped: [] };
  const owner = (file: string | undefined): string | undefined => {
    if (file === undefined) return undefined;
    let best: { unit: string; len: number } | undefined;
    for (const [unit, u] of Object.entries(registry)) {
      const dir = u.paths[0];
      if (dir === undefined || !covers(dir, file)) continue;
      if (!best || dir.length > best.len) best = { unit, len: dir.length };
    }
    return best?.unit;
  };
  const by = new Map<string, Failing>();
  const skipped: Failing = [];
  for (const t of targets) {
    const u = owner(t.file);
    if (u === undefined || !units.includes(u)) skipped.push(t);
    else by.set(u, [...(by.get(u) ?? []), t]);
  }
  const groups = [...by].map(([unit, tests]) => ({
    target: {
      unit,
      unitDir: (registry[unit]?.paths[0] ?? '').replace(/\/+$/, ''),
      files: [...new Set(tests.flatMap((t) => (t.file === undefined ? [] : [t.file])))],
    },
    tests,
  }));
  return { groups, skipped };
}

/**
 * Предел командной строки повтора (F11 rr-s-01): `pnpm` на Windows — `pnpm.cmd`, его строку режет
 * cmd.exe на 8191 знаке («слишком длинная командная строка», раннер не стартует); запас — под
 * кавычки обёртки. Вне Windows предел — длина одного аргумента (128 КБ у Linux), и это `-t`.
 * На Windows предел мерится по экранированной строке cmd.exe (`cmdLineLength`), не по сырому argv.
 */
export function argvBudget(os: OsKind = currentOs()): number {
  return os === 'win32' ? 7500 : 100_000;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Консервативная мера строки cmd.exe, когда раннер идёт через `.cmd`-шим (`pnpm exec vitest` →
 * `node_modules/.bin/vitest.cmd`): cross-spawn (он зашит в pnpm) берёт каждый аргумент в кавычки и
 * ставит `^` перед каждым метасимволом cmd (пробел, `|`, `>`, `(`, `)`, `,` …), у `.bin`-шима — дважды.
 * Длина по сырому argv недооценивала такую строку в 1.2–1.6 раза: 48 имён сырых 7427 знаков стали
 * 11895 и отказали «Слишком длинная командная строка» (rr-l-01 real2, D1). Мера — дважды экранированные
 * аргументы без пути самого шима: предел режет строку шима с одним экранированием, и запас двойного
 * его покрывает; ошибка в сторону более мелких кусков безвредна.
 */
export function cmdLineLength(argv: readonly string[]): number {
  const quote = (a: string): string =>
    `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
      .replace(CMD_META, '^$1')
      .replace(CMD_META, '^$1');
  return argv.map(quote).join(' ').length;
}

/**
 * Группа повтора кусками под предел строки: тесты идут по порядку, кусок закрывается, когда
 * следующий тест вывел бы строку команды за предел (Windows — экранированная форма cmd.exe, иначе
 * argv как есть); файлы куска — только его тестов. Тест, что один не влезает, не повторяется — его
 * называет ответ.
 */
export function chunked(
  entry: CheckEntry,
  unit: string,
  group: { target?: RetryTarget; tests: Failing },
  budget: number,
  os: OsKind = currentOs(),
): { groups: { target?: RetryTarget; tests: Failing }[]; over: Failing } {
  const run = retryEntry(entry);
  const shape = (tests: Failing): { target?: RetryTarget; tests: Failing } =>
    group.target
      ? {
          target: {
            ...group.target,
            files: [...new Set(tests.flatMap((t) => (t.file === undefined ? [] : [t.file])))],
          },
          tests,
        }
      : { tests };
  const fits = (tests: Failing): boolean => {
    const { target } = shape(tests);
    const { argv } = argvFor(run, {
      unit: target?.unit ?? unit,
      selection: tests.map((t) => t.name),
      base: null,
      files: target?.files ?? [],
      ...(target?.unitDir !== undefined ? { unitDir: target.unitDir } : {}),
    });
    return (os === 'win32' ? cmdLineLength(argv) : argv.join(' ').length) <= budget;
  };
  const groups: { target?: RetryTarget; tests: Failing }[] = [];
  const over: Failing = [];
  let open: Failing = [];
  for (const t of group.tests) {
    if (fits([...open, t])) {
      open = [...open, t];
      continue;
    }
    if (open.length > 0) groups.push(shape(open));
    open = [];
    if (fits([t])) open = [t];
    else over.push(t);
  }
  if (open.length > 0) groups.push(shape(open));
  return { groups, over };
}

interface Last {
  recordId: string | null;
  checkRunId: string;
  verdict: Verdict;
  exit: number | null;
}

/**
 * Повтор дельты, что попросил итог (F10, 04:60-61): ровно названные тесты красной записи `of`, ≤2
 * повтора на группу, тем же ключом. Зелёный повтор — карантин только доказанных тестов и БЕЗ вывода
 * `pass-flaky` на единицу: её остальные красные (старые, красные и на базе) этим не доказаны — класс
 * решает compose по записям повторов. Красный — ничего в карантин.
 */
export async function targetedChain(
  s: ServiceState,
  req: CheckRequest,
  g: Gathered,
  entry: CheckEntry,
  unit: string,
  of: string,
  names: readonly string[],
  held: Held,
): Promise<CheckAnswer> {
  const { deps } = s;
  const store = 'value' in g.store ? g.store.value : null;
  const original = ('value' in g.records ? g.records.value : []).find((r) => r.id === of);
  const targets = (original?.failing ?? []).filter((t) => names.includes(t.name));
  const packaged = retryGroups('value' in g.registry ? g.registry.value.units : {}, entry, targets);
  const skipped = packaged.skipped;
  const budget = argvBudget();
  const pieces = packaged.groups.map((gr) => chunked(entry, unit, gr, budget));
  const groups = pieces.flatMap((p) => p.groups);
  const over = pieces.flatMap((p) => p.over);
  const notes: string[] = [];
  if (skipped.length > 0)
    notes.push(
      `not retried (no package of the retry template): ${skipped.map((t) => t.name).join('; ')}`,
    );
  if (over.length > 0)
    notes.push(
      `not retried (command line over ${budget} chars for one test): ${over.map((t) => t.name).join('; ')}`,
    );
  skipped.push(...over);
  let last: Last | null = null;
  const red: Failing = [...skipped];
  let first = true;
  for (const group of groups) {
    if (!original || !store || !('value' in g.key)) break;
    const history: CheckRecord[] = [{ ...original, failing: group.tests }];
    let plan: FlakyPlan | null = { kind: 'retry', of, tests: group.tests, attempt: 1 };
    while (plan?.kind === 'retry') {
      if (plan.tests.some((t) => flagLike(t.name))) break;
      const runId = first ? held.checkRunId : deps.newId();
      if (!first) {
        requested(s, req, entry, unit, g.key.value.key, 'retry', runId, held.checkRunId);
        move(s, req, runId, 'lease', 'queued', 'leased');
      }
      first = false;
      const out = await runOnce(
        s,
        req,
        g,
        entry,
        unit,
        'retry',
        plan.tests.map((t) => t.name),
        { ...held, checkRunId: runId },
        group.target,
      );
      last = {
        recordId: out.recordId,
        checkRunId: runId,
        verdict: out.verdict,
        exit: out.result.exit,
      };
      if (out.note) notes.push(out.note);
      const rec = out.recordId === null ? null : store.record(out.recordId);
      if (!rec || !('value' in rec)) {
        plan = null;
        break;
      }
      plan = afterRecord(rec.value, entry, history);
      history.push(rec.value);
    }
    if (plan?.kind === 'pass-flaky')
      notes.push(
        quarantineNote(s, req, group.tests.map((t) => t.name).join('; '), plan.quarantine),
      );
    else red.push(...group.tests);
  }
  if (first) {
    // Повторять нечего (нет записи, все тесты вне пакетов повтора): заведённый прогон снят.
    move(s, req, held.checkRunId, 'abort', 'leased', 'aborted');
    notes.push(`delta retry of ${of}: nothing to retry`);
  }
  const green = red.length === 0 && last !== null;
  // Красная группа раньше зелёной — ответ красный, хотя последний прогон зелёный.
  const own = last && last.verdict.kind !== 'pass' ? last : null;
  return {
    kind: 'ran',
    recordId: last?.recordId ?? null,
    checkRunId: last?.checkRunId ?? held.checkRunId,
    verdict: green ? { kind: 'pass' } : (own?.verdict ?? { kind: 'fail', reason: 'red' }),
    exit: green ? 0 : (own?.exit ?? 1),
    failing: red,
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  };
}
