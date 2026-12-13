import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ModelCheckReply } from '../../conductor/checks/index.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { CREATED, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { ensureCoreHome } from '../../platform/core-home.ts';
import type { RecordStore } from '../../verifier/store/index.ts';
import { freshStore, queueWiring } from './queue.ts';

/**
 * F-61/F-68: свежесть записей (ts-l-03 D7 b) спрашивает `git check-ignore` — и спрашивала его
 * синхронно, на каждом чтении ключа, держа цикл ядра до 10 с. Здесь git медленный (подмена
 * дописывает задержку после настоящего ответа), и на каждом его вызове смотрим, успел ли
 * сработать таймер, взведённый до вызова. Для async-функции флаг читается в первом же
 * продолжении ответа, до всякой паузы: ждавшая git внутри синхронно (`spawnSync` в async) не
 * даёт таймеру сработать, настоящая асинхронная — даёт.
 * Дом ядра, git, реестр, хранилище и процесс проверки — настоящие.
 *
 * @covers bootstrap/verifier-wiring/queue.ts
 * @covers verifier/key/named.ts
 * @covers platform/git/ignored.ts
 */

/**
 * `atCall` — зовётся в начале каждого вызова git: по нему тест разбора видит, сколько ходов цикл
 * сделал ДО git, то есть за сам разбор (F-15 r3: ходы асинхронного git после разбора набирались при
 * любом разборе, и синхронный проходил).
 */
const probe = vi.hoisted(() => ({
  slowMs: 300,
  calls: [] as boolean[],
  atCall: undefined as (() => void) | undefined,
}));

vi.mock('../../platform/git.ts', async (importOriginal) => {
  const real: Record<string, unknown> = await importOriginal();
  const out: Record<string, unknown> = { ...real };
  for (const [name, fn] of Object.entries(real)) {
    if (typeof fn !== 'function' || !/ignored/i.test(name)) continue;
    out[name] = (...args: unknown[]): unknown => {
      probe.atCall?.();
      // Пустой список git не спрашивает (`checkIgnored` отвечает сразу, без процесса): держать цикл
      // нечему, и уже выполненное обещание записало бы «таймер не сработал» ложно (F-49 r3).
      if (Array.isArray(args[1]) && args[1].length === 0)
        return (fn as (...a: unknown[]) => unknown)(...args);
      let fired = false;
      setTimeout(() => {
        fired = true;
      }, 0);
      const got: unknown = (fn as (...a: unknown[]) => unknown)(...args);
      if (got instanceof Promise)
        return got.then(async (value: unknown) => {
          // Флаг читается первой строкой, до собственной паузы подмены: после неё таймер нулевой
          // задержки сработал бы при любой функции, и async-обёртка над `spawnSync` (цикл держится
          // внутри, обещание возвращается уже выполненным) проходила бы как «не держит цикл».
          const early = fired;
          await new Promise((done) => setTimeout(done, probe.slowMs));
          probe.calls.push(early);
          return value;
        });
      // Синхронный медленный git: процесс ждётся на цикле ядра.
      const until = Date.now() + probe.slowMs;
      while (Date.now() < until);
      probe.calls.push(fired);
      return got;
    };
  }
  return out;
});

const roots: string[] = [];
afterAll(() => {
  for (const r of roots)
    rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
}

// Красный называет и сгенерированный файл под `.gitignore`, и отслеживаемый `lint.mjs`.
const LINT = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "appendFileSync(process.argv[2], 'run\\n');",
  "const text = readFileSync('dist/gen.js', 'utf8');",
  "if (text.includes('bad')) { console.log('dist/gen.js:1:1 error bad (rule from lint.mjs)'); process.exit(1); }",
  '',
].join('\n');

async function stand() {
  const root = mkdtempSync(join(tmpdir(), 'adk-qloop-'));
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
  return { root, home, repo, counter, task, b: bound.binding };
}

const runs = (counter: string): number => {
  try {
    return readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    // Файла нет — проверка не запускалась.
    return 0;
  }
};

describe('freshness of check records never waits for git on the core loop (F-61/F-68)', () => {
  it('a slow git check-ignore lets timers run on every call; replay and rerun stay exactly as D7 says', async () => {
    probe.slowMs = 300;
    probe.calls.length = 0;
    const s = await stand();
    const w = queueWiring({ registry: { live: () => s.task }, layout: s.home });
    const check = async () => (await w.check(s.task, s.b, { checkId: 'gen' })) as ModelCheckReply;

    const red = await check();
    expect(red.verdict).toBe('fail');
    expect(runs(s.counter)).toBe(1);
    // Отслеживаемый `lint.mjs` назван красным и тронут без правки: ключ тот же, git его не прячет —
    // граница не он, красный повторяется (ответ git взят, а не заменён «всё спрятано»).
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(s.repo, 'lint.mjs'), later, later);
    const replay = await check();
    expect(replay).toMatchObject({ verdict: 'fail', recordId: red.recordId });
    expect(runs(s.counter)).toBe(1);
    // Спрятанный файл исправлен — красный не в силе, проверка идёт заново.
    writeFileSync(join(s.repo, 'dist/gen.js'), 'export const good = 1;\n');
    expect((await check()).verdict).toBe('pass');
    expect(runs(s.counter)).toBe(2);

    expect(probe.calls.length).toBeGreaterThan(0);
    expect(probe.calls).not.toContain(false);
    s.task.close();
  }, 120_000);
});

/** Запись ключа с тем, что читает свежесть: id, вердикт, начало, длительность, sha вывода. */
function rec(id: string, kind: 'pass' | 'fail', startedAt: number, ms = 10): CheckRecord {
  return {
    id,
    verdict: { kind },
    startedAt,
    ms,
    log: { sha: `sha-${id}` },
  } as unknown as CheckRecord;
}

/** Хранилище с записями одного ключа и выводами по id; остальное хранилищу здесь не нужно. */
function memStore(records: CheckRecord[], logs: Record<string, string>): RecordStore {
  return {
    scan: () => ({ value: { records, skipped: [] } }),
    byKey: () => ({ value: records }),
    log: (id: string) => (id in logs ? { value: logs[id] as string } : { unknown: 'no log' }),
  } as unknown as RecordStore;
}

describe('freshStore reads (F-61/F-68)', () => {
  async function repo() {
    const root = mkdtempSync(join(tmpdir(), 'adk-qloop-store-'));
    roots.push(root);
    const dir = join(root, 'copy');
    mkdirSync(join(dir, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', dir], { stdio: 'ignore' });
    writeFileSync(join(dir, '.gitignore'), 'dist/\n');
    writeFileSync(join(dir, 'lint.mjs'), 'x\n');
    writeFileSync(join(dir, 'dist/gen.js'), 'x\n');
    git(dir, 'add', '-A');
    // gen.js — давно, lint.mjs — после красного: граница по нему была бы ошибкой.
    utimesSync(join(dir, 'dist/gen.js'), new Date(50), new Date(50));
    utimesSync(join(dir, 'lint.mjs'), new Date(5_000_000), new Date(5_000_000));
    return dir;
  }
  const records = [rec('red1', 'fail', 100_000), rec('pass1', 'pass', 200_000)];
  const logs = { red1: 'dist/gen.js:1:1 error\nlint.mjs:2:2 error\n' };

  it('scanAsync asks git without blocking and keeps every record while only the tracked file moved', async () => {
    probe.slowMs = 0;
    const dir = await repo();
    const fresh = freshStore(memStore(records, logs), dir);
    const got = await fresh.scanAsync(records[0] as never);
    expect('value' in got && got.value.records.map((r) => r.id)).toEqual(['red1', 'pass1']);
  });

  it('a sync scan runs no git and counts every named path hidden, as on a git failure', async () => {
    probe.slowMs = 0;
    const dir = await repo();
    const fresh = freshStore(memStore(records, logs), dir);
    probe.calls.length = 0;
    const got = fresh.scan('k' as never);
    // Граница — и по отслеживаемому lint.mjs (тронут после обеих записей): не в силе ни одна.
    expect('value' in got && got.value.records).toEqual([]);
    expect(probe.calls).toEqual([]);
  });

  it('round 2: a 2 MB red log of base64 and short timing tokens does not hold the loop while scanAsync parses it (turns counted up to the first git call); the edge is still drawn', async () => {
    probe.slowMs = 0;
    const dir = await repo();
    const bytes = Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * 7919) % 256);
    const red = { ...rec('red64', 'fail', 100_000), log: { sha: 'sha-red64-round2-r3' } };
    const big = [red as CheckRecord, rec('pass64', 'pass', 200_000)];
    const base64 = Buffer.from(bytes).toString('base64');
    // Base64 без точек проходит одним прогоном без проверок начала — уступать там нечему (F-15 r3).
    // Мест уступки дают строки отчёта: каждое `12.5ms` — проверка начала пути, в копию оно не
    // попадает (имя с цифры), так что предел `NAMED_CAP` разбор не обрывает. ~2 МБ таких строк
    // синхронно разбираются сотню мс и больше — много срезов по 8 мс.
    const timing = 'ok 1 test took 12.5ms\n'.repeat(90_000);
    const log = `${base64}\n${timing}dist/gen.js:1:1 error\n`;
    // gen.js правлен между записями: красный не в силе, зелёный после правки — в силе.
    utimesSync(join(dir, 'dist/gen.js'), new Date(150_000), new Date(150_000));
    const fresh = freshStore(memStore(big, { red64: log }), dir);
    // Ходы цикла, а не настенные часы (F-48): на загруженном хосте промежутки растут при любом коде.
    // Считаются только ходы до первого вызова git: разбор идёт раньше, и синхронный разбор даёт там
    // не больше одного хода, а ходы ожидания самого git после него ничего о разборе не говорят.
    let turns = 0;
    let beforeGit: number | null = null;
    let on = true;
    const tick = (): void => {
      turns += 1;
      if (on) setImmediate(tick);
    };
    probe.atCall = () => {
      beforeGit ??= turns;
    };
    onTestFinished(() => {
      probe.atCall = undefined;
    });
    setImmediate(tick);
    const got = await fresh.scanAsync('k' as never);
    on = false;
    expect('value' in got && got.value.records.map((r) => r.id)).toEqual(['pass64']);
    expect(beforeGit).not.toBeNull();
    expect(beforeGit).toBeGreaterThanOrEqual(3);
  }, 120_000);
});
