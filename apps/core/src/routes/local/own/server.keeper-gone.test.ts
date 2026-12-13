import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { KEEPER_GONE, pidAlive } from '../../../platform/kept-launch.ts';
import { ROUTER } from './__fixtures__/own-options.ts';
import { startRouter, stopRouter } from './server.ts';

/**
 * Хранитель ушёл раньше, чем прочитана его личность, и файла выхода нет (прогон 13.11 под
 * параллельной нагрузкой: «keeper gone before its identity was read», сервер не поднялся с первой
 * попытки, задача получила отказ). Причина не названа — сомнение: запуск повторяется один раз после
 * снятия по метке; второй такой уход — названный отказ. Запуск подменён только на первые
 * `deaths` вызовов: номер — настоящего процесса, уже вышедшего; дальше — настоящий хранитель над
 * подставным маршрутизатором.
 */

const hooks = vi.hoisted(() => ({ deaths: 0, calls: 0 }));

vi.mock('../../../platform/kept-launch.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../platform/kept-launch.ts')>();
  return {
    ...real,
    launchKept: async (...args: Parameters<typeof real.launchKept>) => {
      hooks.calls += 1;
      if (hooks.calls > hooks.deaths) return real.launchKept(...args);
      const gone = spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const pid = gone.pid;
      if (pid === undefined) throw new Error('spawn failed');
      await new Promise((done) => gone.once('exit', done));
      return { ok: false as const, pid, reason: real.KEEPER_GONE };
    },
  };
});

const root = mkdtempSync(join(tmpdir(), 'keeper-gone-'));

function spec(name: string) {
  const workDir = join(root, name);
  const vramDir = join(workDir, 'vram');
  mkdirSync(vramDir, { recursive: true });
  const modelPath = join(workDir, 'model.gguf');
  writeFileSync(modelPath, 'GGUF fake model bytes');
  return {
    command: process.execPath,
    leadArgs: [ROUTER],
    env: { FAKE_VRAM_DIR: vramDir, FAKE_VRAM_BYTES: '1' },
    workDir,
    models: [{ id: 'tiny-model', path: modelPath }],
    marker: `keeper-gone-${name}-${process.pid}`,
    startTimeoutMs: 30_000,
  };
}

describe('startRouter: a keeper gone before its identity was read (no exit file)', () => {
  it('dies once → one retry after the marker stop: the server comes up, /models answers', async () => {
    hooks.deaths = 1;
    hooks.calls = 0;
    const running = await startRouter(spec('once'));
    try {
      expect(hooks.calls).toBe(2);
      expect((await fetch(`${running.origin}/models`)).status).toBe(200);
    } finally {
      await stopRouter(running);
    }
    expect(pidAlive(running.identity.pid)).toBe(false);
  }, 90_000);

  it('dies twice → a named refusal with both attempts, no third launch', async () => {
    hooks.deaths = 2;
    hooks.calls = 0;
    const failed = await startRouter(spec('twice')).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toMatch(
      new RegExp(
        `^model server failed to start: port \\d+: ${KEEPER_GONE}; port \\d+: ${KEEPER_GONE}$`,
      ),
    );
    expect(hooks.calls).toBe(2);
  }, 90_000);
});
