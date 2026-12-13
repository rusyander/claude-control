import { matchesAny, toSlashes } from '../../../lib/glob/glob.ts';
import type {
  KindCheckInput,
  KindClassId,
  KindFinding,
  KindOutcome,
  KindRiskRule,
} from './kinds.types.ts';

/** Общие части классов вида работы: досягаемость путей, итог, ступень риска. */

/**
 * Путь и пробный потомок: свой путь-маска (`docs/**`) или каталог (`src/i18n`) покрывает всё под
 * собой — маска режется до первого подстановочного знака (как пробы `decideRisk`).
 */
export function probesOf(path: string): string[] {
  let p = toSlashes(path);
  const wild = p.search(/[*?[]/);
  if (wild >= 0) p = p.slice(0, wild);
  while (p.endsWith('/')) p = p.slice(0, -1);
  return p === '' ? [] : [p, `${p}/_`];
}

export const coveredBy = (path: string, globs: readonly string[]): boolean =>
  probesOf(path).some((p) => matchesAny(p, globs));

export const fileCoveredBy = (path: string, globs: readonly string[]): boolean =>
  matchesAny(toSlashes(path), globs);

export const extOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
};

export const dirOf = (path: string): string => {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
};

export const join = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`);

/** Текст без метки порядка байтов (редакторы Windows ставят её в JSON, Markdown и каталоги). */
export const stripBom = (text: string): string =>
  text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

/** Вход класса, у которого чтение отдаёт текст без метки порядка байтов (и у основы правки тоже). */
export function withoutBom(input: KindCheckInput): KindCheckInput {
  const read = (path: string): string | null => {
    const text = input.read(path);
    return text === null ? null : stripBom(text);
  };
  const base = input.base;
  return {
    ...input,
    read,
    ...(base
      ? {
          base: {
            exists: (path: string) => base.exists(path),
            read: (path: string) => {
              const text = base.read(path);
              return text === null ? null : stripBom(text);
            },
          },
        }
      : {}),
  };
}

const RANK = { R0: 0, R1: 1, R2: 2, R3: 3 } as const;

/** Высшая ступень путей риска над файлами; описи нет — `null` и причина. */
export function riskOfFiles(
  input: KindCheckInput,
  files: readonly string[],
  reasons: string[],
): KindRiskRule['tier'] | null {
  if (!input.riskOf) {
    if (files.length > 0) reasons.push('risk paths not judged: no risk-path table given');
    return null;
  }
  let top: KindRiskRule['tier'] | null = null;
  for (const f of files)
    for (const rule of input.riskOf(f)) {
      reasons.push(`${f} is ${rule.name} (${rule.tier}: ${rule.why})`);
      if (top === null || RANK[rule.tier] > RANK[top]) top = rule.tier;
    }
  return top;
}

/** Итог класса: находка — `fail`; судить было нечего — `unknown`, зелёного по отсутствию нет. */
export function outcomeOf(
  cls: KindClassId,
  files: readonly string[],
  findings: readonly KindFinding[],
  reasons: readonly string[],
  risk: KindRiskRule['tier'] | null = null,
  /** Класс сам назвал, почему судить нечего (причины уже в `reasons`): общая «нет файла» не нужна. */
  noFilesExplained = false,
): KindOutcome {
  const verdict = findings.length > 0 ? 'fail' : files.length === 0 ? 'unknown' : 'pass';
  const why =
    files.length === 0 && !noFilesExplained
      ? [`no ${cls} file to judge among the changed files`]
      : [];
  return {
    class: cls,
    verdict,
    findings: [...findings],
    files: [...files],
    reasons: [...why, ...reasons],
    risk,
  };
}

/** JSON с комментариями и висячими запятыми (tsconfig, .vscode): строки не трогаются. */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** Ключ находки для сверки с основой: номера строк, позиций и размер не в счёт. */
const baseKey = (f: KindFinding): string =>
  f.rule === 'size'
    ? `size|${f.file}`
    : `${f.rule}|${f.file}|${f.detail.replace(/\b(line|position|column) \d+/g, '$1 N')}`;

/**
 * Находки правки без тех, что были и в основе (F-70, F-120): класс судит то, что шаг внёс, а не
 * давнюю дыру. Совпадение по правилу, файлу и тексту без номеров; каждая находка основы гасит одну.
 */
export function minusBase(
  found: readonly KindFinding[],
  old: readonly KindFinding[],
): KindFinding[] {
  const left = new Map<string, number>();
  for (const f of old) left.set(baseKey(f), (left.get(baseKey(f)) ?? 0) + 1);
  const fresh: KindFinding[] = [];
  for (const f of found) {
    const n = left.get(baseKey(f)) ?? 0;
    if (n > 0) left.set(baseKey(f), n - 1);
    else fresh.push(f);
  }
  return fresh;
}
