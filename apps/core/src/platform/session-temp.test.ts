import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { pinSessionTemp, SESSION_TEMP_PIN, sessionTempOf, taskTempOf } from './session-temp.ts';

/**
 * Временный каталог сессии (S5): по умолчанию `<сессия>/tmp`; на рабочем томе —
 * `<база>/<задача>/<сессия>`, закреплённый файлом-пином в каталоге сессии. Первый пин побеждает:
 * смена настройки тома посреди задачи не двигает каталог уже подготовленной сессии.
 */

const tmp = mkdtempSync(join(tmpdir(), 'session-temp-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function sessionDir(name: string): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('session temp pin', () => {
  it('no base: no pin file, the session keeps <dir>/tmp', () => {
    const dir = sessionDir('plain');
    expect(pinSessionTemp(dir, undefined, 't1', 's1')).toBe(join(dir, 'tmp'));
    expect(() => readFileSync(join(dir, SESSION_TEMP_PIN))).toThrow();
    expect(sessionTempOf(dir)).toBe(join(dir, 'tmp'));
  });

  it('a base pins <base>/<task>/<session>; launch and the end scan read the same pin', () => {
    const dir = sessionDir('volume');
    const base = join(tmp, 'V', 'agentdeck', 'tmp');
    const got = pinSessionTemp(dir, base, 't1', 's1');
    expect(got).toBe(join(taskTempOf(base, 't1'), 's1'));
    expect(readFileSync(join(dir, SESSION_TEMP_PIN), 'utf8')).toBe(got);
    expect(sessionTempOf(dir)).toBe(got);
  });

  it('first pin wins: a resume after the volume is switched off or moved keeps the pinned dir', () => {
    const dir = sessionDir('resume');
    const first = pinSessionTemp(dir, join(tmp, 'A'), 't2', 's2');
    expect(pinSessionTemp(dir, undefined, 't2', 's2')).toBe(first);
    expect(pinSessionTemp(dir, join(tmp, 'B'), 't2', 's2')).toBe(first);
    expect(sessionTempOf(dir)).toBe(first);
  });

  it('no pin is written without a base, so a later preparation with a base pins the volume', () => {
    // Без пина «место прежнее» не закреплено: следующая подготовка с базой закрепляет том. Это
    // путь новой сессии, а не возобновления: каталог сессии создаётся заново на каждый запуск.
    const dir = sessionDir('late');
    expect(pinSessionTemp(dir, undefined, 't3', 's3')).toBe(join(dir, 'tmp'));
    expect(pinSessionTemp(dir, join(tmp, 'C'), 't3', 's3')).toBe(join(tmp, 'C', 't3', 's3'));
  });
});
