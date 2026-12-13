import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LearnOptions } from '../../economy/learned/index.ts';
import { deps } from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { estimateBody, gitRepo, testEnv, type TestEnv } from '../split/__fixtures__/split-stand.ts';
import { createTaskRegistry, type TaskRegistry } from '../tasks.ts';
import { estimateTask } from './estimate.ts';

/**
 * Запасной путь чтения выученного (`env.history` нет, тесты и стенды): класс проб без записанного он
 * не выводит — факты поставщика и строки человека держит сборка ядра (`boot-economy`), и
 * `env.history` всегда её. Разрешитель «по голой таблице» всегда отвечал `unknown` (F-150, F-151),
 * поэтому запасной путь его не передаёт, а не делает вид, что выводит класс.
 */

const seen = vi.hoisted(() => [] as (LearnOptions | undefined)[]);
vi.mock('../../economy/learned/index.ts', async (original) => {
  const real = await original<typeof import('../../economy/learned/index.ts')>();
  return {
    ...real,
    readLearned: (...args: Parameters<typeof real.readLearned>) => {
      seen.push(args[1]);
      return real.readLearned(...args);
    },
  };
});

let root: string;
let registry: TaskRegistry;
let env: TestEnv;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-estimate-cap-'));
  const layout = layoutOf(join(root, 'home'));
  registry = createTaskRegistry(layout.tasks, deps());
  env = testEnv(layout.scenarios);
});
afterAll(() => {
  registry.closeAll();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('estimate without env.history (F-09, F-39, F-150, F-151)', () => {
  it('reads the learned table without a capability resolver: the class of probes is not inferred there', async () => {
    const repo = gitRepo(root, 'cap');
    const before = seen.length;
    await estimateTask(
      estimateBody([repo], { scenario: { preset: 'review-only' } }),
      registry,
      env,
    );
    expect(seen.length).toBeGreaterThan(before);
    expect(seen.at(-1)?.capabilityOf).toBeUndefined();
  });
});
