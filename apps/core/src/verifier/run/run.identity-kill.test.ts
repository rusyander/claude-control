import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Срок прогона снимает проверку и тогда, когда личность корня не прочиталась (F-29, F-80): на
 * POSIX сигнал уходит группе — TERM, через `graceMs` KILL, — а потомок, держащий stdout, не держит
 * прогон. Настоящий дочерний node; подменены чтение личности и (где система не POSIX) сигнал группе.
 *
 * @covers verifier/run/run.ts
 */

const identity = vi.hoisted(() => ({ lateAfterMs: null as number | null }));

vi.mock('../../platform/process-identity.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/process-identity.ts')>()),
  // Не отвечает никогда или отвечает уже после срока ожидания личности.
  identityOfPid: (pid: number) =>
    new Promise((resolve) => {
      if (identity.lateAfterMs !== null)
        setTimeout(() => resolve({ value: { pid, start: 'late' } }), identity.lateAfterMs);
    }),
}));

const { IDENTITY_WAIT_MS, runCheck } = await import('./run.ts');

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const ENTRY: CheckEntry = {
  id: 'unit-tests',
  class: 'test-runner',
  argv: ['vitest', 'run'],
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

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir']) {
    const value = process.env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

function run(
  script: string,
  deps: Partial<Parameters<typeof runCheck>[2]>,
): ReturnType<typeof runCheck> {
  const cwd = mkdtempSync(join(tmpdir(), 'adk-run-kill-'));
  roots.push(cwd);
  return runCheck(
    {
      checkRunId: 'run-kill',
      taskId: 'task-1',
      entry: ENTRY,
      argv: [process.execPath, '-e', script],
      cwd,
      env: env(),
      tempRoot: join(cwd, 'tmp'),
      deadlineMs: 200,
    },
    { leaseId: 'lease-kill', beatMs: 1_000, heartbeat: () => 'ok' },
    { now: Date.now, standEpoch: () => 7, graceMs: 300, ...deps },
  );
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Корень, перехвативший TERM и держащий дочерний процесс на общем stdout; тот печатает свой номер. */
const STUBBORN = [
  "process.on('SIGTERM', () => {});",
  "const { spawn } = require('node:child_process');",
  "spawn(process.execPath, ['-e', 'console.log(\"GC=\" + process.pid); setTimeout(() => {}, 40000)'],",
  "  { stdio: ['ignore', 'inherit', 'inherit'] });",
  'setTimeout(() => {}, 120000);',
].join('\n');

const grandchildOf = (log: string): number | null => {
  const match = /GC=(\d+)/.exec(log);
  return match ? Number(match[1]) : null;
};

describe('verifier/run: the deadline ends a check whose root identity was not read (F-29)', () => {
  it('POSIX branch (injected system and signal): TERM to the group, then KILL to the group after the grace, and the run ends', async () => {
    const sent: Array<{ to: number; name: string; at: number }> = [];
    const started = Date.now();
    const result = await run('setTimeout(() => {}, 120000)', {
      os: 'linux',
      // Корень игнорирует TERM (подмена ничего не делает), KILL снимает его по номеру.
      killProcess: (to, name) => {
        sent.push({ to, name, at: Date.now() });
        if (name === 'SIGKILL') process.kill(Math.abs(to), 'SIGKILL');
      },
    });
    expect(result.end).toBe('deadline');
    expect(result.residual).toMatch(/root identity unknown: process group signalled/);
    expect(sent.map((s) => s.name)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(sent.every((s) => s.to < 0)).toBe(true);
    expect(sent[1]!.at - sent[0]!.at).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(IDENTITY_WAIT_MS + 15_000);
  }, 60_000);

  it('a child outside the group that holds stdout does not hold the run: the pipes are closed after the grace', async () => {
    const started = Date.now();
    const result = await run(STUBBORN, {
      os: 'linux',
      // Сигнал уходит одному корню: потомок остаётся жив и держит канал.
      killProcess: (to, name) => {
        if (name === 'SIGKILL') process.kill(Math.abs(to), 'SIGKILL');
      },
    });
    const held = grandchildOf(result.log);
    try {
      expect(result.end).toBe('deadline');
      expect(held).not.toBeNull();
      // Потомок живёт 40 с: прогон, ждавший закрытия канала, вышел бы только тогда.
      expect(Date.now() - started).toBeLessThan(IDENTITY_WAIT_MS + 12_000);
    } finally {
      if (held !== null && alive(held)) process.kill(held, 'SIGKILL');
    }
  }, 60_000);

  it('F-68/F-69 r3: the root is already reaped when the group signal finds no group — the fallback signal does not go to its bare pid (the system may have given the number away)', async () => {
    const sent: Array<{ to: number; name: string }> = [];
    const result = await run('setTimeout(() => {}, 120000)', {
      os: 'linux',
      // Группы нет (сигнал группе бросает); TERM по номеру снимает корень на деле.
      killProcess: (to, name) => {
        sent.push({ to, name });
        if (to < 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        process.kill(to, 'SIGKILL');
      },
    });
    expect(result.end).toBe('deadline');
    const pid = Math.abs(sent[0]!.to);
    // TERM: группе, затем корню (он ещё жив). KILL: группе — и всё: корень уже собран.
    expect(sent).toEqual([
      { to: -pid, name: 'SIGTERM' },
      { to: pid, name: 'SIGTERM' },
      { to: -pid, name: 'SIGKILL' },
    ]);
  }, 60_000);

  it('F-67 r3: the Windows branch (injected system) on any host — kill() takes the root, a child holding stdout does not hold the run: the pipes are closed after the grace', async () => {
    const started = Date.now();
    // Корень без перехвата TERM: `kill()` снимает его и на POSIX, где он — SIGTERM.
    const holder = [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'console.log(\"GC=\" + process.pid); setTimeout(() => {}, 40000)'],",
      "  { stdio: ['ignore', 'inherit', 'inherit'] });",
      'setTimeout(() => {}, 120000);',
    ].join('\n');
    const killed: number[] = [];
    const result = await run(holder, {
      os: 'win32',
      killProcess: (to) => {
        killed.push(to);
      },
    });
    const held = grandchildOf(result.log);
    try {
      expect(result.end).toBe('deadline');
      expect(result.residual).toBe('root identity unknown: tree not swept');
      expect(held).not.toBeNull();
      // Ветка Windows сигналов группе не шлёт.
      expect(killed).toEqual([]);
      expect(Date.now() - started).toBeLessThan(IDENTITY_WAIT_MS + 12_000);
    } finally {
      if (held !== null && alive(held)) process.kill(held, 'SIGKILL');
    }
  }, 60_000);

  it('an identity that answers after the wait is ignored: the run was already ended by the deadline (F-80)', async () => {
    identity.lateAfterMs = IDENTITY_WAIT_MS + 600;
    try {
      const started = Date.now();
      const result = await run('setTimeout(() => {}, 120000)', {});
      expect(result.end).toBe('deadline');
      expect(result.residual).toMatch(/root identity unknown/);
      expect(Date.now() - started).toBeLessThan(IDENTITY_WAIT_MS + 15_000);
    } finally {
      identity.lateAfterMs = null;
    }
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'real POSIX signals: a root that ignores SIGTERM and a child holding stdout are both gone, the run ends',
    async () => {
      const started = Date.now();
      const result = await run(STUBBORN, {});
      const held = grandchildOf(result.log);
      try {
        expect(result.end).toBe('deadline');
        expect(held).not.toBeNull();
        expect(Date.now() - started).toBeLessThan(IDENTITY_WAIT_MS + 12_000);
        // Группа снята целиком: потомка уже нет (дать системе снять запись о нём).
        await new Promise((done) => setTimeout(done, 300));
        expect(alive(held as number)).toBe(false);
      } finally {
        if (held !== null && alive(held)) process.kill(held, 'SIGKILL');
      }
    },
    60_000,
  );
});
