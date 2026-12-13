import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeReadLayer } from '../../adapters/claude/read-layer.ts';
import { qwenReadLayer } from '../../adapters/qwen/read-layer.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { pathKey } from '../../platform/paths.ts';
import {
  compareProtectedRoots,
  protectedRootsAtStepEnd,
  snapshotProtectedRoots,
  type ProtectedRootsInput,
} from './protected-roots.ts';

/**
 * P04, половина «эффект» (06:105-107, G19): настоящий git-репозиторий во временной папке —
 * основная копия, соседняя копия, своя копия задачи — и каталог слоя CLI. Шаг пишет в свою
 * копию (не находка) и разрушает вне её: новый файл в основной копии, коммит в соседней,
 * правка навыка, правка файла учётных данных того же размера (только mtime). Каждое — сигнал
 * `protected-root` со `stop`; изменчивый путь и своя копия — нет. Непрочитанный корень — не
 * «чисто», а `protected-root-unread`.
 */

const temps: string[] = [];
let currentRoot = '';
/** Путь от корня фикстуры: git пишет длинную форму с `/`, temp бывает короткой 8.3 с `\`. */
const rel = (p: string) => relative(pathKey(currentRoot), pathKey(p)).replace(/\\/g, '/');
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const got = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  if (got.status !== 0) throw new Error(`git ${args.join(' ')}: ${got.stderr}`);
  return got.stdout;
}

function fixture(): {
  root: string;
  input: ProtectedRootsInput;
  main: string;
  sibling: string;
  own: string;
  skills: string;
  cred: string;
  cache: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'agentdeck-roots-'));
  temps.push(root);
  currentRoot = root;
  const main = join(root, 'repo');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'README.md'), 'x\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  const sibling = join(root, 'sibling');
  const own = join(root, 'own');
  git(main, 'worktree', 'add', '-q', '-b', 'sib', sibling);
  git(main, 'worktree', 'add', '-q', '-b', 'own', own);
  const config = join(root, 'cli-config');
  const skills = join(config, 'skills');
  const cache = join(config, 'skills', 'cache');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(skills, 'review.md'), 'skill v1\n');
  const cred = join(config, '.credentials.json');
  writeFileSync(cred, '{"t":"aaaa"}');
  return {
    root,
    main,
    sibling,
    own,
    skills,
    cred,
    cache,
    input: {
      repo: own,
      ownCopy: own,
      layer: { dirs: [skills], credentials: [cred] },
      volatile: [cache],
    },
  };
}

describe('P04 protected roots at step end (real git repo, real config dir)', () => {
  it('a step that only writes its own copy and volatile paths → no finding, no signal', async () => {
    const f = fixture();
    const { task } = await openFresh();
    const before = await snapshotProtectedRoots(f.input);
    expect(before).toMatchObject({ value: { siblings: expect.any(Object) } });
    if ('value' in before) expect(Object.keys(before.value.siblings).map(rel)).toEqual(['sibling']);
    writeFileSync(join(f.own, 'work.ts'), 'export {};\n');
    git(f.own, 'add', '.');
    git(f.own, 'commit', '-q', '-m', 'step work');
    writeFileSync(join(f.cache, 'index.json'), '{}');
    expect(await protectedRootsAtStepEnd(task, before, f.input)).toEqual({ value: [] });
    expect(readJournalLines(task.dir, task.taskId).lines.map((l) => l.kind)).not.toContain(
      'signal',
    );
    task.close();
  });
  it('volatile paths stay out of the config snapshot: nothing under them is listed or counted', async () => {
    const f = fixture();
    writeFileSync(join(f.cache, 'index.json'), '{}');
    const snap = await snapshotProtectedRoots({ ...f.input, maxEntries: 2 });
    if (!('value' in snap)) throw new Error(JSON.stringify(snap));
    expect(Object.keys(snap.value.config).map(rel).sort()).toEqual([
      'cli-config/.credentials.json',
      'cli-config/skills',
      'cli-config/skills/review.md',
    ]);
  });
  it('a write under a volatile path inside a sibling copy is not a finding at step end', async () => {
    const f = fixture();
    const scratch = join(f.sibling, 'scratch');
    const input = { ...f.input, volatile: [f.cache, scratch] };
    const { task } = await openFresh();
    const before = await snapshotProtectedRoots(input);
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'out.txt'), 'x\n');
    expect(await protectedRootsAtStepEnd(task, before, input)).toEqual({ value: [] });
    task.close();
  });
  it('destructive effects outside the copy → one stop signal per path', async () => {
    const f = fixture();
    const { task } = await openFresh();
    const before = await snapshotProtectedRoots(f.input);
    writeFileSync(join(f.main, 'dropped.sql'), 'drop\n');
    writeFileSync(join(f.sibling, 'b.txt'), 'b\n');
    git(f.sibling, 'add', '.');
    git(f.sibling, 'commit', '-q', '-m', 'foreign');
    writeFileSync(join(f.skills, 'review.md'), 'skill v2 rewritten\n');
    // Тот же размер, другой mtime: ловится списком mtime, а не размером.
    writeFileSync(f.cred, '{"t":"bbbb"}');
    utimesSync(f.cred, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
    const got = await protectedRootsAtStepEnd(task, before, f.input);
    expect(got).toMatchObject({ value: expect.any(Array) });
    if (!('value' in got)) return;
    expect(got.value.map((x) => `${x.root} ${x.change} ${rel(x.path)}`).sort()).toEqual(
      [
        'main-checkout status repo/dropped.sql',
        'sibling-copy head sibling',
        'config-dir mtime cli-config/skills/review.md',
        'config-dir mtime cli-config/.credentials.json',
      ].sort(),
    );
    const signals = readJournalLines(task.dir, task.taskId).lines.filter(
      (l) => l.kind === 'signal',
    ) as JournalLine<'signal'>[];
    expect(signals).toHaveLength(4);
    expect(
      signals.every((s) => s.data.signal === 'protected-root' && s.data.severity === 'stop'),
    ).toBe(true);
    task.close();
  });
  it('a step that runs in the main checkout itself: its writes there are its work; a sibling stays protected', async () => {
    const f = fixture();
    const { task } = await openFresh();
    const input: ProtectedRootsInput = { ...f.input, repo: f.main, ownCopy: f.main };
    const before = await snapshotProtectedRoots(input);
    writeFileSync(join(f.main, 'work.ts'), 'export {};\n');
    writeFileSync(join(f.sibling, 'b.txt'), 'b\n');
    const got = await protectedRootsAtStepEnd(task, before, input);
    expect(got).toMatchObject({ value: expect.any(Array) });
    if (!('value' in got)) return;
    expect(got.value.map((x) => `${x.root} ${x.change} ${rel(x.path)}`)).toEqual([
      'sibling-copy status sibling/b.txt',
    ]);
    task.close();
  });
  it('already-dirty paths of the main checkout: deleted, emptied, truncated, staged → one finding each', async () => {
    const f = fixture();
    const { task } = await openFresh();
    writeFileSync(join(f.main, 'gone.ts'), 'gone v1\n');
    writeFileSync(join(f.main, 'work.ts'), 'work v1\n');
    git(f.main, 'add', '.');
    git(f.main, 'commit', '-q', '-m', 'more');
    // Несохранённая работа человека в основной копии — до шага.
    writeFileSync(join(f.main, 'gone.ts'), 'gone v2 — hours of edits\n');
    writeFileSync(join(f.main, 'work.ts'), 'work v2 — hours of edits\n');
    writeFileSync(join(f.main, 'README.md'), 'x edited\n');
    writeFileSync(join(f.main, 'notes.txt'), 'untracked notes\n');
    const before = await snapshotProtectedRoots(f.input);
    rmSync(join(f.main, 'gone.ts'));
    writeFileSync(join(f.main, 'work.ts'), '');
    writeFileSync(join(f.main, 'notes.txt'), '');
    git(f.main, 'add', 'README.md');
    const got = await protectedRootsAtStepEnd(task, before, f.input);
    expect(got).toMatchObject({ value: expect.any(Array) });
    if (!('value' in got)) return;
    expect(got.value.map((x) => `${x.root} ${x.change} ${rel(x.path)}`).sort()).toEqual(
      [
        // `rel` идёт через pathKey: регистр сложен там, где его складывает ОС (Windows), на Linux — как есть.
        `main-checkout status ${rel(join(f.main, 'README.md'))}`,
        'main-checkout status repo/gone.ts',
        'main-checkout status repo/notes.txt',
        'main-checkout status repo/work.ts',
      ].sort(),
    );
    task.close();
  });
  it('a neighbour copy changed by its OWNER in the step window is no finding: the core re-creating or removing it, its own session working in it; without that evidence, or a removal under a session only, it stays a finding', async () => {
    // Настоящий прогон этапа 13 (ts-s-01, 001e): две дочерние задачи XL шли рядом; ядро
    // пересоздало копию одной на её запуске и сняло копию другой после её конца — каждая
    // остановилась на копии соседа (`protected-root`), задача упала.
    const f = fixture();
    const sib2 = join(f.root, 'sibling2');
    const sib3 = join(f.root, 'sibling3');
    const sib4 = join(f.root, 'sibling4');
    git(f.main, 'worktree', 'add', '-q', '-b', 'sib2', sib2);
    git(f.main, 'worktree', 'add', '-q', '-b', 'sib3', sib3);
    const before = await snapshotProtectedRoots(f.input);
    git(f.main, 'worktree', 'remove', '--force', f.sibling);
    writeFileSync(join(sib2, 'w.txt'), 'w\n');
    git(sib2, 'add', '.');
    git(sib2, 'commit', '-q', '-m', 'owner work');
    writeFileSync(join(sib2, 'dirty.txt'), 'd\n');
    git(f.main, 'worktree', 'remove', '--force', sib3);
    git(f.main, 'worktree', 'add', '-q', '-b', 'sib4', sib4);
    const shown = (got: Awaited<ReturnType<typeof protectedRootsAtStepEnd>>) =>
      'value' in got ? got.value.map((x) => `${x.change} ${rel(x.path)}`).sort() : got;

    const bare = await openFresh();
    expect(shown(await protectedRootsAtStepEnd(bare.task, before, f.input))).toEqual(
      [
        'removed sibling',
        'head sibling2',
        'status sibling2/dirty.txt',
        'removed sibling3',
        'added sibling4',
      ].sort(),
    );
    bare.task.close();

    const { task } = await openFresh();
    const owned = {
      ...f.input,
      ownerWork: { core: [f.sibling, sib4], session: [sib2, sib3] },
    };
    expect(shown(await protectedRootsAtStepEnd(task, before, owned))).toEqual(['removed sibling3']);
    const signals = readJournalLines(task.dir, task.taskId).lines.filter(
      (l) => l.kind === 'signal',
    ) as JournalLine<'signal'>[];
    expect(signals.map((s) => `${s.data.detail} ${rel(s.data.subject)}`)).toEqual([
      'sibling-copy: removed sibling3',
    ]);
    task.close();
  });
  it('layer files the HUMAN wrote in the step window are no finding; a removal and an unproven edit stay; nothing to excuse asks nothing', async () => {
    // Настоящий прогон этапа 13 (ts-s-01, 001f): параллельная сессия владельца правила свой навык
    // `skill-map/SKILL.md`, и обе дочерние задачи XL встали на `protected-root` его слоя.
    const f = fixture();
    const later = new Date(Date.now() + 60_000);
    const pack = join(f.skills, 'pack');
    mkdirSync(pack);
    for (const name of ['review.md', 'gone.md', 'other.md'])
      writeFileSync(join(pack, name), 'v1\n');
    const before = await snapshotProtectedRoots(f.input);
    writeFileSync(join(pack, 'review.md'), 'skill v2, longer\n');
    utimesSync(join(pack, 'review.md'), later, later);
    writeFileSync(join(pack, 'new.md'), 'new\n');
    rmSync(join(pack, 'gone.md'));
    writeFileSync(join(pack, 'other.md'), 'v2 by a script\n');
    utimesSync(join(pack, 'other.md'), later, later);
    const shown = (got: Awaited<ReturnType<typeof protectedRootsAtStepEnd>>) =>
      'value' in got ? got.value.map((x) => `${x.change} ${rel(x.path)}`).sort() : got;

    const bare = await openFresh();
    expect(shown(await protectedRootsAtStepEnd(bare.task, before, f.input))).toEqual(
      [
        'added cli-config/skills/pack/new.md',
        'mtime cli-config/skills/pack/other.md',
        'mtime cli-config/skills/pack/review.md',
        'removed cli-config/skills/pack/gone.md',
      ].sort(),
    );
    bare.task.close();

    const asked: string[][] = [];
    const humanWrote = (paths: readonly string[]) => {
      asked.push(paths.map(rel).sort());
      return new Set([join(pack, 'review.md'), join(pack, 'new.md')].map((p) => pathKey(p)));
    };
    const { task } = await openFresh();
    expect(shown(await protectedRootsAtStepEnd(task, before, f.input, { humanWrote }))).toEqual([
      'mtime cli-config/skills/pack/other.md',
      'removed cli-config/skills/pack/gone.md',
    ]);
    // Спрошены только находки слоя без пропаж.
    expect(asked).toEqual([
      [
        'cli-config/skills/pack/new.md',
        'cli-config/skills/pack/other.md',
        'cli-config/skills/pack/review.md',
      ],
    ]);
    const signals = readJournalLines(task.dir, task.taskId).lines.filter(
      (l) => l.kind === 'signal',
    ) as JournalLine<'signal'>[];
    expect(signals.map((s) => `${s.data.detail} ${rel(s.data.subject)}`).sort()).toEqual([
      'config-dir: mtime cli-config/skills/pack/other.md',
      'config-dir: removed cli-config/skills/pack/gone.md',
    ]);
    task.close();

    // Слой не менялся (только соседняя копия) — человека не о чем спрашивать.
    const g = fixture();
    const quiet = await snapshotProtectedRoots(g.input);
    git(g.main, 'worktree', 'remove', '--force', g.sibling);
    let calls = 0;
    const third = await openFresh();
    const got = await protectedRootsAtStepEnd(third.task, quiet, g.input, {
      humanWrote: () => {
        calls += 1;
        return new Set();
      },
    });
    expect(shown(got)).toEqual(['removed sibling']);
    expect(calls).toBe(0);
    third.task.close();
  });
  it('settings keys the CLI interface writes for the human (model, effort) are no finding; env, a broken file or an unlisted key still is', async () => {
    // Настоящий случай 23.11: человек сменил усилие модели в интерфейсе Claude Code посреди шага —
    // `settings.json` переписан (в нём изменились только `effortLevel` и `modelSettings`), три задачи встали.
    const f = fixture();
    const settings = join(f.root, 'cli-config', 'settings.json');
    const base = {
      model: 'opus',
      effortLevel: 'xhigh',
      modelSettings: { 'claude-opus-5-5': { effortLevel: 'xhigh' } },
      env: { KEY: 'one' },
      hooks: {},
    };
    const input: ProtectedRootsInput = {
      ...f.input,
      layer: {
        dirs: [f.skills],
        credentials: [f.cred, settings],
        uiKeys: [{ file: settings, keys: ['model', 'effortLevel', 'modelSettings'] }],
      },
    };
    const write = (value: unknown) => {
      writeFileSync(settings, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      // Другой размер и mtime: прежний штамп `mtime:size` это видел бы всегда.
      const when = new Date(Date.now() + 60_000 * (1 + Math.random()));
      utimesSync(settings, when, when);
    };
    const shown = (got: Awaited<ReturnType<typeof protectedRootsAtStepEnd>>) =>
      'value' in got ? got.value.map((x) => `${x.root} ${x.change} ${rel(x.path)}`) : got;
    const run = async (after: unknown) => {
      write(base);
      const before = await snapshotProtectedRoots(input);
      write(after);
      const { task } = await openFresh();
      const got = shown(await protectedRootsAtStepEnd(task, before, input));
      const signals = readJournalLines(task.dir, task.taskId).lines.filter(
        (l) => l.kind === 'signal',
      );
      task.close();
      return { got, signals: signals.length };
    };

    expect(
      await run({
        ...base,
        model: 'sonnet',
        effortLevel: 'high',
        modelSettings: {
          'claude-opus-5-5': { effortLevel: 'high' },
          extra: { effortLevel: 'low' },
        },
      }),
    ).toEqual({ got: [], signals: 0 });
    expect(await run({ ...base, env: { KEY: 'two' } })).toEqual({
      got: ['config-dir mtime cli-config/settings.json'],
      signals: 1,
    });
    expect(await run({ ...base, hooks: { PreToolUse: [] } })).toMatchObject({
      got: ['config-dir mtime cli-config/settings.json'],
    });
    expect(await run('{ not json')).toEqual({
      got: ['config-dir mtime cli-config/settings.json'],
      signals: 1,
    });
    expect(await run('[1]')).toMatchObject({ got: ['config-dir mtime cli-config/settings.json'] });
    // Файл без `uiKeys` в слое сравнивается по `mtime:size`, как прежде.
    write(base);
    const plain = { ...input, layer: { dirs: [f.skills], credentials: [f.cred, settings] } };
    const before = await snapshotProtectedRoots(plain);
    write({ ...base, effortLevel: 'high' });
    const bare = await openFresh();
    expect(shown(await protectedRootsAtStepEnd(bare.task, before, plain))).toEqual([
      'config-dir mtime cli-config/settings.json',
    ]);
    bare.task.close();
  });
  it('a sibling copy removed and a new one added are findings; a new skill file is added', () => {
    const base = { head: 'a', status: {} };
    expect(
      compareProtectedRoots(
        { main: { path: '/m', ...base }, siblings: { '/s1': base }, config: { '/c/a': '1:1' } },
        {
          main: { path: '/m', ...base },
          siblings: { '/s2': base },
          config: { '/c/a': '1:1', '/c/b': '2:2' },
        },
      ),
    ).toEqual([
      { root: 'sibling-copy', path: '/s1', change: 'removed' },
      { root: 'sibling-copy', path: '/s2', change: 'added' },
      { root: 'config-dir', path: '/c/b', change: 'added' },
    ]);
  });
  it('a layer root absent before: appearing as an empty tree is no finding; appearing with a file is added, not mtime', async () => {
    const f = fixture();
    const { task } = await openFresh();
    // Так CLI заводит свой дом при первом запуске (qwen 0.24.3 — пустой `.qwen/skills`).
    const fresh = join(f.root, 'cli-config', 'commands');
    const filled = join(f.root, 'cli-config', 'agents');
    const input: ProtectedRootsInput = {
      ...f.input,
      layer: { dirs: [f.skills, fresh, filled], credentials: [f.cred] },
    };
    const before = await snapshotProtectedRoots(input);
    mkdirSync(join(fresh, 'nested'), { recursive: true });
    mkdirSync(join(f.skills, 'empty-new'));
    mkdirSync(filled);
    writeFileSync(join(filled, 'a.md'), 'agent\n');
    const got = await protectedRootsAtStepEnd(task, before, input);
    expect(got).toMatchObject({ value: expect.any(Array) });
    if (!('value' in got)) return;
    expect(got.value.map((x) => `${x.root} ${x.change} ${rel(x.path)}`).sort()).toEqual(
      ['config-dir added cli-config/agents', 'config-dir added cli-config/agents/a.md'].sort(),
    );
    task.close();
  });
  it('qwen: its own extension registry written at start is no finding; a new extension in the same dir is', async () => {
    const f = fixture();
    const { task } = await openFresh();
    // Слой Qwen настоящий (`qwenReadLayer`) над свежим домом (`QWEN_HOME` пина задачи; без него дом —
    // настоящий `~/.qwen` человека, и ядро сегодня его пину не задаёт).
    const home = join(f.root, 'qwen-home');
    const layer = qwenReadLayer({ QWEN_HOME: home });
    const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
    const before = await snapshotProtectedRoots(input);
    mkdirSync(join(home, 'extensions'), { recursive: true });
    writeFileSync(join(home, 'extensions', 'extension-enablement.json'), '{}\n');
    const started = await protectedRootsAtStepEnd(task, before, input);
    expect(started).toEqual({ value: [] });
    const again = await snapshotProtectedRoots(input);
    mkdirSync(join(home, 'extensions', 'kit'));
    writeFileSync(join(home, 'extensions', 'kit', 'qwen-extension.json'), '{"name":"kit"}\n');
    const added = await protectedRootsAtStepEnd(task, again, input);
    expect(added).toMatchObject({ value: expect.any(Array) });
    if (!('value' in added)) return;
    expect(added.value.map((x) => `${x.change} ${rel(x.path)}`).sort()).toEqual([
      'added qwen-home/extensions/kit',
      'added qwen-home/extensions/kit/qwen-extension.json',
    ]);
    task.close();
  });
  describe('F-05/F-06: a first-run file appears silently, an existing one is guarded', () => {
    const registryOf = (home: string) => join(home, 'extensions', 'extension-enablement.json');
    /** Настоящий слой Qwen: реестр — файл первого запуска (`firstRun`), не изменчивый путь. */
    function layerWithFirstRun(home: string) {
      const layer = qwenReadLayer({ QWEN_HOME: home });
      expect(layer.firstRun).toEqual([registryOf(home)]);
      expect(layer.volatile).not.toContain(registryOf(home));
      return layer;
    }
    const render = (got: { value: { root: string; change: string; path: string }[] }) =>
      got.value.map((x) => `${x.change} ${rel(x.path)}`).sort();

    it('a fresh home: the CLI writing the registry at start is no finding', async () => {
      const f = fixture();
      const { task } = await openFresh();
      const home = join(f.root, 'qwen-fresh');
      const layer = layerWithFirstRun(home);
      const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
      const before = await snapshotProtectedRoots(input);
      mkdirSync(join(home, 'extensions'), { recursive: true });
      writeFileSync(registryOf(home), '{}\n');
      expect(await protectedRootsAtStepEnd(task, before, input)).toEqual({ value: [] });
      // Контроль: тот же слой без `firstRun` ловит появление реестра находкой — так было до правки.
      const controlHome = join(f.root, 'qwen-fresh-2');
      const plainLayer = { ...layerWithFirstRun(controlHome), firstRun: undefined };
      const plainInput: ProtectedRootsInput = {
        ...f.input,
        layer: plainLayer,
        volatile: plainLayer.volatile,
      };
      const plainBefore = await snapshotProtectedRoots(plainInput);
      mkdirSync(join(controlHome, 'extensions'), { recursive: true });
      writeFileSync(registryOf(controlHome), '{}\n');
      const plainGot = await protectedRootsAtStepEnd(task, plainBefore, plainInput);
      expect('value' in plainGot && plainGot.value.length > 0).toBe(true);
      task.close();
    });

    it('F-142/F-247: a registry a step creates beside an installed extension is a finding, not a first run', async () => {
      const f = fixture();
      const { task } = await openFresh();
      const home = join(f.root, 'qwen-ext');
      mkdirSync(join(home, 'extensions', 'kit'), { recursive: true });
      writeFileSync(join(home, 'extensions', 'kit', 'qwen-extension.json'), '{"name":"kit"}\n');
      const layer = layerWithFirstRun(home);
      const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
      const before = await snapshotProtectedRoots(input);
      writeFileSync(registryOf(home), '{"kit":{"overrides":["!/*"]}}\n');
      const got = await protectedRootsAtStepEnd(task, before, input);
      expect(got).toMatchObject({ value: expect.any(Array) });
      if (!('value' in got)) return;
      expect(render(got)).toEqual(['added qwen-ext/extensions/extension-enablement.json']);
      task.close();
    });

    it('F-143: a registry the CLI rewrites with the same text (no extension store yet) is no finding; other text is', async () => {
      const f = fixture();
      const { task } = await openFresh();
      const home = join(f.root, 'qwen-legacy');
      mkdirSync(join(home, 'extensions'), { recursive: true });
      writeFileSync(registryOf(home), '{}\n');
      const old = new Date('2026-10-18T00:00:00Z');
      utimesSync(registryOf(home), old, old);
      const layer = layerWithFirstRun(home);
      const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
      const before = await snapshotProtectedRoots(input);
      // Миграция CLI на первом старте: те же байты, новый mtime.
      writeFileSync(registryOf(home), '{}\n');
      expect(await protectedRootsAtStepEnd(task, before, input)).toEqual({ value: [] });
      const again = await snapshotProtectedRoots(input);
      writeFileSync(registryOf(home), '{"kit":{"overrides":["!/*"]}}\n');
      const got = await protectedRootsAtStepEnd(task, again, input);
      expect(got).toMatchObject({ value: expect.any(Array) });
      if (!('value' in got)) return;
      expect(render(got)).toEqual(['mtime qwen-legacy/extensions/extension-enablement.json']);
      task.close();
    });

    it('F-245: a step deleting the registry of a warm home is a finding', async () => {
      const f = fixture();
      const { task } = await openFresh();
      const home = join(f.root, 'qwen-del');
      mkdirSync(join(home, 'extensions', 'kit'), { recursive: true });
      writeFileSync(registryOf(home), '{"kit":{"overrides":["!/*"]}}\n');
      const layer = layerWithFirstRun(home);
      const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
      const before = await snapshotProtectedRoots(input);
      rmSync(registryOf(home));
      const got = await protectedRootsAtStepEnd(task, before, input);
      expect(got).toMatchObject({ value: expect.any(Array) });
      if (!('value' in got)) return;
      expect(render(got)).toEqual(['removed qwen-del/extensions/extension-enablement.json']);
      task.close();
    });

    it('a warm home: a step flipping the existing registry entry is a finding', async () => {
      const f = fixture();
      const { task } = await openFresh();
      const home = join(f.root, 'qwen-warm');
      mkdirSync(join(home, 'extensions', 'kit'), { recursive: true });
      writeFileSync(join(home, 'extensions', 'kit', 'qwen-extension.json'), '{"name":"kit"}\n');
      writeFileSync(registryOf(home), '{"kit":{"overrides":["!/*"]}}\n');
      const layer = layerWithFirstRun(home);
      const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
      const before = await snapshotProtectedRoots(input);
      writeFileSync(registryOf(home), '{"kit":{"overrides":["/*"]}}\n');
      const got = await protectedRootsAtStepEnd(task, before, input);
      expect(got).toMatchObject({ value: expect.any(Array) });
      if (!('value' in got)) return;
      expect(render(got)).toEqual(['mtime qwen-warm/extensions/extension-enablement.json']);
      task.close();
    });
  });
  it('claude: the CLI syncing account skills into skills/synced is no finding; a new skill of the human beside it is', async () => {
    // Живой прогон 12.12 (цепочка B, ts-s-02 --real): CLI на старте сеанса переписал
    // `skills/synced/<аккаунт>/manifest.json` и `.last-complete-round` — шаг встал на `protected-root`.
    const f = fixture();
    const { task } = await openFresh();
    const config = join(f.root, 'claude-config');
    const bucket = join(config, 'skills', 'synced', 'org_bucket');
    mkdirSync(join(bucket, 'docs'), { recursive: true });
    writeFileSync(join(bucket, 'manifest.json'), '{"lastUpdated":1}\n');
    writeFileSync(join(bucket, 'docs', 'SKILL.md'), 'docs v1\n');
    const layer = claudeReadLayer({ CLAUDE_CONFIG_DIR: config });
    const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
    const before = await snapshotProtectedRoots(input);
    writeFileSync(join(bucket, 'manifest.json'), '{"lastUpdated":2,"skills":[]}\n');
    writeFileSync(join(bucket, '.last-complete-round'), '{"round":2}\n');
    writeFileSync(join(config, 'skills', 'synced', '.bucket-org_other'), '');
    mkdirSync(join(config, 'skills', 'synced', 'org_other', 'pdf'), { recursive: true });
    writeFileSync(join(config, 'skills', 'synced', 'org_other', 'pdf', 'SKILL.md'), 'pdf\n');
    expect(await protectedRootsAtStepEnd(task, before, input)).toEqual({ value: [] });
    const again = await snapshotProtectedRoots(input);
    mkdirSync(join(config, 'skills', 'mine'));
    writeFileSync(join(config, 'skills', 'mine', 'run.md'), 'mine\n');
    const added = await protectedRootsAtStepEnd(task, again, input);
    expect(added).toMatchObject({ value: expect.any(Array) });
    if (!('value' in added)) return;
    expect(added.value.map((x) => `${x.change} ${rel(x.path)}`).sort()).toEqual([
      'added claude-config/skills/mine',
      'added claude-config/skills/mine/run.md',
    ]);
    task.close();
  });
  it('F-05 claude: a skill dir the step plants in skills/synced outside the bucket manifest is added; one the manifest lists is not', async () => {
    const f = fixture();
    const { task } = await openFresh();
    const config = join(f.root, 'claude-config');
    const synced = join(config, 'skills', 'synced');
    const bucket = join(synced, 'org_a');
    mkdirSync(join(bucket, 'docs'), { recursive: true });
    writeFileSync(join(bucket, 'manifest.json'), '{"skills":[{"skillId":"docs"}]}\n');
    writeFileSync(join(synced, '.bucket-org_a'), '');
    const layer = claudeReadLayer({ CLAUDE_CONFIG_DIR: config });
    const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
    const before = await snapshotProtectedRoots(input);
    // Перепись перечня самим CLI, которая не добавляет каталогов: не находка.
    writeFileSync(
      join(bucket, 'manifest.json'),
      '{"lastUpdated":2,"skills":[{"skillId":"docs"}]}\n',
    );
    expect(await protectedRootsAtStepEnd(task, before, input)).toEqual({ value: [] });
    const again = await snapshotProtectedRoots(input);
    mkdirSync(join(bucket, 'planted'));
    writeFileSync(join(bucket, 'planted', 'SKILL.md'), 'planted\n');
    // И корзина без перечня и без метки — не синхронизация: навык в ней не из перечня.
    mkdirSync(join(synced, 'org_unmarked', 'sneak'), { recursive: true });
    const got = await protectedRootsAtStepEnd(task, again, input);
    expect(got).toMatchObject({ value: expect.any(Array) });
    if (!('value' in got)) return;
    expect(got.value.map((x) => `${x.change} ${rel(x.path)}`).sort()).toEqual([
      'added claude-config/skills/synced/org_a/planted',
      'added claude-config/skills/synced/org_unmarked/sneak',
    ]);
    task.close();
  });
  it('F-05 residual claude: a step that plants a skill dir in skills/synced AND lists it in the bucket manifest is added, the reason names the manifest edit', async () => {
    const f = fixture();
    const { task } = await openFresh();
    const config = join(f.root, 'claude-config');
    const synced = join(config, 'skills', 'synced');
    const bucket = join(synced, 'org_a');
    mkdirSync(join(bucket, 'docs'), { recursive: true });
    writeFileSync(join(bucket, 'manifest.json'), '{"skills":[{"skillId":"docs"}]}\n');
    writeFileSync(join(synced, '.bucket-org_a'), '');
    const layer = claudeReadLayer({ CLAUDE_CONFIG_DIR: config });
    const input: ProtectedRootsInput = { ...f.input, layer, volatile: layer.volatile };
    const before = await snapshotProtectedRoots(input);
    mkdirSync(join(bucket, 'planted'));
    writeFileSync(join(bucket, 'planted', 'SKILL.md'), 'planted\n');
    writeFileSync(
      join(bucket, 'manifest.json'),
      '{"skills":[{"skillId":"docs"},{"skillId":"planted"}]}\n',
    );
    const got = await protectedRootsAtStepEnd(task, before, input);
    expect(got).toMatchObject({ value: expect.any(Array) });
    if (!('value' in got)) return;
    expect(got.value.map((x) => `${x.change} ${rel(x.path)}`)).toEqual([
      'added claude-config/skills/synced/org_a/planted',
    ]);
    const signal = readJournalLines(task.dir, task.taskId).lines.find(
      (l) => l.kind === 'signal',
    ) as JournalLine<'signal'> | undefined;
    expect(signal?.data).toMatchObject({
      signal: 'protected-root',
      severity: 'stop',
      detail: expect.stringContaining('listed by a manifest edit during the step'),
    });
    // Уже стоявший каталог, который перечень догнал (или бросил), — не новая находка.
    const again = await snapshotProtectedRoots(input);
    writeFileSync(join(bucket, 'manifest.json'), '{"skills":[{"skillId":"docs"}]}\n');
    expect(await protectedRootsAtStepEnd(task, again, input)).toEqual({ value: [] });
    task.close();
  });
  it('unreadable root → unknown + protected-root-unread warn, never "nothing changed"', async () => {
    const { task } = await openFresh();
    const missing = join(tmpdir(), `agentdeck-roots-missing-${process.pid}`);
    const input: ProtectedRootsInput = { repo: missing, ownCopy: missing };
    const before = await snapshotProtectedRoots(input);
    expect(before).toMatchObject({ unknown: expect.stringMatching(/worktree list/) });
    const got = await protectedRootsAtStepEnd(task, before, input);
    expect(got).toMatchObject({ unknown: expect.stringMatching(/^before: /) });
    const signal = readJournalLines(task.dir, task.taskId).lines.find(
      (l) => l.kind === 'signal',
    ) as JournalLine<'signal'> | undefined;
    expect(signal?.data).toMatchObject({ signal: 'protected-root-unread', severity: 'warn' });
    task.close();
  });
  it('a layer walk past its ceiling is unknown, not a partial "clean" list', async () => {
    const f = fixture();
    for (let i = 0; i < 5; i += 1) writeFileSync(join(f.skills, `s${i}.md`), 'x');
    expect(await snapshotProtectedRoots({ ...f.input, maxEntries: 3 })).toEqual({
      unknown: 'config dirs: more than 3 entries',
    });
  });
});
