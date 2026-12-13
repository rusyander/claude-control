import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import { expect } from 'vitest';
import { unitCopyOf } from '../../../conductor/copy/index.ts';
import { git, installer, makeRepo } from '../../../conductor/copy/__fixtures__/copy-harness.ts';
import { INTEGRATION_ROLE } from '../../../conductor/gates/index.ts';
import type { TaskRegistry } from '../../../conductor/tasks.ts';
import { CREATED, openFresh, tempDir } from '../../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { ensureCoreHome } from '../../../platform/core-home.ts';
import { findVitestEntry } from '../../../verifier/mutate/vitest-runner.ts';
import { profileOf } from '../../../verifier/profile/index.ts';
import { copyWiring } from '../../copy-wiring.ts';
import { buildVerifierWiring, type VerifierWiring } from '../../verifier-wiring/index.ts';
import { copyProfileDeps } from '../../verifier-wiring/queue.ts';
import type { ConductorWiringDeps } from '../conductor-wiring.types.ts';
import { createWiringHooks } from '../wiring.ts';

/**
 * Стенд деления на настоящем пути (s13): временный git-репозиторий, настоящее обнаружение профиля,
 * настоящие копии-worktree, настоящие прогоны проверок обвязкой `buildVerifierWiring`, живой журнал.
 * Подменены только внешние границы: установщик пакетов (сеть) и свободное место диска (ОС).
 */

const ROOMY = async () => ({ value: { freeBytes: 500e9, totalBytes: 1e12 } });
const pkg = (o: object): string => `${JSON.stringify(o, null, 2)}\n`;

/** Воркспейс pnpm: api «типизируется» против имени поля core-lib — переименование ломает только api. */
export const WORKSPACE: Record<string, string> = {
  'package.json': pkg({ name: 'mono', private: true, scripts: { typecheck: 'pnpm -r typecheck' } }),
  'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
  '.gitlab-ci.yml': 'check:\n  script:\n    - pnpm typecheck\n',
  'packages/core-lib/package.json': pkg({
    name: 'core-lib',
    version: '1.0.0',
    scripts: { typecheck: 'node check.mjs' },
  }),
  'packages/core-lib/index.mjs': "export const FIELD = 'amountMinor';\n",
  'packages/core-lib/check.mjs':
    "import { FIELD } from './index.mjs';\nif (typeof FIELD !== 'string') process.exit(1);\n",
  'packages/api/package.json': pkg({
    name: 'api',
    version: '1.0.0',
    scripts: { typecheck: 'node check.mjs' },
  }),
  'packages/api/check.mjs':
    "import { FIELD } from '../core-lib/index.mjs';\nif (FIELD !== 'amountMinor') {\n  console.error(\"TS2339: Property 'amountMinor' does not exist on type 'Money'\");\n  process.exit(1);\n}\n",
};

export const VITEST = findVitestEntry(dirname(fileURLToPath(import.meta.url)));
const RUN = [process.execPath, VITEST ?? 'vitest', 'run'];
const FLAGS = ['--globals', '--root', '.', '--reporter=verbose'];
const CHECKS = {
  v: 1,
  checks: [
    {
      id: 'tests',
      class: 'test-runner',
      argv: [...RUN, '{files}', ...FLAGS],
      requiredAt: ['publish', 'deliver'],
      filter: { kind: 'vitest', argv: [...RUN, '{files}', ...FLAGS, '-t', '{tests}'] },
    },
  ],
};
/** Репозиторий с одной проверкой тестов (файл проекта): vitest по названным файлам. */
export const VITEST_REPO: Record<string, string> = {
  '.agentdeck/checks.json': `${JSON.stringify(CHECKS)}\n`,
  'src/add.mjs': 'export const add = (a, b) => a + b;\n',
  'test/add.test.mjs':
    "import { add } from '../src/add.mjs';\ndescribe('add', () => { it('sums', () => { expect(add(1, 2)).toBe(3); }); });\n",
};

export interface Stand {
  root: string;
  repo: string;
  head: string;
  task: LiveTask;
  hooks: ReturnType<typeof createWiringHooks>;
  verifier: VerifierWiring;
  jobs: Promise<unknown>[];
}

const stands: Stand[] = [];

/** Для `afterAll` файла: дождаться фоновых работ, закрыть журналы, снять папки. */
export async function dropStands(): Promise<void> {
  for (const s of stands.splice(0)) {
    await Promise.allSettled(s.jobs);
    s.task.close();
    rmSync(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

export async function stand(
  files: Record<string, string>,
  created: Partial<JournalDataV1['task.created']> = {},
): Promise<Stand> {
  const root = tempDir('wire-part-');
  const { repo, head } = makeRepo(files);
  const home = ensureCoreHome(join(root, 'home'));
  const pinned = await profileOf({ repoKey: 'r1', path: repo }, copyProfileDeps(home.profiles));
  if (!('value' in pinned)) throw new Error(`profile: ${JSON.stringify(pinned)}`);
  const { task } = await openFresh(join(root, 'tasks'));
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: {
      ...CREATED,
      repos: [{ repoKey: 'r1', path: repo, baseRef: head }],
      profilePins: [{ repoKey: 'r1', inputsFp: pinned.value.inputsFp }],
      ...created,
    },
  });
  const registry = {
    live: (id: string) => (id === task.taskId ? task : undefined),
  } as unknown as TaskRegistry;
  const verifier = buildVerifierWiring({ registry, layout: home });
  const deps: ConductorWiringDeps = {
    registry,
    layout: home,
    verifier,
    road: {} as ConductorWiringDeps['road'],
    note: () => undefined,
  };
  const jobs: Promise<unknown>[] = [];
  const hooks = createWiringHooks(deps, {
    copy: copyWiring({
      registry,
      layout: home,
      profileOf: verifier.profile.profileOf,
      root: join(root, 'copies'),
      install: installer().install,
      env: async () => ({ PATH: process.env.PATH ?? '' }),
    }),
    diskFree: ROOMY,
    background: (job) => jobs.push(job),
    outcomes: { pollMs: 50, waitMs: 120_000 },
  });
  const s = { root, repo, head, task, hooks, verifier, jobs };
  stands.push(s);
  return s;
}

export function addUnit(
  task: LiveTask,
  name: string,
  ownedPaths: string[],
  after: string[],
  splitId: string,
  role?: typeof INTEGRATION_ROLE,
): string {
  const unitId = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId,
    data: {
      unitId,
      name,
      repoKey: 'r1',
      branch: `agentdeck/${name}-${unitId.slice(-6)}`,
      ownedPaths,
      after,
      contract: false,
      splitId,
      ...(role ? { role } : {}),
    },
  });
  return unitId;
}

export async function placed(s: Stand, unitId: string): Promise<string> {
  const got = await s.hooks.onUnitStart!({
    taskId: s.task.taskId,
    unitId,
    repoKey: 'r1',
    copyDir: null,
  });
  expect(got.verdict).toEqual({ ok: true });
  const dir = unitCopyOf(s.task, unitId)?.dir;
  if (!dir) throw new Error('no copy');
  return dir;
}

export const gate = (s: Stand, unitId: string, copyDir: string) =>
  s.hooks.onFinalGate!({ taskId: s.task.taskId, unitId, repoKey: 'r1', copyDir });

export function journalLines(s: Stand, kind: string): { data: Record<string, unknown> }[] {
  return readJournalLines(s.task.dir, s.task.taskId).lines.filter(
    (l) => l.kind === kind,
  ) as unknown as { data: Record<string, unknown> }[];
}

export function composeLines(s: Stand): { data: Record<string, unknown> }[] {
  return journalLines(s, 'decision').filter((l) => l.data.class === 'compose');
}

/** Коммит в копии единицы: голова её ветки сдвигается, как после шага работы. */
export function commitIn(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
  git(dir, 'add', path);
  git(dir, 'commit', '-qm', `unit ${path}`);
}

export { git, INTEGRATION_ROLE };
