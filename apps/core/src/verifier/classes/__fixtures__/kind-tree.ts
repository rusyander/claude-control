import { riskPathsOf } from '../../../conductor/classify/risk-paths.ts';
import type { KindCheckInput, KindOutcome } from '../kinds.ts';

/**
 * Дерево файлов в памяти как вход класса вида работы: классы чистые, их ввод-вывод — вход.
 * `base` — файлы до правки (нет — класс судит файл целиком).
 */
export function tree(
  files: Record<string, string>,
  changed: readonly string[] = Object.keys(files),
  base?: Record<string, string>,
): KindCheckInput {
  const dirs = new Map<string, Set<string>>();
  const index = (all: Record<string, string>): void => {
    for (const path of Object.keys(all)) {
      const parts = path.split('/');
      for (let i = 0; i < parts.length; i += 1) {
        const dir = parts.slice(0, i).join('/');
        const set = dirs.get(dir) ?? new Set<string>();
        set.add(parts[i] as string);
        dirs.set(dir, set);
      }
    }
  };
  index(files);
  return {
    changed,
    read: (p) => files[p] ?? null,
    exists: (p) => p in files || dirs.has(p),
    list: (d) => (dirs.has(d) ? [...(dirs.get(d) as Set<string>)].sort() : null),
    riskOf: riskPathsOf,
    ...(base
      ? {
          base: {
            read: (p: string) => base[p] ?? null,
            exists: (p: string) =>
              p in base || Object.keys(base).some((k) => k.startsWith(`${p}/`)),
          },
        }
      : {}),
  };
}

export const rules = (o: KindOutcome): string[] => o.findings.map((f) => `${f.rule}@${f.file}`);

/** Миллисекунды одного вызова. */
export function timed<T>(run: () => T): { value: T; ms: number } {
  const t0 = performance.now();
  const value = run();
  return { value, ms: performance.now() - t0 };
}
