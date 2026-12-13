import type {
  CheckEntry,
  CheckKey,
  CheckRecord,
  CheckRegistry,
  KeyParts,
} from '@agentdeck/contracts/core/records';
import { join } from 'node:path';
import { fileRunEntry } from '../../verifier/flaky/index.ts';
import { fileLevel } from '../../verifier/red/test-path.ts';
import { argvFor } from '../../verifier/run/argv.ts';
import type { RunResult, RunSpec } from '../../verifier/run/run.types.ts';
import type { RecordStore } from '../../verifier/store/index.ts';
import { flagLike, judge, why } from '../checks/request/helpers.ts';
import { fromRepoRoot, type RetryTarget } from '../checks/request/run-once.ts';
import { retryGroups } from '../checks/request/targeted.ts';

/**
 * Повтор на дереве базы (F12): тесты финала, красные дважды на финальном дереве и не красные в
 * записи базы, — их ФАЙЛЫ гонятся на базе целиком, без фильтра имён (`fileRunEntry`): в условиях
 * записи базы, иначе тест, красный только в одиночку (зависит от порядка), читался бы нестабильным.
 * Пакеты — как у повтора финала (F10 c), одним прогоном на группу. Запись — разряд `retry` под
 * КЛЮЧОМ БАЗЫ: её читает классификация (`baseRetry`), красный тест на ней — нестабилен на базе,
 * иначе — дефект. Шаблон без `{files}` сюда не доходит (compose не просит).
 */

type Failing = CheckRecord['failing'];

export interface BaseRetryInput {
  entry: CheckEntry;
  registry: CheckRegistry;
  unit: string;
  /** Запись финала `of` и имена её тестов — как у повтора финала (`CheckRequest.retry`). */
  retry: { of: string; tests: string[] };
  /** Ключ базы этой пары (тот же, под которым лежит запись базы). */
  key: { key: CheckKey; parts: KeyParts };
  baseDir: string;
  env: Record<string, string>;
  taskId: string;
  store: Pick<RecordStore, 'write' | 'record'>;
  run(spec: RunSpec): Promise<RunResult>;
  newId(): string;
  now(): number;
  tempRoot: string;
  deadlineMs: number;
}

const slashes = (p: string): string =>
  p
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');

/**
 * Файлы группы от корня репо: у пакетной группы — её файлы (уже от корня, `retryGroups`); иначе раннер
 * печатал файл от своего корня (каталог единицы у фильтра `filesFrom: 'unit'`, cwd проверки) — путь
 * от корня репо через него.
 */
function filesOf(root: string, group: { target?: RetryTarget; tests: Failing }): string[] {
  if (group.target) return group.target.files;
  const dir = slashes(root);
  return [
    ...new Set(
      group.tests.flatMap((t) => {
        if (t.file === undefined) return [];
        const rel = slashes(t.file);
        return [dir === '' || dir === '.' || rel.startsWith(`${dir}/`) ? rel : `${dir}/${rel}`];
      }),
    ),
  ];
}

/** Исход для `ran` шлюза: по группе `retry <вердикт> <id записи>`, иначе причина, почему не гонялось. */
export async function retryOnBase(a: BaseRetryInput): Promise<string> {
  const original = a.store.record(a.retry.of);
  if (!('value' in original)) return `base retry: record ${a.retry.of}: ${why(original)}`;
  const runEntry = fileRunEntry(a.entry);
  if (runEntry === null) return 'base retry: the check retry template takes no files';
  const targets = original.value.failing.filter(
    (t) =>
      a.retry.tests.includes(t.name) && !flagLike(t.name) && t.file !== undefined && !fileLevel(t),
  );
  const split = retryGroups(a.registry.units, a.entry, targets);
  // Тест вне пакетов повтора идёт от корня проверки, как без пакетов: файл его выбирает и там.
  const groups = [...split.groups, ...(split.skipped.length > 0 ? [{ tests: split.skipped }] : [])];
  if (groups.length === 0) return 'base retry: nothing to retry';
  const out: string[] = [];
  const fromUnit = runEntry.filter?.filesFrom === 'unit';
  for (const group of groups) {
    const target = group.target;
    // Раннер в каталоге единицы: у пакетной группы — её пакет, иначе — сама единица пары.
    const own = slashes(a.registry.units[a.unit]?.paths[0] ?? '');
    const unitDir = target?.unitDir ?? (fromUnit && own !== '' ? own : undefined);
    const files = filesOf(fromUnit ? (unitDir ?? '') : a.entry.cwd, group);
    // Без файла шаблон прогнал бы весь набор; раннер в каталоге единицы без него файл не найдёт.
    if (files.length === 0 || (fromUnit && unitDir === undefined)) {
      out.push(`base retry: no file to run for ${group.tests.map((t) => t.name).join(', ')}`);
      continue;
    }
    const { argv } = argvFor(runEntry, {
      unit: target?.unit ?? a.unit,
      selection: [],
      base: null,
      files,
      ...(unitDir !== undefined ? { unitDir } : {}),
    });
    const checkRunId = a.newId();
    const startedAt = a.now();
    const raw = await a.run({
      checkRunId,
      taskId: a.taskId,
      entry: runEntry,
      argv,
      cwd: a.entry.cwd === '' ? a.baseDir : join(a.baseDir, a.entry.cwd),
      env: a.env,
      tempRoot: a.tempRoot,
      deadlineMs: a.deadlineMs,
    });
    // Прогон файлов — узкий: «0 тестов» и упавший до тестов раннер не зелёные и не красные.
    const judged = judge(runEntry, true, raw);
    // Пакетный прогон печатает файл от каталога пакета — к форме записи единицы, как у повтора финала.
    const result = unitDir ? fromRepoRoot(judged.result, unitDir) : judged.result;
    const written = a.store.write(
      {
        key: a.key.key,
        parts: a.key.parts,
        checkId: a.entry.id,
        unit: a.unit,
        grade: 'retry',
        origin: 'core',
        verdict: judged.verdict,
        exit: result.exit,
        ms: result.ms,
        startedAt: result.startedAt ?? startedAt,
        argv,
        failing: result.failing,
        ...(result.passing ? { passing: result.passing } : {}),
        ...(result.located ? { located: result.located } : {}),
        ...(result.namedPresent ? { namedPresent: result.namedPresent } : {}),
        ...(result.failedCount !== undefined ? { failedCount: result.failedCount } : {}),
        retries: [],
        artifacts: null,
        envPrepared: true,
        standEpoch: result.standEpoch,
        taskId: a.taskId,
        checkRunId,
      },
      result.log,
      result.truncated,
    );
    out.push(
      'value' in written
        ? `retry ${judged.verdict.kind} ${written.value}`
        : `retry record: ${why(written)}`,
    );
  }
  return out.join('; ');
}
