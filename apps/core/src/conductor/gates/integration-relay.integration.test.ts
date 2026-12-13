import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SOLO_UNIT, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { judgeUnit } from '../../bootstrap/publish-wiring/attempt.ts';
import { composeForGate } from '../../bootstrap/publish-wiring/compose.ts';
import { unitViewOf } from '../../bootstrap/publish-wiring/unit-view.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { publicationOf } from '../../journal/reduce/publish.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { composeUnit } from '../../publisher/compose/compose.ts';
import { readyJudge } from '../../publisher/ready/ready.ts';
import { sieveText } from '../../publisher/text/index.ts';
import {
  git,
  installer,
  makeRepo,
  taskWithUnit,
  wiring,
} from '../copy/__fixtures__/copy-harness.ts';
import {
  INTEGRATION_CONFLICT_SIGNAL,
  pinnedBaseOf,
  SUCCESSOR_RELAID_SIGNAL,
  unitCopyOf,
} from '../copy/index.ts';
import { predecessorsBaseOf } from '../copy/predecessors-base.ts';
import type { StepCtx, UnitCtx } from '../run/run.types.ts';
import { INTEGRATION_ROLE } from './integrated.ts';
import { INTEGRATION_GATE_STEP, integrationHooks } from './integration-hooks.ts';

// Сквозная обёртка: поведение то же, вызовы видны (свежее слияние голов — дорогая операция).
vi.mock('../copy/predecessors-base.ts', async (original) => {
  const real = await original<typeof import('../copy/predecessors-base.ts')>();
  return { ...real, predecessorsBaseOf: vi.fn(real.predecessorsBaseOf) };
});

/**
 * Настоящий прогон этапа 13 ts-l-03 на настоящем git, настоящих копиях и настоящей сборке коммитов:
 * core → (api ∥ cli) → full-gate (после api и cli, своих коммитов нет) → интеграция после всех.
 * Интеграция зелёная, затем круг правки cli после неё; отказ публикации `reintegrate` — как
 * задумано, а следующий круг ворот интеграции обязан сойтись, а не повторять один и тот же
 * конфликт до предела кругов. Подменены только часы git (дата коммита).
 *
 * @covers conductor/copy/integration-base.ts
 */

const TRAILER = '\n\nCo-Authored-By: Helper <helper@example.com>';
const CTX = {
  config: { companyNames: [], requireSignOff: false },
  convention: null,
  localRoots: [],
};

function withClock<T>(iso: string, fn: () => T): T {
  const prev = { c: process.env.GIT_COMMITTER_DATE, a: process.env.GIT_AUTHOR_DATE };
  process.env.GIT_COMMITTER_DATE = iso;
  process.env.GIT_AUTHOR_DATE = iso;
  try {
    return fn();
  } finally {
    if (prev.c === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = prev.c;
    if (prev.a === undefined) delete process.env.GIT_AUTHOR_DATE;
    else process.env.GIT_AUTHOR_DATE = prev.a;
  }
}

const gitAt = (iso: string) => ({
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    GIT_COMMITTER_DATE: iso,
    GIT_AUTHOR_DATE: iso,
  },
});

function addUnit(task: LiveTask, name: string, after: string[], role?: typeof INTEGRATION_ROLE) {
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
      name,
      after,
      ...(role ? { role } : {}),
    },
  });
  return unitId;
}

function ready(task: LiveTask, unitId: string): void {
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId,
    data: { unitId, event: 'start', from: 'planned', to: 'running' },
  });
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId,
    data: { unitId, event: 'ready', from: 'running', to: 'ready-to-publish' },
  });
}

function signals(task: LiveTask, signal: string) {
  return readJournalLines(task.dir, task.taskId)
    .lines.filter((l) => l.kind === 'signal')
    .map((l) => l.data as { signal: string; detail: string; subject: string })
    .filter((d) => d.signal === signal);
}

interface StandOptions {
  /** У full-gate свой коммит — он не преемник без работы. */
  gateOwnCommit?: boolean;
  /** full-gate после одного cli (а не после api и cli): основа — имя ветки единственного предшественника. */
  gateAfterCliOnly?: boolean;
  /** full-gate ещё идёт (`running`), до `ready-to-publish` не дошёл. */
  gateRunning?: boolean;
  /** База задачи — ветка `main` и удалённый `origin` (голый клон): публикатор читает базу на сервере. */
  withOrigin?: boolean;
}

async function stand(opts: StandOptions = {}) {
  const { repo } = makeRepo();
  const base = git(repo, 'rev-parse', 'HEAD');
  if (opts.withOrigin) {
    const origin = join(tempDir('relay-origin-'), 'origin.git');
    git(repo, 'clone', '-q', '--bare', repo, origin);
    git(repo, 'remote', 'add', 'origin', origin);
  }
  const { task, unitId: core } = await taskWithUnit(repo, opts.withOrigin ? 'main' : base);
  const api = addUnit(task, 'api', [core]);
  const cli = addUnit(task, 'cli', [core]);
  const gate = addUnit(task, 'full-gate', opts.gateAfterCliOnly ? [cli] : [api, cli]);
  const integ = addUnit(task, 'integration', [core, api, cli, gate], INTEGRATION_ROLE);
  const w = wiring(task, tempDir('relay-'), installer().install);
  const dirOf = (id: string) => unitCopyOf(task, id)!.dir;
  const commit = async (id: string, file: string, text: string, message: string, iso: string) => {
    if (!unitCopyOf(task, id)) expect('value' in (await w.prepare(task.taskId, id))).toBe(true);
    writeFileSync(join(dirOf(id), file), text);
    git(dirOf(id), 'add', file);
    withClock(iso, () => git(dirOf(id), 'commit', '-q', '-m', message));
  };
  await commit(core, 'core.ts', 'export const core = 1;\n', 'feat: core', '2026-11-20T14:00:00Z');
  ready(task, core);
  await commit(api, 'api.ts', 'export const api = 1;\n', 'feat: api', '2026-11-20T14:10:00Z');
  ready(task, api);
  await commit(
    cli,
    'cli.ts',
    'export const cli = 1;\n',
    `feat: cli${TRAILER}`,
    '2026-11-20T14:11:00Z',
  );
  const composeCli = (iso: string) =>
    composeUnit(
      dirOf(cli),
      task.state.units[cli]!.branch,
      pinnedBaseOf(task, cli)!,
      { unitMessage: 'Archive (cli)', sieve: (t) => sieveText('commit', t, CTX), convention: null },
      gitAt(iso),
    );
  // Первая сборка cli: подпись снята — голова переписана (это `3fdcaa6` прогона).
  const first = await composeCli('2026-11-20T14:30:00Z');
  expect(first.shape).toBe('re-messaged');
  ready(task, cli);
  // full-gate встаёт на слияние api + cli; своих коммитов у него нет (или один — для отрицания).
  expect('value' in (await w.prepare(task.taskId, gate))).toBe(true);
  if (opts.gateOwnCommit)
    await commit(gate, 'gate.md', '# gate\n', 'docs: gate notes', '2026-11-20T14:34:00Z');
  if (opts.gateRunning)
    task.append({
      kind: 'unit.transition',
      actor: 'core',
      unitId: gate,
      data: { unitId: gate, event: 'start', from: 'planned', to: 'running' },
    });
  else ready(task, gate);
  const hooks = integrationHooks({
    live: (id) => (id === task.taskId ? task : undefined),
    prepare: (taskId, unitId) => w.prepare(taskId, unitId),
  });
  const gateStep = () =>
    hooks.postStep!(
      {
        taskId: task.taskId,
        unitId: integ,
        def: { id: INTEGRATION_GATE_STEP },
      } as unknown as StepCtx,
      null,
    );
  // Интеграция зелёная (копия ложится на слияние всех голов).
  expect((await gateStep()).verdict).toEqual({ ok: true });
  expect(unitCopyOf(task, integ)).toBeDefined();
  /** История cli переписана (новое сообщение) и правка тех же строк — как в прогоне. */
  const rewriteCli = async (n: number, minute: number) => {
    withClock(`2026-11-20T15:${String(minute).padStart(2, '0')}:00Z`, () =>
      git(dirOf(cli), 'commit', '-q', '--amend', '-m', `feat: cli archive command v${n}`),
    );
    await commit(
      cli,
      'cli.ts',
      `export const cli = ${n};\n`,
      `fix: cli ${n}`,
      `2026-11-20T15:${String(minute + 1).padStart(2, '0')}:00Z`,
    );
  };
  const headOf = (id: string) =>
    git(repo, 'rev-parse', `refs/heads/${task.state.units[id]!.branch}`);
  return {
    task,
    repo,
    core,
    api,
    cli,
    gate,
    integ,
    w,
    dirOf,
    commit,
    composeCli,
    first,
    hooks,
    gateStep,
    rewriteCli,
    headOf,
  };
}

const OID = /^[0-9a-f]{40,64}$/;

/** Путь внутри каталога git копии (`index.lock`); git отвечает путём от копии или абсолютным. */
function gitPath(dir: string, name: string): string {
  const got = git(dir, 'rev-parse', '--git-path', name);
  return isAbsolute(got) ? got : join(dir, got);
}

/** Замок ссылки ветки в общем каталоге git: `update-ref` и `reset` на ветке получат отказ. */
function refLock(repo: string, branch: string): string {
  return (
    join(
      git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      'refs',
      'heads',
      ...branch.split('/'),
    ) + '.lock'
  );
}

describe('ts-l-03 relay guards: what the core never re-lays', () => {
  it('a successor whose MR is journaled is never re-laid (05 §Push): the conflict stays named', async () => {
    const s = await stand();
    const branch = s.task.state.units[s.gate]!.branch;
    s.task.append({
      kind: 'publish.mr',
      actor: 'core',
      unitId: s.gate,
      data: {
        unitId: s.gate,
        forge: 'gitlab',
        mrId: '1',
        mrIid: 4,
        url: 'https://forge.example.com/g/p/-/merge_requests/4',
        sourceBranch: branch,
        actionId: newId(),
      },
    });
    const before = s.headOf(s.gate);
    await s.rewriteCli(2, 0);
    expect((await s.gateStep()).verdict).toMatchObject({ ok: false, code: 'integration-conflict' });
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
    expect(s.headOf(s.gate)).toBe(before);
    s.task.close();
  }, 180_000);

  it('a successor still running is never re-laid under its live session', async () => {
    const s = await stand({ gateRunning: true });
    const before = s.headOf(s.gate);
    await s.rewriteCli(2, 0);
    expect((await s.gateStep()).verdict).toMatchObject({ ok: false, code: 'integration-conflict' });
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
    expect(s.headOf(s.gate)).toBe(before);
    s.task.close();
  }, 180_000);

  it('a successor copy with uncommitted edits to a tracked file is never reset: the edit survives', async () => {
    const s = await stand();
    const before = s.headOf(s.gate);
    writeFileSync(join(s.dirOf(s.gate), 'api.ts'), 'export const api = 99;\n');
    await s.rewriteCli(2, 0);
    expect((await s.gateStep()).verdict).toMatchObject({ ok: false, code: 'integration-conflict' });
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
    expect(s.headOf(s.gate)).toBe(before);
    expect(readFileSync(join(s.dirOf(s.gate), 'api.ts'), 'utf8')).toBe('export const api = 99;\n');
    s.task.close();
  }, 180_000);
});

describe('ts-l-03 relay: repeated rewrites and failed moves', () => {
  it('one predecessor rewritten twice → the successor is re-laid twice; the journal pins a sha, never the branch name', async () => {
    const s = await stand({ gateAfterCliOnly: true });
    await s.rewriteCli(2, 0);
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    const one = signals(s.task, SUCCESSOR_RELAID_SIGNAL);
    expect(one).toHaveLength(1);
    const firstTo = (JSON.parse(one[0]!.detail) as { to: string }).to;
    expect(firstTo).toMatch(OID);
    expect(firstTo).toBe(s.headOf(s.gate));
    expect(pinnedBaseOf(s.task, s.gate)).toBe(firstTo);
    // Вторая перезапись той же истории: преемник снова без своей работы — снова пересборка.
    await s.rewriteCli(3, 10);
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    const two = signals(s.task, SUCCESSOR_RELAID_SIGNAL);
    expect(two).toHaveLength(2);
    const second = JSON.parse(two[1]!.detail) as { from: string; to: string };
    expect(second.from).toBe(firstTo);
    expect(second.to).toMatch(OID);
    expect(second.to).toBe(s.headOf(s.cli));
    expect(git(s.dirOf(s.gate), 'show', 'HEAD:cli.ts')).toBe('export const cli = 3;');
    s.task.close();
  }, 240_000);

  it('a locked copy index or branch ref → a named red round, no throw, no relay signal, the copy clean on its old head; unlocked → the next round re-lays', async () => {
    const s = await stand();
    const branch = s.task.state.units[s.gate]!.branch;
    const before = s.headOf(s.gate);
    await s.rewriteCli(2, 0);
    const clean = () => git(s.dirOf(s.gate), 'status', '--porcelain', '--untracked-files=no');
    for (const lock of [gitPath(s.dirOf(s.gate), 'index.lock'), refLock(s.repo, branch)]) {
      writeFileSync(lock, '');
      try {
        const got = await s.gateStep();
        expect(got.verdict).toMatchObject({ ok: false, code: 'integration-conflict' });
        expect((got.verdict as { reason: string }).reason).toContain(`successor relay ${s.gate}`);
      } finally {
        rmSync(lock, { force: true });
      }
      expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
      expect(s.headOf(s.gate)).toBe(before);
      expect(git(s.dirOf(s.gate), 'rev-parse', 'HEAD')).toBe(before);
      expect(clean()).toBe('');
    }
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toHaveLength(1);
    expect(clean()).toBe('');
    s.task.close();
  }, 240_000);

  it('a successor whose copy is released is re-laid by `update-ref`; a locked ref is a named red round, no throw', async () => {
    const s = await stand();
    const branch = s.task.state.units[s.gate]!.branch;
    const copy = unitCopyOf(s.task, s.gate)!;
    s.task.append({ kind: 'resource.released', actor: 'core', data: { rid: copy.rid } });
    expect(unitCopyOf(s.task, s.gate)).toBeUndefined();
    const before = s.headOf(s.gate);
    await s.rewriteCli(2, 0);
    const lock = refLock(s.repo, branch);
    writeFileSync(lock, '');
    try {
      const got = await s.gateStep();
      expect(got.verdict).toMatchObject({ ok: false, code: 'integration-conflict' });
      expect((got.verdict as { reason: string }).reason).toContain(`successor relay ${s.gate}`);
    } finally {
      rmSync(lock, { force: true });
    }
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
    expect(s.headOf(s.gate)).toBe(before);
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    const relaid = signals(s.task, SUCCESSOR_RELAID_SIGNAL);
    expect(relaid).toHaveLength(1);
    expect(s.headOf(s.gate)).toBe((JSON.parse(relaid[0]!.detail) as { to: string }).to);
    s.task.close();
  }, 240_000);

  it('a relay that moved the branch but never reached the journal (crash) → the next round journals it from the deterministic merge; the base is re-pinned and base..head is empty', async () => {
    const s = await stand();
    const oldGate = s.headOf(s.gate);
    await s.rewriteCli(2, 0);
    // Перенос ядра до записи сигнала: ветка и копия уже на свежем слиянии голов, журнал молчит.
    const fresh = await predecessorsBaseOf(s.task, s.gate, s.repo);
    expect(fresh).toMatch(OID);
    git(s.dirOf(s.gate), 'reset', '--hard', '--quiet', fresh as string);
    expect(pinnedBaseOf(s.task, s.gate)).toBe(oldGate);
    expect(git(s.dirOf(s.gate), 'diff', '--name-only', oldGate, 'HEAD')).toBe('cli.ts');
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    const relaid = signals(s.task, SUCCESSOR_RELAID_SIGNAL);
    expect(relaid).toHaveLength(1);
    expect(JSON.parse(relaid[0]!.detail)).toEqual({ from: oldGate, to: fresh, moved: s.cli });
    expect(s.headOf(s.gate)).toBe(fresh);
    expect(pinnedBaseOf(s.task, s.gate)).toBe(fresh);
    expect(git(s.dirOf(s.gate), 'diff', '--name-only', fresh as string, 'HEAD')).toBe('');
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toHaveLength(1);
    s.task.close();
  }, 240_000);

  it('a successor on the fresh merge while no predecessor left its base (both moved back by hand) → no relay signal, the base stays pinned', async () => {
    const s = await stand({ gateAfterCliOnly: true });
    const pinned = s.headOf(s.gate);
    expect(pinned).toBe(s.headOf(s.cli));
    // Предшественник и преемник вручную отведены на коммит ПОД базой: голова преемника равна
    // свежему слиянию (одна ветка), но никто от базы не уходил — переноса ядра не было.
    const back = git(s.dirOf(s.cli), 'rev-parse', 'HEAD^');
    git(s.dirOf(s.cli), 'reset', '--hard', '--quiet', back);
    git(s.dirOf(s.gate), 'reset', '--hard', '--quiet', back);
    expect(s.headOf(s.gate)).toBe(back);
    expect(s.headOf(s.cli)).toBe(back);
    expect(pinnedBaseOf(s.task, s.gate)).not.toBe(back);
    await s.gateStep();
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
    expect(pinnedBaseOf(s.task, s.gate)).toBe(pinned);
    s.task.close();
  }, 240_000);

  it('the relaid successor publishes through regate: the old composition is refused "regate", the recomposition on the relay base carries no predecessor commit and passes it', async () => {
    const s = await stand({ withOrigin: true });
    const deps = {
      coreHome: tempDir('relay-home-'),
      git: {},
      now: () => Date.now(),
      forgeFor: () => ({ port: {} as never, credential: null }),
      judge: readyJudge(),
      outbox: () => {
        throw new Error('the probe never writes to the outbox');
      },
    };
    const unit = { taskId: s.task.taskId, unitId: s.gate } as UnitCtx;
    const oldBase = pinnedBaseOf(s.task, s.gate)!;
    const c1 = newId();
    expect(await composeForGate(s.task, unit, c1, deps)).toEqual({ ok: true });
    await s.rewriteCli(2, 0);
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    const to = (JSON.parse(signals(s.task, SUCCESSOR_RELAID_SIGNAL)[0]!.detail) as { to: string })
      .to;
    // Состав до пересборки описывает старое дерево: публикация отказывает `regate`.
    expect(await judgeUnit(deps, s.task, s.gate, c1, true)).toMatchObject({
      kind: 'refused',
      next: 'regate',
    });
    // Новая сборка — от основы пересборки: `база..голова` пуст, коммитов предшественников нет.
    const view = await unitViewOf(s.task, s.gate);
    expect(view).toMatchObject({ value: { base: to } });
    expect(git(s.dirOf(s.gate), 'diff', '--name-only', to, 'HEAD')).toBe('');
    // От старой основы та же голова несла бы правку cli чужими коммитами.
    expect(git(s.dirOf(s.gate), 'diff', '--name-only', oldBase, 'HEAD')).toBe('cli.ts');
    const c2 = newId();
    expect(await composeForGate(s.task, unit, c2, deps)).toEqual({ ok: true });
    expect(publicationOf(s.task.state, s.gate).composed).toMatchObject({
      compositionId: c2,
      commits: [],
    });
    expect(await judgeUnit(deps, s.task, s.gate, c2, true)).toMatchObject({ kind: 'allowed' });
    s.task.close();
  }, 240_000);
});

describe('ts-l-03: a fix round on a unit after a green integration converges', () => {
  it('cli fix commit with a Co-Authored-By trailer after the green integration → recompose keeps the integrated commit, publish refused "reintegrate", the next integration round is green with no conflict', async () => {
    const s = await stand();
    await s.commit(
      s.cli,
      'cli.ts',
      'export const cli = 2;\n',
      `fix: cli${TRAILER}`,
      '2026-11-20T14:40:00Z',
    );
    const second = await s.composeCli('2026-11-20T14:43:00Z');
    expect(second.commits[0]).toBe(s.first.head);
    const refused = await s.hooks.onPublish!(
      { taskId: s.task.taskId, unitId: s.cli } as never,
      null,
    );
    expect(refused).toMatchObject({ kind: 'refused', next: 'reintegrate' });
    const before = signals(s.task, INTEGRATION_CONFLICT_SIGNAL).length;
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    expect(signals(s.task, INTEGRATION_CONFLICT_SIGNAL)).toHaveLength(before);
    const integ = s.dirOf(s.integ);
    expect(git(integ, 'show', 'HEAD:cli.ts')).toBe('export const cli = 2;');
    expect(
      await s.hooks.onPublish!({ taskId: s.task.taskId, unitId: s.cli } as never, null),
    ).toBeNull();
    s.task.close();
  }, 180_000);

  it('cli history rewritten after the green integration (amended, then a fix of the same lines) → full-gate, a successor with no own commits, is re-laid on the fresh predecessor heads and the integration round is green', async () => {
    const s = await stand();
    const oldGate = git(s.repo, 'rev-parse', `refs/heads/${s.task.state.units[s.gate]!.branch}`);
    // Переписанная история cli (перебазировка, новое сообщение) и правка тех же строк.
    withClock('2026-11-20T14:38:00Z', () =>
      git(s.dirOf(s.cli), 'commit', '-q', '--amend', '-m', 'feat: cli archive command'),
    );
    await s.commit(s.cli, 'cli.ts', 'export const cli = 2;\n', 'fix: cli', '2026-11-20T14:40:00Z');
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    const relaid = signals(s.task, SUCCESSOR_RELAID_SIGNAL);
    expect(relaid).toHaveLength(1);
    expect(relaid[0]!.subject).toBe(s.gate);
    const gateHead = git(s.repo, 'rev-parse', `refs/heads/${s.task.state.units[s.gate]!.branch}`);
    expect(gateHead).not.toBe(oldGate);
    expect(JSON.parse(relaid[0]!.detail)).toEqual({ from: oldGate, to: gateHead, moved: s.cli });
    // Копия преемника стоит на новой голове; в ней — правка cli.
    expect(git(s.dirOf(s.gate), 'rev-parse', 'HEAD')).toBe(gateHead);
    expect(git(s.dirOf(s.gate), 'show', 'HEAD:cli.ts')).toBe('export const cli = 2;');
    const cliHead = git(s.repo, 'rev-parse', `refs/heads/${s.task.state.units[s.cli]!.branch}`);
    git(s.repo, 'merge-base', '--is-ancestor', cliHead, gateHead);
    // Повторный круг: преемник уже на свежих головах — второй пересборки нет.
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toHaveLength(1);
    s.task.close();
  }, 180_000);

  it('a successor with its own commit is never re-laid: the rewritten cli history stays a named integration conflict', async () => {
    const s = await stand({ gateOwnCommit: true });
    withClock('2026-11-20T14:38:00Z', () =>
      git(s.dirOf(s.cli), 'commit', '-q', '--amend', '-m', 'feat: cli archive command'),
    );
    await s.commit(s.cli, 'cli.ts', 'export const cli = 2;\n', 'fix: cli', '2026-11-20T14:40:00Z');
    const got = await s.gateStep();
    expect(got.verdict).toMatchObject({ ok: false, code: 'integration-conflict' });
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
    expect(JSON.parse(signals(s.task, INTEGRATION_CONFLICT_SIGNAL).at(-1)!.detail).files).toEqual([
      'cli.ts',
    ]);
    s.task.close();
  }, 180_000);

  it('a successor with its own commit and no predecessor moved → the gate round never computes its predecessor merge', async () => {
    const s = await stand({ gateOwnCommit: true });
    const spy = vi.mocked(predecessorsBaseOf);
    const forGate = () => spy.mock.calls.filter(([, unitId]) => unitId === s.gate).length;
    spy.mockClear();
    expect((await s.gateStep()).verdict).toEqual({ ok: true });
    expect(forGate()).toBe(0);
    // Положительный контроль: предшественник ушёл — слияние считается (и даёт другой sha).
    await s.rewriteCli(2, 0);
    await s.gateStep();
    expect(forGate()).toBeGreaterThan(0);
    expect(signals(s.task, SUCCESSOR_RELAID_SIGNAL)).toEqual([]);
    s.task.close();
  }, 180_000);
});
