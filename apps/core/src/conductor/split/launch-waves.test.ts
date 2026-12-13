import { describe, expect, it } from 'vitest';
import type { SplitEdge } from '../split-check/index.ts';
import { launchWaves, wavesText } from './launch-waves.ts';

/** Вопрос запуска называет волны деления так, как ядро их запустит, а не плоский порядок. */

const dep = (from: string, to: string): SplitEdge => ({ from, to, why: 'dep' });

describe('launch waves of an accepted split', () => {
  it('be-m-01: three independent units and the integration after them read as one parallel wave, then U4', () => {
    const order = ['U1', 'U2', 'U3', 'U4'];
    const waves = launchWaves(order, [dep('U1', 'U4'), dep('U2', 'U4'), dep('U3', 'U4')]);
    expect(waves).toEqual([['U1', 'U2', 'U3'], ['U4']]);
    expect(wavesText(waves, 'параллельно')).toBe('U1, U2, U3 (параллельно) → U4');
  });

  it('a real chain stays a chain; a contract edge orders like a dependency', () => {
    const edges: SplitEdge[] = [dep('a', 'b'), { from: 'b', to: 'c', why: 'contract' }];
    const waves = launchWaves(['a', 'b', 'c'], edges);
    expect(waves).toEqual([['a'], ['b'], ['c']]);
    expect(wavesText(waves, 'in parallel')).toBe('a → b → c');
  });

  it('a unit waits for its latest predecessor, not its first: a diamond keeps d after b and c', () => {
    const edges = [dep('a', 'b'), dep('a', 'c'), dep('b', 'c'), dep('b', 'd'), dep('c', 'd')];
    expect(launchWaves(['a', 'b', 'c', 'd'], edges)).toEqual([['a'], ['b'], ['c'], ['d']]);
  });

  it('no edges at all: one wave in decision order', () => {
    expect(wavesText(launchWaves(['x', 'y'], []), 'in parallel')).toBe('x, y (in parallel)');
  });
});
