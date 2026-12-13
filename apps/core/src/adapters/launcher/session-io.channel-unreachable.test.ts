import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { channelPath } from '../../platform/control-channel.ts';
import { waitFor } from '../../platform/__fixtures__/harness.ts';
import { pidAlive } from '../../platform/kept-launch.ts';
import { stopTree } from '../../platform/tree-stop.ts';
import { attachSession } from '../../session-host/client.ts';
import { runHost } from '../../session-host/host.ts';
import {
  sessionFile,
  type ExitRecord,
  type HostRecord,
  type HostSpec,
} from '../../session-host/protocol.ts';
import { launchCli } from './launch.ts';
import { stopSession } from './session-io.ts';

/**
 * Канал хоста недоступен, а CLI жив (dry11 rr-l-01, 01.12.2026): подключение отвечало `unknown`,
 * остановка возвращала `lost`, ничего не сняв, и снятие сессии на дороге ждало конца потока вечно —
 * задача стояла 12 ч. Хост и CLI настоящие, хост — в процессе теста; канал закрыт настоящим отказом
 * хоста: ключ в файле сессии сменён после запуска, хост помнит прежний.
 */

const CLI = fileURLToPath(
  new URL('../../session-host/__fixtures__/numbered-cli.mjs', import.meta.url),
);
const SESSION_CLI = fileURLToPath(new URL('./__fixtures__/session-cli.mjs', import.meta.url));
const TOKEN = 'a'.repeat(48);
const root = mkdtempSync(join(tmpdir(), 'host-channel-unreachable-'));

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function plant(name: string): string {
  const dir = mkdtempSync(join(root, `${name}-`));
  const sessionId = `channel-unreachable-${name}-${process.pid}-${Date.now()}`;
  writeFileSync(sessionFile(dir, 'token'), TOKEN);
  const spec: HostSpec = {
    v: 1,
    sessionId,
    command: process.execPath,
    args: [CLI],
    cwd: dir,
    env: { ...(process.env as Record<string, string>), COUNT: '100000', PACE_MS: '20' },
    channel: channelPath(sessionId),
  };
  writeFileSync(sessionFile(dir, 'spec'), JSON.stringify(spec));
  return dir;
}

const recordOf = (dir: string): HostRecord =>
  JSON.parse(readFileSync(sessionFile(dir, 'host'), 'utf8')) as HostRecord;

describe('session stop when the host channel refuses the core', () => {
  it('soft stop with a refused channel stops the live CLI by identity, never reports lost with the CLI running', async () => {
    const dir = plant('refused');
    const running = runHost(dir);
    await waitFor(() => (existsSync(sessionFile(dir, 'host')) ? true : undefined));
    const child = recordOf(dir).child;
    if (!child) throw new Error('host record names no CLI');
    // Хост помнит прежний ключ: приветствие с новым он отвергает и закрывает канал.
    writeFileSync(sessionFile(dir, 'token'), 'b'.repeat(48));
    try {
      const outcome = await stopSession(dir, 'soft', 1_000, 0);
      expect(outcome.how).toBe('tree');
      expect(outcome.reason).toMatch(
        /^host channel unusable \(channel: .+\): stopped by identity$/,
      );
      expect(outcome.residual).toEqual([]);
      expect(
        await waitFor(() => (pidAlive(child.pid) ? undefined : true), 10_000).catch(() => false),
      ).toBe(true);
      await running;
    } finally {
      if (pidAlive(child.pid)) process.kill(child.pid);
      await running.catch(() => undefined);
    }
  }, 60_000);

  it('a detached host behind a refused channel: host and CLI stopped by identity, the core writes the exit record the session stream waits for', async () => {
    const env: Record<string, string> = {};
    for (const key of ['SystemRoot', 'WINDIR', 'HOME']) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    env.PATH = [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter);
    const dir = join(root, 'sessions', 'detached');
    const run = await launchCli({
      dir,
      sessionId: `channel-unreachable-detached-${process.pid}`,
      command: 'node',
      args: [SESSION_CLI],
      cwd: root,
      env: { pin: env, session: { MODE: 'wait' } },
      core: {
        taskId: 't-1',
        stepId: 's-1',
        stepKind: 'implement',
        coreUrl: 'http://127.0.0.1:1',
        sessionToken: 'session-access-value',
      },
    });
    if (!run.ok) throw new Error(run.reason);
    try {
      expect(existsSync(sessionFile(dir, 'exit'))).toBe(false);
      writeFileSync(sessionFile(dir, 'token'), 'c'.repeat(48));
      const outcome = await stopSession(dir, 'soft', 1_000, 0);
      expect(outcome).toMatchObject({ how: 'tree', residual: [] });
      expect(outcome.reason).toMatch(
        /^host channel unusable \(channel: .+\): stopped by identity$/,
      );
      // Хост — прямой потомок процесса теста: на Linux снятый хост — зомби, пока node его не уберёт
      // на следующем круге цикла событий, а kill(0) зовёт зомби живым (гейт 07.12, Linux под
      // нагрузкой). Снятие уже проверено (`residual: []`); здесь — что процессов больше нет.
      const gone = (pid: number) =>
        waitFor(() => (pidAlive(pid) ? undefined : true), 5_000).catch(() => false);
      expect(await gone(run.child.pid)).toBe(true);
      expect(await gone(run.host.pid)).toBe(true);
      const exit = JSON.parse(readFileSync(sessionFile(dir, 'exit'), 'utf8')) as ExitRecord;
      expect(exit).toMatchObject({ v: 1, code: null, signal: null, stopped: true, residual: [] });
      // Конец сессии виден и повторному подключению: исход, а не «хост умер без исхода».
      expect((await attachSession(dir)).state).toBe('exited');
    } finally {
      await stopTree(run.child, { graceMs: 500 });
      await stopTree(run.host, { graceMs: 500 });
    }
  }, 60_000);
});
