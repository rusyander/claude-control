import type {
  CheckKey,
  CheckRecord,
  ComposeDecision,
  CompositionInput,
  CompositionUnit,
  RecordGrade,
} from '@agentdeck/contracts/core/records';
import { clip } from '../../lib/clip.ts';
import { keyVerdict } from '../decide/index.ts';
import { fileRunEntry, retryable, unquarantineCandidates } from '../flaky/flaky.ts';
import { closureOf, covers } from '../key/index.ts';
import { classifyRed } from '../red/classify.ts';
import { isCodePath, isCoverageSource } from './coverage.ts';
import { defectFiles, filesText } from './defect-files.ts';
import { ref, touches, WHOLE_REPO, type Judged, type Pair } from './pairs.ts';
import { partPlan, settlePart } from './part.ts';

/**
 * Итог на финальном дереве (D§3.6, 04:56-59, 04:82-86) — единственный судья класса `compose` (P01).
 * Чистая функция: обязательный набор = проверки `publish`/`deliver` × единицы, чьё замыкание задето
 * изменением (обвязка задета — все), плюс проверки всего репозитория. На единицу вердикт ключа решает
 * `keyVerdict` — тот же судья, что у `decide` (P01/P02): зелёная запись ядра в подготовленном
 * окружении — переиспользуется; красная того же ключа остаётся красной (без перепрогона), её класс
 * решает `red/classify`; простой зелёный рядом с красным — не зелёный (повтор или красный); нет
 * записи — прогон. Второй итог на том же дереве — ноль прогонов (04:57). Изменённый код, над которым
 * нет ни одной обязательной проверки, — отказ, не «готово» без единиц. Отказ называет ВСЕ
 * невыполненные условия (P03). Часть деления с единицей интеграции (`input.part`) судится по своим
 * единицам: пары соседей и красное на весь репо, чистое по пакетной форме своих единиц, уходят в
 * `deferred` — целое судит интеграция (`part.ts`, s13).
 */

/** Запись, что может войти в итог (04:13, G13): ядро, подготовленное окружение, разряд единицы, есть вердикт. */
function composable(rec: CheckRecord, key: CheckKey, grade: RecordGrade): boolean {
  return (
    rec.key === key &&
    rec.origin === 'core' &&
    rec.envPrepared &&
    rec.grade === grade &&
    rec.verdict.kind !== 'no-verdict'
  );
}

function latest(records: readonly CheckRecord[]): CheckRecord | undefined {
  let best: CheckRecord | undefined;
  for (const r of records) if (!best || r.startedAt > best.startedAt) best = r;
  return best;
}

function requiredPairs(input: CompositionInput): Pair[] {
  const { registry, changed } = input;
  const machinery = touches(registry.machinery, changed);
  const pairs: Pair[] = [];
  for (const entry of registry.checks) {
    if (!entry.requiredAt.some((at) => at === 'publish' || at === 'deliver')) continue;
    if (entry.unit !== 'package') {
      pairs.push({ entry, unit: WHOLE_REPO });
      continue;
    }
    for (const unit of Object.keys(registry.units).sort())
      if (machinery || touches(closureOf(registry, unit), changed)) pairs.push({ entry, unit });
  }
  return pairs;
}

/** Первый тест дефекта (≤160 знаков: строка брифа ограничена) и остаток числом — что красное, не только где. */
function leadOf(tests: CheckRecord['failing'] | undefined): string {
  const name = tests?.[0]?.name;
  if (!tests || name === undefined) return '';
  return `${clip(name, 160)}${tests.length > 1 ? ` +${tests.length - 1}` : ''} — `;
}

/**
 * Проверка всего репо задета изменением всегда, кроме частичной команды пакетов (`selects`): её
 * красный без имён вне выбранных пакетов ещё может быть старым — прогон базы, не дефект сразу (rr-l-01
 * e192c730). Задета обвязка или выбранной единицы нет в реестре — задето: сомнение не ослабляет шлюз.
 */
function inChangedClosure(input: CompositionInput, entry: Pair['entry'], unit: string): boolean {
  const { registry, changed } = input;
  if (unit !== WHOLE_REPO) return touches(closureOf(registry, unit), changed);
  if (!entry.selects || entry.selects.length === 0) return true;
  if (touches(registry.machinery, changed)) return true;
  return entry.selects.some(
    (u) => registry.units[u] === undefined || touches(closureOf(registry, u), changed),
  );
}

/**
 * Записи разряда `unit` того же ключа для перепрогона неразобранного красного (`red/rerun.ts`):
 * подготовленные ядром; `after` — начатые после `rec`, `before` — красные до него.
 */
function rerunRecords(all: readonly CheckRecord[], key: CheckKey, rec: CheckRecord) {
  const own = all.filter(
    (r) => r.key === key && r.grade === 'unit' && r.origin === 'core' && r.envPrepared,
  );
  return {
    after: own.filter((r) => r.startedAt > rec.startedAt),
    before: own.filter((r) => r.startedAt < rec.startedAt && r.verdict.kind === 'fail'),
  };
}

function judge(pair: Pair, input: CompositionInput): Judged {
  const { entry, unit } = pair;
  const id = ref(entry.id, unit);
  const keyRow = input.keys.find((k) => k.checkId === entry.id && k.unit === unit);
  // Ключ не посчитан или неизвестен — сомнение → прогон (04:55).
  if (!keyRow || !('value' in keyRow.key))
    return { run: { checkId: entry.id, unit, grade: 'unit' } };
  const key = keyRow.key.value;
  const all = input.records[key] ?? [];
  // Вердикт по ВСЕМ записям единицы с вердиктом (красный сеанса тоже красный), зелёный — только тот,
  // что может войти в итог; «последний побеждает» спрятал бы красный за случайным зелёным.
  const kv = keyVerdict(
    all.filter((r) => r.key === key && r.grade === 'unit' && r.verdict.kind !== 'no-verdict'),
  );
  // Красный без имён вне изменения, за которым пришёл зелёный того же дерева, — перепрогон уже был:
  // повторять по именам нечего, его слово решает класс (`red/rerun.ts`), не повтор.
  const unnamedAfterRerun =
    kv.kind === 'flaky-unresolved' &&
    kv.record.failing.length === 0 &&
    !inChangedClosure(input, entry, unit);
  if (kv.kind === 'flaky-unresolved' && retryable(entry) && !unnamedAfterRerun)
    return { run: { checkId: entry.id, unit, grade: 'retry' } };
  const pick = kv.kind === 'green' ? keyVerdict(all.filter((r) => composable(r, key, 'unit'))) : kv;
  const rec = pick.kind === 'none' ? undefined : pick.record;
  // Красный, что в итог не входит (сеанс, неподготовленное окружение), — прогон ядра, не отказ по чужой записи.
  if (rec && !composable(rec, key, 'unit'))
    return { run: { checkId: entry.id, unit, grade: 'unit' } };
  if (!rec) {
    const last = latest(all.filter((r) => r.key === key && r.grade === 'unit'));
    // Узкая выборка не нашла ни одного теста — новый прогон с той же выборкой даст то же самое.
    if (last?.verdict.kind === 'no-verdict' && last.verdict.reason === 'selection')
      return {
        unmet: {
          code: 'selection-empty',
          subject: id,
          next: 'выборка тестов не совпала ни с одним тестом — поправьте имя теста в привязке и соберите итог снова',
        },
      };
    // Окружение или движок не дали вердикта — действие над окружением, не новый прогон по кругу.
    if (
      last?.verdict.kind === 'no-verdict' &&
      (last.verdict.reason === 'env' || last.verdict.reason === 'engine')
    )
      return {
        unmet: {
          code: 'service-env',
          subject: id,
          // Причина отказа запуска (программа не найдена, сервис не поднят) живёт в журнале записи —
          // запись названа, иначе человек чинит сервис, когда в PATH нет `pnpm`.
          next: `окружение: ${last.verdict.reason} — проверка не дала вердикта (запись ${last.id}, причина в её журнале: не найдена программа, не поднят сервис или движок); почините окружение и соберите итог снова`,
        },
      };
    return { run: { checkId: entry.id, unit, grade: 'unit' } };
  }
  const base: CompositionUnit = {
    checkId: entry.id,
    unit,
    key,
    recordId: rec.id,
    verdict: rec.verdict.kind,
    reused: rec.startedAt < input.since,
  };
  if (rec.verdict.kind === 'pass') return { unit: base };
  if (rec.verdict.kind === 'pass-flaky')
    return { unit: { ...base, redClass: 'flaky' }, flaky: true };
  const baseKey =
    keyRow.baseKey !== null && 'value' in keyRow.baseKey ? keyRow.baseKey.value : undefined;
  const baseRec =
    baseKey === undefined
      ? null
      : (latest((input.records[baseKey] ?? []).filter((r) => composable(r, baseKey, 'base'))) ??
        null);
  const red = classifyRed({
    final: rec,
    base: baseRec,
    inChangedClosure: inChangedClosure(input, entry, unit),
    changed: input.changed,
    quarantined: input.quarantine.filter((q) => q.checkId === entry.id),
    scenarioRequired: input.scenarioRequired.includes(entry.id),
    rerun: rerunRecords(all, key, rec),
    // Основной прогон — весь набор (ci:, F8): флаки доказывают и законченные прогоны того же ключа,
    // даже при повторе упавших по имени (F9 — его красный без итога раннера не повторить). Узкая
    // проверка с фильтром — по-прежнему только повтор упавших тестов.
    ...(entry.filter ? {} : { sameKeyRuns: all.filter((r) => composable(r, key, 'unit')) }),
    // F10: повторяемая проверка — дельта с базой идёт на повтор по имени до класса «дефект».
    // Повтор без вердикта тоже идёт в класс: его argv говорит, каких тестов просили (кусок умер — его
    // тесты просятся снова), а списки пусты и ничего не доказывают (`retriesAfter`).
    ...(retryable(entry)
      ? {
          retry: {
            runs: all.filter(
              (r) => r.key === key && r.origin === 'core' && r.envPrepared && r.grade === 'retry',
            ),
          },
        }
      : {}),
    // F12: повторы на дереве базы пишутся под ключом базы — дельта вне изменения подтверждается там,
    // прогоном файла теста; шаблон без файлов — правила нет. Повтор без вердикта тоже окончателен
    // (дефект с причиной), иначе он просился бы снова каждый круг.
    ...(retryable(entry) && baseKey !== undefined && fileRunEntry(entry) !== null
      ? {
          baseRetry: {
            runs: (input.records[baseKey] ?? []).filter(
              (r) =>
                r.key === baseKey && r.origin === 'core' && r.envPrepared && r.grade === 'retry',
            ),
          },
        }
      : {}),
  });
  if (red.kind === 'need-base') return { run: { checkId: entry.id, unit, grade: 'base' } };
  // Перепрогон без имён тестов (`tests: []`): разряд запроса `retry` несёт отметку до суда проверки
  // (`verifier/decide`: `deltaRetry`), запись ляжет разрядом `unit` под тем же ключом.
  if (red.kind === 'rerun-final')
    return { run: { checkId: entry.id, unit, grade: 'retry', retry: { of: rec.id, tests: [] } } };
  if (red.kind === 'retry' || red.kind === 'retry-base')
    return {
      run: {
        checkId: entry.id,
        unit,
        grade: 'retry',
        retry: {
          of: rec.id,
          tests: red.tests.map((t) => t.name),
          ...(red.kind === 'retry-base' ? { tree: 'base' as const } : {}),
        },
      },
    };
  if (red.kind === 'rerun') return { run: { checkId: entry.id, unit, grade: 'unit' } };
  const unitOut: CompositionUnit = { ...base, redClass: red.red };
  if (red.red === 'stale') return { unit: unitOut, stale: true };
  if (red.red === 'flaky') return { unit: unitOut, flaky: true };
  // Красное называет файлы строками ошибок: подпись говорит, где оно, и суд владения единицы деления
  // решает, чьё это (`bootstrap/conductor-wiring/caller-handover.ts`), а суд части — отложить ли.
  // Дефект по тестам — строки ошибок без файлов красных, общих с базой (`defectFiles`).
  const files =
    red.red !== 'defect'
      ? undefined
      : defectFiles(red.tests, rec, baseRec, input.changed, entry, input.registry.units);
  // Тест дефекта — первым внутри скобок: разбор подписи (`checkRefOf`, `gateRedItems`) читает до « (»,
  // а строку брифа режут по длине — имя теста остаётся в ней раньше файлов (rr-l-01 9f47).
  const lead = red.red === 'defect' ? leadOf(red.tests) : '';
  return {
    unit: unitOut,
    unmet: {
      code: red.red === 'defect' ? 'red-unchanged' : 'service-env',
      subject: `${id} (${red.red}: ${lead}${red.why})${files ? ` in ${filesText(files)}` : ''}`,
      next:
        red.red === 'defect'
          ? `шаг исправления: красный ${rec.id} не перепрогоняется, пока ключ единицы не сдвинется`
          : 'действие над окружением, не правка кода',
      ...(files ? { files } : {}),
    },
  };
}

function coverageGaps(input: CompositionInput): string[] {
  const sources = input.changed.filter(isCoverageSource);
  if (!('value' in input.covered)) return sources;
  const covered = new Set(input.covered.value);
  return sources.filter((f) => !covered.has(f));
}

/**
 * Изменённый код, над которым не стоит ни одна обязательная пара: вне каждого замыкания (опечатка в
 * пути единицы, скрипт вне единиц) и не обвязка при непустом наборе. Иначе итог «готово» без единого
 * прогона — публикация без доказательства.
 */
function unproven(input: CompositionInput, pairs: readonly Pair[]): string[] {
  const machinery = (path: string): boolean =>
    input.registry.machinery.some((p) => covers(p, path));
  return input.changed.filter(
    (path) =>
      isCodePath(path) &&
      !(pairs.length > 0 && machinery(path)) &&
      !pairs.some((p) => closureOf(input.registry, p.unit).some((c) => covers(c, path))),
  );
}

export function compose(input: CompositionInput): ComposeDecision {
  const all = requiredPairs(input);
  const plan = partPlan(input, all);
  const pairs = plan ? plan.required : all;
  const raw = pairs.map((pair) => judge(pair, input));
  const part = plan ? settlePart(plan, pairs, raw, input.changed) : null;
  const judged = part ? part.judged : raw;
  const runs = judged.flatMap((j) => (j.run ? [j.run] : []));
  const unmet = judged.flatMap((j) => (j.unmet ? [j.unmet] : []));
  const orphans = unproven(input, plan ? [...pairs, ...plan.deferred.map((d) => d.pair)] : pairs);
  // Прогон этого не починит — условие в отказ сразу, вместе с прочими (P03).
  if (orphans.length > 0)
    unmet.push({
      code: 'unit-unknown',
      subject: orphans.join(', '),
      next: 'изменённый код вне всех единиц реестра — добавьте единицу или проверку всего репозитория, что его покрывает',
    });
  // Невыполненное окружение не ждёт прогонов: прогон его не починит, а отказ должен быть полным (P03).
  if (runs.length > 0 && unmet.length === 0)
    return {
      kind: 'run',
      units: runs,
      ...(part && part.held.length > 0 ? { held: part.held } : {}),
    };
  const gaps = coverageGaps(input);
  if (input.coverage === 'require' && gaps.length > 0)
    unmet.push({
      code: 'coverage-gap',
      subject: gaps.join(', '),
      next: 'привяжите кейс или тест, чей прогон касается файла',
    });
  for (const r of runs)
    unmet.push({
      code: 'record-missing',
      subject: ref(r.checkId, r.unit),
      next: `прогон разряда ${r.grade} после устранения остального`,
    });
  if (unmet.length > 0)
    return {
      kind: 'refuse',
      unmet,
      next: unmet
        .map((u) => u.next)
        .filter(unique)
        .join('; '),
    };
  const units = judged.flatMap((j) => (j.unit ? [j.unit] : []));
  return {
    kind: 'ready',
    compositionId: input.compositionId,
    units,
    flaky: judged.flatMap((j) => (j.flaky && j.unit ? [ref(j.unit.checkId, j.unit.unit)] : [])),
    stale: judged.flatMap((j) => (j.stale && j.unit ? [ref(j.unit.checkId, j.unit.unit)] : [])),
    coverageGaps: gaps,
    unquarantine: unquarantineCandidates(input.quarantine).map((q) => q.test),
    ...(part && part.deferred.length > 0 ? { deferred: part.deferred } : {}),
  };
}

function unique(value: string, index: number, all: string[]): boolean {
  return all.indexOf(value) === index;
}
