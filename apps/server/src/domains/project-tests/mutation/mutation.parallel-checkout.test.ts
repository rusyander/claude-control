import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MutationChecks } from './mutation.ts';
import { checkoutWorkersIn, traceCheckout } from '../../project-git/__fixtures__/checkout-trace.ts';

/**
 * Копия проверки поломкой выкладывается параллельно (`checkout.workers`), как копия задачи, —
 * по НАСТОЯЩЕМУ git: след trace2 называет процессы `git checkout--worker`. Ключ снят с
 * `worktree add` копии — процессов нет, тест красный.
 */

const FILES = 150; // выше порога git `checkout.thresholdForParallelism` (100)

const CHECK = `import { writeFileSync } from 'node:fs';
await import('./src/math.mjs').then(() => 'passed', () => 'failed').then((status) =>
  writeFileSync(
    process.env.AGENTDECK_JUNIT_REPORT,
    '<?xml version="1.0"?><testsuite><testcase name="[math-001] add">' +
      (status === 'passed' ? '' : '<failure message="x"/>') +
      '</testcase></testsuite>',
  ),
);
`;

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
}

describe('проверка поломкой: копия выкладывается параллельно', () => {
  let root: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    root = undefined;
  });

  it('копия проверки выложена процессами checkout--worker и убрана после прогона', async () => {
    root = mkdtempSync(join(tmpdir(), 'mutation-parallel-'));
    const dir = join(root, 'repo');
    const appData = join(root, 'app-data');
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'data'), { recursive: true });
    mkdirSync(join(dir, '.agent', 'tests'), { recursive: true });
    for (let i = 1; i <= FILES; i++) writeFileSync(join(dir, 'data', `f${i}.txt`), `file ${i}\n`);
    writeFileSync(join(dir, 'src', 'math.mjs'), 'export const add = (a, b) => a + b;\n');
    writeFileSync(join(dir, 'check.mjs'), CHECK);
    writeFileSync(join(dir, '.gitignore'), '.agent\n');
    writeFileSync(
      join(dir, '.agent', 'tests', 'automation.json'),
      JSON.stringify({ command: 'node check.mjs' }),
    );
    writeFileSync(
      join(dir, '.agent', 'tests', 'math.tests.json'),
      JSON.stringify({
        title: 'Math',
        cases: [
          {
            id: 'math-001',
            title: 'add',
            steps: [],
            automation: { status: 'automated', file: 'check.mjs' },
            codePaths: ['src/math.mjs'],
          },
        ],
      }),
    );
    gitIn(dir, 'init', '-q', '-b', 'main');
    gitIn(dir, 'config', 'core.autocrlf', 'false');
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'init');
    const trace = traceCheckout(root, 'mutation', '2');

    const checks = new MutationChecks();
    checks.start({ root: dir, appData, file: 'src/math.mjs' });
    await vi.waitFor(() => expect(checks.status(dir)?.status).not.toBe('running'), {
      timeout: 60_000,
      interval: 100,
    });

    expect(checks.status(dir)).toMatchObject({ status: 'done', caught: 1 });
    expect(checkoutWorkersIn(trace)).toBeGreaterThan(0);
    expect(gitIn(dir, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    // Предел теста покрывает своё же ожидание проверки (60 с) и настоящий git по 150 файлам: при
    // общем testTimeout 20 с ожидание в 60 с недостижимо, а подготовка на медленном томе временных
    // файлов одна занимала до 19 с.
  }, 90_000);
});
