import { claudeRunFacts } from '@agentdeck/providers/claude';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { createRunEconomy } from '../../bootstrap/economy-wiring/continuation.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { presetStep } from '../scenario/presets.ts';
import { stand, type Script, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Пол шага плана (P213, D2-D4) на настоящем цикле дирижёра: свёртка, суд `tier` (`routeStep`),
 * порт экономики загрузки (`createRunEconomy` с фактами шага `routing-facts.ts`) и лестница Claude
 * из фактов запуска. Пол читается только из `task.created.planFloor`: без него — прежний выбор.
 */

const LADDERS: Readonly<Record<string, TierLadder>> = {
  claude: tierLadderOf(claudeRunFacts) as TierLadder,
};

const SCENARIO: Scenario = {
  id: 'plan-floor',
  version: 1,
  title: 't',
  steps: [presetStep('plan', 'plan', 'План', []), presetStep('work', 'work', 'Работа', ['plan'])],
};

const economy = () =>
  createRunEconomy({
    windows: new WindowBook(),
    now: () => 1_000,
    ladders: LADDERS,
    facts: { leadSection: () => undefined },
  });

interface TierOut {
  model: string | null;
  effort: string | null;
  sources: { model: string; effort: string };
  planFloor?: { choice: string; lifted: boolean };
}

function tiers(s: Stand): Record<string, { out: TierOut; reasons: string[] }> {
  const out: Record<string, { out: TierOut; reasons: string[] }> = {};
  for (const l of readJournalLines(s.dir, s.taskId).lines) {
    if (l.kind !== 'decision' || !l.stepId) continue;
    const d = (l as JournalLine<'decision'>).data;
    const step = s.task.state.steps[l.stepId];
    if (d.class === 'tier' && step)
      out[step.stepDefId] = { out: d.output as unknown as TierOut, reasons: d.reasons };
  }
  return out;
}

async function run(script: Script): Promise<Stand> {
  const s = await stand(SCENARIO, { journalSessions: true, economy: economy(), ...script });
  await s.until((t) => t.state.task === 'done' || t.state.task === 'failed', 10_000);
  await s.stop();
  return s;
}

describe('plan floor on the real run path (P213)', () => {
  it('economy + pinned standard floor: plan on opus·xhigh from plan-floor, work keeps the economy row', async () => {
    const s = await run({
      lead: { profile: 'economy' },
      planFloor: { choice: 'standard', source: 'profile' },
    });
    const t = tiers(s);
    expect(t.plan?.out).toMatchObject({
      model: 'opus',
      effort: 'xhigh',
      sources: { model: 'plan-floor', effort: 'plan-floor' },
      planFloor: { choice: 'standard', lifted: true },
    });
    expect(t.plan?.reasons).toContain(
      'plan floor standard: model cli default→opus, effort medium→xhigh on claude (task ceiling none)',
    );
    expect(t.work?.out).toMatchObject({ model: null, effort: 'medium' });
    expect(t.work?.out).not.toHaveProperty('planFloor');
  });

  it('strongest pin: plan on fable·xhigh', async () => {
    const s = await run({
      lead: { profile: 'balanced' },
      planFloor: { choice: 'strongest', source: 'defaults' },
    });
    expect(tiers(s).plan?.out).toMatchObject({ model: 'fable', effort: 'xhigh' });
  });

  it('a task.created without the pin (old journal) gets no floor: the replay is the old choice', async () => {
    const s = await run({ lead: { profile: 'economy' } });
    const t = tiers(s);
    expect(t.plan?.out).toMatchObject({ model: null, effort: 'medium' });
    expect(t.plan?.out).not.toHaveProperty('planFloor');
  });
});
