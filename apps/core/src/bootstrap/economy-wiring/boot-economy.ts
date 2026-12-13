import { dirname } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { isSecretName, SECRET_MASK } from '@agentdeck/dlp/secret-mask';
import type { AdapterRegistry } from '../../adapters/index.ts';
import { reviewBaseOf, unitCopyOf } from '../../conductor/copy/index.ts';
import type { RunEconomy } from '../../conductor/run/run.types.ts';
import type { PackFile, ReviewPackInput } from '../../context/review-pack/index.ts';
import { reviewInputsOf } from '../../context/review-pack/index.ts';
import type { Capability } from '@agentdeck/contracts/core/capability';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { capabilityOf } from '../../economy/capability/index.ts';
import { learnedPathsFor, readLearned, type LearnedTable } from '../../economy/learned/index.ts';
import type { TierCapture } from '../../economy/tier-capture.types.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import type { WindowBook } from '../../economy/window/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { readCoreConfig } from '../../platform/core-config/read.ts';
import { diffFileOf, diffUnit } from '../../platform/git.ts';
import { homeDir } from '../../platform/os-kind.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import type { RouteRegistry } from '../../routes/registry.ts';
import type { SessionTokens } from '../../policy/session-tokens/session-tokens.ts';
import type { Note } from '../boot/boot.types.ts';
import { journaledSessionDir } from '../conductor-wiring/session-start.ts';
import { dlpSecretMask } from '../secret-mask.ts';
import type { SessionKeyBook } from '../session-keys.ts';
import { copyProfileDeps } from '../verifier-wiring/queue.ts';
import { registryOf } from '../../verifier/profile/index.ts';
import type { ContextWiring } from './context.ts';
import { createRunEconomy } from './continuation.ts';
import { laddersOf } from './ladders.ts';
import { checkRegistryCache, type CheckRegistryPort } from './piece-facts.ts';
import { delegateRefusalsOf, routeCapabilitiesOf } from './route-capabilities.ts';
import { capabilitiesOf } from './capabilities.ts';
import { capabilityRowsOf } from './delegation-facts.ts';
import { learnedRaiseFor } from './routing-facts.ts';
import { createTierCaptureSink } from './tier-capture-sink.ts';

/**
 * Экономика исполнителя в сборе (этап 5, W): `boot.ts` строит её один раз — та же книга окон, что
 * у крана потока и `/v1/health` (G7), та же проводка контекста, что у крана (дрейф первого хода),
 * одно выученное на ядро (его же берёт оценка деления, `history`). Здесь только чтения фактов:
 * секреты сеанса, транскрипт, вход пакета ревью; судьи — у владельцев.
 */

export interface BootEconomyDeps {
  /** Каталог задач дома ядра: выученное читается по законченным журналам рядом с кэшем. */
  tasksDir: string;
  windows: WindowBook;
  context: ContextWiring;
  adapters: AdapterRegistry;
  sessionTokens: SessionTokens;
  /** Пин окружения CLI — тот же, с которым исполнитель запускает сессию. */
  pin: () => Record<string, string>;
  /** Ключи маршрута, прочитанные дорогой для сеанса (P61); нет — только пин и токен. */
  keys?: Pick<SessionKeyBook, 'valuesOf'>;
  /**
   * Активный контур панели (уровень 1) — вход суда `tier`, читается на каждый шаг (s10 G7: смена
   * режима доходит без перезапуска); нет или `undefined` — набор задачи как есть.
   */
  contour?: () => ContourPolicy | undefined;
  /** Окно маршрута × модели — книга окон загрузки (`route-windows.ts`), та же у наблюдателя. */
  windowOf?: (routeId: string, model: string | null) => number | null;
  /** Модели маршрута — та же книга (`route-windows.ts`): варианты клика суда `tier`. */
  servedModels?: (routeId: string) => readonly string[] | null;
  /** Чтения книги окон дочитаны (`RouteWindows.settled`): исполнитель ждёт их до первого суда задачи (F-123). */
  settled?: () => Promise<void>;
  /** Версия CLI, какой дорога отдала последней по переходнику (`RunEconomyDeps.roadVersion`, F-59). */
  roadVersion?: (adapterId: string) => string | undefined;
  /** Место карты маршрута занято (этап 18, S5): делегат на нём пропускается, шаг не ждёт. */
  slotHeld?: (routeId: string) => boolean;
  /** Реестр маршрутов ядра (живой, s10 G7) — вход суда `tier`: снятый маршрут не выбирается. */
  routes?: () => RouteRegistry;
  now?: () => number;
  /** Журнал ядра: сбой записи снятых входов суда назван здесь один раз (этап 13, P205). */
  note?: Note;
  /** Домашний каталог для замены в снятых входах; нет — `homeDir()` из `platform/` (P51). */
  home?: string;
}

export interface BootEconomy {
  run: RunEconomy;
  /** Значения секретов сеанса (P61) — бриф, пакет ревью, `unit_diff` и `check` маскируют их. */
  known(taskId: string, sessionId: string): readonly string[];
  /** Перечитать выученное (оценка деления); прочитанное — и бюджету токенов исполнителя. */
  history(): Promise<LearnedTable | null>;
  /** Последнее прочитанное выученное без нового чтения (`null` — ещё не прочитано или истории нет). */
  learned(): LearnedTable | null;
  /**
   * Лестницы переходников загрузки — один источник: их судит `tier` каждого шага, ими же
   * загрузка ранжирует модели правки человека (`set-model`).
   */
  ladders: Readonly<Record<string, TierLadder>>;
  /** Реестр проверок репозитория — последнее прочитанное; им же сверяется `check` инструмента `hand_off`. */
  checkRegistry: CheckRegistryPort;
  /**
   * Снятие входов суда `tier` (этап 13, P205): есть, только если при запуске ядра в настройке
   * `proof.captureTierInputs: true`; его же получают доска, команды и вопрос «ask».
   */
  tierCapture?: TierCapture;
}

/**
 * Включено ли снятие входов суда: читается один раз при запуске ядра (смена — с перезапуском).
 * Нечитаемая настройка — выключено: доказательная запись не включается догадкой.
 */
export function captureTierInputsOn(coreHome: string): boolean {
  const read = readCoreConfig(layoutOf(coreHome));
  return 'value' in read && read.value.doc.proof?.captureTierInputs === true;
}

/** Короче — не секрет, а совпадение: маска по значению съела бы обычные слова диффа. */
const MIN_KNOWN = 8;

/** Выученное старше этого перечитывается в фоне при суде шага (подъём по обучению, F1). */
const LEARNED_REFRESH_MS = 60_000;

/**
 * Секреты окружения сеанса: токен шага, который дорога кладёт в окружение CLI, значения пина
 * под секретным именем и ключи маршрута, которые дорога прочитала для сеанса (`routeKeys`,
 * книга `session-keys.ts`) — под любым именем: `LLAMA_ACCESS` секретом по имени не выглядит.
 */
export function sessionKnown(
  tokens: Pick<SessionTokens, 'mint'>,
  pin: Record<string, string>,
  taskId: string,
  sessionId: string,
  routeKeys: readonly string[] = [],
): string[] {
  const out = new Set<string>();
  try {
    out.add(tokens.mint({ taskId, sessionId }));
  } catch {
    // Не UUIDv7 (псевдозадача) — токена сеанса у неё нет.
  }
  for (const [name, value] of Object.entries(pin))
    if (isSecretName(name) && value.length >= MIN_KNOWN) out.add(value);
  for (const value of routeKeys) if (value.length >= MIN_KNOWN) out.add(value);
  return [...out];
}

/**
 * Запас мерки брифа до запуска: значения пина не короче `MIN_KNOWN` и короче маски — под любым
 * именем. Какие из них станут ключами маршрута сеанса, до запуска не известно (книга ключей
 * пишется по id сеанса), а бриф сессии их замаскирует, удлинив каждое вхождение до 18 байт. Длинные
 * значения маска только укорачивает — в запас не идут: мерка выходит лишь больше настоящей.
 */
export function shortPinValues(pin: Record<string, string>): string[] {
  const maskBytes = Buffer.byteLength(SECRET_MASK, 'utf8');
  const out = new Set<string>();
  for (const value of Object.values(pin))
    if (value.length >= MIN_KNOWN && Buffer.byteLength(value, 'utf8') < maskBytes) out.add(value);
  return [...out];
}

/**
 * Страж среза брифа: все значения пина не короче `MIN_KNOWN`, любой длины и под любым именем. Ключ
 * маршрута длиннее маски в запас не идёт (маска его укорачивает), но срез посреди него оставил бы
 * начало открытым — бриф сессии маскирует только целое значение.
 */
export function pinValues(pin: Record<string, string>): string[] {
  return [...new Set(Object.values(pin).filter((value) => value.length >= MIN_KNOWN))];
}

/** Числа файла диффа из его тела: строк `+`/`-` без заголовков, двоичный — по пометке git. */
function packFileOf(path: string, body: Fact<string>): PackFile {
  if (!('value' in body)) return { path, added: 0, deleted: 0, binary: false, diff: null };
  let added = 0;
  let deleted = 0;
  for (const line of body.value.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deleted += 1;
  }
  const binary = /^Binary files /m.test(body.value);
  return { path, added, deleted, binary, diff: binary ? null : body.value };
}

/**
 * Вход пакета ревью единицы: дифф копии от закреплённой при создании базы (sha, не имя ветки —
 * ушедшая вперёд ветка подмешала бы ревьюеру чужие коммиты), требования и записи из свёртки.
 */
export async function unitReviewInput(
  task: LiveTask,
  unitId: string,
): Promise<Omit<ReviewPackInput, 'known'> | null> {
  const copy = unitCopyOf(task, unitId);
  // Ревью MR по ссылке — от общего предка с целевой веткой (этап 10, F8), остальное — приколотая база.
  const base = reviewBaseOf(task, unitId);
  if (!copy || !base) return null;
  const changed = await diffUnit(copy.dir, base);
  if (!('value' in changed)) return null;
  const files = await Promise.all(
    changed.value.map(async (path) => packFileOf(path, await diffFileOf(copy.dir, base, path))),
  );
  return { unitId, baseRef: base, files, ...reviewInputsOf(task.state, unitId) };
}

/**
 * Резолвер класса пробы: `CapabilityResolver` выученного плюс необязательный репозиторий пробы
 * (`LearnedKey.project`) — класс по строкам проекта, как у суда `tier` (F-147, F-164).
 */
type ProbeCapabilityResolver = (
  adapter: string,
  route: string,
  model: string | null,
  project?: string | null,
) => Capability;

/** Разделы настройки ядра, нужные экономике. */
type ConfigSections = Pick<ConfigView['doc'], 'lead' | 'routes'>;

/**
 * Класс модели по НЫНЕШНЕЙ таблице (те же факты и те же строки классов, что у суда `tier`): по нему
 * `readLearned` выводит класс проб без записанного — пробы потолка и пониженные идут в совокупность
 * класса (F-39). Разделы настройки читаются лениво, один раз на резолвер (F-58); строки человека —
 * действующие для репозитория пробы (`capabilityRowsOf`, как у суда: проект поверх машины, F-147).
 * Вид маршрута — из реестра, а не из префикса записанного id (P108): маршрута нет в реестре —
 * фактов поставщика нет, как у суда маршрута.
 */
export function capabilityResolverOf(
  sections: () => ConfigSections,
  deps: Pick<BootEconomyDeps, 'adapters' | 'routes'>,
): ProbeCapabilityResolver {
  let snapshot: {
    declared: ReturnType<typeof routeCapabilitiesOf>;
    lead: ConfigSections['lead'];
    provider: ReturnType<typeof capabilitiesOf>;
  } | null = null;
  return (adapter, route, model, project = null) => {
    snapshot ??= (() => {
      const read = sections();
      return {
        declared: routeCapabilitiesOf(read.routes),
        lead: read.lead,
        provider: capabilitiesOf(deps.adapters),
      };
    })();
    const kind = deps.routes?.().get(route)?.kind;
    const facts =
      kind === 'cli-login' || kind === 'api-key' ? snapshot.provider[adapter] : undefined;
    const declared = snapshot.declared[route];
    const rows = capabilityRowsOf(snapshot.lead, project);
    return capabilityOf({
      adapter,
      routeId: route,
      model,
      ...(facts ? { provider: facts } : {}),
      ...(declared ? { route: declared } : {}),
      ...(rows.length > 0 ? { machine: rows } : {}),
    }).capability;
  };
}

export function bootEconomy(deps: BootEconomyDeps): BootEconomy {
  const now = deps.now ?? Date.now;
  let learned: LearnedTable | null = null;
  // Последняя прочитанная таблица — для подъёма по обучению: сбой чтения каталога задач не
  // снимает заработанный подъём (P140: автоматического понижения нет), суд идёт по ней.
  let lastRead: LearnedTable | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let reading = false;
  const history = async (): Promise<LearnedTable | null> => {
    readAt = now();
    // Один резолвер на проход: настройка читается один раз и только если нашлась проба без класса.
    const got = await readLearned(learnedPathsFor(deps.tasksDir), {
      capabilityOf: capabilityResolverOf(sections, deps),
    });
    learned = 'value' in got ? got.value : null;
    if (learned) lastRead = learned;
    return learned;
  };
  // Подъём по обучению судит по прочитанному; старше минуты — перечитать в фоне (F1: задача,
  // законченная после запуска ядра, учит следующую без перезапуска).
  const refresh = (): void => {
    if (reading || now() - readAt < LEARNED_REFRESH_MS) return;
    reading = true;
    void history()
      .catch(() => undefined)
      .finally(() => {
        reading = false;
      });
  };
  // Настройка ядра: разделы ведущего и маршрутов читаются ОДНИМ чтением. Не читается (`unknown`) —
  // остаётся прочитанное прошлым проходом, как значение загрузки раньше (F-239); файла нет или он
  // читается — действует то, что в нём.
  let held: ConfigSections = {};
  const sections = (): ConfigSections => {
    const read = readCoreConfig(layoutOf(dirname(deps.tasksDir)));
    if ('value' in read) held = { lead: read.value.doc.lead, routes: read.value.doc.routes };
    else if ('absent' in read) held = {};
    return held;
  };
  const leadSection = () => sections().lead;
  const routesSection = () => sections().routes;
  const known = (taskId: string, sessionId: string): readonly string[] => {
    const pin = deps.pin();
    const routeKeys = deps.keys?.valuesOf(sessionId, pin) ?? [];
    return sessionKnown(deps.sessionTokens, pin, taskId, sessionId, routeKeys);
  };
  // Первое чтение — в фоне: бюджет токенов до него судит по приору, как без истории.
  void history().catch(() => undefined);
  const ladders = laddersOf(deps.adapters);
  const coreHome = dirname(deps.tasksDir);
  const tierCapture = captureTierInputsOn(coreHome)
    ? createTierCaptureSink({
        logsDir: layoutOf(coreHome).logs,
        coreHome,
        home: deps.home ?? homeDir(),
        mask: dlpSecretMask,
        ...(deps.note ? { note: deps.note } : {}),
        now,
      })
    : undefined;
  const routesOf = deps.routes;
  // Один порт на суд `delegate` и на `hand_off` (проверка вызова сверяется с тем же реестром).
  const checkRegistry = checkRegistryCache(
    () => (repo) => registryOf(repo, copyProfileDeps(layoutOf(coreHome).profiles)),
  );
  const run = createRunEconomy({
    ladders,
    // Классы способности (этап 18) — данными из фактов поставщика, как лестницы.
    capabilities: capabilitiesOf(deps.adapters),
    // Классы, названные конфигом маршрутов (своя модель, сервер человека, заглушка) — на каждый
    // проход суда: правка класса доходит без перезапуска ядра (F-40, F-213).
    routeCapabilities: () => routeCapabilitiesOf(routesSection()),
    // Пары переходник × маршрут, которым `compat` откажет при любой модели (этап 18, P199/P230):
    // делегат на них снят до выбора и назван — иначе вердикт `delegate` вёл бы к сеансу, который не
    // стартует. Реестр маршрутов живой, поэтому карта строится заново на каждый проход суда.
    ...(routesOf
      ? { refusedBy: () => delegateRefusalsOf(deps.adapters.all(), routesOf().list()) }
      : {}),
    ...(tierCapture ? { tierCapture } : {}),
    windows: deps.windows,
    now,
    ...(deps.contour ? { contour: deps.contour } : {}),
    context: deps.context,
    known,
    reserved: () => shortPinValues(deps.pin()),
    guarded: () => pinValues(deps.pin()),
    reviewPack: unitReviewInput,
    learned: () => learned,
    resumes: (adapter) => deps.adapters.get(adapter)?.caps.resume === true,
    transcriptPresent: (adapter, conversationId, where) =>
      deps.adapters
        .get(adapter)
        ?.transcriptPresent?.(
          deps.pin(),
          conversationId,
          journaledSessionDir(where.task, where.sessionId),
        ),
    ...(deps.windowOf ? { windowOf: deps.windowOf } : {}),
    ...(deps.servedModels ? { servedModels: deps.servedModels } : {}),
    ...(deps.settled ? { settled: deps.settled } : {}),
    ...(deps.roadVersion ? { roadVersion: deps.roadVersion } : {}),
    ...(deps.slotHeld ? { slotHeld: deps.slotHeld } : {}),
    ...(deps.routes ? { routes: deps.routes } : {}),
    // Раздел ведущего — на каждый шаг, как у распределителя мест: правка доходит без перезапуска.
    facts: {
      leadSection,
      learnedRaise: learnedRaiseFor({ table: () => lastRead, leadSection, refresh }),
      // Реестр проверок для суда `delegate` (P221): покрытие куска — замыкание его проверки по
      // реестру. Порт отвечает последним прочитанным, чтение профиля идёт в фоне.
      checkRegistry,
    },
  });
  return {
    run,
    known,
    checkRegistry,
    history,
    learned: () => learned,
    ladders,
    ...(tierCapture ? { tierCapture } : {}),
  };
}
