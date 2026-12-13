import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { KeyParts } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import { keyFromParts } from '../../verifier/key/index.ts';
import { profileOf } from '../../verifier/profile/index.ts';
import { createCheckQueue } from '../../verifier/queue/queue.ts';
import { createRecordStore } from '../../verifier/store/index.ts';
import type { OutcomeDeps } from './outcomes.types.ts';
import { redBeforeOf } from './red-before.ts';

/**
 * «Красный до» для unittest настоящим путём (P94): git-репозиторий (база с багом, итог с
 * исправлением и тестом фикса), реестр — обнаружение профиля (`py:unittest`), очередь и хранилище —
 * настоящие во временном каталоге, прогоны — `runCheck` с настоящим python, база — `worktree add`.
 * Подменён только ключ (одна граница: его части здесь не вопрос, вопрос — прогон и вердикт).
 * Без python или git в PATH — пропуск.
 */

const has = (bin: string): boolean =>
  spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0;
const ready = has('python') && has('git');

const roots: string[] = [];
const temp = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), name));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const out = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
  return out.stdout.trim();
};

const write = (root: string, files: Record<string, string>): void => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
};

function pinned(): Record<string, string> {
  const env: Record<string, string> = { PYTHONDONTWRITEBYTECODE: '1' };
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP'])
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  return env;
}

const h = (s: string): string => createHash('sha256').update(s).digest('hex');

const TEST_CALC = [
  'import unittest',
  'from calc import add',
  '',
  'class CalcTest(unittest.TestCase):',
  '    def test_adds(self):',
  '        self.assertEqual(add(1, 2), 3)',
  '',
  '    def test_is_int(self):',
  '        self.assertIsInstance(add(1, 2), int)',
  '',
].join('\n');

describe.skipIf(!ready)('red-before for unittest through a real python (P94)', () => {
  // Второй вариант — объявление проекта `filesFrom: 'unit'` при файле вне единиц (каталога единицы нет).
  it.each([
    ['detected', false],
    ['declared filesFrom unit, no unit dir', true],
  ])(
    '%s: fix tests are named by the narrow step path (-v by module), proven red on base and green on the fix; the registered argv stays plain',
    async (_label, declared) => {
      const repo = temp('rb-ut-repo-');
      git(repo, 'init', '-q');
      write(repo, {
        'pyproject.toml': '[project]\nname = "calc"\nversion = "1.0"\n',
        'calc.py': 'def add(a, b):\n    return a - b\n',
        'tests/__init__.py': '',
        'tests/test_old.py':
          'import unittest\n\nclass Old(unittest.TestCase):\n    def test_ok(self):\n        pass\n',
      });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'base');
      const baseRef = git(repo, 'rev-parse', 'HEAD');
      write(repo, {
        'calc.py': 'def add(a, b):\n    return a + b\n',
        'tests/test_calc.py': TEST_CALC,
      });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'fix');

      const profiled = await profileOf(
        { repoKey: 'rb-ut', path: repo },
        { profilesDir: temp('rb-ut-profiles-'), os: 'linux' },
      );
      if (!('value' in profiled)) throw new Error(`profile: ${JSON.stringify(profiled)}`);
      const detected = profiled.value.registry;
      const entry = detected.checks.find((c) => c.id === 'py:unittest');
      expect(entry?.argv).toEqual(['python', '-m', 'unittest', 'discover']);
      const registry =
        declared && entry?.filter
          ? {
              ...detected,
              checks: detected.checks.map((c) =>
                c === entry
                  ? { ...c, filter: { ...entry.filter!, filesFrom: 'unit' as const } }
                  : c,
              ),
            }
          : detected;
      expect(registry.checks.find((c) => c.id === 'py:unittest')?.filter?.filesFrom).toBe(
        declared ? 'unit' : undefined,
      );

      const store = createRecordStore({ root: temp('rb-ut-store-'), key: Buffer.alloc(32, 9) });
      const queue = createCheckQueue({
        dir: temp('rb-ut-queue-'),
        config: () => ({ slots: 1, shareCap: 1, agingMs: 60_000, beatMs: 1_000 }),
        holder: { pid: process.pid, start: 'rb-ut', bootId: 'b' },
        build: 'b1',
        now: Date.now,
        newId,
        isAlive: async () => 'alive',
      });
      const deps = {
        service: { requestCheck: () => Promise.reject(new Error('not used')) },
        checks: {
          queue,
          store: () => ({ value: store }),
          registry: async () => ({ value: registry }),
          env: async () => ({ value: pinned() }),
          key: async (k: {
            req: { copyDir: string };
            entry: { id: string };
            unit: string;
            selection: string[];
          }) => {
            const parts: KeyParts = {
              v: 1,
              checkId: k.entry.id,
              entryHash: h(k.entry.id),
              unit: k.unit,
              selection: k.selection,
              closure: h(k.req.copyDir),
              machinery: h('m'),
              base: null,
              inputs: h('i'),
              tools: {},
              env: {},
            };
            return { value: { key: keyFromParts(parts), parts } };
          },
          standEpoch: () => null,
          tempRoot: temp('rb-ut-tmp-'),
          now: Date.now,
          newId,
        },
      } as unknown as OutcomeDeps;

      const got = await redBeforeOf(
        {
          taskId: newId(),
          stepId: null,
          project: 'rb-ut',
          copyDir: repo,
          baseRef,
          checkId: 'py:unittest',
          deadlineMs: 120_000,
        },
        deps,
      );
      if (!('value' in got)) throw new Error(`red-before: ${JSON.stringify(got)}`);
      const out = got.value;
      expect(out.unknown).toEqual([]);
      expect(out.tests).toEqual([
        { file: 'tests/test_calc.py', name: 'tests.test_calc.CalcTest.test_adds' },
        { file: 'tests/test_calc.py', name: 'tests.test_calc.CalcTest.test_is_int' },
      ]);
      expect(out.results.map((r) => [r.test, r.outcome])).toEqual([
        ['tests.test_calc.CalcTest.test_adds', 'proven'],
        ['tests.test_calc.CalcTest.test_is_int', 'green-on-base'],
      ]);
      expect(out.proven).toBe(true);

      // Записи доказательства — узкий argv шага (`-v` + id), красный на базе на своём утверждении.
      const proven = out.results[0]!;
      const base = store.record(proven.base);
      if (!('value' in base)) throw new Error('base record missing');
      expect(base.value.argv).toEqual([
        'python',
        '-m',
        'unittest',
        '-v',
        'tests.test_calc.CalcTest.test_adds',
      ]);
      expect(base.value.verdict).toEqual({ kind: 'fail', reason: 'red' });
      expect(base.value.failing.map((f) => f.name)).toEqual(['tests.test_calc.CalcTest.test_adds']);
      const final = store.record(proven.final);
      expect('value' in final && final.value.verdict).toEqual({ kind: 'pass' });
      expect('value' in final && final.value.parts.selection).toEqual([
        'tests.test_calc.CalcTest.test_adds',
      ]);
    },
    240_000,
  );
});
