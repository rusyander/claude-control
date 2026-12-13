import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CheckRecord, RecordId } from '@agentdeck/contracts/core/records';
import { lowerSameLength } from '../../lib/lower-same-length.ts';
import { currentOs } from '../../platform/os-kind.ts';
import { pathFlavour } from '../../platform/paths.ts';

/**
 * Файлы, которые красный назвал в своём выводе (ts-l-03 D7, часть b), и свежесть записей ключа
 * по ним (`freshRecords`). Ключ от истории не зависит: он один и тот же у копии и базы, у
 * решения и у сборки итога — меняется только то, какие записи под ним ещё в силе.
 */

/** Сколько путей из одного вывода берётся: лог в 2 МБ не превращается в тысячи чтений. */
export const NAMED_CAP = 64;

// Путь с расширением: абсолютный (`C:\…`, `/…`) или относительный; хвост `:1:2` / `(1,2)` срезается.
// `~` — короткие имена Windows (`RUSYAN~1`) в путях временных каталогов. Квантификаторы ограничены:
// у `[\w.@+~-]+` нет левой границы и он перекрывается с `\.`, и на длинном токене без расширения
// (base64 в диффе ассерта, `----`) безграничный разбор шёл за квадратичное время и держал цикл
// событий ядра секундами (на 40 тыс. знаков 1,3–13 с). Сегмент длиннее 255 знаков — не имя файла.
// Левая граница (F-68): путь начинается не внутри слова — иначе каждое место длинного токена было
// началом новой попытки, и 2 МБ base64 без единого пути разбирались 104 с, один токен — 2,7 с.
const PATH_SOURCE =
  /(?<![\w.@+~-])(?:[A-Za-z]:[\\/]|[\\/])?[\w.@+~-]{1,255}(?:[\\/][\w.@+~-]{1,255}){0,63}\.[A-Za-z0-9]{1,8}\b/
    .source;

// Разбор без перебора каждого места вывода (F-68, раунд 2) — тот же ответ, что `matchAll(PATH)`:
// - путь состоит только из знаков `RUN`, поэтому совпадение не пересекает границу такого отрезка,
//   а граница слева и `\b` справа на краю отрезка ведут себя как в целом выводе;
// - путь без точки не бывает: отрезок без `.` (base64, `----`) пропускается целиком;
// - начать путь можно лишь там, где пропускает левая граница: в начале отрезка и за `\`, `/`, `:`;
// - от начала до точки расширения не больше `MAX_SPAN` знаков (3 + 255 + 63 × 256): начало,
//   от которого до ближайшей точки дальше, не проверяется.
const RUN = /[\w.@+~\\/:-]+/g;
const MAX_SPAN = 3 + 255 + 63 * 256;
/** Сколько проверок начала между точками, где асинхронный разбор может уступить цикл. */
const STEP = 256;

const isSep = (code: number): boolean => code === 47 || code === 92 || code === 58;

/** Ближайшее допустимое начало пути в отрезке `run` не раньше `q`. */
function startFrom(run: string, q: number): number {
  if (q === 0) return 0;
  for (let i = q - 1; i < run.length; i += 1) if (isSep(run.charCodeAt(i))) return i + 1;
  return run.length;
}

/**
 * Токены-пути вывода по порядку; `null` — место, где разбор может уступить цикл ядра. Экспорт —
 * для сверки с `matchAll` прежней регулярки в тесте, барабан `index.ts` его не несёт.
 */
export function* pathTokens(log: string): Generator<string | null> {
  const at = new RegExp(PATH_SOURCE, 'y');
  let steps = 0;
  for (const m of log.matchAll(RUN)) {
    if (++steps % STEP === 0) yield null;
    const run = m[0];
    let dot = run.indexOf('.');
    let p = 0;
    while (dot >= 0 && p < run.length) {
      if (++steps % STEP === 0) yield null;
      if (dot < p) {
        dot = run.indexOf('.', p);
        continue;
      }
      if (dot - p > MAX_SPAN) {
        p = startFrom(run, dot - MAX_SPAN);
        continue;
      }
      at.lastIndex = p;
      const hit = at.exec(run);
      if (hit) {
        yield hit[0];
        p = startFrom(run, at.lastIndex);
      } else p = startFrom(run, p + 1);
    }
  }
}

/** Сборщик путей копии из токенов: правила те же у синхронного и асинхронного разбора. */
function pathCollector(top: string, cwd: string, win32: boolean) {
  const out = new Set<string>();
  // Правила путей — той ОС, что писала вывод, а не той, где идёт разбор (тесты на Linux).
  const p = pathFlavour(win32 ? 'win32' : 'linux');
  const root = p.resolve(top);
  return {
    full: (): boolean => out.size >= NAMED_CAP,
    add(token: string): void {
      if (token.includes('*') || /^\d/.test(token)) return;
      // POSIX: `\` — не разделитель, путь с ним — не путь копии.
      if (!win32 && token.includes('\\')) return;
      const abs = p.isAbsolute(token) ? p.resolve(token) : p.resolve(root, cwd, token);
      const rel = win32 ? relativeCaseless(root, abs) : p.relative(root, abs);
      // Выход из корня — сегмент `..` целиком; имя вроде `..x/a.ts` — обычный путь внутри.
      if (rel === null || rel === '' || isParentRel(rel) || p.isAbsolute(rel)) return;
      out.add(rel.split(/[\\/]/).join('/'));
    },
    done: (): string[] => [...out].sort(),
  };
}

/**
 * Пути внутри копии `top`, названные выводом `log` (через `/`, от корня копии). Относительный
 * путь читается от каталога проверки `cwd` (от корня, через `/`). Вне копии, `..`, `*` — мимо.
 * Регистр корня копии на win32 не различается.
 */
export function namedPaths(
  log: string,
  top: string,
  cwd: string,
  win32 = currentOs() === 'win32',
): string[] {
  const c = pathCollector(top, cwd, win32);
  for (const token of pathTokens(log)) {
    if (c.full()) break;
    if (token !== null) c.add(token);
  }
  return c.done();
}

/** Сколько миллисекунд асинхронный разбор держит цикл подряд, прежде чем уступить его. */
export const SLICE_MS = 8;

/**
 * `namedPaths`, уступающий цикл ядра каждые `SLICE_MS`: вывод в 2 МБ разбирается между другими
 * делами ядра, а не вместо них. Текст не обрезается — пропущенный путь дал бы повтор устаревшей
 * записи. `now` — часы среза; тест подставляет свои, не трогая общие `performance.now` (ими меряет
 * и сам прогон тестов, F-66 r3).
 */
export async function namedPathsAsync(
  log: string,
  top: string,
  cwd: string,
  win32 = currentOs() === 'win32',
  now: () => number = () => performance.now(),
): Promise<string[]> {
  const c = pathCollector(top, cwd, win32);
  let slice = now();
  for (const token of pathTokens(log)) {
    if (c.full()) break;
    if (token !== null) c.add(token);
    else if (now() - slice > SLICE_MS) {
      await new Promise<void>((done) => setImmediate(done));
      slice = now();
    }
  }
  return c.done();
}

const isParentRel = (rel: string): boolean =>
  rel === '..' || rel.startsWith('../') || rel.startsWith('..\\');

/**
 * `relative` без учёта регистра корня (win32): путь внутри — в своём регистре, иначе `null`.
 * Нижний регистр — без смены длины (`lowerSameLength`): смещения корня в исходной строке те же.
 */
function relativeCaseless(root: string, abs: string): string | null {
  const r = lowerSameLength(root);
  const a = lowerSameLength(abs);
  if (!a.startsWith(r)) return null;
  const rest = abs.slice(root.length);
  if (rest !== '' && !/^[\\/]/.test(rest)) return null;
  return rest.replace(/^[\\/]+/, '');
}

/** Чтения свежести: вывод записи, спрятанные git пути, время правки файла копии. */
export interface FreshDeps {
  log(id: RecordId): Fact<string>;
  /**
   * Какие из путей git не берёт в дерево. Синхронный вход git не ждёт: ответ готов заранее или
   * «не узнано»; ждущий git — `FreshDepsAsync` с `checkIgnored` (`platform/git/ignored.ts`).
   * Не узнано — все пути считаются спрятанными.
   */
  ignored(paths: readonly string[]): Fact<string[]>;
  /**
   * Последняя смена по пути от корня копии (`modifiedAtSync`: файла нет — время каталога над ним,
   * не выше первого сегмента); не узнано — `null`, граница тогда бесконечна; `undefined` — ни одного
   * существующего сегмента ниже корня: границы нет, если имени и при красном не было в копии
   * (`namedPresent`); было — берётся время корня (`COPY_ROOT_REL`).
   */
  modifiedAt(rel: string): number | null | undefined;
}

/**
 * Записи ключа, которые ещё описывают файлы, названные последним красным (ts-l-03 D7 b). Файл
 * под `.gitignore` (сгенерированный код) не входит в дерево ключа — и не должен: иначе каждая
 * сборка сдвигала бы ключ. Но красный по такому файлу повторялся вечно: правка или удаление
 * файла ключ не сдвигали. Поэтому граница свежести — самая поздняя смена спрятанного файла,
 * названного последним красным ключа (удалённого — смена его каталога): запись, чей прогон
 * кончился раньше, отбрасывается — и красная, и зелёная, — и решение прогоняет проверку заново.
 * Вывод не прочитан или спрятанного не названо — записи как есть.
 */
export function freshRecords(
  records: readonly CheckRecord[],
  top: string,
  deps: FreshDeps,
): CheckRecord[] {
  const named = namedByRed(records, top, deps.log);
  return named
    ? byEdge(records, named, deps.ignored(named), deps.modifiedAt, presentOf(records, top))
    : [...records];
}

/** Чтения свежести, где ответ git приходит без ожидания на цикле ядра (F-61/F-68). */
export interface FreshDepsAsync extends Omit<FreshDeps, 'ignored'> {
  ignored(paths: readonly string[]): Promise<Fact<string[]>>;
}

/**
 * `freshRecords`, не держащий цикл ядра: вывод красного разбирается с уступками
 * (`namedPathsAsync`), процесс `git check-ignore` ждётся асинхронно. Время правки читается после
 * ответа git — граница не старше самого чтения.
 */
export async function freshRecordsAsync(
  records: readonly CheckRecord[],
  top: string,
  deps: FreshDepsAsync,
): Promise<CheckRecord[]> {
  const named = await namedByRedAsync(records, top, deps.log);
  return named
    ? byEdge(records, named, await deps.ignored(named), deps.modifiedAt, presentOf(records, top))
    : [...records];
}

// Разбор вывода — по содержимому (sha вывода в записи) и корню копии: вывод записи пишется
// один раз, и одни и те же байты дают одни и те же пути (F-68).
const NAMED_MEMO = new Map<string, readonly string[]>();
const NAMED_MEMO_CAP = 256;

function remember(memo: string | undefined, named: readonly string[]): void {
  if (memo === undefined) return;
  if (NAMED_MEMO.size >= NAMED_MEMO_CAP) {
    const oldest = NAMED_MEMO.keys().next();
    if (!oldest.done) NAMED_MEMO.delete(oldest.value);
  }
  NAMED_MEMO.set(memo, named);
}

/** Последний красный записей и ключ памяти разбора его вывода. */
function redOf(
  records: readonly CheckRecord[],
  top: string,
): { red: CheckRecord; memo: string | undefined } | null {
  let red: CheckRecord | undefined;
  for (const r of records)
    if (r.verdict.kind === 'fail' && (!red || r.startedAt >= red.startedAt)) red = r;
  if (!red) return null;
  const sha = (red.log as CheckRecord['log'] | undefined)?.sha;
  return { red, memo: sha === undefined ? undefined : `${top}\0${sha}` };
}

/**
 * Пути, названные последним красным `records` (через `/`, от корня копии `top`). `null` — записи
 * в силе как есть: красного нет, его вывод не прочитан или путей в нём нет. Вывод не прочитан —
 * не запоминается: следующее чтение попробует снова. Относительный путь читается от корня копии:
 * каталог проверки дороге хранилища не известен.
 */
export function namedByRed(
  records: readonly CheckRecord[],
  top: string,
  log: FreshDeps['log'],
): readonly string[] | null {
  const found = redOf(records, top);
  if (!found) return null;
  let named = found.memo === undefined ? undefined : NAMED_MEMO.get(found.memo);
  if (named === undefined) {
    const text = log(found.red.id);
    if (!('value' in text)) return null;
    named = namedPaths(text.value, top, '');
    remember(found.memo, named);
  }
  return named.length === 0 ? null : named;
}

/** `namedByRed` с разбором, уступающим цикл ядра (`namedPathsAsync`). */
export async function namedByRedAsync(
  records: readonly CheckRecord[],
  top: string,
  log: FreshDeps['log'],
): Promise<readonly string[] | null> {
  const found = redOf(records, top);
  if (!found) return null;
  let named = found.memo === undefined ? undefined : NAMED_MEMO.get(found.memo);
  if (named === undefined) {
    const text = log(found.red.id);
    if (!('value' in text)) return null;
    named = await namedPathsAsync(text.value, top, '');
    remember(found.memo, named);
  }
  return named.length === 0 ? null : named;
}

/**
 * Сам корень копии для `FreshDeps.modifiedAt` (`modifiedAtSync(repo, '.')`): граница для имени,
 * что лежало при красном и пропало, а каталога над ним в копии уже нет.
 */
export const COPY_ROOT_REL = '.';

/**
 * Записи, чей прогон кончился не раньше самой поздней смены спрятанного из `named`. `present` —
 * имена, что лежали в копии к концу красного (`CheckRecord.namedPresent`).
 */
function byEdge(
  records: readonly CheckRecord[],
  named: readonly string[],
  hidden: Fact<string[]>,
  modifiedAt: FreshDeps['modifiedAt'],
  present: ReadonlySet<string>,
): CheckRecord[] {
  const blind = 'value' in hidden ? hidden.value : named;
  let edge = -Infinity;
  for (const rel of blind) {
    let at = modifiedAt(rel);
    if (at === undefined) {
      // Не файл копии (слово из названия теста): время корня копии шум, не граница. Но имя, что
      // при красном лежало, а ни одного его сегмента нет, удалено: удаление двигает время корня,
      // и запись старше него не доживает; новее — доживает (без этого прогон после удаления сам
      // бы вечно считался устаревшим).
      if (!present.has(rel)) continue;
      at = modifiedAt(COPY_ROOT_REL) ?? null;
    }
    // `null` — не прочитано: граница бесконечна.
    edge = Math.max(edge, at ?? Infinity);
  }
  return records.filter((r) => r.startedAt + r.ms >= edge);
}

/** Имена, что лежали в копии к концу последнего красного; у записи без поля — ни одного. */
function presentOf(records: readonly CheckRecord[], top: string): ReadonlySet<string> {
  return new Set(redOf(records, top)?.red.namedPresent ?? []);
}
