import { claudeRunFacts } from '@agentdeck/providers/claude';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../../adapters/claude/claude.ts';
import { createQwenAdapter } from '../../adapters/qwen/qwen.ts';
import { capabilitiesOf } from '../../bootstrap/economy-wiring/capabilities.ts';
import { createRunEconomy } from '../../bootstrap/economy-wiring/continuation.ts';
import type { TierCapture } from '../../economy/tier-capture.types.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { humanLedger } from '../human/ledger.ts';
import { buildFinalReport } from '../report/report.ts';
import { presetOf, presetStep } from '../scenario/presets.ts';
import { attempts, stand, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Второе ревью под полом класса способности (этап 18, P2, P196) на настоящем цикле дирижёра:
 * суд `next` с портом пола (`cross-floor.ts`), суд формы (`lead-gate`), суд `tier` с фактами шага
 * загрузки и фактами способности настоящих переходников Claude и Qwen Code (`capabilitiesOf`).
 * Автор — Claude opus (класс frontier), второй ревьюер — Qwen Code по входу CLI (класс standard по
 * фактам поставщика). Подделаны только сессия модели и вердикт крючков — стенд `run-harness`.
 */

type Route = JournalDataV1['task.created']['allowedRoutes'][number];

const CLAUDE: Route = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'claude-login' },
  modelPattern: '*',
};
const QWEN: Route = {
  adapter: 'qwen',
  route: { kind: 'cli-login', id: 'qwen-login' },
  modelPattern: '*',
};
const LADDERS: Readonly<Record<string, TierLadder>> = {
  claude: tierLadderOf(claudeRunFacts) as TierLadder,
};

function scenario(): Scenario {
  const cross = presetOf({ id: 'lead', version: 2 })!.steps.find((s) => s.id === 'review-cross')!;
  return {
    id: 'cross-review-class',
    version: 1,
    title: 't',
    steps: [
      presetStep('work', 'work', 'Работа', []),
      presetStep('review', 'review', 'Ревью', ['work']),
      cross,
    ],
  };
}

/** Раздел ведущего: классы человека (уровень 2) без включённого делегирования. */
function leadWith(capabilities: unknown[]): LeadSection {
  return {
    defaults: {
      delegation: { enabled: false, implement: false, allow: [], capabilities, keepDraft: false },
    },
  } as LeadSection;
}

async function run(lead?: LeadSection, tierCapture?: TierCapture): Promise<Stand> {
  const s = await stand(scenario(), {
    journalSessions: true,
    modelCeiling: 'opus',
    lead: { profile: 'max-quality' },
    defaultAdapter: 'claude',
    routes: [CLAUDE, QWEN],
    economy: createRunEconomy({
      windows: new WindowBook(),
      now: () => 1_000,
      ladders: LADDERS,
      capabilities: capabilitiesOf({ all: () => [createClaudeAdapter(), createQwenAdapter()] }),
      ...(lead ? { facts: { leadSection: () => lead } } : {}),
      ...(tierCapture ? { tierCapture } : {}),
    }),
  });
  await s.until((t) => t.state.task === 'done' || t.state.task === 'failed', 10_000);
  await s.stop();
  return s;
}

const lines = (s: Stand): JournalLine[] => readJournalLines(s.dir, s.taskId).lines;

function tierOf(s: Stand, def: string): JournalDataV1['decision'] | undefined {
  for (const l of lines(s)) {
    if (l.kind !== 'decision' || !l.stepId) continue;
    const d = (l as JournalLine<'decision'>).data;
    if (d.class === 'tier' && s.task.state.steps[l.stepId]?.stepDefId === def) return d;
  }
  return undefined;
}

describe('stage 18 P2: the cross reviewer obeys the capability floor (P196)', () => {
  it('Claude opus author, Qwen Code cross reviewer below its class: review-cross skipped with the class reason, never a failed step', async () => {
    const s = await run();
    expect(s.task.state.task).toBe('done');
    expect(tierOf(s, 'work')?.output).toMatchObject({ adapter: 'claude', model: 'opus' });
    expect(attempts(s.task)).toContain('review-cross:0:skipped:core');
    expect(attempts(s.task).some((a) => a.startsWith('review-cross') && a.includes('failed'))).toBe(
      false,
    );
    const why =
      "cross-review: reviewer cannot reach the author's capability frontier on qwen/cli-login:qwen-login/* (reviewer standard); step review-cross skipped, the change has one reviewer";
    const cross = Object.values(s.task.state.steps).find((x) => x.stepDefId === 'review-cross')!;
    expect(cross.reason).toBe(why);
    const report = buildFinalReport(humanLedger(lines(s)), {
      taskId: s.taskId,
      at: 'ended',
      ended: 'done',
    });
    expect(report.unverified).toContainEqual(expect.objectContaining({ why }));
  });

  it('F-142 the floor port asks the tier judge without the corpus capture: no stepless capture row per next pass', async () => {
    const seen: (string | null)[] = [];
    const s = await run(undefined, (record) => seen.push(record.input.stepId));
    expect(s.task.state.task).toBe('done');
    // Сами шаги снимаются со своим id; снимок без шага — только от порта пола.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((id) => id === null)).toEqual([]);
  });

  it('the human lifts Qwen Code to frontier: review-cross runs on qwen and the decision names both classes', async () => {
    const s = await run(leadWith([{ adapter: 'qwen', model: '*', capability: 'frontier' }]));
    expect(s.task.state.task).toBe('done');
    const d = tierOf(s, 'review-cross');
    expect(d?.output).toMatchObject({ adapter: 'qwen' });
    expect(d?.reasons).toContain(
      'reviewer on qwen vs author on claude: effort not compared across adapters; capability frontier vs author frontier',
    );
  });

  it("the author's class is read on the author's own route: a row for claude-login lowers opus there and review-cross runs", async () => {
    const s = await run(
      leadWith([
        { adapter: 'claude', route: 'claude-login', model: 'opus', capability: 'standard' },
      ]),
    );
    expect(s.task.state.task).toBe('done');
    const d = tierOf(s, 'review-cross');
    expect(d?.output).toMatchObject({ adapter: 'qwen' });
    expect(d?.reasons).toContain(
      'reviewer on qwen vs author on claude: effort not compared across adapters; capability standard vs author standard',
    );
  });
});
