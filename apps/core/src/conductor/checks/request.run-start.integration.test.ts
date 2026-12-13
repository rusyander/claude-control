import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { CheckRegistry, CheckRequest } from '@agentdeck/contracts/core/records';
import { afterEach, describe, expect, it } from 'vitest';
import { freshStore } from '../../bootstrap/verifier-wiring/queue.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { createLivenessProbe, identityOfPid } from '../../platform/process-identity.ts';
import { fixtureRegistry, fixtureRows } from '../../verifier/__fixtures__/registry.ts';
import { keyOf } from '../../verifier/key/index.ts';
import { createCheckQueue } from '../../verifier/queue/queue.ts';
import { runCheck } from '../../verifier/run/run.ts';
import type { RunLease } from '../../verifier/run/run.types.ts';
import { createRecordStore } from '../../verifier/store/index.ts';
import type { CheckDeps } from './checks.types.ts';
import { checkEntry, TASK } from './__fixtures__/harness.ts';
import { createCheckService } from './request.ts';

/**
 * Запись прогона, что в последние мгновения кладёт спрятанный от git файл и называет его в красном
 * выводе, переживает проверку свежести (`verifier/key/named.ts`, rr-l-01 `coverage/.tmp/*.json`).
 * Конец прогона для свежести = `startedAt + ms`. Часы `startedAt` раньше брались ДО подготовки
 * окружения и сервисов (здесь — 400 мс пина), а `ms` шёл от начала самого раннера: конец занижался на
 * время подготовки, файл, что прогон положил сам, оказывался «новее» своей записи, запись
 * отбрасывалась, и вся проверка шла заново при каждом запросе. Стенд — настоящие очередь, хранилище,
 * ключ, раннер, дочерний процесс, `git check-ignore` и обёртка свежести обвязки (`freshStore`);
 * подменена только граница: пин окружения отвечает не сразу.
 *
 * @covers verifier/run/run.ts
 * @covers conductor/checks/request/run-once.ts
 */

const PREP_MS = 400;
const NAMED = '.env.local';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

// Имя собрано в прогоне: литерал в исходнике попал бы во фрагмент кода вывода и там, где файла нет.
const SCRIPT = [
  "import { appendFileSync, writeFileSync } from 'node:fs';",
  "appendFileSync(process.env.CHECK_COUNTER, 'run\\n');",
  "const f = ['.env', 'local'].join('.');",
  "writeFileSync(f, 'x');",
  "process.stdout.write(' FAIL  src/a.test.ts > suite > breaks\\n      Tests  1 failed (1)\\n');",
  "process.stdout.write('cannot use ' + f + '\\n');",
  'process.exit(1);',
  '',
].join('\n');

async function stand() {
  const dir = mkdtempSync(join(tmpdir(), 'adk-run-start-'));
  dirs.push(dir);
  const copyDir = join(dir, 'copy');
  mkdirSync(copyDir, { recursive: true });
  // Копия — настоящий репозиторий с `.gitignore`: свежесть спрашивает у git, прячет ли он имя.
  const git = spawnSync('git', ['init', '-q'], { cwd: copyDir });
  if (git.status !== 0) throw new Error(`git init: ${String(git.stderr)}`);
  writeFileSync(join(copyDir, '.gitignore'), `${NAMED}\n`);
  const script = join(dir, 'check.mjs');
  writeFileSync(script, SCRIPT);
  const counter = join(dir, 'runs.log');
  const me = await identityOfPid(process.pid);
  if (!('value' in me)) throw new Error('own identity unreadable');
  const probe = createLivenessProbe();
  const queue = createCheckQueue({
    dir: join(dir, 'queue'),
    config: () => ({ slots: 2, shareCap: 1, agingMs: 60_000, beatMs: 100 }),
    holder: { pid: process.pid, start: me.value.start, bootId: 'run-start' },
    build: 'b1',
    now: Date.now,
    newId,
    isAlive: (id) => probe.isAlive(id),
  });
  const store = createRecordStore({ root: join(dir, 'store'), key: randomBytes(32) });
  const registry: CheckRegistry = fixtureRegistry({
    checks: [checkEntry({ argv: [process.execPath, script], filter: undefined })],
  });
  const basics: Record<string, string> = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir']) {
    const value = process.env[name];
    if (value !== undefined) basics[name] = value;
  }
  const deps: CheckDeps = {
    queue,
    store: () => ({ value: freshStore(store, copyDir) }),
    registry: async () => ({ value: registry }),
    key: async ({ entry, registry: r, unit, selection }) =>
      keyOf(entry, unit, {
        registry: r,
        rows: { value: fixtureRows() },
        baseRows: null,
        selection,
        inputs: { value: {} },
        tools: {},
        env: {},
        envDigest: (v) => v,
      }),
    // Граница: пин окружения отвечает не сразу (подъём окружения и сервисов занимает секунды).
    env: async () => {
      await new Promise((resolve) => setTimeout(resolve, PREP_MS));
      return { value: { ...basics, CHECK_COUNTER: counter } };
    },
    standEpoch: () => null,
    journal: () => undefined,
    onJournalLoss: () => undefined,
    tempRoot: join(dir, 'tmp'),
    now: Date.now,
    newId,
    quarantine: () => ({ value: [] }),
    writeQuarantine: () => undefined,
    blockers: async () => [],
    pollMs: 50,
  };
  const req: CheckRequest = {
    road: 'conductor',
    origin: 'core',
    taskId: TASK,
    stepId: null,
    project: 'p',
    copyDir,
    class: 'work',
    phase: 'final',
    checkId: 'tests',
    unit: 'app',
    changedUnits: ['app'],
    exec: 'core',
  };
  const runs = (): number => {
    try {
      return readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  return { service: createCheckService(deps), store, deps, copyDir, req, runs, registry };
}

describe('runCheck: the start of the run is taken before the stand epoch is read', () => {
  it('the result carries startedAt from the first line of the run, and ms counts from it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adk-run-start-epoch-'));
    dirs.push(dir);
    const before = Date.now();
    const result = await runCheck(
      {
        checkRunId: `run-${newId()}`,
        taskId: TASK,
        entry: checkEntry({ argv: [process.execPath, '-e', '0'], filter: undefined }),
        argv: [process.execPath, '-e', '0'],
        cwd: dir,
        env: {},
        tempRoot: join(dir, 'tmp'),
        deadlineMs: 60_000,
      },
      { leaseId: 'l1', beatMs: 100, heartbeat: () => ({ ok: true }) } as unknown as RunLease,
      {
        now: Date.now,
        // Граница: чтение эпохи стенда занимает 300 мс.
        standEpoch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return null;
        },
      },
    );
    expect(result.end).toBe('exit');
    expect(result.startedAt).toBeGreaterThanOrEqual(before);
    // Начало — до чтения эпохи: иначе 300 мс подготовки не вошли бы ни в начало, ни в `ms`.
    expect(result.startedAt).toBeLessThan(before + 200);
    expect(result.ms).toBeGreaterThanOrEqual(300);
  }, 30_000);
});

describe('requestCheck: a record survives the freshness of a named ignored file the run itself wrote (rr-l-01)', () => {
  it('a red run that writes an ignored file after a slow env prep keeps its own record: the end of the run covers the file, and the second request does not rerun', async () => {
    const s = await stand();
    const first = await s.service.requestCheck(s.req);
    expect(first.kind).toBe('ran');
    expect(s.runs()).toBe(1);

    const key = await s.deps.key({
      req: s.req,
      entry: s.registry.checks[0]!,
      registry: s.registry,
      unit: 'app',
      selection: [],
    });
    if (!('value' in key)) throw new Error('key unknown');
    const raw = s.store.scan(key.value.key);
    if (!('value' in raw)) throw new Error('scan unreadable');
    expect(raw.value.records).toHaveLength(1);
    const rec = raw.value.records[0]!;
    expect(rec.verdict.kind).toBe('fail');
    // Свежесть глазами копии (git check-ignore, время файла) оставляет собственную запись прогона.
    const fresh = await freshStore(s.store, s.copyDir).scanAsync(key.value.key);
    if (!('value' in fresh)) throw new Error('fresh scan unreadable');
    expect(fresh.value.records.map((r) => r.id)).toEqual([rec.id]);

    // Тот же запрос на том же дереве не гонит проверку второй раз.
    await s.service.requestCheck(s.req);
    expect(s.runs()).toBe(1);

    // Причина: файл лёг до конца прогона, а конец записи — `startedAt + ms` — его покрывает.
    const wrote = statSync(join(s.copyDir, NAMED)).mtimeMs;
    expect(rec.startedAt + rec.ms).toBeGreaterThanOrEqual(wrote);
  }, 60_000);
});
