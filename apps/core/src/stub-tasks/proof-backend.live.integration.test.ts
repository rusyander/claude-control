import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
import { releaseServices } from '../conductor/services.ts';
import type { TaskRegistry } from '../conductor/tasks.ts';
import { CREATED, openFresh, SOLO_UNIT } from '../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import type { LiveTask } from '../journal/resume.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { localImageOf, PG_CANDIDATES } from '../platform/__fixtures__/engine-stub.ts';
import {
  EPHEMERAL_LABEL,
  engineHandle,
  listByLabels,
  runEngine,
  type EngineHandle,
} from '../platform/container-engine.ts';
import { ensureCoreHome, type CoreHomeLayout } from '../platform/core-home.ts';
import { profileOf } from '../verifier/profile/index.ts';
import type { RecordStore } from '../verifier/store/index.ts';
import {
  commitsIn,
  configFor,
  makeStand,
  runCore,
  sweepStand,
  type Stand,
} from './__fixtures__/e2e/stand.ts';
import { liveSkipReason } from './__fixtures__/proof/suites/live.ts';
import { proofRepo } from './__fixtures__/proof/repos/repos.ts';
import {
  BACKEND_COMMIT,
  backendTask,
  CONTRACT_FILE,
  MIGRATION_DOWN,
  MIGRATION_UP,
} from './__fixtures__/proof/suites/tasks.ts';

/**
 * P4c (этап 13, бэкенд целиком): задача на синтетическом Go-бэкенде P1, чьи ходы пишут миграцию
 * 0004 (с разрушающим `DROP INDEX` в up и его возвратом в down) и ломающую правку контракта
 * (снята операция `DELETE /items/{id}`) и коммитят их. Живая часть — НАСТОЯЩИЙ `claude` на
 * маршруте-заглушке ядра; без него (Linux до P13a, нет CLI) её место занимает тот же набор ходов,
 * применённый прямо в копию, — названная замена, не пропуск остального.
 *
 * Проверки — на настоящем пути зоны F: копия единицы обвязкой копий, вход проверки очереди
 * (`check` инструмента модели), профиль из `.agentdeck/checks.json` бэкенда (`db:migrate`,
 * `api:contract`), postgres задачи — настоящий контейнер с меткой `claude.ephemeral`, снимается в
 * конце. Свойства: миграция up/down зелёная на БД задачи и разрушающий оператор назван находкой в
 * подписанной записи; ломающий контракт — красный с названным изменением; финальная проверка
 * (`onFinalGate`, судья `compose`) отказывает, называя `api:contract`; совместимая правка контракта
 * — итог `ready`. Нет движка или образа postgres — блок проверок пропущен с причиной.
 */

const ROOMY = async () => ({ value: { freeBytes: 500e9, totalBytes: 1e12 } });
const NO_INSTALL = async () => ({ exit: 0, timedOut: false, ms: 1, output: 'no install' });

const BASE_CONTRACT = proofRepo('backend').files[CONTRACT_FILE] as string;
const DELETE_OP = [
  '    delete:',
  '      operationId: deleteItem',
  '      responses:',
  "        '204':",
  '          description: Deleted.',
  "        '404':",
  "          $ref: '#/components/responses/Error'",
  '',
].join('\n');
/** Ломающая правка: операция снята — старый клиент получит 405. */
const BREAKING_CONTRACT = BASE_CONTRACT.replace(DELETE_OP, '');
/** Совместимая правка: только описание операции. */
const COMPATIBLE_CONTRACT = BASE_CONTRACT.replace(
  '      operationId: deleteItem\n',
  '      operationId: deleteItem\n      summary: Delete one item.\n',
);
const TASK = backendTask(BREAKING_CONTRACT);

const skip = liveSkipReason();
const slack = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms * 6);
  return { cancel: () => clearTimeout(t) };
};
const engine = await engineHandle({ setTimer: slack });
const h: EngineHandle | undefined = 'value' in engine ? engine.value : undefined;
const pgImage = h ? await localImageOf(h, PG_CANDIDATES) : undefined;
const composeImage = /image:\s*(\S+)/.exec(proofRepo('backend').files['docker-compose.yml']!)?.[1];
const pgReason = !h
  ? 'no container engine'
  : !pgImage
    ? 'no local postgres image'
    : composeImage !== pgImage && !PG_CANDIDATES.includes(composeImage ?? '')
      ? `compose image ${composeImage} is not a local candidate`
      : null;

// Внутри контейнера core-linux (`--engine`) движок — Docker Desktop: сервис задачи публикуется
// как `127.0.0.1::port`, а эта петля — сторона Windows, из контейнера до неё не достать.
// Проверяющий честно отвечает no-verdict(env); здесь это названный пропуск, не зелёный и не
// молчаливый. Вердикт по postgres даёт прогон на Windows.
const IN_LINUX_COPY = process.env.AGENTDECK_CORE_LINUX_COPY === '1';
const LOOPBACK_SKIP =
  'Linux container: services published on the docker-desktop host loopback (127.0.0.1::port is the Windows side) are unreachable from inside; the postgres legs are verdicted on the Windows run';
let servicesUnreachable = false;
function loopbackLimited(reply: unknown): boolean {
  if (!IN_LINUX_COPY) return false;
  const text = JSON.stringify(reply);
  return (
    text.includes('no-verdict') && /services: not-ready/.test(text) && text.includes('ECONNREFUSED')
  );
}

const stand: Stand = makeStand(TASK, 'p4c-');
let gate: Gate | undefined;
afterAll(async () => {
  if (gate) {
    await Promise.allSettled(gate.jobs);
    await releaseServices(gate.task).catch(() => undefined);
    gate.task.close();
  }
  if (h && gate) {
    const left = await listByLabels(h, {
      [EPHEMERAL_LABEL]: '1',
      'agentdeck.task': gate.task.taskId,
    });
    const ids = 'value' in left ? left.value.map((row) => row.id) : [];
    if (ids.length > 0) await runEngine(h, ['rm', '-f', '-v', ...ids], { timeoutMs: 120_000 });
  }
  await sweepStand(stand);
}, 240_000);

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    encoding: 'utf8',
  });

/** Живой ход модели: копия стенда, где `claude` закоммитил ходы задачи. */
let liveCopy: { copy: string; branch: string } | undefined;

interface Gate {
  home: CoreHomeLayout;
  task: LiveTask;
  unitId: string;
  copy: string;
  verifier: VerifierWiring;
  hooks: ReturnType<typeof createWiringHooks>;
  jobs: Promise<unknown>[];
  /** Чей коммит лёг в копию: живой `claude` или замена ходами. */
  by: 'live-claude' | 'moves-applied';
}

/** Копия единицы над исходником стенда — настоящая обвязка копий; коммит модели в её ветке. */
async function gateStand(): Promise<Gate> {
  if (gate) return gate;
  const root = join(stand.root, 'gate');
  const home = ensureCoreHome(join(root, 'home'));
  const pinned = await profileOf(
    { repoKey: 'r1', path: stand.repo },
    copyProfileDeps(home.profiles),
  );
  if (!('value' in pinned)) throw new Error(`profile: ${JSON.stringify(pinned)}`);
  const { task } = await openFresh(join(root, 'tasks'));
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: {
      ...CREATED,
      repos: [{ repoKey: 'r1', path: stand.repo, baseRef: TASK.input.repo.baseBranch }],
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
      install: NO_INSTALL,
      env: async () => ({ PATH: process.env.PATH ?? '' }),
    }),
    diskFree: ROOMY,
    background: (job) => jobs.push(job),
    outcomes: { pollMs: 50, waitMs: 240_000 },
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
  let by: Gate['by'];
  if (liveCopy) {
    git(copy, 'fetch', '-q', liveCopy.copy, liveCopy.branch);
    git(copy, 'merge', '-q', '--ff-only', 'FETCH_HEAD');
    by = 'live-claude';
  } else {
    // Замена живого хода: ровно те записи и тот коммит, что делают ходы задачи.
    for (const move of TASK.moves) {
      if (move.op !== 'write') continue;
      const file = join(copy, move.path.replace('${copy}/', ''));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, move.content);
    }
    git(copy, 'add', MIGRATION_UP, MIGRATION_DOWN, CONTRACT_FILE);
    git(copy, 'commit', '-q', '-m', BACKEND_COMMIT);
    by = 'moves-applied';
  }
  gate = { home, task, unitId, copy, verifier, hooks, jobs, by };
  return gate;
}

function bind(g: Gate) {
  const seeded = seedSession(g.task, { stepKind: 'work', unitId: g.unitId });
  const bound = bindingOf(g.task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  return bound.binding;
}

async function check(g: Gate, checkId: string): Promise<ModelCheckReply> {
  const b = bind(g);
  let reply = (await g.verifier.queue.check(g.task, b, { checkId })) as ModelCheckReply;
  for (let i = 0; i < 5 && reply.units[0]?.verdict === 'running'; i += 1)
    reply = (await g.verifier.queue.check(g.task, b, { checkId })) as ModelCheckReply;
  return reply;
}

/** Журнал записи — страницами через `check {recordId, from}`, как его читает модель. */
const logOf = (g: Gate, reply: ModelCheckReply): Promise<string> => {
  const b = bind(g);
  return pagedLog((call) => g.verifier.queue.check(g.task, b, call), reply.recordId);
};

async function recordOf(g: Gate, reply: ModelCheckReply): Promise<CheckRecord> {
  const parts = await g.verifier.queue.parts();
  if (!('value' in parts)) throw new Error('verifier parts');
  const store = parts.value.deps.store({ copyDir: g.copy } as never) as
    | { value: RecordStore }
    | { unknown: string };
  if (!('value' in store)) throw new Error('record store');
  const id = reply.units[0]?.recordId;
  if (!id) throw new Error(`no record: ${JSON.stringify(reply)}`);
  const rec = store.value.record(id);
  if (!('value' in rec)) throw new Error(`record ${id}: ${JSON.stringify(rec)}`);
  return rec.value;
}

describe('P4c backend whole task: migration + contract change through the verifier', () => {
  if (skip !== null)
    it.skip(`live claude part skipped: ${skip} (moves applied directly)`, () => undefined);
  it.runIf(skip === null)(
    'live claude: the scripted turns write migration 0004 (up + down) and the breaking contract in one commit',
    async () => {
      const run = await runCore(stand, configFor(stand, 'claude', 'claimed', { waitMs: 150_000 }));
      expect(run.code, run.stderr.slice(-3000)).toBe(0);
      expect(run.result?.outcome, JSON.stringify(run.notes.slice(-10))).toBe('claimed');
      const copy = run.result!.copy;
      const made = commitsIn(copy, TASK.input.repo.baseBranch, [
        MIGRATION_UP,
        MIGRATION_DOWN,
        CONTRACT_FILE,
      ]);
      expect(made.count).toBe(1);
      expect(made.files[CONTRACT_FILE]).toBe(BREAKING_CONTRACT);
      expect(made.files[MIGRATION_UP]).toMatch(/DROP INDEX stock_moves_item_idx;/);
      liveCopy = { copy, branch: git(copy, 'rev-parse', '--abbrev-ref', 'HEAD').trim() };
    },
    300_000,
  );

  if (pgReason !== null) it.skip(`real postgres skipped: ${pgReason}`, () => undefined);

  it.runIf(pgReason === null)(
    'db:migrate on the task postgres: 0001..0004 up and down green, the DROP INDEX named as a destructive finding in the signed record',
    async (ctx) => {
      const g = await gateStand();
      const reply = await check(g, 'db:migrate');
      if (loopbackLimited(reply)) {
        servicesUnreachable = true;
        ctx.skip(LOOPBACK_SKIP);
      }
      expect(reply.units, JSON.stringify(reply)).toMatchObject([{ unit: '.', verdict: 'pass' }]);
      const log = await logOf(g, reply);
      expect(log).toMatch(/^applied: .*0004_items_tags\.up\.sql/m);
      expect(log).toMatch(/\ndown: reverted\n/);
      // Файл миграции назван путём от корня репозитория (`migrations/…`), как в диффе и в задаче.
      expect(log).toContain(`destructive drop in ${MIGRATION_UP}: DROP INDEX stock_moves_item_idx`);
      const rec = await recordOf(g, reply);
      expect(rec.classOutcome?.class).toBe('migration');
      const value = rec.classOutcome?.class === 'migration' ? rec.classOutcome.value : undefined;
      expect(value).toMatchObject({ down: 'reverted', failed: null });
      expect(value?.applied.at(-1)).toBe(MIGRATION_UP);
      expect(value?.findings).toEqual([
        {
          file: MIGRATION_UP,
          statement: 'DROP INDEX stock_moves_item_idx',
          kind: 'drop',
        },
      ]);
      // Контейнер задачи — одноразовый: метка `claude.ephemeral` и метка задачи.
      const live = await listByLabels(h!, {
        [EPHEMERAL_LABEL]: '1',
        'agentdeck.task': g.task.taskId,
      });
      expect('value' in live && live.value.length).toBe(1);
    },
    300_000,
  );

  it.runIf(pgReason === null)(
    'api:contract: removing DELETE /items/{id} against the pinned base is red with the change named',
    async () => {
      const g = await gateStand();
      const reply = await check(g, 'api:contract');
      expect(reply.verdict, JSON.stringify(reply)).toBe('fail');
      expect(await logOf(g, reply)).toMatch(/\nBREAKING removed paths\.\/items\/\{id\}\.delete/);
      const rec = await recordOf(g, reply);
      const changes =
        rec.classOutcome?.class === 'contract' ? rec.classOutcome.value[0]?.changes : [];
      expect(changes).toContainEqual(
        expect.objectContaining({
          kind: 'removed',
          at: 'paths./items/{id}.delete',
          breaking: true,
        }),
      );
    },
    120_000,
  );

  it.runIf(pgReason === null)(
    'final gate: compose refuses naming api:contract; a compatible contract commit → ready with a composition',
    async (ctx) => {
      // Финальная проверка гонит и db:migrate — тот же недоступный сервис.
      if (servicesUnreachable) ctx.skip(LOOPBACK_SKIP);
      const g = await gateStand();
      const unit = { taskId: g.task.taskId, unitId: g.unitId, repoKey: 'r1', copyDir: g.copy };
      const red = await g.hooks.onFinalGate!(unit);
      expect(red.verdict, JSON.stringify(red)).toMatchObject({
        ok: false,
        code: 'compose-refused',
      });
      expect(JSON.stringify(red.verdict)).toContain('api:contract');
      expect(JSON.stringify(red.verdict)).not.toContain('db:migrate');

      writeFileSync(join(g.copy, CONTRACT_FILE), COMPATIBLE_CONTRACT);
      git(g.copy, 'commit', '-q', '-am', 'contract: keep delete, describe it');
      const green = await g.hooks.onFinalGate!(unit);
      expect(green.verdict, JSON.stringify(green)).toEqual({ ok: true });
      expect(green.compositionId).toEqual(expect.any(String));
      const compose = readJournalLines(g.task.dir, g.task.taskId).lines.filter(
        (l) => l.kind === 'decision' && (l.data as { class: string }).class === 'compose',
      );
      expect(compose.length).toBeGreaterThanOrEqual(2);
      expect(g.by).toBe(liveCopy ? 'live-claude' : 'moves-applied');
    },
    400_000,
  );
});
