import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { TEMP_RETRY_MS, TEMP_RETRY_ROUNDS, runCheck } from './run.ts';
import type { RunSpec } from './run.types.ts';
import { verdictOf } from './verdict.ts';

/**
 * Каталог прогона после снятия проверки (повтор удаления, пока прогон останавливают): рабочий каталог
 * процесса, не входящего в дерево проверки (его не снимает ни дерево, ни метка аренды), держит каталог
 * прогона, пока процесс не выйдет. Windows не даёт удалить каталог, который чей-то рабочий; на POSIX
 * рабочий каталог удалению не мешает, и держать нечем — там проверка не имеет предмета. Настоящий
 * процесс-держатель, настоящий `runCheck`, подмен нет.
 */

const CHILD = fileURLToPath(new URL('./__fixtures__/child.mjs', import.meta.url));
const dirs: string[] = [];
const holders: ChildProcess[] = [];
afterAll(async () => {
  for (const holder of holders) holder.kill('SIGKILL');
  // Каталог держит рабочий каталог живого процесса: сначала ждём выхода, потом удаляем.
  for (let i = 0; i < 100 && holders.some((h) => h.exitCode === null && h.signalCode === null); i++)
    await new Promise((r) => setTimeout(r, 100));
  for (const dir of dirs) {
    for (let i = 0; i < 40; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        // Дескриптор рабочего каталога ушедшего процесса Windows отпускает с запозданием.
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
});

const ENTRY: CheckEntry = {
  id: 'unit-tests',
  class: 'test-runner',
  argv: ['vitest', 'run', '{units}'],
  cwd: '',
  unit: 'package',
  requiredAt: ['publish'],
  baseDependent: false,
  inputs: [],
  envAllow: [],
  tools: [],
  artifacts: [],
  needs: [],
  source: 'detected',
};

function spec(): RunSpec {
  const dir = mkdtempSync(join(tmpdir(), 'adk-run-retry-'));
  dirs.push(dir);
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    checkRunId: `run-${Math.random().toString(16).slice(2)}`,
    taskId: 'task-1',
    entry: ENTRY,
    argv: [process.execPath, CHILD, 'tree'],
    cwd: dir,
    env,
    tempRoot: join(dir, 'tmp'),
    deadlineMs: 60_000,
  };
}

/** Процесс вне дерева проверки с рабочим каталогом `cwd`; выходит сам через `ms`. */
function holderIn(cwd: string, ms: number): ChildProcess {
  const holder = spawn(process.execPath, ['-e', `setTimeout(() => process.exit(0), ${ms})`], {
    cwd,
    stdio: 'ignore',
    windowsHide: true,
  });
  holders.push(holder);
  return holder;
}

const onWindows = process.platform === 'win32';

describe.skipIf(!onWindows)('run temp dir removal while the run is being stopped', () => {
  it('a handle on the run temp dir that is released within the retry window: the dir is removed', async () => {
    const s = spec();
    const temp = join(s.tempRoot, s.checkRunId);
    const ctl = new AbortController();
    const running = runCheck(
      s,
      { leaseId: 'lease-retry', beatMs: 50, heartbeat: () => 'ok' },
      { now: Date.now, standEpoch: () => 7, graceMs: 300, signal: ctl.signal },
    );
    // Каталог прогона создан синхронно в начале `runCheck`.
    expect(existsSync(temp)).toBe(true);
    // Держатель отпускается по событию, а не по таймеру: снятие дерева занимает несколько секунд, и таймер
    // отпустил бы каталог ещё до первой попытки удаления. Метка в каталоге прогона исчезает, когда первая
    // попытка начала удаление (обход сначала убирает содержимое, и лишь потом упирается в сам каталог).
    const marker = join(temp, 'first-attempt.marker');
    writeFileSync(marker, 'x');
    const holder = holderIn(temp, 90_000);
    expect(holder.pid).toBeGreaterThan(0);
    setTimeout(() => ctl.abort(), 600);
    const released = (async () => {
      for (let i = 0; i < 600 && existsSync(marker); i += 1)
        await new Promise((r) => setTimeout(r, 50));
      // Первая попытка вместе с собственным коротким повтором (≈ 0,4 с) уже упала; раннер повторяет.
      await new Promise((r) => setTimeout(r, 1_200));
      holder.kill('SIGKILL');
    })();

    const result = await running;
    await released;

    expect(result.end).toBe('aborted');
    expect(verdictOf(result)).toEqual({ kind: 'no-verdict', reason: 'aborted' });
    expect(result.temp).toEqual({ removed: true });
    expect(existsSync(temp)).toBe(false);
  }, 40_000);

  it('a handle held past the retry window: the wait is bounded and the failure is reported, not hidden', async () => {
    const s = spec();
    const temp = join(s.tempRoot, s.checkRunId);
    const ctl = new AbortController();
    const running = runCheck(
      s,
      { leaseId: 'lease-retry-2', beatMs: 50, heartbeat: () => 'ok' },
      { now: Date.now, standEpoch: () => 7, graceMs: 300, signal: ctl.signal },
    );
    holderIn(temp, 90_000);
    setTimeout(() => ctl.abort(), 600);
    const started = Date.now();

    const result = await running;

    expect(result.temp?.removed).toBe(false);
    // Повтор ограничен: держатель живёт 90 с, а `runCheck` вернулся раньше — по числу раундов, не по
    // выходу держателя (раунд = пауза + сама попытка удаления со своими повторами).
    expect(TEMP_RETRY_ROUNDS * TEMP_RETRY_MS).toBeLessThanOrEqual(5_000);
    expect(Date.now() - started).toBeLessThan(45_000);
  }, 100_000);
});
