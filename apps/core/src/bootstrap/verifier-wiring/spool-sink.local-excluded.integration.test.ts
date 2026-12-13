import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpoolRecord } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureCoreHome } from '../../platform/core-home.ts';
import { CAPTURE_SHIM } from '../../platform/capture-shim.ts';
import { queueSpoolSink } from './capture.ts';
import { queueWiring } from './queue.ts';

/**
 * Личность прогона из очереди на настоящем пути: настоящая прокладка пишет файл очереди,
 * настоящие `queueWiring` и `storeSpoolSink` его забирают, git и хранилище записей настоящие.
 * Проверка читает `.agent/tmp/gen.js` — файл под `.git/info/exclude`: ключ его видит (D7 a), и
 * личность дерева обязана видеть его тоже: правка такого файла между прогоном и забором не должна
 * класть красный X под ключ исправленного Y (F-06, F-10).
 *
 * @covers bootstrap/verifier-wiring/spool-sink.ts
 * @covers bootstrap/verifier-wiring/capture.ts
 * @covers platform/capture-preload.cjs
 * @covers platform/git/tree.ts
 */

const roots: string[] = [];
afterAll(() => {
  for (const r of roots)
    rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const shim = createRequire(import.meta.url)(CAPTURE_SHIM) as {
  spool(home: string, record: unknown, stderr: (text: string) => void): string | undefined;
  envDigest(env: Record<string, string>): string;
};

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
}

/** Проверка читает файл, который git прячет, и называет его в красном выводе. */
const lintOf = (rel: string): string =>
  [
    "const { readFileSync } = require('node:fs');",
    `const text = readFileSync('${rel}', 'utf8');`,
    `if (text.includes('bad')) { console.log('${rel}:1:1 error bad'); process.exit(1); }`,
    '',
  ].join('\n');

const ARGV = ['node', 'lint.cjs'];

/** `exclude` — файл под `.git/info/exclude`; `gitignore` — под закоммиченным `.gitignore`. */
function stand(hidden: 'exclude' | 'gitignore' = 'exclude') {
  const root = mkdtempSync(join(tmpdir(), 'adk-spool-local-'));
  roots.push(root);
  const home = ensureCoreHome(join(root, 'home'));
  const repo = join(root, 'repo');
  const rel = hidden === 'exclude' ? '.agent/tmp/gen.js' : 'dist/gen.js';
  mkdirSync(join(repo, '.agentdeck'), { recursive: true });
  mkdirSync(join(repo, rel, '..'), { recursive: true });
  writeFileSync(join(repo, 'lint.cjs'), lintOf(rel));
  writeFileSync(join(repo, 'tracked.txt'), 'one\n');
  writeFileSync(join(repo, rel), 'bad();\n');
  if (hidden === 'gitignore') writeFileSync(join(repo, '.gitignore'), 'dist/\n');
  writeFileSync(
    join(repo, '.agentdeck/checks.json'),
    `${JSON.stringify({
      v: 1,
      checks: [{ id: 'gen', class: 'static', argv: ARGV, requiredAt: ['publish'] }],
    })}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'ignore' });
  if (hidden === 'exclude') writeFileSync(join(repo, '.git', 'info', 'exclude'), '.agent/\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  const queue = queueWiring({ registry: {}, layout: home });
  // Боевой забор очереди: то же дерево папки и та же личность, что в `captureWiring`.
  const sink = queueSpoolSink(queue);
  return { root, home, repo, sink, rel };
}

/** Красный прогон проверки без ядра: файл очереди пишет настоящая прокладка. */
function spooled(root: string, repo: string, log: string): SpoolRecord {
  const file = shim.spool(
    join(root, 'spool-home'),
    {
      road: 'node-preload',
      argv: ARGV,
      cwd: repo,
      envDigest: shim.envDigest({}),
      env: { CI: null, NODE_ENV: null, TZ: null },
      pid: 7,
      pidStart: 1,
      exit: 1,
      ms: 5,
      log,
      truncated: false,
      tokenKind: 'session',
    },
    () => undefined,
  );
  if (!file) throw new Error('shim wrote no spool file');
  return JSON.parse(readFileSync(file, 'utf8')) as SpoolRecord;
}

const RED = '.agent/tmp/gen.js:1:1 error bad\n';

describe('spool identity sees the files the key sees: a file hidden by info/exclude (F-06, F-10)', () => {
  it('an unchanged tree is taken; an edit, an added file or a tracked edit of the hidden-file kind is rejected as moved since the run', async () => {
    const s = stand();
    const hidden = join(s.repo, '.agent', 'tmp', 'gen.js');

    const control = await s.sink.take(spooled(s.root, s.repo, RED));
    expect(control).toHaveProperty('taken');

    // Правка файла под info/exclude между прогоном и забором.
    const edited = spooled(s.root, s.repo, RED);
    writeFileSync(hidden, 'good();\n');
    const afterEdit = await s.sink.take(edited);
    expect(afterEdit).toMatchObject({ rejected: expect.stringMatching(/moved since the run/) });

    // Новый файл под info/exclude.
    const added = spooled(s.root, s.repo, RED);
    writeFileSync(join(s.repo, '.agent', 'tmp', 'extra.js'), 'extra();\n');
    expect(await s.sink.take(added)).toMatchObject({
      rejected: expect.stringMatching(/moved since the run/),
    });

    // Контроль: отслеживаемый файл отклонялся и раньше.
    const tracked = spooled(s.root, s.repo, RED);
    writeFileSync(join(s.repo, 'tracked.txt'), 'two\n');
    expect(await s.sink.take(tracked)).toMatchObject({
      rejected: expect.stringMatching(/moved since the run/),
    });
  }, 120_000);
});

describe('taking the same queue file again finds its own record (F-23)', () => {
  it('a file taken but not removed is taken once more after the hidden file the red named changed: the same record id, no second copy', async () => {
    const s = stand('gitignore');
    const rec = spooled(s.root, s.repo, 'dist/gen.js:1:1 error bad\n');
    const first = await s.sink.take(rec);
    expect(first).toHaveProperty('taken');
    // До правки повторный забор находил свою запись и раньше.
    expect(await s.sink.take(rec)).toEqual(first);

    // Правка спрятанного файла сдвигает границу свежести: запись прогона старше неё.
    const edited = join(s.repo, s.rel);
    writeFileSync(edited, 'good();\n');
    const later = new Date(Date.now() + 60_000);
    utimesSync(edited, later, later);
    expect(await s.sink.take(rec)).toEqual(first);
    expect(await s.sink.take(rec)).toEqual(first);
  }, 120_000);
});
