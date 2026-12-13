import { liveGrants } from '../../conductor/human/permit-point.ts';
import { readHumanLedger } from '../../conductor/human/ledger.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import {
  backendGuardLookup,
  keptGuardRules,
  sameGuard,
  unionGuard,
  type GuardConfig,
  type KeptGuardRules,
} from '../../platform/backend-guard.ts';
import { listEnvFilesSync } from '../../platform/env-files.ts';
import { readCoreConfig, sectionProblem } from '../../platform/core-config/read.ts';
import { homeDir } from '../../platform/os-kind.ts';
import { pathKey } from '../../platform/paths.ts';
import { readBytesSync } from '../../platform/safe-io/files.ts';
import type { GlobOps, PermitContext } from '../../policy/permit/permit.types.ts';
import { classifyEnv, isCopyEnvFile, parseEnvText } from '../../verifier/env/index.ts';
import { enterDir } from '../../verifier/profile/inputs.ts';

/**
 * Факты пунктов человека 3 и 5 для права сессии (06 §grantRequired, §Human points; P130): без них
 * судья права не отказывает ни правкой под `grantRequired`, ни чтением источника адреса сервиса,
 * и пункт человека в настоящем прогоне не поднимается.
 *
 * - `grantRequired` — из конфига ядра, как список чтения (`read-allow.ts`): `config.json` →
 *   `grantRequired: [{project: "<путь репозитория>", globs: [...], ops: [...]}]`, только записи
 *   исходного репозитория шага. Пишет его API ядра (фаза 7); файлы репозитория и модель — никогда.
 * - `grants` — гранты ЭТОЙ задачи из журнала по ключу репозитория единицы; грант посреди шага
 *   подбирает судья на отказе (`judgeWithGrants`), здесь — данные до запуска и после перезапуска.
 * - `endpointSources` — файлы окружения с адресом сервиса, который ядро не подменило своим:
 *   в исходном репозитории — любой такой файл (контейнеров ядра там нет, каждый адрес настоящий),
 *   в копии — файл с удалённым адресом (локальные адреса копии ядро переписало на свои контейнеры
 *   или убрало, P84). Нечитаемый файл окружения — источник: что в нём, не известно.
 */

export interface PermitSourcesOutcome {
  grantRequired: GlobOps[];
  grants: PermitContext['grants'];
  endpointSources: string[];
  /** Защита бэкенда проекта: копия, затем исходный репозиторий (`platform/backend-guard.ts`). */
  backendGuard: NonNullable<PermitContext['backendGuard']>;
  /** Что не прочитано — называется сигналом дороги, область не расширяется. */
  problems: { subject: string; why: string }[];
}

/** Обход ограничен: входы окружения глубже не живут, а обход дорожает на каждом запуске. */
const MAX_DEPTH = 4;
const MAX_ENTRIES = 20_000;

/**
 * Записи `grantRequired` исходного репозитория через единого читателя настройки. Кривая строка —
 * проблема с номером, а не тихий пропуск (она могла защищать этот репозиторий); годные строки
 * при этом действуют — читатель спасает раздел по строкам, одна кривая маска не снимает защиту
 * остальных. Правка мимо API (дрейф, G6) не действует: маски — из последней записи ядра.
 */
export function grantRequiredFor(
  configPath: string,
  repo: string | undefined,
): { entries: GlobOps[]; problem?: string } {
  if (repo === undefined) return { entries: [] };
  const read = readCoreConfig({ config: configPath });
  if ('absent' in read) return { entries: [] };
  if ('unknown' in read) return { entries: [], problem: `core config unreadable: ${read.unknown}` };
  const want = pathKey(repo);
  const entries: GlobOps[] = (read.value.doc.grantRequired ?? [])
    .filter((row) => pathKey(row.project) === want)
    .map((row) => ({ globs: row.globs, ops: row.ops }));
  const problem = sectionProblem(read.value, 'grantRequired');
  return problem ? { entries, problem } : { entries };
}

/** Файлы окружения под корнем (без образцов), обход как у профиля: без `node_modules`, `.git/…`. */
function envFilesUnder(root: string): { files: string[]; problem?: string } {
  return listEnvFilesSync(root, {
    isEnvFile: isCopyEnvFile,
    enterDir,
    maxDepth: MAX_DEPTH,
    maxEntries: MAX_ENTRIES,
  });
}

function holdsEndpoint(file: string, remoteOnly: boolean): boolean {
  const bytes = readBytesSync(file);
  if ('absent' in bytes) return false;
  if (!('value' in bytes)) return true;
  const sample = parseEnvText(bytes.value.toString('utf8')).map((r) => ({
    name: r.name,
    value: r.value,
  }));
  return classifyEnv(sample).some((v) => !remoteOnly || v.hostKind === 'remote');
}

export function endpointSourcesFor(
  copyRoot: string,
  sourceRepo: string | undefined,
): { sources: string[]; problems: { subject: string; why: string }[] } {
  const sources: string[] = [];
  const problems: { subject: string; why: string }[] = [];
  const roots: [string, boolean][] = [[copyRoot, true]];
  if (sourceRepo !== undefined && pathKey(sourceRepo) !== pathKey(copyRoot)) {
    roots.push([sourceRepo, false]);
  }
  for (const [root, remoteOnly] of roots) {
    const found = envFilesUnder(root);
    if (found.problem) problems.push({ subject: root, why: found.problem });
    for (const file of found.files) if (holdsEndpoint(file, remoteOnly)) sources.push(file);
  }
  return { sources, problems };
}

/**
 * Правила защиты бэкенда для чата шага: объединение увиденных в этом чате и файла сейчас. Модель
 * может переписать файл командой (exec судья права не держит), и без этого две команды снимали
 * защиту: «выключить правило» и затем то, что оно держало. Добавить правило посреди чата можно —
 * действует сразу. Увиденное пишется строкой решения права (`guardRules`), когда растёт, поэтому
 * перезапуск панели и ядра его не теряет.
 *
 * Новый чат того же репозитория начинает с правил, которые ядро уже видело у него (`kept` — запись
 * в доме ядра): файл, снесённый обходом в прошлом чате, правил не снимает. Ядро запись только
 * дописывает файлом сейчас; убрать правило — только настройками защиты в панели (сервер
 * перезаписывает запись) и затем новым чатом.
 */
export function chatGuardRules(
  task: Pick<LiveTask, 'append'>,
  stepId: string,
  live: () => GuardConfig | null,
  journalled: Record<string, Record<string, unknown>>,
  kept?: KeptGuardRules,
): () => GuardConfig | null {
  let seen: GuardConfig | null = (journalled[stepId] as GuardConfig | undefined) ?? null;
  const keptAtStart = kept?.read() ?? null;
  let stored = keptAtStart;
  return () => {
    const now = live();
    const merged = unionGuard(unionGuard(seen, keptAtStart), now);
    // Запись дописывается только тем, что файл добавил к ней: устаревшая память о записи
    // (человек сузил её в панели посреди чата) правил обратно не возвращает.
    if (kept && now && !sameGuard(unionGuard(stored, now), stored)) stored = kept.keep(now);
    if (merged && !sameGuard(merged, seen)) {
      task.append({
        kind: 'decision',
        actor: 'core',
        stepId,
        data: {
          decisionId: newId(),
          class: 'permit',
          inputs: [],
          facts: [],
          numbers: {},
          reasons: ['backend guard rules seen in this chat; removing one takes a new chat'],
          output: { guardRules: { ...merged } },
        },
      });
      seen = merged;
    }
    return merged;
  };
}

export function permitSourcesFor(
  task: LiveTask,
  where: {
    stepId: string;
    copyRoot: string;
    sourceRepo: string | undefined;
    config: string;
    /** Дом человека: сам он проектом не считается (`~/.claude` — настройки CLI). */
    home?: string;
    /** Дом ядра: там правила защиты, увиденные у репозитория (нет — только журнал и файл). */
    coreHome?: string;
  },
): PermitSourcesOutcome {
  const required = grantRequiredFor(where.config, where.sourceRepo);
  const ledger = readHumanLedger(task);
  const unitId = ledger.steps[where.stepId]?.unitId;
  const endpoints = endpointSourcesFor(where.copyRoot, where.sourceRepo);
  const guard = backendGuardLookup([where.copyRoot, where.sourceRepo], where.home ?? homeDir());
  // Ключ записи — исходный репозиторий (копии одной задачи и разных задач делят правила), а
  // чат на месте — его папка.
  const kept = where.coreHome
    ? keptGuardRules(where.coreHome, where.sourceRepo ?? where.copyRoot)
    : undefined;
  const backendGuard = chatGuardRules(task, where.stepId, guard.read, ledger.guardRules, kept);
  // Начало чата (и перезапуск): правила, что есть сейчас, записаны до первого вызова модели.
  backendGuard();
  return {
    grantRequired: required.entries,
    grants: unitId ? liveGrants(ledger, unitId) : [],
    endpointSources: endpoints.sources,
    backendGuard,
    problems: [
      ...(required.problem ? [{ subject: where.config, why: required.problem }] : []),
      ...endpoints.problems,
      ...(guard.problem ? [{ subject: 'backend-guard', why: guard.problem }] : []),
    ],
  };
}
