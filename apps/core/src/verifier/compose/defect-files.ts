import type { CheckRecord, CompositionInput } from '@agentdeck/contracts/core/records';
import { covers } from '../key/index.ts';
import { isAbsoluteForm, sameFileTail, sameRun } from '../red/test-path.ts';
import type { Pair } from './pairs.ts';

/**
 * Файлы дефекта для подписи отказа итога: какие файлы назвать, когда красное — дельта с базой.
 * Вынесено из `compose.ts` (предел 400 строк), поведение прежнее.
 */

/** Первые три файла красного и остаток числом (подпись условия отказа не растёт со списком). */
export const filesText = (files: readonly string[]): string =>
  `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}`;

// Без регулярок: модуль решения (P32, decision-regex.test.ts) — разбор пути строковыми операциями.
const slashes = (p: string): string => {
  let s = p.split('\\').join('/');
  while (s.startsWith('./')) s = s.slice(2);
  while (s.endsWith('/')) s = s.slice(0, -1);
  return s;
};

/**
 * Файл теста из вывода раннера → путь репо, только когда он доказуем без диска. Раннер печатает от
 * своего корня: cwd проверки не корень и раннер не по пакетам — от cwd. От корня — путь репо, если он
 * под каталогом единицы реестра (как `retryGroups` находит пакет) или единиц-пакетов нет. Иначе
 * (pnpm -r и раннер по пакетам печатают от пакета, абсолютный путь) — `undefined`: догадка назвала бы
 * несуществующий файл, итог берёт строки ошибок записи.
 */
function repoFile(
  file: string,
  entry: Pair['entry'],
  units: CompositionInput['registry']['units'],
): string | undefined {
  if (isAbsoluteForm(file)) return undefined;
  const rel = slashes(file);
  const dir = slashes(entry.cwd);
  const perPackage = entry.retry?.units !== undefined || entry.filter?.filesFrom === 'unit';
  if (dir !== '' && dir !== '.' && !perPackage)
    return rel.startsWith(`${dir}/`) ? rel : `${dir}/${rel}`;
  const dirs = Object.values(units)
    .map((u) => slashes(u.paths[0] ?? ''))
    .filter((d) => d !== '' && d !== '.');
  return dirs.length === 0 || dirs.some((d) => covers(d, rel)) ? rel : undefined;
}

/**
 * Файлы дефекта по тестам (дельта с базой, красные в изменении) ВЫЧИТАНИЕМ из строк ошибок записи:
 * уходят файлы красных, общих с базой (`sameRun` в списке базы, rr-s-01: 50 файлов окружения), и
 * кадры, что печатает и красный базы (помощники стенда — rr-l-01 9f47: подпись называла
 * clean-base/live/stand, а файл теста каталога прятался в «+1»), кроме файлов самих тестов дефекта и
 * изменённых файлов. Кадры исходников и помощников, которых на базе нет, остаются — по ним суд части
 * и передача решают, чьё это (исходник части, сломавший тест соседа, — её дефект, не отложенный).
 * Файл теста дефекта, которого строки ошибок не назвали (их ≤50), добавляется, если путь репо
 * доказуем. Порядок: файлы тестов дефекта, изменённые файлы, остальное — подпись показывает три
 * первых. Дефект без тестов (обязательная по сценарию проверка) — строки ошибок как есть.
 */
export function defectFiles(
  tests: CheckRecord['failing'] | undefined,
  rec: CheckRecord,
  baseRec: CheckRecord | null,
  changed: readonly string[],
  entry: Pair['entry'],
  units: CompositionInput['registry']['units'],
): string[] | undefined {
  if (tests === undefined) return rec.located;
  const fileOf = (l: string, set: CheckRecord['failing']): boolean =>
    set.some((t) => t.file !== undefined && sameFileTail(l, t.file));
  const shared =
    baseRec?.verdict.kind === 'fail'
      ? rec.failing.filter((t) => baseRec.failing.some((b) => sameRun(b, t)))
      : [];
  const baseFrames = baseRec?.located ?? [];
  const isTest = (l: string): boolean => fileOf(l, tests);
  const isChanged = (l: string): boolean => changed.some((c) => sameFileTail(l, c));
  const kept = (rec.located ?? []).filter(
    (l) =>
      isTest(l) ||
      isChanged(l) ||
      (!fileOf(l, shared) && !baseFrames.some((b) => sameFileTail(l, b))),
  );
  const added = tests.flatMap((t) => {
    if (t.file === undefined || kept.some((l) => sameFileTail(l, t.file as string))) return [];
    const path = repoFile(t.file, entry, units);
    return path === undefined ? [] : [path];
  });
  const testFiles = [...kept.filter(isTest), ...added];
  const changedFiles = kept.filter((l) => !isTest(l) && isChanged(l));
  const rest = kept.filter((l) => !isTest(l) && !isChanged(l));
  const files = [...new Set([...testFiles, ...changedFiles, ...rest])];
  return files.length > 0 ? files : rec.located;
}
