import type { DryRef } from './dry-script.types.ts';

/**
 * Порча `drop-ref` (этап 13, P3) — проверка самой проверки: эталон теряет один изменённый файл,
 * заглушка сдаёт неполную правку, и прогон обязан покраснеть на скрытых тестах итога. Теряется файл
 * с поведением, которое скрытые тесты видят: не документ и не тест, ближайший к скрытому тесту по
 * каталогу (больше общих сегментов пути), при равенстве — первый. Первый файл подряд не годится:
 * у Go-задач это README сервиса, без него скрытые тесты зелёные и порча ничего не доказывает
 * (сухой прогон go-s-01 2026-11-10T14-58-15).
 */

const DOC = /(^|\/)(README|CHANGELOG|LICENSE)[^/]*$|\.(md|txt|rst|adoc)$/i;
const TEST = /(_test\.go|\.(test|spec)\.[cm]?[jt]sx?|(^|\/)test_[^/]*\.py|_test\.py)$/i;

function shared(a: string, b: string): number {
  const x = a.split('/').slice(0, -1);
  const y = b.split('/').slice(0, -1);
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n += 1;
  return n;
}

/** Индекс файла, который теряет порча: код ближе всех к скрытым тестам; кода нет — первый с текстом. */
export function dropIndex(files: DryRef['files'], hiddenPaths: readonly string[]): number {
  let best = -1;
  let score = -1;
  for (const [i, f] of files.entries()) {
    if (f.text === null || DOC.test(f.path) || TEST.test(f.path)) continue;
    const s = Math.max(0, ...hiddenPaths.map((h) => shared(f.path, h)));
    if (s > score) [best, score] = [i, s];
  }
  return best >= 0 ? best : files.findIndex((f) => f.text !== null);
}

export function sabotaged(
  files: DryRef['files'],
  sabotage: string | undefined,
  hiddenPaths: readonly string[],
): DryRef['files'] {
  if (sabotage === undefined) return files;
  if (sabotage !== 'drop-ref') throw new Error(`unknown sabotage ${sabotage}: drop-ref`);
  const drop = dropIndex(files, hiddenPaths);
  if (drop < 0) throw new Error('drop-ref: the reference changes no file');
  return files.filter((_, i) => i !== drop);
}
