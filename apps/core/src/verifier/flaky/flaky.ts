import type { CheckEntry, CheckRecord, QuarantineEntry } from '@agentdeck/contracts/core/records';
import { fileLevel, sameTest } from '../red/test-path.ts';
import type { FlakyPlan } from './flaky.types.ts';

/**
 * Флаки и карантин (G4, D§3.7, 04:60-61, P38 флаки-половина, P75). Повторяются ТОЛЬКО упавшие
 * тесты (никогда весь набор ради одного теста, F20) и только у проверки-раннера тестов с фильтром;
 * детерминированные классы (static, lint, зависящие от базы) не повторяются никогда — их красный
 * повтором не лечится, а повтор прятал бы настоящий дефект. Зелёный повтор — доказанный переход:
 * `pass-flaky` с номерами повторов и карантин сразу. Два красных повтора — красный настоящий.
 */

export const MAX_RETRIES = 2;
/** Зелёных подряд, после которых тест из карантина предлагается вернуть (P75; решает человек). */
export const UNQUARANTINE_GREENS = 3;

/**
 * Можно ли повторять проверку вообще: только раннер тестов, не зависящий от базы, с узким фильтром
 * или шаблоном повтора по имени (`retry` команды CI не в штатной форме, F9).
 */
export function retryable(entry: CheckEntry): boolean {
  return (
    entry.class === 'test-runner' &&
    !entry.baseDependent &&
    (entry.filter !== undefined || entry.retry !== undefined)
  );
}

/**
 * Запись реестра, которой идёт прогон повтора: у проверки без узкого прогона шаблон повтора встаёт
 * на место фильтра — сужение argv, разбор вывода, итог раннера и «0 тестов ≠ зелёный» идут тем же
 * путём, что у узкой проверки. Основной прогон берёт запись как есть: ровно argv CI.
 */
export function retryEntry(entry: CheckEntry): CheckEntry {
  return entry.filter === undefined && entry.retry !== undefined
    ? { ...entry, filter: entry.retry }
    : entry;
}

/** Флаг перед `{tests}`, что выбирает тесты по имени (`-t`, `-g`, `-k`, `-run`), — уходит вместе с ним. */
const NAME_FLAG = /^(?:-t|--testNamePattern|--test-name-pattern|-g|--grep|-k|-run|--run)$/;

/**
 * Прогон файлов теста без фильтра имён (F12, повтор на базе): шаблон повтора без `{tests}` и его
 * флага — файл целиком, в условиях записи базы (тест, красный только в одиночку, — не нестабилен).
 * Шаблон без `{files}` (pytest по id узла, go, unittest) файл не выбирает — `null`, повтора на базе нет.
 */
export function fileRunEntry(entry: CheckEntry): CheckEntry | null {
  const run = retryEntry(entry);
  const filter = run.filter;
  if (!filter || !filter.argv.includes('{files}')) return null;
  const argv: string[] = [];
  for (const part of filter.argv) {
    if (!part.includes('{tests}')) {
      argv.push(part);
      continue;
    }
    if (part === '{tests}' && NAME_FLAG.test(argv.at(-1) ?? '')) argv.pop();
  }
  return { ...run, argv, filter: { ...filter, argv } };
}

/**
 * Какие тесты повтор доказал прошедшими. Список прошедших есть — он. Нет (раннер их не называет,
 * P50) — только зелёный повтор ОДНОГО теста: узкий зелёный засчитан лишь при ≥1 выполненном тесте
 * (`narrowVerdict`), а фильтр — имя этого теста. Несколько имён без списка — ни один не доказан.
 */
function provenBy(rec: CheckRecord, selection: CheckRecord['failing']): CheckRecord['failing'] {
  if (rec.passing !== undefined) return rec.passing;
  return rec.verdict.kind === 'pass' && selection.length === 1 ? selection : [];
}

/**
 * Разбор назвал каждый упавший тест (A1r2-F04): итог раннера сходится с числом имён. Иначе повтор
 * названных «зеленеет» при живом неназванном и уводит красный в карантин. Итога нет — тоже нет.
 */
function fullyNamed(rec: CheckRecord): boolean {
  return rec.failedCount !== undefined && rec.failedCount === rec.failing.length;
}

/**
 * После записи: `rec` — только что записанная; `history` — цепочка до неё (исходная запись
 * единицы первой, затем повторы по порядку). Не флаки-случай — null.
 */
export function afterRecord(
  rec: CheckRecord,
  entry: CheckEntry,
  history: readonly CheckRecord[],
): FlakyPlan | null {
  if (!retryable(entry)) return null;
  if (rec.grade !== 'retry') {
    if (rec.grade !== 'unit' && rec.grade !== 'narrow') return null;
    if (rec.verdict.kind !== 'fail' || rec.verdict.reason !== 'red') return null;
    // Неразобранный красный повторять нечем — фильтр без имён прогнал бы всю единицу.
    if (rec.failing.length === 0) return null;
    if (!fullyNamed(rec)) return null;
    // Красный файла целиком (импорт, хук файла, F11) по имени не выбрать: `-t` с ним прогнал бы
    // всё, а доказать переход файла повтор по именам не может — красный стоит.
    if (rec.failing.some(fileLevel)) return null;
    return { kind: 'retry', of: rec.id, tests: rec.failing, attempt: 1 };
  }
  const original = history[0];
  if (!original || original.grade === 'retry') return null;
  const retries = [...history.slice(1).map((r) => r.id), rec.id];
  if (rec.verdict.kind === 'pass') {
    // Зелёный повтор доказывает переход только тем тестам, что повторы назвали прошедшими:
    // выборка из нескольких имён «зеленеет», даже если одно имя не совпало ни с чем. Недоказанный
    // повтор — красный, ничего в карантин.
    const chain = [...history.slice(1), rec];
    const named = chain.flatMap((r, i) => provenBy(r, (chain[i - 1] ?? original).failing));
    if (!original.failing.every((t) => named.some((p) => sameTest(p, t))))
      return { kind: 'red', of: original.id, retries };
    return {
      kind: 'pass-flaky',
      of: original.id,
      retries,
      quarantine: original.failing.map((t) => ({
        test: t.name,
        ...(t.file !== undefined ? { file: t.file } : {}),
        checkId: original.checkId,
        since: rec.id,
        greensInRow: 0,
      })),
    };
  }
  // Повтор без вердикта (прерван, стенд) — не красный и не переход: решает вызывающий.
  if (rec.verdict.kind !== 'fail') return null;
  if (
    retries.length < MAX_RETRIES &&
    rec.failing.length > 0 &&
    fullyNamed(rec) &&
    !rec.failing.some(fileLevel)
  )
    return { kind: 'retry', of: original.id, tests: rec.failing, attempt: 2 };
  return { kind: 'red', of: original.id, retries };
}

/** Запись карантина как тест: тот же путь в другом файле — другой тест. */
const asTest = (q: QuarantineEntry): { name: string; file?: string } => ({
  name: q.test,
  ...(q.file !== undefined ? { file: q.file } : {}),
});

/** Добавить переход в список карантина; тест уже в карантине (та же проверка, путь и файл) не дублируется. */
export function quarantineAdd(
  entries: readonly QuarantineEntry[],
  add: readonly QuarantineEntry[],
): QuarantineEntry[] {
  const out = [...entries];
  for (const q of add)
    if (!out.some((e) => e.checkId === q.checkId && sameTest(asTest(e), asTest(q)))) out.push(q);
  return out;
}

/**
 * Тест в карантине бежит внутри каждого итога своей единицы (P75): +1 зелёный подряд — только когда
 * запись единицы назвала его прошедшим (пропущенный, переименованный, удалённый тест под зелёной
 * единицей не бежал — это не «зелёный»); красный тест — счёт с нуля. Тест без файла к единице не
 * привязать, запись без списка прошедших про тест молчит — счёт не трогается (не «зелёный» по догадке).
 */
export function noteQuarantineRun(
  entries: readonly QuarantineEntry[],
  rec: CheckRecord,
  inUnit: (file: string) => boolean,
): QuarantineEntry[] {
  if (rec.grade !== 'unit' || rec.origin !== 'core') return [...entries];
  if (rec.verdict.kind !== 'pass' && rec.verdict.kind !== 'fail') return [...entries];
  return entries.map((q) => {
    if (q.checkId !== rec.checkId) return q;
    const test = asTest(q);
    if (rec.failing.some((t) => sameTest(t, test))) return { ...q, greensInRow: 0 };
    if (q.file === undefined || !inUnit(q.file)) return q;
    if (!(rec.passing ?? []).some((t) => sameTest(t, test))) return q;
    return { ...q, greensInRow: q.greensInRow + 1 };
  });
}

export function unquarantineCandidates(entries: readonly QuarantineEntry[]): QuarantineEntry[] {
  return entries.filter((q) => q.greensInRow >= UNQUARANTINE_GREENS);
}
