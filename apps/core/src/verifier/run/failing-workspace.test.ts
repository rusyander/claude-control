import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { classifyRed } from '../red/classify.ts';
import { outputKind, parseFailing, parsePassing } from './failing.ts';

/**
 * F5: вывод проверки `ci:` без узкого прогона разбирается формой её раннера (`report`), а вывод
 * `pnpm -r` — с приставкой пакета на каждой строке: приставка снимается, файл — от каталога пакета.
 * Иначе красный без имён, и решение «вне изменения → нужна база» не наступает никогда.
 */

const ESC = String.fromCharCode(27);

const PNPM_LOG = [
  'Scope: 13 of 15 workspace projects',
  'packages/keys test$ vitest run',
  'apps/server test$ vitest run',
  `packages/keys test:  ${ESC}[32m✓${ESC}[39m src/a.test.ts > keys > reads 3ms`,
  'packages/keys test:       Tests  17 passed (17)',
  `apps/server test:  ${ESC}[31mFAIL${ESC}[39m  src/domains/kit/x.test.ts > kit > card after compact`,
  'apps/server test:  FAIL  src/bootstrap/boot.test.ts [ src/bootstrap/boot.test.ts ]',
  'apps/server test:  FAIL  src/domains/kit/x.test.ts > kit > card after compact',
  'apps/server test: AssertionError: expected 1 to be 2',
  'apps/server test:       Tests  2 failed | 10 passed (12)',
  '[ELIFECYCLE] Test failed. See above for more details.',
].join('\n');

const entryOf = (over: Partial<CheckEntry>): CheckEntry => ({
  id: 'ci:e192c730',
  class: 'test-runner',
  argv: ['pnpm', '-r', '--filter', '!@x/core', 'test'],
  cwd: '',
  unit: 'project',
  requiredAt: ['publish'],
  baseDependent: false,
  inputs: [],
  envAllow: ['CI'],
  tools: ['pnpm'],
  artifacts: [],
  needs: [],
  source: 'detected',
  ...over,
});

describe('F5 failing tests of a ci: check without a narrow run', () => {
  it('F5 outputKind: filter wins, report is the fallback, neither — no parse', () => {
    expect(outputKind(entryOf({ report: 'vitest' }))).toBe('vitest');
    expect(
      outputKind(entryOf({ report: 'jest', filter: { kind: 'vitest', argv: ['vitest'] } })),
    ).toBe('vitest');
    expect(outputKind(entryOf({}))).toBeUndefined();
  });

  it('F5 pnpm -r output: the package prefix is stripped, files resolve against the package dir, a whole-file failure is named `[ file ]` (F11)', () => {
    expect(parseFailing(outputKind(entryOf({ report: 'vitest' })), PNPM_LOG)).toEqual([
      { file: 'apps/server/src/domains/kit/x.test.ts', name: 'kit > card after compact' },
      { file: 'apps/server/src/bootstrap/boot.test.ts', name: '[ src/bootstrap/boot.test.ts ]' },
    ]);
    expect(parsePassing('vitest', PNPM_LOG)).toEqual([
      { file: 'packages/keys/src/a.test.ts', name: 'keys > reads' },
    ]);
  });

  it('F5 jest file context is per package: interleaved packages never borrow each other file', () => {
    const log = [
      'apps/a test$ jest',
      'apps/b test$ jest',
      'apps/a test: FAIL src/one.test.ts',
      'apps/b test: FAIL src/two.test.ts',
      'apps/a test:   ● suite › breaks',
    ].join('\n');
    expect(parseFailing('jest', log)).toEqual([
      { file: 'apps/a/src/one.test.ts', name: 'suite > breaks' },
    ]);
  });

  it('F5 a prefix with no header is not stripped; an unprefixed log parses as before', () => {
    expect(parseFailing('vitest', 'apps/x test:  FAIL  src/a.test.ts > d > it')).toEqual([]);
    expect(parseFailing('vitest', ' FAIL  src/a.test.ts > d > it')).toEqual([
      { file: 'src/a.test.ts', name: 'd > it' },
    ]);
  });

  it('F5 named reds in other packages, change in apps/core: need-base, not defect (the no-names rule unchanged)', () => {
    const failing = parseFailing('vitest', PNPM_LOG);
    const final = {
      id: 'r1',
      checkId: 'ci:e192c730',
      verdict: { kind: 'fail', reason: 'red' },
      failing,
    } as never;
    const input = {
      final,
      base: null,
      inChangedClosure: true,
      changed: ['apps/core/src/policy/ownership/ownership.ts'],
      quarantined: [],
      scenarioRequired: false,
    };
    expect(classifyRed(input).kind).toBe('need-base');
    // Тот же красный без имён (до F5: разбора не было) — дефект: правило «без имён» не тронуто.
    expect(
      classifyRed({ ...input, final: { ...(final as object), failing: [] } as never }),
    ).toEqual(expect.objectContaining({ kind: 'class', red: 'defect' }));
    // Красный тест в изменённом файле — дефект.
    expect(classifyRed({ ...input, changed: ['apps/server/src/domains/kit/x.test.ts'] })).toEqual(
      expect.objectContaining({ kind: 'class', red: 'defect' }),
    );
  });
});
