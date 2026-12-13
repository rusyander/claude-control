import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Снятие дерева не зависит от чтения личности корня (F-70): таблица процессов не ответила —
 * срок прогона всё равно снимает его. Настоящий дочерний node; подменено одно чтение личности.
 *
 * @covers verifier/run/run.ts
 */

vi.mock('../../platform/process-identity.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/process-identity.ts')>()),
  // Чтение, которое не отвечает никогда.
  identityOfPid: () => new Promise(() => undefined),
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

describe('verifier/run: a hung identity read does not hang the sweep (F-70)', () => {
  it('the deadline ends the run within the identity wait: the root is killed by pid, the residual is named', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'adk-run-hang-'));
    roots.push(cwd);
    const env: Record<string, string> = {};
    for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir']) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const started = Date.now();
    const result = await runCheck(
      {
        checkRunId: 'run-hang',
        taskId: 'task-1',
        entry: ENTRY,
        argv: [process.execPath, '-e', 'setTimeout(() => {}, 120000)'],
        cwd,
        env,
        tempRoot: join(cwd, 'tmp'),
        deadlineMs: 200,
      },
      { leaseId: 'lease-hang', beatMs: 1_000, heartbeat: () => 'ok' },
      { now: Date.now, standEpoch: () => 7, graceMs: 300 },
    );
    expect(result.end).toBe('deadline');
    expect(result.residual).toMatch(/root identity unknown/);
    expect(Date.now() - started).toBeLessThan(IDENTITY_WAIT_MS + 15_000);
  }, 60_000);
});
