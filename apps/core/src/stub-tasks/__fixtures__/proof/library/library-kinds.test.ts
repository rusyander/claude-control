import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { riskPathsOf } from '../../../../conductor/classify/risk-paths.ts';
import {
  copyKindInput,
  kindCheckFor,
  LOWERABLE_RECALL,
} from '../../../../verifier/classes/kinds.ts';
import { materialiseProofRepo } from '../repos/repos.ts';
import { lintLibrary } from './library-lint.ts';
import {
  applyPatch,
  listTaskIds,
  loadTask,
  materialiseHidden,
  patchPaths,
  resetToBase,
} from './library.ts';
import { EMPTY_RUN, hasRunner, hiddenCall, runCall } from './library-runners.ts';

/**
 * Задачи вида работы библиотеки `v2/` (этап 18, WP6, P227, развилка A8): перевод и документы. На
 * каждой — эталон ЗЕЛЁНЫЙ у класса своего вида и у скрытого теста, база КРАСНАЯ у скрытого теста, а
 * каждая порча из `sabotage.json` (правдоподобная ошибка исполнителя) — КРАСНАЯ у класса с названным
 * правилом. Полнота поимки по виду не ниже `LOWERABLE_RECALL`: только такой вид можно понижать.
 * Настоящая копия: синтетический репозиторий во временном каталоге, правки — `git apply`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const V2 = join(HERE, 'v2');

interface Sabotage {
  name: string;
  rule: string;
  file: string;
  find: string;
  replace: string;
}

/** Класс вида работы каждой задачи библиотеки: третья задача v2 вносится сюда, а не в тернарники. */
const KIND_CLASS: Record<string, string> = { 'ts-s-08': 'translation', 'ts-s-09': 'docs' };

const ids = listTaskIds(V2);
const tasks = ids.map((id) => loadTask(id, V2));
const sabotageOf = (dir: string): Sabotage[] =>
  JSON.parse(readFileSync(join(dir, 'sabotage.json'), 'utf8')) as Sabotage[];

describe('stage 18 P227 proof library v2: kind tasks', () => {
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'proof-kinds-')));
  const { dir, sha } = materialiseProofRepo('synthetic', join(work, 'synthetic'));
  afterAll(
    () => rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    120_000,
  );

  it('v2 holds the translation and docs tasks, and they pass the library lint', () => {
    expect([...ids].sort()).toEqual(Object.keys(KIND_CLASS).sort());
    expect(lintLibrary(tasks)).toEqual([]);
  });

  for (const l of tasks) {
    const paths = patchPaths(l.reference);
    const judge = () => {
      const cls = kindCheckFor(paths);
      if (!cls) throw new Error(`${l.task.id}: no kind class covers ${paths.join(', ')}`);
      return cls.run(copyKindInput(dir, paths, riskPathsOf));
    };

    it(`${l.task.id}: the reference is green for its kind class; every sabotage is red with its rule`, () => {
      resetToBase(dir, sha);
      applyPatch(dir, l.reference);
      const green = judge();
      expect({ class: green.class, verdict: green.verdict, findings: green.findings }).toEqual({
        class: KIND_CLASS[l.task.id],
        verdict: 'pass',
        findings: [],
      });
      const rows = sabotageOf(l.dir);
      expect(rows.length).toBeGreaterThan(0);
      const missed: string[] = [];
      for (const row of rows) {
        resetToBase(dir, sha);
        applyPatch(dir, l.reference);
        const path = join(dir, row.file);
        const text = readFileSync(path, 'utf8');
        expect(text, `${row.name}: ${row.file} lacks the text to spoil`).toContain(row.find);
        // Функция, а не строка: `$&` и `$1` в `replace` порчи не шаблоны подстановки.
        writeFileSync(
          path,
          text.replace(row.find, () => row.replace),
        );
        const red = judge();
        if (red.verdict !== 'fail' || !red.findings.some((f) => f.rule === row.rule))
          missed.push(`${row.name} (${row.rule}): ${red.verdict} ${JSON.stringify(red.findings)}`);
      }
      const recall = (rows.length - missed.length) / rows.length;
      expect(recall).toBeGreaterThanOrEqual(LOWERABLE_RECALL);
      expect(missed).toEqual([]);
    });
  }

  // Скрытый тест бежит настоящим раннером (vitest пакета web) — нужна офлайн-установка; без pnpm
  // строка сводки называет пропуск, а не выглядит зелёной.
  it.skipIf(!hasRunner('pnpm'))(
    `hidden tests are red on base and green with the reference${hasRunner('pnpm') ? '' : ' — skipped: pnpm not in PATH'}`,
    () => {
      const install = runCall(dir, {
        runner: 'vitest',
        cwd: '',
        argv: ['pnpm', 'install', '--offline', '--frozen-lockfile'],
      });
      expect(install.code, install.out).toBe(0);
      for (const l of tasks) {
        resetToBase(dir, sha);
        const hidden = materialiseHidden(l, dir);
        expect(hidden.length, `${l.task.id} has no hidden test file`).toBeGreaterThan(0);
        for (const path of hidden) {
          const r = runCall(dir, hiddenCall(dir, path));
          expect(r.code, `${l.task.id} base: ${r.out}`).not.toBe(0);
          expect(r.out, `${l.task.id} base ran nothing`).not.toMatch(EMPTY_RUN);
        }
        resetToBase(dir, sha);
        applyPatch(dir, l.reference);
        const hiddenRef = materialiseHidden(l, dir);
        expect(hiddenRef.length, `${l.task.id} reference has no hidden test file`).toBeGreaterThan(
          0,
        );
        for (const path of hiddenRef) {
          const r = runCall(dir, hiddenCall(dir, path));
          expect(r.code, `${l.task.id} reference: ${r.out}`).toBe(0);
          expect(r.out, `${l.task.id} reference ran nothing`).not.toMatch(EMPTY_RUN);
        }
      }
    },
    300_000,
  );
});
