import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StopOutcome } from '../../adapters/launcher/launcher.types.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { exitedPid } from '../../platform/__fixtures__/exited-pid.ts';
import { pidAlive } from '../../platform/kept-launch.ts';
import { identityOfPid } from '../../platform/process-identity.ts';
import type { HostRecord, Identity } from '../../session-host/protocol.ts';
import { BASE_PROBE_DIR, reapOrphanProbes } from './base-start.ts';

/**
 * Пробы базы, пережившие крах ядра (G9): на загрузке снимается деревом каждая проба ЛЮБОЙ задачи
 * (открытой, законченной, не открывшейся), у которой есть запись хоста, нет исхода и номер хоста
 * занят. Остановка по умолчанию — настоящая `stopSession` деревом: снимает только хост, чья
 * личность (номер + старт) и ключ сходятся; это видно на живом процессе-жертве ниже. Шов `stop`
 * — для того, какие каталоги идут под остановку и что пишется в журнал ядра; всю загрузку с
 * настоящим хостом пробы держит boot.orphan-probes.test.ts.
 */

const roots: string[] = [];
const victims: number[] = [];
afterEach(() => {
  for (const pid of victims.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // уже ушёл
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tasksRoot(): string {
  const dir = tempDir('bso-');
  roots.push(dir);
  return dir;
}

function hostRecord(host: Identity, channel = 'no-such-channel'): string {
  const record: HostRecord = { v: 1, host, child: null, channel, startedAt: 0 };
  return JSON.stringify(record);
}

function probeDir(
  tasksDir: string,
  taskId: string,
  sid: string,
  files: Record<string, string>,
): string {
  const dir = join(tasksDir, taskId, 'sessions', sid, BASE_PROBE_DIR);
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), body);
  return dir;
}

/** Запись хоста с этим номером: старт не важен, пока остановка подменена. */
const hostOf = (pid: number): Record<string, string> => ({
  'host.json': hostRecord({ pid, start: 'any' }),
});

function recorder(outcome: (dir: string) => StopOutcome) {
  const stopped: string[] = [];
  const asked: number[] = [];
  const notes: Array<[string, Record<string, unknown>]> = [];
  return {
    stopped,
    asked,
    notes,
    note: (event: string, data: Record<string, unknown>) => void notes.push([event, data]),
    deps: {
      pidAlive: (pid: number) => {
        asked.push(pid);
        return pid !== DEAD;
      },
      stop: (dir: string) => {
        stopped.push(dir);
        return Promise.resolve(outcome(dir));
      },
    },
  };
}

const LIVE = 4242;
const DEAD = 9191;

/** Живой процесс-жертва: на его номер указывает запись хоста; снять его — ошибка. */
async function victim(): Promise<Identity> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    stdio: 'ignore',
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error('victim did not start');
  victims.push(pid);
  for (let i = 0; i < 100; i += 1) {
    const got = await identityOfPid(pid);
    if ('value' in got) return got.value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('victim identity not readable');
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !pidAlive(pid);
}

describe('G9 base probes orphaned by a core crash are stopped at boot', () => {
  it('every task dir is scanned: a probe with a live host pid and no exit record is stopped wherever its task stands; the outcome is noted', async () => {
    const tasksDir = tasksRoot();
    const open = probeDir(tasksDir, 'open', 's1', hostOf(LIVE));
    probeDir(tasksDir, 'open', 's2', { ...hostOf(LIVE), 'exit.json': '{}' });
    mkdirSync(join(tasksDir, 'open', 'sessions', 's3'), { recursive: true });
    // Задача, которой нет среди открытых (законченная или не открывшаяся): каталог тот же.
    const finished = probeDir(tasksDir, 'finished', 's4', hostOf(LIVE));
    // Записи хоста без номера снимать некого: не читается, чужой формат.
    probeDir(tasksDir, 'finished', 's5', { 'host.json': '{not json' });
    probeDir(tasksDir, 'finished', 's6', { 'host.json': '{"v":1,"host":{"start":"x"}}' });
    // Номер 0 и отрицательный `kill 0` понял бы как «вся группа» — живым; строка — не номер.
    probeDir(tasksDir, 'finished', 's7', { 'host.json': hostRecord({ pid: 0, start: 'x' }) });
    probeDir(tasksDir, 'finished', 's8', { 'host.json': hostRecord({ pid: -1, start: 'x' }) });
    probeDir(tasksDir, 'finished', 's9', { 'host.json': '{"v":1,"host":{"pid":"77"}}' });
    mkdirSync(join(tasksDir, 'no-sessions'), { recursive: true });
    const r = recorder(() => ({ how: 'tree', residual: [] }));
    await reapOrphanProbes(tasksDir, r.note, r.deps);
    expect([...r.stopped].sort()).toEqual([finished, open].sort());
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]?.[0]).toBe('context.base.orphans');
    expect(r.notes[0]?.[1]).toEqual({
      outcomes: expect.arrayContaining([
        { taskId: 'open', sessionId: 's1', how: 'tree', residual: 0 },
        { taskId: 'finished', sessionId: 's4', how: 'tree', residual: 0 },
      ]),
    });
    expect((r.notes[0]?.[1] as { outcomes: unknown[] }).outcomes).toHaveLength(2);
  });

  it('a dead host pid is filtered by the cheap pid check: no stop (so no process-table read) and no journal line', async () => {
    const tasksDir = tasksRoot();
    probeDir(tasksDir, 't1', 's1', hostOf(DEAD));
    const r = recorder(() => ({ how: 'tree', residual: [] }));
    await reapOrphanProbes(tasksDir, r.note, r.deps);
    expect(r.asked).toEqual([DEAD]);
    expect(r.stopped).toEqual([]);
    expect(r.notes).toEqual([]);
  });

  it('a real exited pid passes the default pid check as dead: stop is never called', async () => {
    const tasksDir = tasksRoot();
    const pid = await exitedPid();
    probeDir(tasksDir, 't1', 's1', hostOf(pid));
    const stopped: string[] = [];
    const notes: unknown[] = [];
    await reapOrphanProbes(tasksDir, (...n) => void notes.push(n), {
      stop: (dir) => {
        stopped.push(dir);
        return Promise.resolve({ how: 'tree', residual: [] });
      },
    });
    expect(stopped).toEqual([]);
    expect(notes).toEqual([]);
  });

  it('nothing orphaned → no stop and no journal line; a failed stop is named, others still stop', async () => {
    const tasksDir = tasksRoot();
    probeDir(tasksDir, 't1', 's1', { ...hostOf(LIVE), 'exit.json': '{}' });
    const quiet = recorder(() => ({ how: 'tree', residual: [] }));
    await reapOrphanProbes(tasksDir, quiet.note, quiet.deps);
    expect(quiet.stopped).toEqual([]);
    expect(quiet.notes).toEqual([]);

    probeDir(tasksDir, 't2', 'a', hostOf(LIVE));
    probeDir(tasksDir, 't2', 'b', hostOf(LIVE));
    const noisy = recorder((dir) => {
      if (dir.includes(join('sessions', 'a'))) throw new Error('channel: no welcome from host');
      return { how: 'tree', residual: [], unknown: 'snapshot timeout', reason: 'host left late' };
    });
    await reapOrphanProbes(tasksDir, noisy.note, noisy.deps);
    expect(noisy.stopped).toHaveLength(2);
    expect(noisy.notes[0]?.[1]).toEqual({
      outcomes: [
        { taskId: 't2', sessionId: 'a', failed: 'channel: no welcome from host' },
        {
          taskId: 't2',
          sessionId: 'b',
          how: 'tree',
          residual: 0,
          unknown: 'snapshot timeout',
          reason: 'host left late',
        },
      ],
    });
  });

  it('a live pid is not enough: a reused pid (other start) is lost and never killed; an exact identity behind a dead channel is stopped by identity', async () => {
    const tasksDir = tasksRoot();
    const reused = await victim();
    probeDir(tasksDir, 't1', 'reused', {
      'host.json': hostRecord({ pid: reused.pid, start: `${reused.start}-other` }),
    });
    const exact = await victim();
    // Ключ есть — подключение доходит до канала, которого нет; номер и старт сходятся — это наш
    // хост, его снимают по личности (d63cfbb0b), иначе сирота держал бы копию задачи.
    probeDir(tasksDir, 't1', 'nochannel', {
      'host.json': hostRecord(exact),
      token: 'k'.repeat(48),
    });
    const notes: Array<[string, Record<string, unknown>]> = [];
    await reapOrphanProbes(tasksDir, (event, data) => void notes.push([event, data]));
    const outcomes = (notes[0]?.[1] as { outcomes: Array<Record<string, unknown>> }).outcomes;
    const bySid = Object.fromEntries(outcomes.map((o) => [o.sessionId, o]));
    expect(bySid.reused).toMatchObject({
      how: 'lost',
      residual: 0,
      reason: expect.stringMatching(/host and CLI already gone$/),
    });
    expect(bySid.nochannel).toMatchObject({
      how: 'tree',
      residual: 0,
      reason: expect.stringMatching(/stopped by identity$/),
    });
    expect(pidAlive(reused.pid)).toBe(true);
    // Жертва — потомок процесса теста: на Linux снятая она зомби, пока node её не приберёт.
    expect(await goneWithin(exact.pid, 5_000)).toBe(true);
  });
});
