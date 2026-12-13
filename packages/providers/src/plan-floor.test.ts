import { describe, expect, it } from 'vitest';
import { EFFORT_NEVER, planFloorOf } from './ladder.ts';
import { CLI_RUN_FACTS, cliRunFacts } from './registry.ts';
import type { CliRunFacts } from './types.ts';

const facts = (id: string): CliRunFacts => {
  const got = cliRunFacts(id);
  if (!got) throw new Error(`no facts for ${id}`);
  return got;
};

describe('пол шага плана из фактов CLI (P213)', () => {
  it('каждый CLI реестра даёт объект пола (модель и усилие или null)', () => {
    for (const cli of CLI_RUN_FACTS) {
      const floor = planFloorOf(cli);
      expect(Object.keys(floor).sort(), cli.id).toEqual(['effort', 'standard', 'strongest']);
    }
  });

  it('Claude: стандарт opus, сильнейший fable, усилие xhigh', () => {
    expect(planFloorOf(facts('claude'))).toEqual({
      standard: 'opus',
      strongest: 'fable',
      effort: 'xhigh',
    });
  });

  it('Codex: ступеней нет — модель CLI, усилие high', () => {
    expect(planFloorOf(facts('codex'))).toEqual({
      standard: null,
      strongest: null,
      effort: 'high',
    });
  });

  it('объявленное имя вне ступеней — оба пола берут верхнюю ступень', () => {
    const claude = facts('claude');
    expect(
      planFloorOf({ ...claude, planFloor: { standard: 'gpt-6.1-sol', strongest: 'fable' } }),
    ).toEqual({ standard: 'fable', strongest: 'fable', effort: 'xhigh' });
    const { planFloor: _gone, ...bare } = claude;
    expect(planFloorOf(bare).standard).toBe('fable');
  });

  it('max не выбирается никогда, даже когда xhigh нет в списке', () => {
    const claude = facts('claude');
    for (const cli of CLI_RUN_FACTS) expect(planFloorOf(cli).effort).not.toBe(EFFORT_NEVER);
    const noX = {
      ...claude,
      effort: { argv: ['--effort', '{effort}'], values: ['low', 'high', 'max'] },
    };
    expect(planFloorOf(noX).effort).toBe('high');
  });
});
