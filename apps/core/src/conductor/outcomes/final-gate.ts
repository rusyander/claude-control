import type { Fact } from '@agentdeck/contracts/core/facts';
import type {
  CheckEntry,
  CheckKey,
  CheckRecord,
  CheckRegistry,
  CheckRequest,
  ComposeDecision,
  CompositionKey,
  QuarantineEntry,
} from '@agentdeck/contracts/core/records';
import { changedPaths, treeRows } from '../../platform/git.ts';
import { readCaseCodePaths, type CaseCodePaths } from '../../platform/tests-store.ts';
import { cleanGlobs, partUnitsOf } from '../../policy/ownership/index.ts';
import { coverageMap, coveredFact } from '../../publisher/case-coverage/index.ts';
import { compose } from '../../verifier/compose/index.ts';
import { sha256 } from '../../verifier/key/index.ts';
import { sleep } from '../checks/request/helpers.ts';
import { changedUnitsOf } from '../checks/scope.ts';
import { pairId, request, runOnBase, why, WHOLE } from './final-gate-base.ts';
import type { FinalGateInput, FinalGateOutcome, OutcomeDeps } from './outcomes.types.ts';

// Фасад: прогоны на дереве базы и запись базы живут в `final-gate-base.ts`, путь импорта прежний.
export { reusableBase } from './final-gate-base.ts';

/**
 * Итог на финальной проверке единицы (04:56-59, 04:78-86, F-037/F-041): `compose` — единственный
 * судья (P01), здесь только его входы и исполнение его «прогнать». Ключи — тем же `key` очереди
 * для каждой обязательной пары; записи — из хранилища по ключу; недостающее (`unit`/`retry`) —
 * через вход проверки (`requestCheck`, дорога `conductor`, фаза `final`), разряд `base` — на дереве
 * закреплённой базы под арендой слота, запись своего сорта. Решение снова — до трёх раундов; второй
 * итог на том же дереве переигрывает записи и не гоняет ничего (04:57, ранние прогоны простоя).
 */

/** Отпечаток дерева итога: строки `mode blob\tpath` по порядку пути (форма рабочего дерева). */
export function treeFp(rows: readonly { path: string; mode: string; blob: string }[]): string {
  const lines = rows.map((r) => `${r.mode} ${r.blob}\t${r.path}`).sort();
  return sha256(lines.join('\n'));
}

/**
 * Пары, которые итог может потребовать: проверки к публикации/сдаче × единицы (пакет) или `.`.
 * `twins` (часть деления, s13) — ещё пакетная форма (`unitForm`) каждой проверки на весь репо ×
 * единицы: compose требует её на своих единицах части, ключи нужны заранее.
 */
export function gatePairs(
  registry: CheckRegistry,
  twins = false,
): { entry: CheckEntry; unit: string }[] {
  const out: { entry: CheckEntry; unit: string }[] = [];
  const units = Object.keys(registry.units).sort();
  const required = (e: CheckEntry): boolean =>
    e.requiredAt.some((at) => at === 'publish' || at === 'deliver');
  for (const entry of registry.checks) {
    if (!required(entry)) continue;
    if (entry.unit !== 'package') out.push({ entry, unit: WHOLE });
    else for (const unit of units) out.push({ entry, unit });
  }
  if (!twins) return out;
  const added = new Set<string>();
  for (const entry of registry.checks) {
    if (!required(entry) || entry.unit === 'package' || entry.unitForm === undefined) continue;
    const twin = registry.checks.find((t) => t.id === entry.unitForm && t.unit === 'package');
    if (!twin || required(twin) || added.has(twin.id)) continue;
    added.add(twin.id);
    for (const unit of units) out.push({ entry: twin, unit });
  }
  return out;
}

/**
 * Раунды кончились, а compose всё ещё просит прогон: отказ называет недостающие записи и всё
 * придержанное до них (s13: красное на весь репо, ждавшее пакетную форму части) — отказ полон (P03).
 */
export function exhaustedRefusal(
  decision: Extract<ComposeDecision, { kind: 'run' }>,
  rounds: number,
): Extract<ComposeDecision, { kind: 'refuse' }> {
  const held = decision.held ?? [];
  return {
    kind: 'refuse',
    unmet: [
      ...held,
      ...decision.units.map((u) => ({
        code: 'record-missing' as const,
        subject: `${u.checkId}:${u.unit} (${u.grade})`,
        next: 'the run gave no composable record',
      })),
    ],
    next: [
      `still missing records after ${rounds} rounds: see the runs of this gate`,
      ...held.map((u) => u.next),
    ]
      .filter((n, i, all) => all.indexOf(n) === i)
      .join('; '),
  };
}

export async function finalGate(
  input: FinalGateInput,
  deps: OutcomeDeps,
): Promise<Fact<FinalGateOutcome>> {
  const c = deps.checks;
  const compositionId = c.newId();
  const since = c.now();
  const probe = request(input, input.copyDir, '', WHOLE, []);
  const store = c.store(probe);
  if (!('value' in store)) return { unknown: `store: ${why(store)}` };
  const cases: Fact<CaseCodePaths[]> = input.sourceRepo
    ? readCaseCodePaths(input.sourceRepo)
    : { unknown: 'source repository of the unit not given' };
  let lastChanged: string[] = [];
  const quarantine: QuarantineEntry[] = (() => {
    const q = c.quarantine?.(probe);
    return q && 'value' in q ? q.value : [];
  })();
  const baseKeys = new Map<string, Fact<CheckKey>>();
  const ran: FinalGateOutcome['ran'] = [];
  // F10: повтор дельты — свой круг (единица → база → повтор → итог), три круга его не вмещали;
  // F12: повтор на базе — ещё один (… → повтор → повтор на базе → итог), и один про запас, как было.
  const rounds = input.rounds ?? 6;
  let decision: ComposeDecision | null = null;
  let round = 0;
  for (; round < rounds; round += 1) {
    const registry = await c.registry(probe);
    if (!('value' in registry))
      return {
        value: {
          compositionId,
          rounds: round,
          ran,
          units: [],
          decision: {
            kind: 'refuse',
            unmet: [{ code: 'registry-unreadable', subject: input.project, next: why(registry) }],
            next: 'registry of the copy is unreadable: fix the profile and gate again',
          },
        },
      };
    const [rows, baseRows] = await Promise.all([
      treeRows(input.copyDir, 'worktree'),
      treeRows(input.copyDir, input.baseRef),
    ]);
    if (!('value' in rows)) return { unknown: `work tree: ${why(rows)}` };
    if (!('value' in baseRows)) return { unknown: `base ${input.baseRef}: ${why(baseRows)}` };
    const changed = changedPaths(rows.value, baseRows.value);
    lastChanged = changed;
    const changedUnits = changedUnitsOf(registry.value, rows.value, baseRows.value);
    // Часть деления (s13): маски владения → единицы этого реестра; ни одной своей — суд как раньше.
    const part = input.part
      ? partUnitsOf(registry.value.units, input.part.own, input.part.siblings, input.part.foldCase)
      : undefined;
    const use = part && part.own.length > 0 ? part : undefined;
    // Маски владения (не единицы реестра): суд части читает по ним, в каком файле красное. Единиц
    // реестра у части может не быть вовсе (модуль Go — одна единица) — тогда `own` пуст, суд — по месту.
    const masks = input.part
      ? {
          own: cleanGlobs(input.part.own),
          siblings: input.part.siblings.map((g) => cleanGlobs(g)),
          foldCase: input.part.foldCase,
        }
      : undefined;
    const partForCompose = masks ? { ...(use ?? { own: [], siblings: [] }), masks } : undefined;
    const pairs = gatePairs(registry.value, use !== undefined);
    const keys: CompositionKey[] = [];
    const records: Record<CheckKey, CheckRecord[]> = {};
    for (const { entry, unit } of pairs) {
      const key = await c.key({
        req: request(input, input.copyDir, entry.id, unit, changedUnits),
        entry,
        registry: registry.value,
        unit,
        selection: [],
      });
      const baseKey = baseKeys.get(pairId(entry.id, unit)) ?? null;
      keys.push({
        checkId: entry.id,
        unit,
        key: 'value' in key ? { value: key.value.key } : key,
        baseKey,
      });
      for (const k of [
        'value' in key ? key.value.key : null,
        baseKey && 'value' in baseKey ? baseKey.value : null,
      ]) {
        if (!k || records[k]) continue;
        // Без ожидания git на цикле ядра, где вид хранилища это умеет (свежесть копии, F-68).
        const scan = store.value.scanAsync ? await store.value.scanAsync(k) : store.value.scan(k);
        records[k] = 'value' in scan ? scan.value.records : [];
      }
    }
    decision = compose({
      repo: input.project,
      tree: treeFp(rows.value),
      base: input.baseRef,
      registry: registry.value,
      changed,
      records,
      quarantine,
      coverage: input.coverage ?? 'warn',
      compositionId,
      keys,
      // Связь «файл ↔ кейс» — из блока тестов исходного репозитория; его нет — неизвестно, и
      // каждый изменённый исходник назван пробелом (при `warn` это не отказ).
      covered: coveredFact(changed, cases, input.project),
      scenarioRequired: input.scenarioRequired ?? [],
      since,
      ...(partForCompose ? { part: partForCompose } : {}),
    });
    if (decision.kind !== 'run') break;
    const wanted = decision.units;
    // F12: повтор на дереве базы (`retry.tree`) идёт там же, где прогон базы.
    const onBase = (u: (typeof wanted)[number]): boolean =>
      u.grade === 'base' || u.retry?.tree === 'base';
    const base = wanted.filter(onBase);
    for (const u of wanted.filter((w) => !onBase(w))) {
      // Единица идёт без немедленного повтора упавших (F10): повтор решает compose по дельте с базой.
      const req = request(input, input.copyDir, u.checkId, u.unit, changedUnits);
      const outcome = await ask(
        deps,
        u.grade === 'retry' && u.retry ? { ...req, retry: u.retry } : { ...req, deferRetry: true },
      );
      ran.push({ round, checkId: u.checkId, unit: u.unit, grade: u.grade, outcome });
    }
    if (base.length > 0) {
      const done = await runOnBase(input, deps, registry.value, base, baseKeys, store.value);
      for (const r of done) ran.push({ round, ...r });
    }
  }
  if (!decision) return { unknown: 'final gate made no decision' };
  if (decision.kind === 'run') decision = exhaustedRefusal(decision, rounds);
  return {
    value: {
      compositionId,
      decision,
      rounds: round,
      ran,
      units: decision.kind === 'ready' ? decision.units : [],
      coverage: coverageMap(lastChanged, cases, input.project),
    },
  };
}

/** Вход проверки до ответа с записью: `running` — переспросить (P68, присоединение к прогону). */
async function ask(deps: OutcomeDeps, req: CheckRequest): Promise<string> {
  const until = deps.checks.now() + (deps.waitMs ?? 30 * 60_000);
  for (;;) {
    const answer = await deps.service.requestCheck(req);
    if (answer.kind === 'running' && deps.checks.now() < until) {
      await sleep(deps.pollMs ?? 500);
      continue;
    }
    if (answer.kind === 'refuse') return `refuse: ${answer.unmet.map((u) => u.code).join(', ')}`;
    if (answer.kind === 'defer') return `defer: ${answer.reason}`;
    return answer.kind;
  }
}
