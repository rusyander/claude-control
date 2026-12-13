import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reapCoreProcessesUnder, reapProcessesNaming } from './__fixtures__/reap-home.ts';
import type { ProcessRow } from './process-table.ts';

/**
 * Зомби в таблице процессов — для уборки мёртв (P12, как `livenessIn`): процесс вышел, родитель ещё
 * не собрал код. На Linux хост, остановленный тестом, висит зомби, пока цикл событий процесса
 * vitest не обработал SIGCHLD; 22.11 уборка набора приняла такой хост за живого и остановила его
 * деревом — лишние чтения таблицы (reap-home.integration.test.ts: 4 вместо 1 под нагрузкой).
 */

const zombie: ProcessRow = { pid: 2147483640, ppid: 1, start: 'boot:42', startMs: 1, zombie: true };

describe('reap: a zombie row is a dead process', () => {
  it('a recorded identity that is a zombie costs one table read and no signal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'reap-zombie-'));
    mkdirSync(join(root, 's1'));
    writeFileSync(
      join(root, 's1', 'host.json'),
      JSON.stringify({ host: { pid: zombie.pid, start: zombie.start } }),
    );
    let reads = 0;
    const signals: number[] = [];
    const report = await reapCoreProcessesUnder(root, {
      os: 'linux',
      source: {
        read: async () => {
          reads += 1;
          return { value: [zombie] };
        },
      },
      signal: (pid) => {
        signals.push(pid);
      },
    });
    expect(report.found.map(({ pid, role }) => ({ pid, role }))).toEqual([
      { pid: zombie.pid, role: 'host' },
    ]);
    expect(report).toMatchObject({ residual: [] });
    expect(report.unknown).toBeUndefined();
    expect(reads).toBe(1);
    expect(signals).toEqual([]);
  });

  it('a pid named by the command line that is a zombie in the table is skipped, not stopped', async () => {
    const signals: number[] = [];
    const report = await reapProcessesNaming('/tmp/vl-Zm4Q7z', {
      os: 'linux',
      commandLines: async () => ({ value: [{ pid: zombie.pid, command: '/tmp/vl-Zm4Q7z/x' }] }),
      source: { read: async () => ({ value: [zombie] }) },
      signal: (pid) => {
        signals.push(pid);
      },
    });
    expect(report).toEqual({ stopped: [], residual: [] });
    expect(signals).toEqual([]);
  });
});
