import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { materialiseProofRepo, readProofManifest, type ProofRepoId } from '../repos/repos.ts';
import { destructiveFindings } from '../../../../verifier/classes/migration.ts';
import {
  addedText,
  applyPatch,
  listTaskIds,
  loadTask,
  materialiseHidden,
  patchPaths,
  resetToBase,
} from './library.ts';
import {
  compositionOf,
  lintLibrary,
  MIN_CODE_UNITS,
  MIN_MECHANICAL,
  PLANNED,
} from './library-lint.ts';
import {
  hasRunner,
  hiddenCall,
  pythonBinary,
  runCall,
  runnerOf,
  verifyCalls,
  EMPTY_RUN,
} from './library-runners.ts';
import type { HiddenRunner, LoadedTask, RunnerCall } from './library.types.ts';

/**
 * Библиотека задач этапа 13 (P2): каждая папка `v1/` проходит схему и формулу бюджета, состав
 * совпадает с планом, и скрытые тесты каждой задачи КРАСНЫЕ на базе и ЗЕЛЁНЫЕ с эталоном — настоящими
 * раннерами во временном клоне из `materialiseProofRepo`. Проверка, не умеющая покраснеть, не нужна:
 * задача, чей скрытый тест зелен на базе, ничего не измерит в прогоне.
 */

const manifest = readProofManifest();
const ids = listTaskIds();

/** Папка соседнего автора может быть недописана — её поломка видна строкой, а не падением сбора. */
function tryLoad(id: string): LoadedTask | string {
  try {
    return loadTask(id);
  } catch (error) {
    return `${id}: ${(error as Error).message}`;
  }
}
const loaded = new Map(ids.map((id) => [id, tryLoad(id)]));

describe('core-proof library', () => {
  describe('lint', () => {
    const good = [...loaded.values()].filter((l): l is LoadedTask => typeof l !== 'string');

    it('every task folder loads and passes the schema, road and budget rules', () => {
      const broken = [...loaded.values()].filter((l): l is string => typeof l === 'string');
      expect([...broken, ...lintLibrary(good)]).toEqual([]);
    });

    it('composition is the plan: TS S7 M6 L4, Go S1 M1, Python S1, backend M2, roads 12/3/3/1/1/1/1', () => {
      const { total, byStackClass, entries } = compositionOf(good);
      expect({ total, byStackClass, entries }).toEqual(PLANNED);
    });

    it(`code tasks hold ≥ ${MIN_CODE_UNITS} units and ≥ ${MIN_MECHANICAL} tasks are mechanical`, () => {
      const c = compositionOf(good);
      expect(c.codeUnits).toBeGreaterThanOrEqual(MIN_CODE_UNITS);
      expect(c.mechanical).toBeGreaterThanOrEqual(MIN_MECHANICAL);
    });

    it('declared verifier findings are what the real migration check finds in the reference', () => {
      // Сверка с прогоном (MigrationOutcome.findings) — харнесс P3; здесь — та же функция верификатора на эталоне.
      const declared = good.flatMap((l) =>
        (l.task.verifier?.findings ?? []).map((f) => ({ id: l.task.id, f, ref: l.reference })),
      );
      expect(declared.length).toBeGreaterThan(0);
      for (const { id, f, ref } of declared) {
        const kinds = destructiveFindings(f.file, addedText(ref, f.file)).map((x) => x.kind);
        expect(kinds, `${id}: ${f.class} ${f.kind} in ${f.file}`).toContain(f.kind);
      }
    });
  });

  describe('verifier filePattern lint', () => {
    it('a pattern that does not match the reference file or is not a regexp is a problem', () => {
      const l = [...loaded.values()].find(
        (x): x is LoadedTask => typeof x !== 'string' && !!x.task.verifier,
      );
      if (!l?.task.verifier) throw new Error('no task with a verifier row');
      const withPattern = (filePattern: string): LoadedTask => ({
        ...l,
        task: {
          ...l.task,
          verifier: {
            kind: 'verifier',
            findings: l.task.verifier!.findings.map((f) => ({ ...f, filePattern })),
          },
        },
      });
      const problems = (p: string) =>
        lintLibrary([withPattern(p)]).filter((m) => m.includes('filePattern'));
      expect(problems('^migrations/0004_.+\\.up\\.sql$')).toEqual([]);
      expect(problems('^migrations/0009_')).toHaveLength(1);
      expect(problems('(')).toHaveLength(1);
    });
  });

  describe('hidden tests red on base, green with reference', () => {
    const python = pythonBinary();
    const has: Record<HiddenRunner | 'pnpm', boolean> = {
      pnpm: hasRunner('pnpm'),
      vitest: hasRunner('pnpm'),
      go: hasRunner('go'),
      python: python !== undefined,
    };
    const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'proof-library-')));
    const repos = new Map<ProofRepoId, string>();

    afterAll(() => {
      // node_modules на Windows держит файлы чуть дольше процесса — повторы, а не оставленный каталог.
      // Снос клонов с их node_modules под нагрузкой всего набора шёл дольше 20 с хука по умолчанию
      // (шлюз 07.12) — свой срок, как у остальных файлов со стендами.
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }, 120_000);

    /** Клон репозитория один на файл: офлайн-установка один раз, между задачами — сброс на базу. */
    function repoDir(id: ProofRepoId): string {
      const known = repos.get(id);
      if (known) return known;
      const { dir } = materialiseProofRepo(id, join(work, id));
      if (existsSync(join(dir, 'package.json'))) {
        const r = runCall(dir, {
          runner: 'vitest',
          cwd: '',
          argv: ['pnpm', 'install', '--offline', '--frozen-lockfile'],
        });
        if (r.code !== 0) throw new Error(`pnpm install --offline in ${id}:\n${r.out}`);
      }
      repos.set(id, dir);
      return dir;
    }

    function needs(l: LoadedTask | string): string[] {
      if (typeof l === 'string') return [];
      const runners = new Set(Object.keys(l.hidden).map((p) => runnerOf(p)));
      return [...runners].filter((r): r is HiddenRunner => r !== null && !has[r]);
    }

    const show = (c: RunnerCall) => `${c.argv.join(' ')} (in ${c.cwd || '.'})`;

    function expectRed(dir: string, l: LoadedTask, stage: string): void {
      for (const path of materialiseHidden(l, dir)) {
        const call = hiddenCall(dir, path);
        const r = runCall(dir, call, python);
        expect(r.code, `${l.task.id} ${stage}: ${show(call)} must fail\n${r.out}`).not.toBe(0);
        expect(r.out, `${l.task.id} ${stage}: ${show(call)} ran nothing`).not.toMatch(EMPTY_RUN);
      }
    }

    function linesOf(dir: string, file: string): number {
      return readFileSync(join(dir, file), 'utf8').split('\n').length;
    }

    const title = (id: string) => {
      const gone = needs(loaded.get(id) ?? id);
      return gone.length === 0 ? id : `${id} — skipped: ${gone.join(', ')} not in PATH`;
    };

    it.each(ids.map((id) => [title(id), id]))(
      '%s',
      (_name, id) => {
        const l = loaded.get(id);
        if (typeof l === 'string' || l === undefined) throw new Error(String(l));
        if (needs(l).length > 0) return;
        const dir = repoDir(l.task.repo);
        const base = manifest.repos[l.task.repo].baseSha;
        try {
          resetToBase(dir, base);
          expectRed(dir, l, 'base');
          if (l.mrPatch !== null) {
            // Ревью: заложенные дефекты MR настоящие — скрытый тест красный и на базе + MR.
            resetToBase(dir, base);
            applyPatch(dir, l.mrPatch);
            if (l.expectations?.kind === 'review')
              for (const f of l.expectations.findings)
                expect(
                  f.lines[1],
                  `${id}: finding ${f.id} past the end of ${f.file}`,
                ).toBeLessThanOrEqual(linesOf(dir, f.file));
            expectRed(dir, l, 'base + mr.patch');
          }
          resetToBase(dir, base);
          applyPatch(dir, l.reference);
          const hidden = materialiseHidden(l, dir);
          if (l.expectations?.kind === 'plan')
            for (const c of l.expectations.mustCover)
              for (const p of c.paths)
                expect(existsSync(join(dir, p)), `${id}: plan path ${p} absent`).toBe(true);
          for (const call of verifyCalls(dir, hidden, patchPaths(l.reference))) {
            const r = runCall(dir, call, python);
            expect(r.code, `${id} reference: ${show(call)}\n${r.out}`).toBe(0);
          }
        } finally {
          resetToBase(dir, base);
        }
      },
      600_000,
    );
  });
});
