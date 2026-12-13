import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { copyWiring } from '../bootstrap/copy-wiring.ts';
import type { ConductorWiringDeps } from '../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import { createWiringHooks } from '../bootstrap/conductor-wiring/wiring.ts';
import { buildVerifierWiring, type VerifierWiring } from '../bootstrap/verifier-wiring/index.ts';
import { copyProfileDeps } from '../bootstrap/verifier-wiring/queue.ts';
import type { ModelCheckReply } from '../conductor/checks/index.ts';
import { pagedLog } from '../conductor/checks/__fixtures__/read-log.ts';
import { unitCopyOf } from '../conductor/copy/index.ts';
import { bindingOf } from '../conductor/model-tools/binding.ts';
import { seedSession } from '../conductor/model-tools/__fixtures__/seed.ts';
import type { TaskRegistry } from '../conductor/tasks.ts';
import { CREATED, openFresh, SOLO_UNIT, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../journal/resume.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import type { InstallSpec } from '../platform/install-run.ts';
import { ensureCoreHome } from '../platform/core-home.ts';
import { profileOf } from '../verifier/profile/index.ts';
import type { RecordStore } from '../verifier/store/index.ts';
import { materialiseProofRepo } from './__fixtures__/proof/repos/repos.ts';

/**
 * P4g (этап 13, P05/P06 на синтетическом монорепо): проверка по пакетам `pkg:test` профиля
 * (`pnpm --filter={units} run test`, настоящий vitest каждого пакета) через вход проверки очереди —
 * тот же, что у инструмента модели `check`, итога и захвата (G21). Зависимости копии ставятся
 * `pnpm install --offline --frozen-lockfile` (P1: стор агентдека, сети нет).
 *
 * Свойства: посреди работы без правок не гонится ничего (изменённых единиц нет); правка одного
 * пакета — прогон ровно его ключа (одна запись, argv с его фильтром); тот же ключ ещё раз —
 * повтор записи без исполнения (та же запись, записей не прибавилось); правка второго пакета —
 * исполняется только он, первый остаётся одной записью. Нет pnpm — пропуск с причиной.
 */

const pnpm = spawnSync('pnpm', ['--version'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
  windowsHide: true,
});
const skip = pnpm.status === 0 ? null : 'pnpm not in PATH';

const CHECK = 'pkg:test';
const CLI = '@ledgerly/cli';
const WEB = '@ledgerly/web';
const CLI_FILE = 'packages/cli/src/messages.ts';
const WEB_FILE = 'packages/web/src/escape.ts';

interface World {
  root: string;
  task: LiveTask;
  unitId: string;
  copy: string;
  verifier: VerifierWiring;
  installs: InstallSpec[];
}
let world: World | undefined;
afterAll(() => world?.task.close());

/**
 * Окружение теста без переменных, которые `pnpm test`/`pnpm exec` выставляет своим детям. Среди них
 * `npm_config_manage_package_manager_versions=false`: с ним pnpm в копии не переходит на версию,
 * прибитую `packageManager` репозитория, а ставит своей — pnpm 12 офлайн отказывает без своих
 * метаданных (19.11.2026). Установка ядра такого не наследует: её окружение — пин задачи.
 * Регистр не важен: на Windows ключи приходят и как `NPM_CONFIG_…`.
 */
const RUN_SCRIPT_ENV = /^(?:npm_|pnpm_config_)/i;
const RUN_SCRIPT_NAMES = new Set([
  'PNPM_PACKAGE_NAME',
  'PNPM_SCRIPT_SRC_DIR',
  'COREPACK_ENABLE_AUTO_PIN',
  'INIT_CWD',
]);
const installEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !RUN_SCRIPT_ENV.test(key) && !RUN_SCRIPT_NAMES.has(key.toUpperCase()),
  ),
);

/** Установка копии без сети: команда профиля + `--offline` (P1), окружение теста (стор pnpm). */
async function offlineInstall(spec: InstallSpec) {
  const started = Date.now();
  const offline = spec.command === 'pnpm' && !spec.args.includes('--offline');
  const args = [...spec.args, ...(offline ? ['--offline'] : [])];
  const run = spawnSync(spec.command, args, {
    cwd: spec.cwd,
    env: installEnv,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
    timeout: spec.timeoutMs,
  });
  return {
    exit: run.status,
    timedOut: false,
    ms: Date.now() - started,
    output: `${run.stdout}${run.stderr}`,
  };
}

async function stand(): Promise<World> {
  if (world) return world;
  const root = tempDir('p4g-');
  const repo = join(root, 'repo');
  materialiseProofRepo('synthetic', repo);
  const home = ensureCoreHome(join(root, 'home'));
  const pinned = await profileOf({ repoKey: 'r1', path: repo }, copyProfileDeps(home.profiles));
  if (!('value' in pinned)) throw new Error(`profile: ${JSON.stringify(pinned)}`);
  const { task } = await openFresh(join(root, 'tasks'));
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: {
      ...CREATED,
      repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }],
      profilePins: [{ repoKey: 'r1', inputsFp: pinned.value.inputsFp }],
    },
  });
  const unitId = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId,
    data: {
      unitId,
      repoKey: 'r1',
      branch: `agentdeck/${unitId.slice(-8)}`,
      ownedPaths: [],
      ...SOLO_UNIT,
    },
  });
  task.append({
    kind: 'task.transition',
    actor: 'core',
    data: { taskId: task.taskId, event: 'launch', from: 'draft', to: 'running' },
  });
  const registry = {
    live: (id: string) => (id === task.taskId ? task : undefined),
  } as unknown as TaskRegistry;
  const verifier = buildVerifierWiring({ registry, layout: home });
  const installs: InstallSpec[] = [];
  const deps: ConductorWiringDeps = {
    registry,
    layout: home,
    verifier,
    road: {} as ConductorWiringDeps['road'],
    note: () => undefined,
  };
  const hooks = createWiringHooks(deps, {
    copy: copyWiring({
      registry,
      layout: home,
      profileOf: verifier.profile.profileOf,
      root: join(root, 'copies'),
      install: async (spec) => {
        installs.push(spec);
        return offlineInstall(spec);
      },
      env: async () => ({ PATH: process.env.PATH ?? '' }),
    }),
    diskFree: async () => ({ value: { freeBytes: 500e9, totalBytes: 1e12 } }),
    background: () => undefined,
  });
  const started = await hooks.onUnitStart!({
    taskId: task.taskId,
    unitId,
    repoKey: 'r1',
    copyDir: null,
  });
  expect(started.verdict, JSON.stringify(started)).toEqual({ ok: true });
  const copy = unitCopyOf(task, unitId)?.dir;
  if (!copy) throw new Error('no unit copy');
  world = { root, task, unitId, copy, verifier, installs };
  return world;
}

function bindOf(w: World) {
  const seeded = seedSession(w.task, { stepKind: 'work', unitId: w.unitId });
  const bound = bindingOf(w.task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  return bound.binding;
}

async function check(w: World): Promise<ModelCheckReply> {
  const binding = bindOf(w);
  let reply = (await w.verifier.queue.check(w.task, binding, {
    checkId: CHECK,
  })) as ModelCheckReply;
  for (let i = 0; i < 10 && reply.units.some((u) => u.verdict === 'running'); i += 1)
    reply = (await w.verifier.queue.check(w.task, binding, {
      checkId: CHECK,
    })) as ModelCheckReply;
  return reply;
}

async function storeOf(w: World): Promise<RecordStore> {
  const parts = await w.verifier.queue.parts();
  if (!('value' in parts)) throw new Error('verifier parts');
  const store = parts.value.deps.store({ copyDir: w.copy } as never) as
    | { value: RecordStore }
    | { unknown: string };
  if (!('value' in store)) throw new Error(`record store: ${JSON.stringify(store)}`);
  return store.value;
}

async function history(w: World, unit: string): Promise<CheckRecord[]> {
  const got = (await storeOf(w)).history(CHECK, unit);
  return 'value' in got ? got.value : [];
}

// Лог раннера с цветом (vitest пишет ANSI): сверка идёт по тексту без escape-кодов.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
// Журнал записи читается как его читает модель: страницами через `check {recordId, from}`.
const logOf = async (w: World, recordId: string | null): Promise<string> => {
  const binding = bindOf(w);
  const text = await pagedLog((call) => w.verifier.queue.check(w.task, binding, call), recordId);
  return text.replace(ANSI, '');
};

/** Правка пакета в копии: строка-комментарий в конце файла — тест пакета её не замечает. */
function touch(w: World, file: string, mark: string): void {
  const path = join(w.copy, file);
  writeFileSync(path, `${readFileSync(path, 'utf8')}// ${mark}\n`);
}

describe('P4g check runs on the synthetic monorepo: narrow, replay, one execution per key', () => {
  if (skip !== null) it.skip(`skipped: ${skip}`, () => undefined);

  it.runIf(skip === null)(
    'the copy installs offline once; with nothing changed no package runs',
    async () => {
      const w = await stand();
      const plan = w.installs.map((s) => [s.command, ...s.args].join(' '));
      expect(
        plan.filter((c) => c.startsWith('pnpm install')),
        JSON.stringify(plan),
      ).toHaveLength(1);
      const none = await check(w);
      expect(
        none.units.every((u) => u.recordId === null),
        JSON.stringify(none),
      ).toBe(true);
      expect(none.units.map((u) => u.verdict)).toEqual(['narrowed']);
      expect(none.units[0]?.reason).toMatch(/no unit changed yet, nothing to check/);
      expect(await history(w, CLI)).toEqual([]);
    },
    300_000,
  );

  it.runIf(skip === null)(
    'one changed package runs exactly its key with its filter; the same key again replays the record without executing',
    async () => {
      const w = await stand();
      touch(w, CLI_FILE, 'p4g cli');
      const first = await check(w);
      expect(
        first.units.map((u) => [u.unit, u.verdict]),
        JSON.stringify(first),
      ).toEqual([[CLI, 'pass']]);
      const runs = await history(w, CLI);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.argv).toContain(`--filter=${CLI}`);
      expect(await logOf(w, first.units[0]!.recordId)).toMatch(/Test Files\s+\d+ passed/);

      const again = await check(w);
      expect(again.units.map((u) => [u.unit, u.verdict, u.recordId])).toEqual([
        [CLI, 'pass', first.units[0]!.recordId],
      ]);
      expect(await history(w, CLI)).toHaveLength(1);
      expect(await history(w, WEB)).toEqual([]);
    },
    300_000,
  );

  it.runIf(skip === null)(
    'a second changed package executes only its own key; the first stays one record',
    async () => {
      const w = await stand();
      if ((await history(w, CLI)).length === 0) {
        touch(w, CLI_FILE, 'p4g cli');
        await check(w);
      }
      touch(w, WEB_FILE, 'p4g web');
      const both = await check(w);
      const byUnit = Object.fromEntries(both.units.map((u) => [u.unit, u]));
      expect(Object.keys(byUnit).sort(), JSON.stringify(both)).toEqual([CLI, WEB].sort());
      expect(byUnit[WEB]!.verdict).toBe('pass');
      expect(byUnit[CLI]!.verdict).toBe('pass');
      expect(await history(w, WEB)).toHaveLength(1);
      expect(await history(w, CLI)).toHaveLength(1);
      expect((await history(w, WEB))[0]!.argv).toContain(`--filter=${WEB}`);
      // Сырой git копии: правки — только два файла двух пакетов, иначе «узко» значило бы другое.
      const status = execFileSync('git', ['-C', w.copy, 'status', '--porcelain'], {
        encoding: 'utf8',
      });
      expect(
        status
          .split('\n')
          .filter(Boolean)
          .map((l) => l.slice(3))
          .sort(),
      ).toEqual([CLI_FILE, WEB_FILE].sort());
    },
    300_000,
  );
});
