import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CheckKey, CheckRegistry, CheckRequest } from '@agentdeck/contracts/core/records';
import { join } from 'node:path';
import { argvFor } from '../../verifier/run/argv.ts';
import { verdictOf } from '../../verifier/run/verdict.ts';
import type { RecordStore } from '../../verifier/store/index.ts';
import { retryOnBase } from './base-retry.ts';
import { baseEnvRoots, baseTreeName, withBaseTree } from './base-tree.ts';
import { leasedRun } from './leased-run.ts';
import type { FinalGateInput, OutcomeDeps } from './outcomes.types.ts';

/**
 * Часть итога на финальной проверке, что идёт на дереве закреплённой базы (`final-gate.ts` —
 * фасад): запись базы и повтор на базе. Вынесено из `final-gate.ts`, чтобы модуль держал только
 * круги шлюза; входы и судья (`compose`) те же.
 */

export const WHOLE = '.';
export const why = (f: Fact<unknown>): string => ('unknown' in f ? f.unknown : 'absent');
export const pairId = (checkId: string, unit: string): string => `${checkId}\0${unit}`;

export function request(
  input: FinalGateInput,
  copyDir: string,
  checkId: string,
  unit: string,
  changedUnits: string[],
): CheckRequest {
  return {
    road: 'conductor',
    origin: 'core',
    taskId: input.taskId,
    stepId: input.stepId,
    project: input.project,
    copyDir,
    class: 'deliver',
    phase: 'final',
    checkId,
    unit,
    changedUnits,
    exec: 'core',
  };
}

/**
 * Запись базы, что войдёт в итог (ядро, подготовленное окружение, есть вердикт): id или `null`.
 * Читает, как и раунды шлюза, через `scanAsync`, где вид хранилища его даёт (F-55).
 */
export async function reusableBase(
  store: Pick<RecordStore, 'scan' | 'scanAsync'>,
  key: CheckKey,
): Promise<string | null> {
  const scan = store.scanAsync ? await store.scanAsync(key) : store.scan(key);
  if (!('value' in scan)) return null;
  const found = scan.value.records.find(
    (r) =>
      r.key === key &&
      r.grade === 'base' &&
      r.origin === 'core' &&
      r.envPrepared &&
      r.verdict.kind !== 'no-verdict',
  );
  return found?.id ?? null;
}

/**
 * Прогоны на дереве закреплённой базы под арендой слота: запись базы (`grade: base`) и повтор на
 * базе (F12, `retry.tree`) — запись `retry` под ключом базы (`base-retry.ts`).
 */
export async function runOnBase(
  input: FinalGateInput,
  deps: OutcomeDeps,
  registry: CheckRegistry,
  wanted: { checkId: string; unit: string; retry?: { of: string; tests: string[] } }[],
  baseKeys: Map<string, Fact<CheckKey>>,
  store: Pick<RecordStore, 'write' | 'scan' | 'scanAsync' | 'record'>,
): Promise<{ checkId: string; unit: string; grade: string; outcome: string }[]> {
  const c = deps.checks;
  const out: { checkId: string; unit: string; grade: string; outcome: string }[] = [];
  const env = await c.env(request(input, input.copyDir, '', WHOLE, []));
  const run = leasedRun({
    queue: c.queue,
    class: 'deliver',
    project: input.project,
    taskId: input.taskId,
    runDeps: { now: c.now, standEpoch: c.standEpoch },
    ...(c.run ? { run: c.run } : {}),
    now: c.now,
  });
  const done = await withBaseTree(
    {
      copyDir: input.copyDir,
      baseRef: input.baseRef,
      dir: join(c.tempRoot, baseTreeName(c.newId())),
      carry: [],
      envRoots: baseEnvRoots(registry),
    },
    async (baseDir): Promise<Fact<true>> => {
      for (const { retry, ...w } of wanted) {
        const grade = retry ? 'retry' : 'base';
        const entry = registry.checks.find((e) => e.id === w.checkId);
        if (!entry || !('value' in env)) {
          out.push({
            ...w,
            grade,
            outcome: entry ? `env: ${why(env)}` : 'not in registry',
          });
          continue;
        }
        const key = await c.key({
          req: request(input, baseDir, w.checkId, w.unit, []),
          entry,
          registry,
          unit: w.unit,
          selection: [],
        });
        baseKeys.set(pairId(w.checkId, w.unit), 'value' in key ? { value: key.value.key } : key);
        if (!('value' in key)) {
          out.push({ ...w, grade, outcome: `key: ${why(key)}` });
          continue;
        }
        if (retry) {
          const outcome = await retryOnBase({
            entry,
            registry,
            unit: w.unit,
            retry,
            key: key.value,
            baseDir,
            env: env.value,
            taskId: input.taskId,
            store,
            run,
            newId: c.newId,
            now: c.now,
            tempRoot: c.tempRoot,
            deadlineMs: 30 * 60_000,
          });
          out.push({ ...w, grade, outcome });
          continue;
        }
        // База того же ключа уже записана (прежний вызов шлюза, F11): ключ базы шлюз держит только
        // в памяти вызова, и каждый новый вызов гнал базу заново — три раза по полчаса в rr-s-01.
        const had = await reusableBase(store, key.value.key);
        if (had !== null) {
          out.push({ ...w, grade: 'base', outcome: `reused ${had}` });
          continue;
        }
        const unitDir = w.unit === WHOLE ? undefined : registry.units[w.unit]?.paths[0];
        const { argv } = argvFor(entry, {
          unit: w.unit,
          selection: [],
          base: null,
          files: [],
          ...(unitDir === undefined ? {} : { unitDir }),
        });
        const checkRunId = c.newId();
        const startedAt = c.now();
        const result = await run({
          checkRunId,
          taskId: input.taskId,
          entry,
          argv,
          cwd: entry.cwd === '' ? baseDir : join(baseDir, entry.cwd),
          env: env.value,
          tempRoot: c.tempRoot,
          deadlineMs: 30 * 60_000,
        });
        const verdict = verdictOf(result);
        const written = store.write(
          {
            key: key.value.key,
            parts: key.value.parts,
            checkId: entry.id,
            unit: w.unit,
            grade: 'base',
            origin: 'core',
            verdict,
            exit: result.exit,
            ms: result.ms,
            startedAt: result.startedAt ?? startedAt,
            argv,
            failing: result.failing,
            ...(result.passing ? { passing: result.passing } : {}),
            ...(result.located ? { located: result.located } : {}),
            ...(result.namedPresent ? { namedPresent: result.namedPresent } : {}),
            // Итог раннера и у базы (F11): без него полнота имён базы не читается.
            ...(result.failedCount !== undefined ? { failedCount: result.failedCount } : {}),
            retries: [],
            artifacts: null,
            envPrepared: true,
            standEpoch: result.standEpoch,
            taskId: input.taskId,
            checkRunId,
            ...(result.classOutcome ? { classOutcome: result.classOutcome } : {}),
          },
          result.log,
        );
        out.push({
          ...w,
          grade: 'base',
          outcome: 'value' in written ? verdict.kind : `record: ${why(written)}`,
        });
      }
      return { value: true };
    },
  );
  if (!('value' in done))
    for (const w of wanted)
      out.push({
        checkId: w.checkId,
        unit: w.unit,
        grade: w.retry ? 'retry' : 'base',
        outcome: `base tree: ${why(done)}`,
      });
  return out;
}
