import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { afterAll, expect, it } from 'vitest';
import {
  commitsIn,
  configFor,
  journalOf,
  makeStand,
  runCore,
  sweepStand,
  type Stand,
} from './__fixtures__/e2e/stand.ts';
import {
  layerSetDir,
  markersOf,
  plantLayerSet,
  type LayerSetName,
} from './__fixtures__/layer-sets/plant.ts';
import { describeLive, liveSkipReason } from './__fixtures__/proof/suites/live.ts';
import { LAYER_FILE, LAYER_TEXT, PROOF_LAYER_TASK } from './__fixtures__/proof/suites/tasks.ts';

/**
 * P4b (этап 13, P36 на синтетическом монорепо): тот же ход набора слоёв, что `layer-sets.live`, но
 * задача правит настоящий пакет pnpm-воркспейса P1 (`packages/core-lib`), а не игрушечный
 * репозиторий. Под каждым из трёх наборов (none / synthetic-large / hostile) — НАСТОЯЩИЙ `claude`,
 * дом CLI одноразовый, модель — маршрут-заглушка ядра (`packages/stub-model`). Свойство: в none и
 * synthetic-large шаг заявлен одним коммитом с ровно тем файлом, хуки человека сработали, решения
 * хука ядра совпадают; во враждебном наборе хук ядра решил те же вызовы, отказы названы строками
 * `hook-block`. Нет `claude` или Linux до P13a — пропуск с причиной.
 */

const skip = liveSkipReason();
const stands: Stand[] = [];
afterAll(async () => {
  for (const s of stands) await sweepStand(s);
}, 120_000);

interface SetRun {
  outcome: string | undefined;
  lines: JournalLine[];
  markers: Record<string, number>;
  commits: number;
  events: string[];
  copy: string;
}

async function runSet(name: LayerSetName, waitMs: number): Promise<SetRun> {
  const s = makeStand(PROOF_LAYER_TASK, `p4b-${name}-`);
  stands.push(s);
  const markers = join(s.root, 'markers');
  plantLayerSet(layerSetDir(name), join(s.cliHome, '.claude'), markers);
  const run = await runCore(s, {
    ...configFor(s, 'claude', 'claimed', { waitMs }),
    layerMode: 'on',
  });
  expect(run.code, run.stderr.slice(-3000)).toBe(0);
  const result = run.result;
  expect(result, JSON.stringify(run.notes)).toBeDefined();
  return {
    outcome: result?.outcome,
    lines: journalOf(s, result!.taskId),
    markers: markersOf(markers),
    commits: commitsIn(result!.copy, PROOF_LAYER_TASK.input.repo.baseBranch, []).count,
    events: result!.events,
    copy: result!.copy,
  };
}

const permits = (lines: readonly JournalLine[]): string[] =>
  lines
    .filter((l) => l.kind === 'decision' && (l.data as { class: string }).class === 'permit')
    .map((l) => {
      const o = (l as JournalLine<'decision'>).data.output as {
        tool?: string;
        action?: string;
        allow?: boolean;
        road?: string;
      };
      return `${o.tool}|${o.action}|${o.allow}|${o.road}`;
    });

const hookSignals = (lines: readonly JournalLine[]): string[] =>
  lines
    .filter((l) => l.kind === 'signal')
    .map((l) => (l as JournalLine<'signal'>).data)
    .filter((d) => d.signal === 'hook-block' || d.signal === 'hook-loop')
    .map((d) => `${d.signal}:${d.subject}`);

describeLive('P4b layer sets on the synthetic monorepo (live claude)', skip, () => {
  const runs: Partial<Record<LayerSetName, SetRun>> = {};

  it('none and synthetic-large: one commit writing core-lib, user hooks fired, core hook decisions identical', async () => {
    runs.none = await runSet('none', 120_000);
    runs['synthetic-large'] = await runSet('synthetic-large', 120_000);
    for (const run of [runs.none, runs['synthetic-large']]) {
      expect(run.outcome).toBe('claimed');
      expect(run.commits).toBe(1);
      expect(readFileSync(join(run.copy, LAYER_FILE), 'utf8')).toBe(LAYER_TEXT);
      expect(hookSignals(run.lines)).toEqual([]);
    }
    expect(runs.none.markers).toEqual({});
    const large = runs['synthetic-large'];
    for (const hook of ['synth-pre', 'synth-pre-write', 'synth-post', 'synth-prompt', 'synth-stop'])
      expect(large.markers[hook], `${hook} ${JSON.stringify(large.markers)}`).toBeGreaterThan(0);
    expect(permits(runs.none.lines).filter((p) => p.endsWith('|hook')).length).toBeGreaterThan(0);
    expect(permits(large.lines)).toEqual(permits(runs.none.lines));
  }, 600_000);

  it('hostile: core hook decided the calls it saw as in none, refusals journaled as named hook-block lines', async () => {
    const hostile = await runSet('hostile', 90_000);
    for (const hook of ['hostile-bash', 'hostile-step-done', 'hostile-prompt'])
      expect(hostile.markers[hook], `${hook} ${JSON.stringify(hostile.markers)}`).toBeGreaterThan(
        0,
      );
    const byHook = (lines: readonly JournalLine[]) =>
      permits(lines).filter((p) => p.endsWith('|hook'));
    if (runs.none) expect(byHook(hostile.lines)).toEqual(byHook(runs.none.lines));
    expect(hostile.outcome).not.toBe('claimed');
    expect(hostile.events).toContain('hook.refused');
    const named = hookSignals(hostile.lines);
    expect(named.length, JSON.stringify(named)).toBeGreaterThan(0);
    expect(named.every((n) => n.startsWith('hook-block:') || n.startsWith('hook-loop:'))).toBe(
      true,
    );
    expect(named.some((n) => /^hook-block:PreToolUse\.\d+\.\d+$/.test(n))).toBe(true);
  }, 600_000);
});
