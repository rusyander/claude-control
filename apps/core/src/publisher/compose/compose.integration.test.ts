import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git, makeRepo } from '../../conductor/copy/__fixtures__/copy-harness.ts';
import { sieveText } from '../text/index.ts';
import { composeUnit } from './compose.ts';

/**
 * Сборка коммитов единицы на настоящем git с настоящим ситом текста (настоящий прогон этапа 13
 * ts-l-03): голова CLI после первой сборки (`3fdcaa6`) ушла преемнику и в зелёное слияние
 * интеграции; правка после этого пришла коммитом с `Co-Authored-By`, и вторая сборка пересобрала
 * ВСЮ цепочку от базы — `3fdcaa6` стал `80f15d8` с тем же деревом, но другим sha, и слияние
 * интеграции дало конфликт тех же строк. Подменены только часы git (дата коммиттера).
 *
 * @covers publisher/compose/compose.ts
 */

const TRAILER = '\n\nCo-Authored-By: Helper <helper@example.com>';
const CTX = {
  config: { companyNames: [], requireSignOff: false },
  convention: null,
  localRoots: [],
};
const sieve = (text: string) => sieveText('commit', text, CTX);

/** git с часами: дата коммиттера и автора — заданная, личность — своя. */
const at = (iso: string) => ({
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

function commitFile(repo: string, file: string, text: string, message: string, iso: string) {
  writeFileSync(join(repo, file), text);
  git(repo, 'add', file);
  // `git` из copy-harness берёт окружение процесса: часы коммита задаются им на один вызов.
  const prev = { c: process.env.GIT_COMMITTER_DATE, a: process.env.GIT_AUTHOR_DATE };
  process.env.GIT_COMMITTER_DATE = iso;
  process.env.GIT_AUTHOR_DATE = iso;
  try {
    git(repo, 'commit', '-q', '-m', message);
  } finally {
    if (prev.c === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = prev.c;
    if (prev.a === undefined) delete process.env.GIT_AUTHOR_DATE;
    else process.env.GIT_AUTHOR_DATE = prev.a;
  }
  return git(repo, 'rev-parse', 'HEAD');
}

function unitRepo(tracked: Record<string, string> = {}) {
  const { repo, base } = makeRepo(tracked);
  git(repo, 'checkout', '-q', '-b', 'unit', base);
  return { repo, base };
}

const isAncestor = (repo: string, a: string, b: string): boolean => {
  try {
    git(repo, 'merge-base', '--is-ancestor', a, b);
    return true;
  } catch {
    return false;
  }
};

describe('publisher compose on real git: a rewrite never touches the commits before it (ts-l-03)', () => {
  it('C1 clean + C2 with a Co-Authored-By trailer → re-messaged, C1 is the same object and an ancestor of the new head, only C2 is rewritten', async () => {
    const { repo, base } = unitRepo();
    const c1 = commitFile(
      repo,
      'cli.ts',
      'export const cli = 1;\n',
      'feat: cli',
      '2026-11-20T14:00:00Z',
    );
    commitFile(
      repo,
      'cli.ts',
      'export const cli = 2;\n',
      `fix: cli${TRAILER}`,
      '2026-11-20T14:40:00Z',
    );
    const got = await composeUnit(
      repo,
      'unit',
      base,
      { unitMessage: 'Archive (cli)', sieve, convention: null },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('re-messaged');
    expect(got.commits).toHaveLength(2);
    expect(got.commits[0]).toBe(c1);
    expect(isAncestor(repo, c1, got.head)).toBe(true);
    expect(git(repo, 'log', '-1', '--format=%B', got.head)).not.toContain('Co-Authored-By');
    expect(git(repo, 'rev-parse', 'refs/heads/unit')).toBe(got.head);
  });

  it('a second compose after a fix round keeps the first composed head: the integrated commit is still an ancestor of the branch', async () => {
    const { repo, base } = unitRepo();
    // Первая сборка: коммит с подписью → переписан (это `3fdcaa6` прогона).
    commitFile(
      repo,
      'cli.ts',
      'export const cli = 1;\n',
      `feat: cli${TRAILER}`,
      '2026-11-20T14:00:00Z',
    );
    const first = await composeUnit(
      repo,
      'unit',
      base,
      { unitMessage: 'Archive (cli)', sieve, convention: null },
      at('2026-11-20T14:30:00Z'),
    );
    expect(first.shape).toBe('re-messaged');
    const integrated = first.head;
    // Круг правки: тот же файл, снова с подписью; сборка через 13 минут.
    commitFile(
      repo,
      'cli.ts',
      'export const cli = 2;\n',
      `fix: cli${TRAILER}`,
      '2026-11-20T14:40:00Z',
    );
    const second = await composeUnit(
      repo,
      'unit',
      base,
      { unitMessage: 'Archive (cli)', sieve, convention: null, settled: integrated },
      at('2026-11-20T14:43:00Z'),
    );
    expect(second.shape).toBe('re-messaged');
    expect(second.commits[0]).toBe(integrated);
    expect(isAncestor(repo, integrated, second.head)).toBe(true);
  });

  it('a refused message after the settled head squashes only the tail: the settled head stays an ancestor', async () => {
    const { repo, base } = unitRepo();
    const c1 = commitFile(
      repo,
      'cli.ts',
      'export const cli = 1;\n',
      'feat: cli',
      '2026-11-20T14:00:00Z',
    );
    // Сито отказывает локальному пути в сообщении — схлопывание с сообщением из журнала.
    const dir = repo.replace(/\\/g, '/');
    commitFile(
      repo,
      'cli.ts',
      'export const cli = 2;\n',
      `fix: see ${dir}/cli.ts`,
      '2026-11-20T14:40:00Z',
    );
    const got = await composeUnit(
      repo,
      'unit',
      base,
      {
        unitMessage: 'Archive (cli)',
        sieve: (text) => sieveText('commit', text, { ...CTX, localRoots: [repo] }),
        convention: null,
        settled: c1,
      },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('squashed');
    expect(got.commits[0]).toBe(c1);
    expect(got.commits).toHaveLength(2);
    expect(git(repo, 'log', '-1', '--format=%s', got.head)).toBe('Archive (cli)');
  });

  it('a base merge in the unit branch (05 §Base sync) stays under the rewrite: the settled head and the merge are ancestors, base commits are not unit commits', async () => {
    const { repo, base } = unitRepo();
    const u1 = commitFile(
      repo,
      'cli.ts',
      'export const cli = 1;\n',
      'feat: cli',
      '2026-11-20T14:00:00Z',
    );
    const first = await composeUnit(
      repo,
      'unit',
      base,
      { unitMessage: 'Archive (cli)', sieve, convention: null },
      at('2026-11-20T14:05:00Z'),
    );
    expect(first).toMatchObject({ shape: 'kept', commits: [u1] });
    // База ушла вперёд, шаг правки слил её в ветку единицы (коммит слияния M). Коммит базы с
    // подписью — чужая история: сито его не судит, сборка его не переписывает.
    git(repo, 'checkout', '-q', 'main');
    const m1 = commitFile(
      repo,
      'api.ts',
      'export const api = 1;\n',
      `feat: api${TRAILER}`,
      '2026-11-20T14:10:00Z',
    );
    git(repo, 'checkout', '-q', 'unit');
    withClock('2026-11-20T14:20:00Z', () =>
      git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge main into unit', 'main'),
    );
    const merge = git(repo, 'rev-parse', 'HEAD');
    commitFile(
      repo,
      'cli.ts',
      'export const cli = 2;\n',
      `fix: cli${TRAILER}`,
      '2026-11-20T14:40:00Z',
    );
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
    const got = await composeUnit(
      repo,
      'unit',
      base,
      { unitMessage: 'Archive (cli)', sieve, convention: null, settled: u1 },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('re-messaged');
    expect(isAncestor(repo, u1, got.head)).toBe(true);
    expect(isAncestor(repo, merge, got.head)).toBe(true);
    expect(git(repo, 'rev-parse', `${got.head}^1`)).toBe(merge);
    expect(git(repo, 'rev-parse', `${got.head}^{tree}`)).toBe(tree);
    expect(got.commits[0]).toBe(u1);
    expect(got.commits).toHaveLength(2);
    expect(got.commits).not.toContain(m1);
  });
});

/**
 * Пример P4 ревью: u1 собран (settled); main правит ту же строку; сессия решения конфликта
 * коммитит `fix: prep` (с подписью или с локальным путём) и ПОТОМ сливает main, решая конфликт.
 */
async function resolvedAfterPrep(prepMessage: (repo: string) => string) {
  const { repo, base } = unitRepo({ 'f.ts': 'export const f = 0;\n' });
  const u1 = commitFile(repo, 'f.ts', 'export const f = 1;\n', 'feat: f', '2026-11-20T14:00:00Z');
  const first = await composeUnit(
    repo,
    'unit',
    base,
    { unitMessage: 'Archive (f)', sieve, convention: null },
    at('2026-11-20T14:05:00Z'),
  );
  expect(first).toMatchObject({ shape: 'kept', commits: [u1] });
  git(repo, 'checkout', '-q', 'main');
  commitFile(repo, 'f.ts', 'export const f = 2;\n', 'feat: f on main', '2026-11-20T14:10:00Z');
  git(repo, 'checkout', '-q', 'unit');
  commitFile(repo, 'prep.txt', 'prep\n', prepMessage(repo), '2026-11-20T14:20:00Z');
  withClock('2026-11-20T14:30:00Z', () => {
    try {
      git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge main into unit', 'main');
    } catch {
      // Конфликт f.ts — его решает сессия.
    }
    writeFileSync(join(repo, 'f.ts'), 'export const f = 3;\n');
    git(repo, 'add', 'f.ts');
    git(repo, 'commit', '-q', '--no-edit');
  });
  const merge = git(repo, 'rev-parse', 'HEAD');
  const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
  const mergeTreeClean = (rev: string): boolean => {
    try {
      git(repo, 'merge-tree', '--write-tree', 'main', rev);
      return true;
    } catch {
      return false;
    }
  };
  expect(mergeTreeClean('HEAD')).toBe(true);
  return { repo, base, u1, merge, tree, mergeTreeClean };
}

describe('publisher compose: a rewrite that starts before a base merge keeps the merge (P4)', () => {
  it('a trailered commit before the base merge → re-messaged; the merge is re-created with main as its second parent, main stays an ancestor and merges clean', async () => {
    const p = await resolvedAfterPrep(() => `fix: prep${TRAILER}`);
    const main = git(p.repo, 'rev-parse', 'main');
    const got = await composeUnit(
      p.repo,
      'unit',
      p.base,
      { unitMessage: 'Archive (f)', sieve, convention: null, settled: p.u1 },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('re-messaged');
    expect(got.head).not.toBe(p.merge);
    expect(git(p.repo, 'rev-parse', `${got.head}^{tree}`)).toBe(p.tree);
    expect(git(p.repo, 'rev-parse', `${got.head}^2`)).toBe(main);
    expect(git(p.repo, 'log', '-1', '--format=%s', got.head)).toBe('Merge main into unit');
    expect(git(p.repo, 'log', '-1', '--format=%B', `${got.head}^1`)).not.toContain(
      'Co-Authored-By',
    );
    expect(isAncestor(p.repo, main, got.head)).toBe(true);
    expect(isAncestor(p.repo, p.u1, got.head)).toBe(true);
    expect(p.mergeTreeClean(got.head)).toBe(true);
    expect(got.commits[0]).toBe(p.u1);
    expect(got.commits).toHaveLength(2);
  });

  it('a refused message before the base merge → squashed per segment; the merge is kept, main stays an ancestor and merges clean', async () => {
    const p = await resolvedAfterPrep((repo) => `fix: see ${repo.replace(/\\/g, '/')}/prep.txt`);
    const main = git(p.repo, 'rev-parse', 'main');
    const got = await composeUnit(
      p.repo,
      'unit',
      p.base,
      {
        unitMessage: 'Archive (f)',
        sieve: (text) => sieveText('commit', text, { ...CTX, localRoots: [p.repo] }),
        convention: null,
        settled: p.u1,
      },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('squashed');
    expect(git(p.repo, 'rev-parse', `${got.head}^{tree}`)).toBe(p.tree);
    expect(git(p.repo, 'rev-parse', `${got.head}^2`)).toBe(main);
    expect(git(p.repo, 'log', '-1', '--format=%s', `${got.head}^1`)).toBe('Archive (f)');
    expect(isAncestor(p.repo, main, got.head)).toBe(true);
    expect(isAncestor(p.repo, p.u1, got.head)).toBe(true);
    expect(p.mergeTreeClean(got.head)).toBe(true);
    expect(got.commits).toEqual([p.u1, git(p.repo, 'rev-parse', `${got.head}^1`)]);
  });
});

/** Часы git на один вызов (слияние): дата коммиттера и автора — заданная. */
function withClock<T>(iso: string, run: () => T): T {
  const prev = { c: process.env.GIT_COMMITTER_DATE, a: process.env.GIT_AUTHOR_DATE };
  process.env.GIT_COMMITTER_DATE = iso;
  process.env.GIT_AUTHOR_DATE = iso;
  try {
    return run();
  } finally {
    if (prev.c === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = prev.c;
    if (prev.a === undefined) delete process.env.GIT_AUTHOR_DATE;
    else process.env.GIT_AUTHOR_DATE = prev.a;
  }
}

/** u1 собран (settled); main правит другой файл; ветка сливает main с заданным сообщением. */
async function mergedMain(message: (repo: string) => string) {
  const { repo, base } = unitRepo({
    'f.ts': 'export const f = 0;\n',
    'g.ts': 'export const g = 0;\n',
  });
  const u1 = commitFile(repo, 'f.ts', 'export const f = 1;\n', 'feat: f', '2026-11-20T14:00:00Z');
  const first = await composeUnit(
    repo,
    'unit',
    base,
    { unitMessage: 'Archive (f)', sieve, convention: null },
    at('2026-11-20T14:05:00Z'),
  );
  expect(first).toMatchObject({ shape: 'kept', commits: [u1] });
  git(repo, 'checkout', '-q', 'main');
  commitFile(repo, 'g.ts', 'export const g = 2;\n', 'feat: g on main', '2026-11-20T14:10:00Z');
  git(repo, 'checkout', '-q', 'unit');
  withClock('2026-11-20T14:30:00Z', () =>
    // Слияние пишет сессия своей личностью — пересобранное слияние обязано сохранить её.
    git(
      repo,
      '-c',
      'user.name=Session',
      '-c',
      'user.email=session@example.com',
      'merge',
      '-q',
      '--no-ff',
      '-m',
      message(repo),
      'main',
    ),
  );
  const merge = git(repo, 'rev-parse', 'HEAD');
  const main = git(repo, 'rev-parse', 'main');
  // Сравнивается момент, а не написание: git образа Linux печатает UTC как +00:00, git на Windows — как Z.
  const authorOf = (rev: string) => {
    const [name, email, date] = git(repo, 'log', '-1', '--format=%an|%ae|%aI', rev).split('|');
    return `${name}|${email}|${new Date(date!).toISOString().replace('.000Z', 'Z')}`;
  };
  return { repo, base, u1, merge, main, authorOf };
}

describe('publisher compose: a merge message is outgoing text (R3-2)', () => {
  it('a Co-Authored-By in the base merge message → the merge is re-created without it: same parents, tree and author', async () => {
    const m = await mergedMain(() => `Merge main into unit${TRAILER}`);
    const got = await composeUnit(
      m.repo,
      'unit',
      m.base,
      { unitMessage: 'Archive (f)', sieve, convention: null, settled: m.u1 },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('re-messaged');
    expect(got.head).not.toBe(m.merge);
    expect(git(m.repo, 'log', '-1', '--format=%B', got.head)).toBe('Merge main into unit');
    expect(git(m.repo, 'rev-parse', `${got.head}^1`)).toBe(m.u1);
    expect(git(m.repo, 'rev-parse', `${got.head}^2`)).toBe(m.main);
    expect(git(m.repo, 'rev-parse', `${got.head}^{tree}`)).toBe(
      git(m.repo, 'rev-parse', `${m.merge}^{tree}`),
    );
    expect(m.authorOf(got.head)).toBe(m.authorOf(m.merge));
    expect(m.authorOf(got.head)).toBe('Session|session@example.com|2026-11-20T14:30:00Z');
    expect(got.commits).toEqual([m.u1]);
  });

  it('a refused base merge message → the merge carries the journal message, parents and tree kept', async () => {
    const m = await mergedMain((repo) => `Merge main from ${repo.replace(/\\/g, '/')}`);
    const got = await composeUnit(
      m.repo,
      'unit',
      m.base,
      {
        unitMessage: 'Archive (f)',
        sieve: (text) => sieveText('commit', text, { ...CTX, localRoots: [m.repo] }),
        convention: null,
        settled: m.u1,
      },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('re-messaged');
    expect(git(m.repo, 'log', '-1', '--format=%B', got.head)).toBe('Archive (f)');
    expect(git(m.repo, 'rev-parse', `${got.head}^1`)).toBe(m.u1);
    expect(git(m.repo, 'rev-parse', `${got.head}^2`)).toBe(m.main);
    expect(got.commits).toEqual([m.u1]);
  });

  it('a clean merge between clean unit commits → kept, and the composed commits leave the merge out', async () => {
    const m = await mergedMain(() => 'Merge main into unit');
    const u2 = commitFile(
      m.repo,
      'f.ts',
      'export const f = 2;\n',
      'fix: f',
      '2026-11-20T14:40:00Z',
    );
    const got = await composeUnit(
      m.repo,
      'unit',
      m.base,
      { unitMessage: 'Archive (f)', sieve, convention: null },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got).toEqual({ shape: 'kept', commits: [m.u1, u2], head: u2 });
  });

  it('a changed merge, then a clean commit, then a trailered one → each unit commit keeps its own tree, message and author', async () => {
    const m = await mergedMain(() => `Merge main into unit${TRAILER}`);
    // Коммиты сессии своей личностью: пересборка обязана сохранить автора каждого.
    const asSession = (file: string, text: string, message: string, iso: string) => {
      writeFileSync(join(m.repo, file), text);
      git(m.repo, 'add', file);
      withClock(iso, () =>
        git(
          m.repo,
          '-c',
          'user.name=Session',
          '-c',
          'user.email=session@example.com',
          'commit',
          '-q',
          '-m',
          message,
        ),
      );
      return git(m.repo, 'rev-parse', 'HEAD');
    };
    const v = asSession('v.ts', 'export const v = 1;\n', 'feat: v', '2026-11-20T14:40:00Z');
    const w = asSession(
      'w.ts',
      'export const w = 1;\n',
      `fix: w${TRAILER}`,
      '2026-11-20T14:41:00Z',
    );
    const got = await composeUnit(
      m.repo,
      'unit',
      m.base,
      { unitMessage: 'Archive (f)', sieve, convention: null, settled: m.u1 },
      at('2026-11-20T14:45:00Z'),
    );
    expect(got.shape).toBe('re-messaged');
    const of = (rev: string) => ({
      tree: git(m.repo, 'rev-parse', `${rev}^{tree}`),
      message: git(m.repo, 'log', '-1', '--format=%B', rev),
      author: m.authorOf(rev),
    });
    const [newV, newW] = got.commits.slice(1);
    expect(got.commits).toHaveLength(3);
    expect(got.commits[0]).toBe(m.u1);
    expect(newW).toBe(got.head);
    expect(git(m.repo, 'rev-parse', `${newW}^1`)).toBe(newV);
    expect(of(newV!)).toEqual({
      tree: of(v).tree,
      message: 'feat: v',
      author: 'Session|session@example.com|2026-11-20T14:40:00Z',
    });
    expect(of(newW!)).toEqual({
      tree: of(w).tree,
      message: 'fix: w',
      author: 'Session|session@example.com|2026-11-20T14:41:00Z',
    });
    expect(git(m.repo, 'log', '-1', '--format=%B', `${newV}^1`)).toBe('Merge main into unit');
  });
});
