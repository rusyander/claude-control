import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ModelCheckReply } from '../../conductor/checks/index.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { CREATED, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { ensureCoreHome } from '../../platform/core-home.ts';
import { queueWiring } from './queue.ts';

/**
 * ts-l-03 D7 (b) на настоящем пути: проверка падает на сгенерированном файле под `.gitignore`.
 * Ключ файла не видит (и не должен — сборка иначе сдвигала бы его каждый раз), и до правки
 * красный повторялся вечно: правка файла ключ не сдвигала. Теперь записи ключа, кончившиеся до
 * смены спрятанного файла, названного последним красным, не в силе — решение прогоняет заново.
 * Дом ядра, git, реестр, хранилище записей и node-процесс проверки — настоящие, подмены нет.
 *
 * @covers bootstrap/verifier-wiring/queue.ts
 * @covers verifier/key/named.ts
 * @covers platform/git/ignored.ts
 */

const roots: string[] = [];
afterAll(() => {
  for (const r of roots)
    rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
}

// Проверка читает сгенерированный файл и называет его в выводе, как eslint по `dist/`.
const LINT = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "appendFileSync(process.argv[2], 'run\\n');",
  'let text;',
  "try { text = readFileSync('dist/gen.js', 'utf8'); } catch { text = null; }",
  "if (text === null) { console.log('dist/gen.js: cannot read'); process.exit(1); }",
  "if (text.includes('bad')) { console.log('dist/gen.js:1:1 error bad'); process.exit(1); }",
  '',
].join('\n');

async function stand() {
  const root = mkdtempSync(join(tmpdir(), 'adk-qfresh-'));
  roots.push(root);
  const home = ensureCoreHome(join(root, 'home'));
  const repo = join(root, 'repo');
  const counter = join(root, 'spawns.log');
  mkdirSync(join(repo, '.agentdeck'), { recursive: true });
  mkdirSync(join(repo, 'dist'), { recursive: true });
  writeFileSync(join(repo, 'lint.mjs'), LINT);
  writeFileSync(join(repo, '.gitignore'), 'dist/\n');
  writeFileSync(join(repo, 'dist/gen.js'), 'bad();\n');
  writeFileSync(
    join(repo, '.agentdeck/checks.json'),
    `${JSON.stringify({
      v: 1,
      checks: [
        {
          id: 'gen',
          class: 'static',
          argv: ['node', 'lint.mjs', counter],
          requiredAt: ['publish'],
        },
      ],
    })}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'ignore' });
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  const { task } = await openFresh(join(root, 'tasks'));
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: { ...CREATED, repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }] },
  });
  const seeded = seedSession(task, { stepKind: 'work' });
  const bound = bindingOf(task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  return { home, repo, counter, task, b: bound.binding };
}

const runs = (counter: string): number => {
  try {
    return readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    // Файла нет — проверка не запускалась.
    return 0;
  }
};

describe('a red on a git-ignored file the check reads stops replaying once that file changes (ts-l-03 D7 b)', () => {
  it('red replays while dist/gen.js is unchanged; its edit, a re-break and its removal each run the check again', async () => {
    const s = await stand();
    const w = queueWiring({ registry: { live: () => s.task }, layout: s.home });
    const check = async () => (await w.check(s.task, s.b, { checkId: 'gen' })) as ModelCheckReply;

    const red = await check();
    expect(red.verdict).toBe('fail');
    expect(runs(s.counter)).toBe(1);
    // Файл не менялся — повтор законен.
    const replay = await check();
    expect(replay).toMatchObject({ verdict: 'fail', recordId: red.recordId });
    expect(replay.reason).toContain('replay of gen@.');
    expect(runs(s.counter)).toBe(1);

    // Сгенерированный файл исправлен: ключ тот же (`dist/` вне дерева), а красный — уже не в силе.
    writeFileSync(join(s.repo, 'dist/gen.js'), 'export const good = 1;\n');
    const fixed = await check();
    expect(fixed.verdict).toBe('pass');
    expect(runs(s.counter)).toBe(2);
    expect((await check()).verdict).toBe('pass');
    expect(runs(s.counter)).toBe(2);

    // Снова сломан: и зелёный, кончившийся до правки, не повторяется.
    writeFileSync(join(s.repo, 'dist/gen.js'), 'bad();\n');
    expect((await check()).verdict).toBe('fail');
    expect(runs(s.counter)).toBe(3);

    // Удалён: смена каталога — та же граница; новый красный затем повторяется.
    rmSync(join(s.repo, 'dist/gen.js'));
    expect((await check()).verdict).toBe('fail');
    expect(runs(s.counter)).toBe(4);
    expect((await check()).reason).toContain('replay of gen@.');
    expect(runs(s.counter)).toBe(4);
    s.task.close();
  }, 120_000);
});
