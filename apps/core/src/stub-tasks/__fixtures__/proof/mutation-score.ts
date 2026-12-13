import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addedLines, mutateLine } from '../../../verifier/mutate/derive.ts';
import { hiddenCall, runCall, runnerOf } from './library/library-runners.ts';
import type { AddedLine, Mutant, MutationScore } from './mutation-score.types.ts';

/**
 * Сила тестов, которые написала модель (этап 13, P3): мутанты в строках, добавленных моделью в код,
 * и прогон изменённых ею тестов на каждом — убит, если тест покраснел. Мутатор ядра
 * (`verifier/mutate`) судит план, написанный автором, и только vitest; библиотека же — TS, Python и
 * Go, а план здесь выводится из диффа. Итог — число, не вердикт: «тестов модель не писала» тоже
 * ответ (`score: null` с причиной).
 */

export const MAX_MUTANTS = 10;
const CODE = /\.(ts|tsx|js|mjs|cjs|py|go)$/;
const COMMENT = /^\s*(\/\/|#|\*|\/\*)/;

// Операторы и разбор диффа — генератор ядра (`verifier/mutate/derive.ts`), один на ядро.
export { addedLines };

/** Тест — файл, который знает раннер библиотеки (`*.test.ts`, `test_*.py`, `*_test.go`). */
export const isTest = (path: string): boolean => runnerOf(path) !== null;

/**
 * План мутантов: строки кода (не тесты, не комментарии), по кругу между файлами, чтобы один большой
 * файл не съел весь лимит; в строке — первый подходящий оператор.
 */
export function planMutants(added: readonly AddedLine[], max = MAX_MUTANTS): Mutant[] {
  const byFile = new Map<string, AddedLine[]>();
  for (const a of added) {
    if (!CODE.test(a.file) || isTest(a.file) || COMMENT.test(a.text)) continue;
    byFile.set(a.file, [...(byFile.get(a.file) ?? []), a]);
  }
  const queues = [...byFile.values()];
  const out: Mutant[] = [];
  while (out.length < max && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      if (out.length >= max) break;
      for (let a = q.shift(); a; a = q.shift()) {
        const to = mutateLine(a.text, { hashComments: /\.py$/i.test(a.file) });
        if (to === null) continue;
        out.push({ file: a.file, line: a.line, from: a.text, to });
        break;
      }
    }
  }
  return out;
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** Все изменённые тесты на дереве `dir`; `true` — каждый зелёный. */
function testsGreen(dir: string, tests: readonly string[], python: string | undefined): boolean {
  return tests.every((t) => runCall(dir, hiddenCall(dir, t), python).code === 0);
}

/** Счёт мутантов на итоговом дереве (зависимости уже поставлены оценкой). */
export function mutationScore(
  dir: string,
  baseSha: string,
  python: string | undefined,
): MutationScore {
  const diff = git(dir, ['diff', '-U0', '--no-color', `${baseSha}..HEAD`]);
  const added = addedLines(diff);
  const tests = [...new Set(added.map((a) => a.file))].filter(
    (f) => isTest(f) && existsSync(join(dir, f)),
  );
  const base = { tests, mutants: [], killed: 0, total: 0, score: null };
  if (tests.length === 0) return { ...base, reason: 'no changed tests' };
  if (!testsGreen(dir, tests, python))
    return { ...base, reason: 'changed tests red on the final tree' };
  const plan = planMutants(added);
  if (plan.length === 0) return { ...base, reason: 'no mutable code line among the added lines' };
  const results = plan.map((m) => {
    const path = join(dir, m.file);
    const original = readFileSync(path, 'utf8');
    const lines = original.split('\n');
    const at = m.line - 1;
    if (lines[at]?.replace(/\r$/, '') !== m.from.replace(/\r$/, ''))
      return { ...m, killed: false, skipped: 'line moved' };
    // Файл с CRLF: строка мутанта несёт тот же конец, иначе в файле смешанные концы строк.
    lines[at] = lines[at]!.endsWith('\r') ? `${m.to}\r` : m.to;
    writeFileSync(path, lines.join('\n'));
    try {
      return { ...m, killed: !testsGreen(dir, tests, python) };
    } finally {
      writeFileSync(path, original);
    }
  });
  const counted = results.filter((r) => !('skipped' in r));
  const killed = counted.filter((r) => r.killed).length;
  return {
    tests,
    mutants: results,
    killed,
    total: counted.length,
    score: counted.length === 0 ? null : killed / counted.length,
  };
}
