import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConductorWiringDeps } from '../../bootstrap/conductor-wiring/conductor-wiring.types.ts';
import {
  KIND_CHECK_CODE,
  splitHooksWith,
  TRIPWIRE_CODE,
} from '../../bootstrap/conductor-wiring/split.ts';
import { createRunEconomy } from '../../bootstrap/economy-wiring/continuation.ts';
import type { SplitEnv } from '../estimate/index.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { loweringOf, samplesOfJournal } from '../../economy/learned/index.ts';
import { LOWERING_DEFAULT } from '@agentdeck/contracts/core/lead';
import { readJournalLines } from '../../journal/read-lines.ts';
import { presetStep } from '../scenario/presets.ts';
import { stand, type Script, type Stand } from './__fixtures__/run-harness.ts';
import { STEP_RED_SIGNAL } from './red-reason.ts';
import type { ConductorHooks } from './run.types.ts';

/**
 * Растяжка пониженного шага (этап 18, WP7, P226) на настоящем цикле дирижёра: суд `tier` понижает
 * шаг единицы механики, модель (подделана) кладёт в копию — настоящий git-репозиторий — ослабление
 * теста, секрет или путь риска вне своих путей; конец шага (`splitHooksWith`, тот же крючок, что в
 * сборке ядра) судит дифф детекторами ядра (`verifier/tripwire`). Поймано — красный шаг с кодом
 * `tripwire`, попытка 2 чистая — задача дошла. Шаг без понижения тот же вынос пути риска видит
 * прежним предупреждением владения, без красного.
 */

const LADDERS: Readonly<Record<string, TierLadder>> = {
  claude: tierLadderOf(claudeRunFacts) as TierLadder,
};
const SCENARIO: Scenario = {
  id: 'tripwire',
  version: 1,
  title: 't',
  steps: [presetStep('work', 'work', 'Работа', [])],
};
const GIT = ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'run-tripwire-'));
  dirs.push(dir);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  write('src/a.ts', 'export const a = 1;\n');
  write('src/a.test.ts', "import { it } from 'vitest';\nit('a', () => {});\n");
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', [...GIT, 'add', '-A'], { cwd: dir });
  execFileSync('git', [...GIT, 'commit', '-q', '-m', 'base'], { cwd: dir });
  return dir;
}

/** Модель первой попытки шага `work` кладёт в копию `plant`; попытка 2 его убирает. */
function planting(
  dir: string,
  plant: { file: string; text: string },
  /** Круг, с которого модель убирает посаженное; по умолчанию первый же повтор. */
  cleanFromRound = 1,
): ConductorHooks {
  const path = join(dir, plant.file);
  return {
    preStep: async (s) => {
      if (s.def.id === 'work' && s.round < cleanFromRound) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, plant.text);
      }
      if (s.def.id === 'work' && s.round >= cleanFromRound) rmSync(path, { force: true });
      return { verdict: { ok: true }, sections: [] };
    },
  };
}

let current: Stand | null = null;

async function run(
  dir: string,
  plant: { file: string; text: string },
  script: Script,
  cleanFromRound = 1,
): Promise<{ s: Stand; lines: JournalLine[] }> {
  const deps = {
    registry: { live: () => current?.task },
  } as unknown as ConductorWiringDeps;
  const split = splitHooksWith(deps, {} as SplitEnv);
  const s = await stand(
    SCENARIO,
    {
      journalSessions: true,
      repos: [{ repoKey: 'r1', path: dir, baseRef: 'main' }],
      copyDirOf: () => dir,
      unitRole: 'mechanical',
      unitPaths: ['src/**'],
      ...script,
    },
    [planting(dir, plant, cleanFromRound), { postStep: split.postStep! }],
  );
  current = s;
  await s.until((t) => t.state.task === 'done' || t.state.task === 'failed', 15_000);
  await s.stop();
  return { s, lines: readJournalLines(s.dir, s.taskId).lines };
}

const lowered = (): Script => ({
  modelCeiling: 'opus',
  lead: { profile: 'balanced' },
  economy: createRunEconomy({
    windows: new WindowBook(),
    now: () => 1_000,
    ladders: LADDERS,
    facts: { leadSection: () => undefined },
  }),
});

function signals(lines: readonly JournalLine[], signal: string) {
  return lines
    .filter((l) => l.kind === 'signal')
    .map((l) => (l as JournalLine<'signal'>).data)
    .filter((d) => d.signal === signal);
}

function tierOf(s: Stand, lines: readonly JournalLine[], round: number) {
  for (const l of lines) {
    if (l.kind !== 'decision' || !l.stepId) continue;
    const d = (l as JournalLine<'decision'>).data;
    if (d.class === 'tier' && s.task.state.steps[l.stepId]?.round === round)
      return d.output as { applied?: string; model?: string };
  }
  return undefined;
}

const SECRET = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');

describe('stage 18 P226: the core tripwire judges a lowered step on the real run path', () => {
  it.each([
    {
      name: 'a planted .skip',
      plant: {
        file: 'src/b.test.ts',
        text: "import { it } from 'vitest';\nit.skip('b', () => {});\n",
      },
      detail: 'test-weakening:',
    },
    {
      name: 'a planted secret',
      plant: { file: 'src/key.ts', text: `export const key = '${SECRET}';\n` },
      detail: 'secret:',
    },
    {
      name: 'a risk path outside the owned paths',
      plant: { file: '.github/workflows/ci.yml', text: 'on: push\n' },
      detail: 'scope:',
    },
  ])('$name in a lowered step ⇒ red step `tripwire`, attempt 2 clean, task done', async (c) => {
    const dir = repo();
    const { s, lines } = await run(dir, c.plant, lowered());
    expect(tierOf(s, lines, 0)).toMatchObject({ applied: 'lowered' });
    const red = signals(lines, STEP_RED_SIGNAL);
    expect(red).toHaveLength(1);
    expect(red[0]).toMatchObject({ subject: TRIPWIRE_CODE });
    expect(red[0]?.detail).toContain(`tripwire: ${c.detail}`);
    // Значение секрета журнал не несёт: детектор называет вид, не строку.
    expect(JSON.stringify(lines).includes(SECRET)).toBe(false);
    expect(s.task.state.task).toBe('done');
  });

  it('the same risk path in a step that is not lowered stays the ownership warning, no red', async () => {
    const dir = repo();
    const { s, lines } = await run(
      dir,
      { file: '.github/workflows/ci.yml', text: 'on: push\n' },
      {},
    );
    expect(tierOf(s, lines, 0)?.applied).not.toBe('lowered');
    expect(signals(lines, STEP_RED_SIGNAL)).toEqual([]);
    expect(signals(lines, 'ownership').length).toBeGreaterThan(0);
    expect(s.task.state.task).toBe('done');
  });

  it('P227: a mechanical docs piece with a broken link ⇒ red step `kind-check`, attempt 2 clean', async () => {
    const dir = repo();
    const { s, lines } = await run(
      dir,
      { file: 'docs/guide.md', text: '# Guide\n\nSee [setup](./setup.md).\n' },
      { unitPaths: ['docs/**'] },
    );
    const red = signals(lines, STEP_RED_SIGNAL);
    expect(red).toHaveLength(1);
    expect(red[0]).toMatchObject({ subject: KIND_CHECK_CODE });
    expect(red[0]?.detail).toContain('docs class check: link-broken docs/guide.md');
    expect(s.task.state.task).toBe('done');
  });

  it('caught ⇒ the attempt ends `tripwire: …`, the redo runs at the ceiling, the lowering key freezes', async () => {
    const dir = repo();
    const { s, lines } = await run(
      dir,
      { file: 'src/b.test.ts', text: "import { it } from 'vitest';\nit.skip('b', () => {});\n" },
      lowered(),
    );
    const first = Object.entries(s.task.state.steps).find(([, r]) => r.round === 0);
    expect(first?.[1].reason).toMatch(/^tripwire: test-weakening:.*\(superseded: red, round 1\)$/);
    expect(tierOf(s, lines, 1)).toMatchObject({ model: 'opus', applied: 'ceiling' });
    const tierReasons = lines
      .filter((l) => l.kind === 'decision' && l.stepId && s.task.state.steps[l.stepId]?.round === 1)
      .flatMap((l) => (l as JournalLine<'decision'>).data.reasons);
    expect(tierReasons.join('\n')).toContain('redo at ceiling');
    const samples = samplesOfJournal(s.taskId, lines);
    const probe = samples?.steps.find((x) => x.firstPass?.arm === 'lowered')?.firstPass;
    expect(probe).toMatchObject({ passed: false });
    expect(probe?.catastrophic).toMatch(/^tripwire: test-weakening:/);
    // Ключ понижения этой пробы (вид работы, риск, класс — как их записал журнал) замёрз.
    const q = {
      workKind: probe!.workKind,
      riskTier: probe!.riskTier,
      class: probe!.class,
    } as Parameters<typeof loweringOf>[0];
    expect(loweringOf(q, [probe!], LOWERING_DEFAULT).state).toBe('frozen');
    expect(s.task.state.task).toBe('done');
  });

  it('F-50 caught earlier ⇒ the redo at the ceiling is judged too: the same .skip planted again is a second red step, attempt 3 clean', async () => {
    const dir = repo();
    const { s, lines } = await run(
      dir,
      { file: 'src/b.test.ts', text: "import { it } from 'vitest';\nit.skip('b', () => {});\n" },
      lowered(),
      2,
    );
    const red = signals(lines, STEP_RED_SIGNAL);
    expect(red).toHaveLength(2);
    expect(red.map((r) => r.subject)).toEqual([TRIPWIRE_CODE, TRIPWIRE_CODE]);
    expect(tierOf(s, lines, 1)).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(s.task.state.task).toBe('done');
  });

  it('a clean lowered step passes the tripwire: no red, task done', async () => {
    const dir = repo();
    const { s, lines } = await run(
      dir,
      { file: 'src/c.ts', text: 'export const c = 3;\n' },
      lowered(),
    );
    expect(tierOf(s, lines, 0)).toMatchObject({ applied: 'lowered' });
    expect(signals(lines, STEP_RED_SIGNAL)).toEqual([]);
    expect(s.task.state.task).toBe('done');
  });
});
