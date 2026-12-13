import type { DelegationDifficulty } from '@agentdeck/contracts/core/capability';
import type { LearnedKey } from '@agentdeck/contracts/core/economy';
import type { LeadRole } from '@agentdeck/contracts/core/lead';
import { afterEach, describe, expect, it } from 'vitest';
import { learnFrom, type JournalSamples } from '../../economy/learned/index.ts';
import {
  DELEGATE_MODEL,
  delegateRows,
  leadOn,
  runDelegation,
  spentByRoute,
  tierRows,
  type DelegationRun,
  type DelegationSetup,
} from './__fixtures__/delegation-stand.ts';

/**
 * Разжалование делегата обучением (этап 18, §3.7, P201) на настоящем цикле дирижёра: выученное
 * загрузки (`RunEconomyDeps.learned`) → `routeStep` → суды `delegate` и `tier`. Делегат, чей первый
 * проход для (проект, роль) ниже порога при не меньше `minSamples` проб, снят до суда `delegate` и
 * назван в обеих строках решения; другой проект, другая роль и холодный маршрут его не снимают.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const LOCAL_ID = 'local:own';
const D_LABEL = 'cli-login:claude-login';
const SKIP = `delegate claude/local:own/${DELEGATE_MODEL} skipped: learned demotion`;

/** Ключ пробы делегата стенда: своя модель через Claude, проект копии `r1`, роль механики. */
function delegateKey(over: Partial<LearnedKey> = {}): LearnedKey {
  return {
    project: 'r1',
    stepKind: 'work',
    adapter: 'claude',
    route: LOCAL_ID,
    model: DELEGATE_MODEL,
    role: 'mechanical' as LeadRole,
    ...over,
  };
}

/** Законченный журнал с пробами первого прохода руки делегата: `P` — прошёл, `F` — нет. */
function samples(
  key: LearnedKey,
  pattern: string,
  difficulty?: DelegationDifficulty,
): JournalSamples {
  return {
    steps: [...pattern].map((c, i) => ({
      key,
      // Шаг вида `work` проекта стоит 10 000 токенов (`byKind`): ожидаемая экономия делегата
      // положительна и при 8/20 (10 000 − 0.6 × 10 000), так что кусок держит только разжалование.
      tokens: 10_000,
      activeMs: 0,
      turns: 0,
      outcome: c === 'P' ? ('done' as const) : ('failed' as const),
      lowered: false,
      firstPass: {
        sampleId: `${key.project}-${key.model}-${i}`,
        at: i,
        passed: c === 'P',
        rung: `${key.model}·x`,
        class: null,
        arm: 'delegated' as const,
        capability: 'standard' as const,
        capabilityBasis: 'recorded' as const,
        ...(difficulty ? { difficulty } : {}),
      },
    })),
    task: {
      taskId: `t-${key.project}`,
      projects: [key.project],
      scenarioId: null,
      tokens: 0,
      activeMs: 0,
      outcome: 'done',
    },
    toolMs: {},
  };
}

/** 8 из 20 первых проходов (0.4 < 0.85) — окно и порог подъёма по умолчанию. */
const LOW = 'PPPPPPPPFFFFFFFFFFFF';

function work(r: DelegationRun) {
  return tierRows(r).find((t) => t.stepDefId === 'work' && t.round === 0);
}

describe('stage 18 P201: learned delegate demotion reaches the runtime pool', () => {
  it('8/20 first passes below 0.85 for (r1, mechanical): the delegate is skipped by name, the piece runs on D', async () => {
    run = await runDelegation({ learned: learnFrom([samples(delegateKey(), LOW)]) });
    expect(run.stand.task.state.task).toBe('done');
    const why = `${DELEGATE_MODEL} on claude/${LOCAL_ID}: first pass 8/20 for mechanical in r1, below 0.85`;
    expect(work(run)?.out).toMatchObject({ route: D_LABEL, delegated: false });
    expect(work(run)?.reasons).toContain(`${SKIP} — ${why}`);
    // Суд `delegate` не видит разжалованного: вердикт «оставить», снятие названо в его строке.
    const [first] = delegateRows(run);
    expect(first?.verdict).toBe('keep');
    expect(first?.reasons).toContain(`${SKIP} — ${why}`);
    expect(spentByRoute(run)[LOCAL_ID]).toBeUndefined();
  });

  it('the same failures in another project or for another role leave the delegate in the pool', async () => {
    run = await runDelegation({
      learned: learnFrom([
        samples(delegateKey({ project: 'r2' }), LOW),
        samples(delegateKey({ role: 'implement' as LeadRole }), LOW),
      ]),
    });
    expect(work(run)?.out).toMatchObject({ route: LOCAL_ID, delegated: true });
    expect(work(run)?.reasons.join('\n')).not.toContain('learned demotion');
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
  });

  // Кусок роли `implement`: делегат строг к нему по своему классу, роль — ключ пробы в обучении.
  const IMPLEMENT: DelegationSetup = {
    unitRole: 'implement',
    delegateRoles: ['mechanical', 'implement'],
    lead: leadOn({ implement: true }),
    routeCapabilities: { [LOCAL_ID]: { [DELEGATE_MODEL]: 'strong' } },
  };

  it('the demotion key is the role of the run piece: failures recorded for mechanical leave an implement piece delegate in the pool', async () => {
    run = await runDelegation({
      ...IMPLEMENT,
      learned: learnFrom([samples(delegateKey({ role: 'mechanical' as LeadRole }), LOW)]),
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(work(run)?.out).toMatchObject({ route: LOCAL_ID, delegated: true });
    expect(work(run)?.reasons.join('\n')).not.toContain('learned demotion');
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
  });

  it('the demotion key is the role of the run piece: failures recorded for implement demote the delegate of an implement piece', async () => {
    run = await runDelegation({
      ...IMPLEMENT,
      learned: learnFrom([samples(delegateKey({ role: 'implement' as LeadRole }), LOW)]),
    });
    expect(work(run)?.out).toMatchObject({ route: D_LABEL, delegated: false });
    expect(work(run)?.reasons).toContain(
      `${SKIP} — ${DELEGATE_MODEL} on claude/${LOCAL_ID}: first pass 8/20 for implement in r1, below 0.85`,
    );
    expect(delegateRows(run)[0]?.verdict).toBe('keep');
  });

  it('a cold route (7 failures, no class peers) is not judged and stays a delegate', async () => {
    run = await runDelegation({ learned: learnFrom([samples(delegateKey(), 'FFFFFFF')]) });
    expect(work(run)?.out).toMatchObject({ route: LOCAL_ID, delegated: true });
    expect(work(run)?.reasons.join('\n')).not.toContain('learned demotion');
  });

  it('a cold route takes its class prior: standard peers of the same difficulty below threshold demote it', async () => {
    run = await runDelegation({
      learned: learnFrom([samples(delegateKey({ model: 'peer-standard' }), LOW, 'trivial')]),
    });
    expect(work(run)?.out).toMatchObject({ route: D_LABEL, delegated: false });
    expect(work(run)?.reasons).toContain(
      `${SKIP} — ${DELEGATE_MODEL} on claude/${LOCAL_ID}: first pass 8/20 (standard capability prior) for mechanical in r1, below 0.85`,
    );
  });

  it('delegation.promotion replaces the default window: 18/20 passes, kept at 0.85, demoted at 0.95', async () => {
    const table = learnFrom([samples(delegateKey(), 'PPPPPPPPPPPPPPPPPPFF')]);
    run = await runDelegation({ learned: table });
    expect(work(run)?.out).toMatchObject({ route: LOCAL_ID, delegated: true });
    await run.stub.close();
    // Закрытая заглушка не остаётся в `run`: бросок второго прогона не даст `afterEach` закрыть её повторно (F-273).
    run = null;
    run = await runDelegation({
      learned: table,
      lead: leadOn({ promotion: { threshold: 0.95, window: 20, minSamples: 8 } }),
    });
    expect(work(run)?.out).toMatchObject({ route: D_LABEL, delegated: false });
    expect(work(run)?.reasons).toContain(
      `${SKIP} — ${DELEGATE_MODEL} on claude/${LOCAL_ID}: first pass 18/20 for mechanical in r1, below 0.95`,
    );
  });

  it('F-52 the expected saving reads the class prior at the difficulty of the piece: failed peers on hard pieces do not take a trivial piece from the delegate', async () => {
    run = await runDelegation({
      learned: learnFrom([
        samples(delegateKey({ model: 'peer-standard' }), 'FFFFFFFFFFFF', 'hard'),
      ]),
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(work(run)?.out).toMatchObject({ route: LOCAL_ID, delegated: true });
    expect(work(run)?.reasons.join('\n')).not.toContain('learned demotion');
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
  });
});
