import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WEAK_TEST_SIGNAL } from '../../bootstrap/conductor-wiring/delegation-mutate.ts';
import {
  PIECE,
  PKG,
  runDelegation,
  tierRows,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';

/**
 * Ступень L4 делегата (этап 18, P2, §3.5) на настоящем цикле дирижёра: делегат пишет код и тест
 * vitest, суд владения L2 пропускает (тест в путях куска), мутатор ядра (`verifier/mutate`, настоящий
 * vitest у копии) бьёт мутантами его строки кода его же тестом. Тест, который ничего не утверждает,
 * мутанта не убивает — находка, отказ шага и повтор на D; тест с утверждением мутанта убивает —
 * правка принята. Модель — заглушка по HTTP, как у S1–S8.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const TEST = 'src/a.test.ts';
const CODE = 'export const add = (a: number, b: number): number => a + b;\n';
const testBody = (assertion: string) =>
  [
    "import { expect, it } from 'vitest';",
    "import { add } from './a.ts';",
    `it('adds', () => { ${assertion} });`,
    '',
  ].join('\n');
const WEAK = testBody("expect(typeof add(1, 2)).toBe('number');");
const STRONG = testBody('expect(add(1, 2)).toBe(3);');

/** Подробности сигналов слабого теста делегата из журнала. */
const weakSignals = (r: DelegationRun): string[] =>
  r.lines().flatMap((l) => {
    if (l.kind !== 'signal') return [];
    const d = l.data as { signal: string; detail?: string };
    return d.signal === WEAK_TEST_SIGNAL ? [d.detail ?? ''] : [];
  });

describe('stage 18 P2: L4 mutate rung on delegate-written tests', () => {
  it('a delegate test that asserts nothing lets the mutant survive: finding, step refused, redo on D', async () => {
    run = await runDelegation({
      vitest: true,
      untilMs: 120_000,
      unitPaths: [PIECE, TEST],
      edits: {
        'work:0': { [PIECE]: CODE, [TEST]: WEAK },
        'work:1': { [PIECE]: CODE, [TEST]: STRONG },
      },
      timeoutMs: 60_000,
    });
    expect(run.stand.task.state.task).toBe('done');
    // Находка — сигнал шага делегата: какой мутант выжил и почему (тест остался зелёным на мутанте).
    expect(weakSignals(run)).toEqual([
      'mutant src/a.ts:1 `export const add = (a: number, b: number): number => a + b;` → ' +
        '`export const add = (a: number, b: number): number => a - b;` survived: ' +
        'test green with the mutant (exit 0)',
    ]);
    const order = tierRows(run).map((t) => `${t.stepDefId}:${t.round}`);
    expect(order).toEqual(['work:0', 'work:1', 'review:0']);
    expect(tierRows(run)[1]?.out).toMatchObject({
      delegated: false,
      cause: { why: 'delegated-failure' },
    });
    // Повтор на D (не делегат) L4 не гоняет; его тест остался в копии.
    expect(readFileSync(join(run.repo, TEST), 'utf8')).toBe(STRONG);
  }, 180_000);

  it('a delegate test with a real assertion kills the mutant: the delegate edit is accepted', async () => {
    run = await runDelegation({
      vitest: true,
      untilMs: 120_000,
      unitPaths: [PIECE, TEST],
      edits: { 'work:0': { [PIECE]: CODE, [TEST]: STRONG } },
      timeoutMs: 60_000,
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(weakSignals(run)).toEqual([]);
    const order = tierRows(run).map((t) => `${t.stepDefId}:${t.round}:${t.out.delegated ?? false}`);
    expect(order).toEqual(['work:0:true', 'review:0:false']);
    expect(readFileSync(join(run.repo, TEST), 'utf8')).toBe(STRONG);
  }, 180_000);

  it('a pnpm monorepo: vitest and its config only under the package of the test — L4 runs from the package and still catches the weak test', async () => {
    const code = `${PKG}/src/a.ts`;
    const test = `${PKG}/src/a.test.ts`;
    // Тест пакета держится на его конфиге (глобальные it/expect): прогон от корня копии упал бы
    // ещё до мутантов, и находка была бы «красный до мутантов», а не выживший мутант.
    const pkgBody = (assertion: string) =>
      ["import { add } from './a.ts';", `it('adds', () => { ${assertion} });`, ''].join('\n');
    run = await runDelegation({
      vitest: 'package',
      untilMs: 120_000,
      unitPaths: [code, test],
      edits: {
        'work:0': { [code]: CODE, [test]: pkgBody("expect(typeof add(1, 2)).toBe('number');") },
        'work:1': { [code]: CODE, [test]: pkgBody('expect(add(1, 2)).toBe(3);') },
      },
      timeoutMs: 60_000,
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(weakSignals(run)).toEqual([
      `mutant ${code}:1 \`export const add = (a: number, b: number): number => a + b;\` → ` +
        '`export const add = (a: number, b: number): number => a - b;` survived: ' +
        'test green with the mutant (exit 0)',
    ]);
    expect(tierRows(run).map((t) => `${t.stepDefId}:${t.round}`)).toEqual([
      'work:0',
      'work:1',
      'review:0',
    ]);
  }, 180_000);
});
