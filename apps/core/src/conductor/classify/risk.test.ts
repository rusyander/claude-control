import { riskDecisionSchema } from '@agentdeck/contracts/core/risk';
import { describe, expect, it } from 'vitest';
import { textRiskOf } from '../../lib/task-text/risk-words.ts';
import { decideRisk, type RiskInput } from './risk.ts';

/** Кусок кода под проверкой без признаков риска: расчёт R1. */
const base = (over: Partial<RiskInput> = {}): RiskInput => ({
  ownedPaths: ['packages/core-lib'],
  files: [],
  role: 'implement',
  contract: false,
  signalRisk: [],
  checkCovered: true,
  checkClasses: [],
  textRisk: textRiskOf('Добавь функцию округления суммы'),
  hint: null,
  ...over,
});

describe('decideRisk', () => {
  it.each([
    ['unknown: no owned paths', { ownedPaths: null }, 'R2', 'code-logic', true],
    ['unknown: an empty owned list', { ownedPaths: [] }, 'R2', 'code-logic', true],
    ['unknown: an unparseable blank path', { ownedPaths: [' '] }, 'R2', 'code-logic', true],
    ['code inside owned paths under a check', {}, 'R1', 'code-logic', false],
    ['code with coverage unread', { checkCovered: null }, 'R2', 'code-logic', false],
    [
      'mechanical piece under a check',
      { role: 'mechanical' as const },
      'R1',
      'code-mechanical',
      false,
    ],
    ['a migration path', { ownedPaths: ['db/migrations'] }, 'R3', 'code-logic', false],
    [
      'a migration file among the spec files',
      { files: ['services/ledger/0003_drop.sql'] },
      'R3',
      'code-logic',
      false,
    ],
    ['an .env file', { ownedPaths: ['services/api/.env.local'] }, 'R3', 'code-logic', false],
    [
      'packages/contracts/**',
      { ownedPaths: ['packages/contracts/src/core/risk.ts'] },
      'R2',
      'code-logic',
      false,
    ],
    [
      'the contracts package as a directory',
      { ownedPaths: ['packages/contracts'] },
      'R2',
      'code-logic',
      false,
    ],
    ['a lockfile', { ownedPaths: ['pnpm-lock.yaml'] }, 'R2', 'config', false],
    [
      'md only',
      { ownedPaths: ['README.md', 'docs/guide.md'], checkCovered: null },
      'R0',
      'docs',
      false,
    ],
    ['translation only', { ownedPaths: ['apps/web/src/i18n/ru.ts'] }, 'R0', 'translation', false],
    ['the whole repository', { ownedPaths: ['**'] }, 'R2', 'code-logic', false],
    ['a contract unit', { contract: true }, 'R2', 'code-logic', false],
    ['a migration check over the unit', { checkClasses: ['migration'] }, 'R3', 'code-logic', false],
    ['a CI path signal of the task', { signalRisk: ['path:ci-config'] }, 'R3', 'code-logic', false],
    [
      'a contract check signal of the task',
      { signalRisk: ['check:contract:api-schema'] },
      'R2',
      'code-logic',
      false,
    ],
    [
      'concurrency words',
      { textRisk: textRiskOf('Убери гонку при параллельной записи леджера') },
      'R2',
      'code-logic',
      false,
    ],
    [
      'wire format words',
      { textRisk: textRiskOf('Тело POST /transfers меняется') },
      'R2',
      'code-logic',
      false,
    ],
    [
      'secret words',
      { textRisk: textRiskOf('Вынеси пароль базы в настройки') },
      'R3',
      'code-logic',
      false,
    ],
    [
      'a text rule name the judge does not know (journal newer than the judge)',
      { textRisk: ['newer-words'] },
      'R2',
      'code-logic',
      false,
    ],
    ['text unread', { textRisk: null }, 'R1', 'code-logic', false],
    ['plan role', { role: 'plan' as const }, 'R1', 'plan', false],
  ] as const)('%s → %s %s', (_, over, tier, kind, unknown) => {
    const d = decideRisk(base(over as Partial<RiskInput>));
    expect(riskDecisionSchema.parse(d)).toEqual(d);
    expect({ tier: d.tier, workKind: d.workKind, unknown: d.unknown }).toEqual({
      tier,
      workKind: kind,
      unknown,
    });
  });

  it('a model hint lower than the computed tier is ignored and named as refused', () => {
    const d = decideRisk(base({ ownedPaths: ['db/migrations'], hint: 'R1' }));
    expect(d.tier).toBe('R3');
    expect(d.refusedLower).toEqual({ proposed: 'R1' });
    expect(d.reasons.at(-1)).toMatch(/proposed R1, lower than R3: refused/);
  });

  it('a model hint higher than the computed tier raises it, and fromSignals keeps the computed one', () => {
    const d = decideRisk(base({ hint: 'R3' }));
    expect(d).toMatchObject({ tier: 'R3', fromSignals: 'R1', refusedLower: null });
    expect(d.reasons.at(-1)).toBe('the model raised: R1 → R3');
  });

  it('a lowering hint on an unknown unit does not take it below R2', () => {
    const d = decideRisk(base({ ownedPaths: null, hint: 'R0' }));
    expect(d).toMatchObject({ tier: 'R2', unknown: true, refusedLower: { proposed: 'R0' } });
  });

  it('every raise is named with its cause, from → to', () => {
    const d = decideRisk(base({ ownedPaths: ['db/migrations'], contract: true }));
    expect(d.reasons).toEqual([
      'code-logic inside its owned paths under a check: R1',
      'path db/migrations is migration (schema migration: a wrong step damages stored data): R1 → R3',
    ]);
  });

  it('words inside other words do not fire: "гонконг" is not a race', () => {
    expect(textRiskOf('Добавь Гонконг в список стран')).toEqual([]);
    expect(decideRisk(base({ textRisk: textRiskOf('Добавь Гонконг в список стран') })).tier).toBe(
      'R1',
    );
  });

  it('a known text rule is named with its reason, an unknown one by its bare name', () => {
    expect(decideRisk(base({ textRisk: ['secrets-words'] })).reasons.at(-1)).toBe(
      'secrets-words (the task text names secrets or credentials): R1 → R3',
    );
    expect(decideRisk(base({ textRisk: ['newer-words'] })).reasons.at(-1)).toBe(
      'task text signal newer-words: R1 → R2',
    );
  });
});
