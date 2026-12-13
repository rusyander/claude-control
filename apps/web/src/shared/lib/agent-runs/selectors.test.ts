import { describe, it, expect } from 'vitest';
import { selectActiveRuns } from './selectors';
import { STALL_MS } from './status';
import type { RunLike } from './selectors.types';
import { countRunning } from './countRunning';

/**
 * Тесты выборок для пульта агентов. Тест-кейсы см. .agent/TEST-CASES.md →
 * «Пульт агентов (выборки)».
 */
const NOW = 1_000_000;

function run(partial: Partial<RunLike> & { id: string }): RunLike {
  return { status: 'idle', lastEventAt: NOW, ...partial };
}

describe('selectActiveRuns', () => {
  it('отсеивает завершённые (idle)', () => {
    const active = selectActiveRuns([run({ id: 'a', status: 'idle' })], NOW);
    expect(active).toEqual([]);
  });

  it('оставляет работающие/молчащие/ждущие/упавшие и сортирует по тревожности', () => {
    const active = selectActiveRuns(
      [
        run({ id: 'r', status: 'running', projectPath: 'C:/r' }),
        run({ id: 'q', status: 'running', lastEventAt: NOW - STALL_MS - 1, projectPath: 'C:/q' }),
        run({ id: 'w', status: 'waiting', projectPath: 'C:/w' }),
        run({ id: 'e', status: 'error', projectPath: 'C:/e' }),
      ],
      NOW,
    );
    expect(active.map((a) => a.id)).toEqual(['e', 'w', 'q', 'r']);
  });

  it('молчащий работающий становится quiet, а не error', () => {
    const active = selectActiveRuns(
      [run({ id: 'stuck', status: 'running', lastEventAt: NOW - STALL_MS - 1 })],
      NOW,
    );
    expect(active[0]?.status).toBe('quiet');
  });

  // С подбором модели под задачу пять детей одного разделения идут разными
  // моделями — без имени пульт показывает пять неотличимых строк.
  it('несёт модель прогона, а незнающие её строки не засоряет пустым полем', () => {
    const active = selectActiveRuns(
      [
        run({ id: 'named', status: 'running', model: 'claude-sonnet-5-5' }),
        run({ id: 'unnamed', status: 'running' }),
      ],
      NOW,
    );
    expect(active.find((view) => view.id === 'named')?.model).toBe('claude-sonnet-5-5');
    expect(active.find((view) => view.id === 'unnamed')).not.toHaveProperty('model');
  });

  // По старту хода хаб считает «работает · 3 мин» — не с заведения цепочки группы.
  it('несёт старт прогона по часам сервера; не названный — без поля', () => {
    const active = selectActiveRuns(
      [
        run({ id: 'started', status: 'running', startedAt: NOW - 60_000 }),
        run({ id: 'unknown', status: 'running' }),
      ],
      NOW,
    );
    expect(active.find((view) => view.id === 'started')?.startedAt).toBe(NOW - 60_000);
    expect(active.find((view) => view.id === 'unknown')).not.toHaveProperty('startedAt');
  });
});

describe('countRunning', () => {
  it('считает работающих вместе с молчащими: процесс жив в обоих случаях', () => {
    const runs = [
      run({ id: 'a', status: 'running' }),
      run({ id: 'b', status: 'running', lastEventAt: NOW - STALL_MS - 1 }), // молчит → всё ещё работает
      run({ id: 'c', status: 'waiting' }),
      run({ id: 'd', status: 'idle' }),
    ];
    expect(countRunning(runs, NOW)).toBe(2);
  });
});
