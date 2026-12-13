import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Profile } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { copyWiring, serialInstallsUntilWarm } from '../../bootstrap/copy-wiring.ts';
import type { InstallOutcome } from '../../platform/install-run.ts';
import { CREATED, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { toSlashes } from '../../lib/glob/glob.ts';
import { samePath } from '../../platform/paths.ts';
import { removeVerified } from '../../platform/safe-io/remove.ts';
import {
  LOCK,
  PROFILE,
  decisions,
  git,
  installer,
  makeRepo,
  taskWithUnit,
  wiring,
} from './__fixtures__/copy-harness.ts';

/**
 * Копия единицы по настоящему пути (04:97-99): настоящий git во временном репозитории, ядро через
 * `copyWiring` — тот же вход, что у дирижёра. Подменён только запуск установщика (внешняя
 * граница: сеть реестра пакетов), и он ведёт себя как настоящий — пишет `node_modules` и
 * переписывает lock-файл.
 */

describe('unit copy setup', () => {
  it('copy from the pinned base, local layer by list, install, lock file reverted, long paths on, real-path cwd, decision journaled', async () => {
    const { repo, base, head } = makeRepo();
    const { task, unitId, branch } = await taskWithUnit(repo, base);
    const root = tempDir('cpw-');
    const inst = installer();
    const got = await wiring(task, root, inst.install).prepare(task.taskId, unitId);
    if (!('value' in got)) throw new Error(JSON.stringify(got));
    const { decision, placed } = got.value;
    if (!placed) throw new Error('no copy placed');

    // Закреплённая база, не HEAD основной копии; ветка единицы; путь настоящий.
    expect(git(placed.dir, 'rev-parse', 'HEAD')).toBe(base);
    expect(base).not.toBe(head);
    expect(git(placed.dir, 'branch', '--show-current')).toBe(branch);
    expect(placed.dir).toBe(realpathSync.native(placed.dir));
    // Локальный слой по списку: .env.local пришёл, secrets.txt и node_modules — названы.
    expect(readFileSync(join(placed.dir, '.env.local'), 'utf8')).toBe('FEATURE_FLAG=1\n');
    expect(existsSync(join(placed.dir, 'secrets.txt'))).toBe(false);
    expect(existsSync(join(placed.dir, 'node_modules', 'x'))).toBe(false);
    // Установка — командой проекта, в копии, с пином окружения; lock-файл откачен.
    expect(inst.calls.map((c) => `${c.command} ${c.args.join(' ')}`)).toEqual([
      'pnpm install --frozen-lockfile --prefer-offline',
    ]);
    expect(samePath(inst.calls[0]!.cwd, placed.dir)).toBe(true);
    expect(existsSync(join(placed.dir, 'node_modules', 'dep'))).toBe(true);
    expect(readFileSync(join(placed.dir, 'pnpm-lock.yaml'), 'utf8')).toBe(LOCK);
    expect(git(placed.dir, 'status', '--porcelain')).toBe('');
    // Длинные пути: Windows — включены и прочитаны назад, иначе не нужны.
    if (process.platform === 'win32') {
      expect(placed.longPaths).toEqual({ value: 'on' });
      expect(git(repo, 'config', '--local', 'core.longpaths')).toBe('true');
    } else expect(placed.longPaths).toEqual({ value: 'not-needed' });

    expect(decision.verdict).toBe('ready-with-gaps');
    expect(decision.envPrepared).toBe(true);
    expect(decision.leftBehind.map((l) => `${l.kind}:${l.subject}`)).toEqual([
      'unlisted:secrets.txt',
      'build-env:node_modules/',
      'lockfiles:pnpm-lock.yaml',
    ]);
    expect(decisions(task).filter((d) => d.class === 'copy-setup')).toHaveLength(1);
    const copy = Object.values(task.state.resources).find((r) => r.kind === 'copy');
    expect(copy?.status).toBe('live');
    task.close();
  });

  it('resume after the decision is journaled: the copy is taken as is, setup and install never rerun', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId } = await taskWithUnit(repo, base);
    const root = tempDir('cpw-');
    const inst = installer();
    const w = wiring(task, root, inst.install);
    const first = await w.prepare(task.taskId, unitId);
    const again = await w.prepare(task.taskId, unitId);
    if (!('value' in first) || !('value' in again)) throw new Error('prepare unread');
    expect(again.value.journaled).toBe(false);
    expect(again.value.decision).toEqual(first.value.decision);
    expect(inst.calls).toHaveLength(1);
    expect(decisions(task).filter((d) => d.class === 'copy-setup')).toHaveLength(1);
    expect(Object.values(task.state.resources).filter((r) => r.kind === 'copy')).toHaveLength(1);
    task.close();
  });

  it('install failure never blocks silently: decision failed with the log tail, journaled for the step', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId } = await taskWithUnit(repo, base);
    const out =
      'Progress: resolved 1\nERR_PNPM_FETCH_404 GET https://registry.example/x: Not Found\n';
    const inst = installer({ exit: 1, output: out });
    const got = await wiring(task, tempDir('cpw-'), inst.install).prepare(task.taskId, unitId);
    if (!('value' in got)) throw new Error('prepare unread');
    const d = got.value.decision;
    expect(d.verdict).toBe('failed');
    expect(d.envPrepared).toBe(false);
    expect(d.failure?.stage).toBe('install');
    expect(d.failure?.firstError).toContain('ERR_PNPM_FETCH_404');
    expect(d.brief.join('\n')).toContain('ERR_PNPM_FETCH_404');
    const journaled = decisions(task).find((x) => x.class === 'copy-setup');
    expect(journaled?.output?.verdict).toBe('failed');
    task.close();
  });

  it('a failed install is retried only until the unit has a done editing step; after it nothing reruns and the agent lock edit stays', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId } = await taskWithUnit(repo, base);
    const inst = installer({ exit: 1, output: 'ERR_PNPM_META_FETCH_FAIL offline\n' });
    const w = wiring(task, tempDir('cpw-'), inst.install);
    const first = await w.prepare(task.taskId, unitId);
    if (!('value' in first)) throw new Error('prepare unread');
    expect(first.value.decision).toMatchObject({ verdict: 'failed', installFailed: true });
    // До первой сданной правки повтор есть: копию ещё никто не правил, откатывать нечего.
    const retry = await w.prepare(task.taskId, unitId);
    if (!('value' in retry)) throw new Error('prepare unread');
    expect(retry.value.journaled).toBe(true);
    expect(inst.calls).toHaveLength(2);
    // Шаг работы сдан; агент добавил зависимость, правка lock-файла не закоммичена.
    const stepId = doneStep(task, unitId, 'work');
    expect(task.state.steps[stepId]?.state).toBe('done');
    const dir = retry.value.placed?.dir ?? '';
    const edited = `${LOCK}# agent added dep foo\n`;
    writeFileSync(join(dir, 'pnpm-lock.yaml'), edited);
    const after = await w.prepare(task.taskId, unitId);
    if (!('value' in after)) throw new Error('prepare unread');
    expect(after.value.journaled).toBe(false);
    expect(after.value.decision).toMatchObject({ verdict: 'failed', installFailed: true });
    expect(after.value.decision.brief.join('\n')).toContain('ERR_PNPM_META_FETCH_FAIL');
    expect(inst.calls).toHaveLength(2);
    expect(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')).toBe(edited);
    expect(decisions(task).filter((d) => d.class === 'copy-setup')).toHaveLength(2);
    task.close();
  });

  it('an unreadable profile fails at install once and is never retried', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId } = await taskWithUnit(repo, base);
    const inst = installer();
    const unread = { unknown: 'EACCES profile' } as unknown as typeof PROFILE;
    const w = wiring(task, tempDir('cpw-'), inst.install, unread);
    const first = await w.prepare(task.taskId, unitId);
    if (!('value' in first)) throw new Error('prepare unread');
    expect(first.value.decision.failure).toMatchObject({
      stage: 'install',
      tail: 'install plan: profile: EACCES profile',
    });
    expect(first.value.decision.installFailed).toBeUndefined();
    const again = await w.prepare(task.taskId, unitId);
    if (!('value' in again)) throw new Error('prepare unread');
    expect(again.value.journaled).toBe(false);
    expect(inst.calls).toHaveLength(0);
    expect(decisions(task).filter((d) => d.class === 'copy-setup')).toHaveLength(1);
    task.close();
  });

  it('F-173: the first error comes from the whole install output, not from the 2 000-char tail of a long npm error tree', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId } = await taskWithUnit(repo, base);
    const tree = Array.from(
      { length: 80 },
      (_, i) => `npm error   peer dep-${i}@"^${i}.0.0" from consumer-${i}@1.0.0`,
    );
    const out = [
      'npm error code ERESOLVE',
      'npm error ERESOLVE unable to resolve dependency tree',
      ...tree,
      'npm error A complete log of this run can be found in: /logs/debug.log',
    ].join('\n');
    const got = await wiring(
      task,
      tempDir('cpw-'),
      installer({ exit: 1, output: out }).install,
    ).prepare(task.taskId, unitId);
    if (!('value' in got)) throw new Error('prepare unread');
    const d = got.value.decision;
    expect(d.failure?.stage).toBe('install');
    // Хвост остаётся хвостом: начало дерева в него не влезает.
    expect(d.failure?.tail).not.toContain('npm error code ERESOLVE');
    expect(d.failure?.tail).toContain('A complete log of this run');
    expect(d.failure?.firstError).toBe('npm error code ERESOLVE');
    expect(d.brief.join('\n')).toContain('Failed at install: npm error code ERESOLVE');
    task.close();
  });

  it('F-175: a nested module the root tool does not install gets its own step; a uv member is covered by the root sync; generic is a note', async () => {
    const { repo, base } = makeRepo({
      'svc/go.mod': 'module example.com/svc\n\ngo 1.22\n',
      'svc/tools/go.mod': 'module example.com/svc/tools\n\ngo 1.22\n',
      'py/pyproject.toml':
        '[project]\nname = "root"\n\n[tool.uv.workspace]\nmembers = [\n  "packages/*",\n]\nexclude = ["packages/skip"]\n',
      'py/uv.lock': 'version = 1\n',
      'py/packages/a/pyproject.toml': '[project]\nname = "a"\n',
      'py/packages/skip/pyproject.toml': '[project]\nname = "skip"\n',
      'py/scripts/pyproject.toml': '[project]\nname = "scripts"\n',
      'py/scripts/uv.lock': 'version = 1\n',
    });
    const { task, unitId } = await taskWithUnit(repo, base);
    // Только запись вызова: установщик — внешняя граница, план и его cwd — проверяемый путь.
    const calls: { cwd: string; cmd: string }[] = [];
    const install: ReturnType<typeof installer>['install'] = async (spec) => {
      calls.push({ cwd: spec.cwd, cmd: `${spec.command} ${spec.args.join(' ')}` });
      return { exit: 0, timedOut: false, ms: 1, output: 'ok' };
    };
    const stacks = [
      { stack: 'js-ts', root: '' },
      { stack: 'go', root: 'svc' },
      { stack: 'go', root: 'svc/tools' },
      { stack: 'python', root: 'py' },
      { stack: 'python', root: 'py/packages/a' },
      { stack: 'python', root: 'py/packages/skip' },
      { stack: 'python', root: 'py/scripts' },
    ];
    const profile = { value: { stacks, packageManager: null } as unknown as Profile };
    const got = await wiring(task, tempDir('cpw-'), install, profile).prepare(task.taskId, unitId);
    if (!('value' in got)) throw new Error(JSON.stringify(got));
    const dir = got.value.placed?.dir ?? '';
    const where = (cwd: string): string => toSlashes(relative(dir, cwd)) || '.';
    expect(calls.map((c) => `${where(c.cwd)}: ${c.cmd}`)).toEqual([
      // Проба прогрева pnpm — в корне его шага, до установки; у go и uv самодоставки нет.
      '.: pnpm --version',
      '.: pnpm install --frozen-lockfile --prefer-offline',
      'py: uv sync --frozen --all-packages',
      'svc: go mod download',
      'svc/tools: go mod download',
      'py/scripts: uv sync --frozen',
    ]);
    const notes = got.value.decision.leftBehind.filter((l) => l.kind === 'install-note');
    expect(notes.map((n) => n.subject)).toEqual(['python at py/packages/skip']);
    task.close();

    const g = makeRepo();
    const gt = await taskWithUnit(g.repo, g.base);
    const generic = {
      value: {
        stacks: [{ stack: 'generic', root: '' }],
        packageManager: null,
      } as unknown as Profile,
    };
    const gotG = await wiring(gt.task, tempDir('cpw-'), installer().install, generic).prepare(
      gt.task.taskId,
      gt.unitId,
    );
    if (!('value' in gotG)) throw new Error(JSON.stringify(gotG));
    const gNotes = gotG.value.decision.leftBehind.filter((l) => l.kind === 'install-note');
    expect(gNotes.map((n) => n.subject)).toEqual(['generic at .']);
    expect(gotG.value.decision.verdict).toBe('ready-with-gaps');
    gt.task.close();
    // Две настоящие копии в одном тесте: под нагрузкой машины каждая выкладка — 10–15 с, и общий
    // предел 20 с краснел без всякой поломки (замер 18.11: 28,9 с).
  }, 60_000);

  it('unreadable pinned base: failed at create, journaled, no copy and no resource', async () => {
    const { repo } = makeRepo();
    const { task, unitId } = await taskWithUnit(repo, 'no-such-ref');
    const root = tempDir('cpw-');
    const got = await wiring(task, root, installer().install).prepare(task.taskId, unitId);
    if (!('value' in got)) throw new Error('prepare unread');
    expect(got.value.decision.failure?.stage).toBe('create');
    expect(got.value.placed).toBeUndefined();
    expect(decisions(task).find((x) => x.class === 'copy-setup')?.output?.verdict).toBe('failed');
    expect(Object.values(task.state.resources)).toEqual([]);
    task.close();
  });

  it('a foreign directory at the copy path is refused, never removed', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId, branch } = await taskWithUnit(repo, base);
    const root = tempDir('cpw-');
    const target = join(root, 'copies', branch.replace('/', '-'));
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'mine.txt'), 'human file\n');
    const got = await wiring(task, root, installer().install).prepare(task.taskId, unitId);
    if (!('value' in got)) throw new Error('prepare unread');
    expect(got.value.decision.failure?.stage).toBe('create');
    expect(got.value.decision.failure?.tail).toContain('foreign-dir');
    expect(readFileSync(join(target, 'mine.txt'), 'utf8')).toBe('human file\n');
    task.close();
  });

  it('removal: the main checkout and uncommitted work are refused; own layer dirt is removed and verified by read-back', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId, branch } = await taskWithUnit(repo, base);
    const root = tempDir('cpw-');
    const w = wiring(task, root, installer().install);
    const got = await w.prepare(task.taskId, unitId);
    if (!('value' in got) || !got.value.placed) throw new Error('prepare unread');
    const dir = got.value.placed.dir;

    expect(await w.remove(task.taskId, unitId, { repo, dir: repo, branch })).toEqual({
      ok: false,
      refused: 'the main checkout is never removed',
    });
    writeFileSync(join(dir, 'package.json'), '{"name":"edited"}\n');
    const refused = await w.remove(task.taskId, unitId, { repo, dir, branch });
    expect(refused).toEqual({ ok: false, refused: 'uncommitted work in the copy: package.json' });
    expect(existsSync(dir)).toBe(true);

    git(dir, 'checkout', '--', 'package.json');
    const removed = await w.remove(task.taskId, unitId, { repo, dir, branch });
    expect(removed.ok).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(branch.replace('/', '-'));
    const copy = Object.values(task.state.resources).find((r) => r.kind === 'copy');
    expect(copy?.status).toBe('verified');
    task.close();
    removeVerified(root);
  });

  it('a task not live in this core is unknown, not a crash', async () => {
    const w = copyWiring({
      registry: { live: () => undefined },
      layout: { logs: tempDir() },
      profileOf: async () => PROFILE,
    });
    expect(await w.prepare('t', 'u')).toEqual({ unknown: 'task t is not live in this core' });
  });

  it('a cold pnpm is warmed by one `pnpm --version` probe in the copy; the queued installs then run together', async () => {
    const { repo, base } = makeRepo();
    const tasks = await Promise.all([1, 2, 3, 4, 5].map(() => taskWithUnit(repo, base)));
    // Гонка свежего дома: любой запуск pnpm (и `--version`) рядом с другим, пока версия не
    // доставлена, падает, как pnpm на `.tools`.
    const inst = installer();
    let running = 0;
    let peak = 0;
    let coldPeak = 0;
    let warm = false;
    const raced: string[] = [];
    const install: typeof inst.install = async (spec) => {
      running += 1;
      peak = Math.max(peak, running);
      if (!warm) coldPeak = Math.max(coldPeak, running);
      // Окно гонки: установщик ждёт соседа до 1,5 с — без очереди копии в нём встречаются.
      const started = Date.now();
      while (running < 2 && Date.now() - started < 1500)
        await new Promise((r) => setTimeout(r, 10));
      const met = running > 1;
      running -= 1;
      if (met && !warm) {
        raced.push(spec.cwd);
        return { exit: 1, timedOut: false, ms: 40, output: 'ENOENT .tools/pnpm' };
      }
      warm = true;
      return inst.install(spec);
    };
    const root = tempDir('cpw-');
    const w = copyWiring({
      registry: { live: (id) => tasks.find((t) => t.task.taskId === id)?.task },
      layout: { logs: join(root, 'logs') },
      profileOf: async () => PROFILE,
      root: join(root, 'copies'),
      install,
      env: async () => ({ PATH: process.env.PATH ?? '' }),
    });
    const verdicts = async (some: typeof tasks): Promise<string[]> =>
      (await Promise.all(some.map((t) => w.prepare(t.task.taskId, t.unitId)))).map((got) =>
        'value' in got ? String(got.value.decision.envPrepared) : 'unknown',
      );
    expect(await verdicts(tasks.slice(0, 3))).toEqual(['true', 'true', 'true']);
    expect(raced).toEqual([]);
    // Холодной шла одна проба в корне копии с её окружением; после неё установки идут разом,
    // никто не ждал чужую установку целиком (сколько копий успело встать в очередь за время пробы —
    // дело скорости машины; порядок по очереди — в тесте прогрева ниже).
    expect(coldPeak).toBe(1);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(inst.probes).toHaveLength(1);
    const placed = (inst.probes[0] as (typeof inst.probes)[0]).cwd;
    expect(inst.calls.map((c) => c.cwd)).toContain(placed);
    expect(inst.probes[0]?.env).toEqual({ PATH: process.env.PATH ?? '' });
    // Установщик прогрет: следующие идут сразу, без очереди и без новой пробы.
    expect(await verdicts(tasks.slice(3))).toEqual(['true', 'true']);
    expect(inst.calls).toHaveLength(5);
    expect(inst.probes).toHaveLength(1);
    for (const t of tasks) t.task.close();
  });

  it('the install and its warm-up probe carry the version the project pins for that installer, and only for it', async () => {
    const { repo, base } = makeRepo();
    const pinnedTo = async (packageManager: { name: string; version: string } | null) => {
      const { task, unitId } = await taskWithUnit(repo, base);
      const inst = installer();
      const profile = { value: { ...PROFILE.value, packageManager } as Profile };
      const got = await wiring(task, tempDir('cpw-'), inst.install, profile).prepare(
        task.taskId,
        unitId,
      );
      task.close();
      if (!('value' in got)) throw new Error(JSON.stringify(got));
      return [inst.probes[0]?.pinned ?? '-', inst.calls[0]?.pinned ?? '-'];
    };
    expect(await pinnedTo({ name: 'pnpm', version: '12.21.0' })).toEqual(['12.21.0', '12.21.0']);
    // Пин другого менеджера и пустая версия — не версия этого установщика.
    expect(await pinnedTo({ name: 'yarn', version: '4.5.0' })).toEqual(['-', '-']);
    expect(await pinnedTo({ name: 'pnpm', version: '' })).toEqual(['-', '-']);
    expect(await pinnedTo(null)).toEqual(['-', '-']);
  });

  it('pnpm warm-up: probe alone, then every queued install at once; a cleanly failed probe falls back to the serialized install; each pinned version warms on its own', async () => {
    const log: string[] = [];
    let running = 0;
    let peak = 0;
    let failFirstProbe = false;
    const spec = (cwd: string, pinned?: string) => ({
      command: 'pnpm',
      args: ['install'],
      cwd,
      env: {},
      timeoutMs: 1,
      logFile: 'x.log',
      ...(pinned ? { pinned } : {}),
    });
    const queued = serialInstallsUntilWarm(async (asked) => {
      running += 1;
      peak = Math.max(peak, running);
      log.push(`${asked.cwd}:${asked.args[0]}@${asked.pinned ?? '-'}`);
      await new Promise((r) => setTimeout(r, 60));
      running -= 1;
      const failProbe = failFirstProbe && asked.cwd === 'first' && asked.args[0] === '--version';
      return failProbe
        ? { exit: 1, timedOut: false, ms: 60, output: 'ENOENT .tools/pnpm' }
        : { exit: 0, timedOut: false, ms: 60, output: 'Done' };
    });
    // Проба прошла: она одна, и три установки (своя и две ждавшие) идут разом.
    await Promise.all(['p1', 'p2', 'p3'].map((cwd) => queued(spec(cwd, '9.0.0'))));
    expect(log).toEqual([
      'p1:--version@9.0.0',
      'p1:install@9.0.0',
      'p2:install@9.0.0',
      'p3:install@9.0.0',
    ]);
    expect(peak).toBe(3);
    log.length = 0;
    peak = 0;
    failFirstProbe = true;
    // Проба первой упала чисто — след гонки: её установка идёт одна, под очередью, и лишь её
    // удача отпускает две ждавшие, уже без пробы.
    await Promise.all(['first', 'b', 'c'].map((cwd) => queued(spec(cwd, '12.21.0'))));
    expect(log).toEqual([
      'first:--version@12.21.0',
      'first:install@12.21.0',
      'b:install@12.21.0',
      'c:install@12.21.0',
    ]);
    expect(peak).toBe(2);
    // Тот же установщик с другим пином доставляет другой каталог `.tools`: свой прогрев, своя проба;
    // прогретый 12.21.0 идёт сразу. Без пина — ещё один ключ.
    log.length = 0;
    await Promise.all([
      queued(spec('old', '10.28.0')),
      queued(spec('again', '12.21.0')),
      queued(spec('bare')),
    ]);
    expect(log.filter((l) => l.includes('--version')).sort()).toEqual([
      'bare:--version@-',
      'old:--version@10.28.0',
    ]);
    expect(log).not.toContain('again:--version@12.21.0');
    expect(log).toContain('again:install@12.21.0');
  });

  it('a first install (installer without self-delivery) that times out or is refused releases the queue; only a clean failure keeps it', async () => {
    const outcomes = {
      hang: { exit: null, timedOut: true, ms: 60, output: 'killed after the deadline' },
      refused: { exit: null, timedOut: false, refused: 'spawn EACCES', ms: 0, output: '' },
      clean: { exit: 1, timedOut: false, ms: 60, output: 'ENOENT .tools/pnpm' },
      ok: { exit: 0, timedOut: false, ms: 60, output: 'Done' },
    } satisfies Record<string, InstallOutcome>;
    const measure = async (first: keyof typeof outcomes): Promise<number> => {
      let running = 0;
      let peak = 0;
      const queued = serialInstallsUntilWarm(async (spec) => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 60));
        running -= 1;
        return spec.cwd === 'first' ? outcomes[first] : outcomes.ok;
      });
      const spec = (cwd: string) => ({
        command: 'npm',
        args: ['ci'],
        cwd,
        env: {},
        timeoutMs: 1,
        logFile: 'x.log',
      });
      await Promise.all(['first', 'b', 'c'].map((cwd) => queued(spec(cwd))));
      return peak;
    };
    // Зависшая или отказанная первая установка не держит остальные: две ждавшие идут разом.
    expect(await measure('hang')).toBe(2);
    expect(await measure('refused')).toBe(2);
    // Чистый провал — след гонки: вторая идёт одна, и лишь после её удачи третья.
    expect(await measure('clean')).toBe(1);
  });

  it('a deferred install is still delivered after an editing step had its session; the bound is for failed installs only', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId } = await taskWithUnit(repo, base);
    const inst = installer();
    const w = wiring(task, tempDir('cpw-'), inst.install);
    const estimated = await w.prepare(task.taskId, unitId, { deferInstall: true });
    if (!('value' in estimated)) throw new Error('prepare unread');
    expect(estimated.value.decision.installDeferred).toBe(true);
    expect(inst.calls).toHaveLength(0);
    // Доставка на первом шаге правки не дошла до установки (подготовка вернула unknown), шаг сдан.
    doneStep(task, unitId, 'work');
    const delivered = await w.prepare(task.taskId, unitId);
    if (!('value' in delivered)) throw new Error('prepare unread');
    expect(delivered.value.journaled).toBe(true);
    expect(inst.calls).toHaveLength(1);
    expect(delivered.value.decision).toMatchObject({ envPrepared: true });
    expect(delivered.value.decision.installDeferred).toBeUndefined();
    task.close();
  });
});

/** Шаг единицы, сданный зелёным, с сеансом: `step.started`, `session.started`, переходы до `done`. */
function doneStep(task: LiveTask, unitId: string, stepKind: string): string {
  const stepId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: {
      stepId,
      unitId,
      stepKind,
      stepDefId: stepKind,
      round: 0,
      scenario: CREATED.scenario,
      budgetMs: 600_000,
    },
  });
  const transition = (event: string, from: string, to: string): void => {
    task.append({
      kind: 'step.transition',
      actor: 'core',
      stepId,
      data: { stepId, event, from, to },
    } as never);
  };
  transition('start', 'queued', 'running');
  const sessionId = newId();
  task.append({
    kind: 'session.started',
    actor: 'core',
    stepId,
    sessionId,
    data: {
      sessionId,
      stepId,
      adapter: 'claude',
      cliVersion: '1',
      route: { kind: 'stub', id: 'stub-1' },
      hops: [],
      credentialKind: 'none',
      modelAsked: 'model-a',
      modelServed: null,
      effort: null,
      hostPid: process.pid,
      hostStart: 'x',
      cliPid: null,
      cliStart: null,
      cwd: '/w',
      argv: [],
      resumeOf: null,
      cacheAgeMs: null,
    },
  } as never);
  transition('check', 'running', 'checking');
  transition('checked-green', 'checking', 'done');
  return stepId;
}
