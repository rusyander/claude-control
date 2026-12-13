import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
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
import { plantOwnerLayer } from './__fixtures__/proof/owner-layer.ts';
import { diffDirs, realClaudeDirs, snapshotDirs } from './__fixtures__/proof/real-dirs.ts';
import { describeLive, liveSkipReason } from './__fixtures__/proof/suites/live.ts';
import { LAYER_FILE, LAYER_TEXT, PROOF_LAYER_TASK } from './__fixtures__/proof/suites/tasks.ts';

/**
 * P5 (этап 13): НАСТОЯЩИЙ набор слоя человека — четвёртый набор P36 рядом с тремя синтетическими
 * P4b. Копия каталога конфига человека (`plantOwnerLayer`: CLAUDE.md, rules, skills, agents, hooks,
 * settings без значений env и без плагинов) сажается в одноразовый дом CLI; HOME/USERPROFILE/
 * APPDATA/LOCALAPPDATA сеанса — этот дом (`conduct.ts` `cliPin`), модель — маршрут-заглушка ядра.
 *
 * Свойства: (1) настоящие `~/.claude*` после прогона те же, что до (снимок mtime/размера, шум живой
 * сессии человека исключён) — первая разница валит проверку со списком путей; (2) хуки набора
 * сработали в копии (их следы — в одноразовом доме); (3) решения хука ядра те же, что без набора,
 * а отказ набора — названными строками `hook-block`: заявленный шаг совпадает с none целиком,
 * незаявленный — решения до расхождения те же и отказ назван.
 *
 * Читает настоящий конфиг человека — поэтому запускается только по явному
 * `AGENTDECK_PROOF_OWNER_LAYER=<каталог конфига>` и записывается ручным кейсом core-proof-live-002
 * (привязанный кейс гоняется без присмотра); без переменной — пропуск с причиной.
 */

const SOURCE = process.env.AGENTDECK_PROOF_OWNER_LAYER ?? '';
const skip =
  liveSkipReason() ??
  (SOURCE && existsSync(join(SOURCE, 'settings.json'))
    ? null
    : 'owner layer: set AGENTDECK_PROOF_OWNER_LAYER=<config dir> (manual case core-proof-live-002)');
const stands: Stand[] = [];
afterAll(async () => {
  for (const s of stands) await sweepStand(s);
}, 120_000);

interface SetRun {
  stand: Stand;
  outcome: string | undefined;
  lines: JournalLine[];
  commits: number;
  events: string[];
  copy: string;
}

async function runSet(name: string, plant: (s: Stand) => void): Promise<SetRun> {
  const s = makeStand(PROOF_LAYER_TASK, `p5-${name}-`);
  stands.push(s);
  plant(s);
  const run = await runCore(s, {
    ...configFor(s, 'claude', 'claimed', { waitMs: 150_000 }),
    layerMode: 'on',
  });
  expect(run.code, run.stderr.slice(-3000)).toBe(0);
  const result = run.result;
  expect(result, JSON.stringify(run.notes)).toBeDefined();
  return {
    stand: s,
    outcome: result?.outcome,
    lines: journalOf(s, result!.taskId),
    commits: commitsIn(result!.copy, PROOF_LAYER_TASK.input.repo.baseBranch, []).count,
    events: result!.events,
    copy: result!.copy,
  };
}

const coreHookPermits = (lines: readonly JournalLine[]): string[] =>
  lines
    .filter((l) => l.kind === 'decision' && (l.data as { class: string }).class === 'permit')
    .map((l) => (l as JournalLine<'decision'>).data.output as Record<string, unknown>)
    .filter((o) => o.road === 'hook')
    .map((o) => `${String(o.tool)}|${String(o.action)}|${String(o.allow)}`);

const hookSignals = (lines: readonly JournalLine[]): string[] =>
  lines
    .filter((l) => l.kind === 'signal')
    .map((l) => (l as JournalLine<'signal'>).data)
    .filter((d) => d.signal === 'hook-block' || d.signal === 'hook-loop')
    .map((d) => `${d.signal}:${d.subject}`);

describeLive('P5 owner layer set on the synthetic monorepo (live claude)', skip, () => {
  it('real ~/.claude* untouched; owner hooks ran in the copy; core hook decisions as without the set', async () => {
    const realHome = homedir();
    const before = snapshotDirs(realClaudeDirs(realHome));
    const none = await runSet('none', () => undefined);
    let manifest: ReturnType<typeof plantOwnerLayer> | undefined;
    const owner = await runSet('owner', (s) => {
      manifest = plantOwnerLayer({
        realHome,
        realConfig: SOURCE,
        cliHome: s.cliHome,
        copyConfig: join(s.cliHome, '.claude'),
        deadUrl: 'http://127.0.0.1:9',
      });
    });
    const touched = diffDirs(before, snapshotDirs(realClaudeDirs(realHome)));
    const after = snapshotDirs([join(owner.stand.cliHome, '.claude')], 4);
    const planted = new Set(manifest!.files.map((f) => join(owner.stand.cliHome, '.claude', f)));
    const traces = Object.keys(after).filter(
      (p) =>
        !planted.has(p) &&
        !/[\\/]\.claude[\\/](projects|todos|statsig|shell-snapshots|session-env|sessions|ide|debug|plans|cache|backups)([\\/]|$)/.test(
          p,
        ),
    );
    const report = {
      outcomeNone: none.outcome,
      outcomeOwner: owner.outcome,
      files: manifest!.files.length,
      droppedEnv: manifest!.droppedEnv,
      droppedKeys: manifest!.droppedKeys,
      rewritten: manifest!.rewritten.length,
      touched,
      hookSignals: hookSignals(owner.lines),
      permitsNone: coreHookPermits(none.lines),
      permitsOwner: coreHookPermits(owner.lines),
      traces: traces.slice(0, 40),
    };
    writeFileSync(
      join(owner.stand.root, '..', 'p5-owner-layer.json'),
      JSON.stringify(report, null, 2),
    );
    console.log(`P5 report: ${JSON.stringify(report)}`);

    expect(touched, JSON.stringify(touched)).toEqual([]);
    expect(none.outcome).toBe('claimed');
    expect(traces.length, 'owner hooks left no trace in the copy').toBeGreaterThan(0);
    const named = hookSignals(owner.lines);
    if (owner.outcome === 'claimed') {
      expect(owner.commits).toBe(1);
      expect(readFileSync(join(owner.copy, LAYER_FILE), 'utf8')).toBe(LAYER_TEXT);
      expect(coreHookPermits(owner.lines)).toEqual(coreHookPermits(none.lines));
    } else {
      expect(owner.events).toContain('hook.refused');
      expect(named.length, JSON.stringify(named)).toBeGreaterThan(0);
      const seen = coreHookPermits(owner.lines);
      expect(seen).toEqual(coreHookPermits(none.lines).slice(0, seen.length));
    }
    expect(named.every((n) => n.startsWith('hook-block:') || n.startsWith('hook-loop:'))).toBe(
      true,
    );
  }, 900_000);
});
