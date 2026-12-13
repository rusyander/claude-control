import type { DenySet, SubagentModelEnv } from '../../adapters/adapter.types.ts';
import type { GuardConfig } from '../../platform/backend-guard.ts';

/** Маски с операциями — форма `grantRequired` и гранта задачи (06 §grantRequired). */
export interface GlobOps {
  globs: readonly string[];
  ops: readonly ('edit' | 'exec-db')[];
}

/** Типизированные факты, по которым решает `policy/permit` (06 §Session permissions). */
export interface PermitContext {
  /** Корень копии единицы (длинная настоящая форма). */
  copyRoot: string;
  /** Свои пути единицы от корня копии; пусто — вся копия своя (одиночная задача). */
  ownedPaths: readonly string[];
  /** Запреты платформы: инструменты MCP, префиксы argv публикации. */
  deny: DenySet;
  /** Дом ядра и файлы токенов: ни чтения, ни правки, человек этого не разрешает. */
  platformPaths: readonly string[];
  /** Файлы, где профиль нашёл постоянный адрес сервиса: чтение — точка человека 3. */
  endpointSources: readonly string[];
  grantRequired: readonly GlobOps[];
  /** Гранты ЭТОЙ задачи (живое решение человека; в следующую задачу не переходят). */
  grants: readonly GlobOps[];
  /**
   * Что читается вне копии (F-87). Нет поля — только копия: чтение вне неё отказывается, а не
   * разрешается молча. Собирает `buildReadScope` (`read-scope-build.ts`).
   */
  readScope?: ReadScope;
  /**
   * Режим навыков человека в сеансе (06:115). Нет поля — фактов слоя нет: вызов навыка
   * отказывается, как до этапа 7.
   */
  layer?: { skills: 'on' | 'off' };
  /**
   * Защита бэкенда, которую человек поставил в проект (`.claude/backend-guard.json`), — правила
   * чата: объединение увиденных в нём и файла сейчас (`bootstrap/session-road/permit-sources.ts`,
   * читается на каждом вызове); `null` — защиты не было и нет. Нет поля — защиты нет и текст
   * команды не читается (P04). Попадание держит вызов пунктом 3 (`guard-hold.ts`).
   */
  backendGuard?: () => GuardConfig | null;
  /**
   * Подагенты CLI (06:124, G5): пущены ли (`caps.subagentHooks` доказан), потолок модели и ранг
   * модели вызова — «правила модели человека только понижают». Нет поля — подагент отказывается.
   */
  subagents?: {
    allowed: boolean;
    /**
     * Ранг потолка: потолок задачи, иначе названная модель сеанса (03:147 — модель человека и есть
     * потолок). `null` — ранга нет: потолок не назван или не на лестнице.
     */
    ceilingRank: number | null;
    /**
     * Потолок не назван (сеанс на модели CLI по умолчанию): модель, которую CLI сам назвал для ЭТОГО
     * сеанса (`sessions[id].modelServed` журнала), и её ранг — читается в момент суда, имя приходит
     * после старта. `null` — CLI ещё ничего не назвал. Нет поля — потолок назван (`ceilingRank`).
     */
    reportedCeiling?(): { model: string; rank: number | null } | null;
    /**
     * Потолок так и не известен (не назван, CLI не назвал или имени нет на лестнице): `true` — чат
     * без потолка задачи пускает названную модель с рангом, причина говорит, что потолка нет;
     * нет или `false` — отказ `subagent-model-unknown` (единица задачи).
     */
    openWithoutCeiling?: boolean;
    /** Ранг модели по имени; `null` — модель неизвестна реестру. */
    modelRank(model: string): number | null;
    /**
     * Модель определения подагента из описи слоя (`agents[].model`): `'inherit'` — определение само
     * велит модель сеанса (простое окружение не действует, `_FORCE` действует); `null` — строки
     * `model:` нет или определения нет — модель из окружения (`subagentEnv`), иначе модель сеанса.
     * Агента нет в описи — строка встроенного агента CLI (`CliAdapter.builtInAgentModels`). Нет
     * поля — определений не знаем.
     *
     * Порядок CLI (Claude Code 2.1.322): модель вызова > модель определения (кроме `inherit`) >
     * `CLAUDE_CODE_SUBAGENT_MODEL` > модель сеанса; `_FORCE` снимает вызов и определение (и
     * `inherit`) — судится модель окружения.
     */
    definitionModel?(subagentType: string): string | null;
    /**
     * Окружение выбора модели подагента сеанса (`CliAdapter.subagentModelEnv`), читается в момент
     * суда. `null` — не прочлось или управляемые настройки не дают однозначного ответа: подагент
     * отказывается и при модели вызова (скрытый `_FORCE` её снял бы). Нет поля — окружения
     * такого у CLI нет, подагент без модели вызова и определения идёт на модели сеанса.
     */
    subagentEnv?(): SubagentModelEnv | null;
    /**
     * Маршрут сеанса знает только модель аренды (`aliasesToLeaseModel`, F-36). `true` — сама модель
     * аренды или любое написание ступени, которое привязка направила в неё (`CliAdapter.aliasedRungs`:
     * нижний регистр, `opusplan`, с `[1m]` и без; судья сводит регистр и пробелы по краям сам):
     * подагент идёт на модели сеанса, ранг не судится. `false` — имени сервер не знает (полный id
     * Claude, чужая модель):
     * отказ `subagent-model-unknown`, а не 404 посреди хода. Нет поля — названная модель судится
     * рангом против потолка.
     */
    servedAsSession?(model: string): boolean;
    /**
     * Запрет правки и оболочки держится и внутри подагента (проба L Q5: `--disallowedTools` и
     * вопрос права у подагента Claude). Нет или `false` — на шаге только для чтения подагент отказан.
     */
    readOnlyHolds?: boolean;
    /**
     * Сеанс единицы задачи под ведением (этап 11, P141): работник ведущего — подагента не зовёт,
     * дробит работу ведущий. Сеанс чата под это не попадает. Нет или `false` — правила нет.
     */
    leadWorker?: boolean;
  };
  /**
   * Границы сеанса от вызывающего (`task.created.session.scope`, этап 10 F6): правка — только под
   * масками `edit` от корня, команды с префиксом argv из `denyCommands` — отказ. Нет поля — границ
   * сверх платформы нет. Перенос гейта прежнего прогона тестов панели (`decidePermission`).
   */
  scope?: {
    edit: readonly string[];
    denyCommands: readonly (readonly string[])[];
  };
}

/** Где CLI хранит сохранённый вывод инструментов разговора `conversationId` (`ReadLayer.spill`). */
export interface SessionSpill {
  /** Хранилище разговоров CLI (абсолютный путь). */
  store: string;
  /** Id разговора CLI — один сегмент пути. */
  conversationId: string;
  /** Имя каталога вывода внутри папки разговора. */
  dir: string;
}

/** Область чтения сеанса вне копии (06 §Session permissions, решение владельца F-87). */
export interface ReadScope {
  /** Кеши зависимостей и инструменты (`platform/toolchain-roots.ts`), каталоги слоя CLI. */
  roots: readonly string[];
  /**
   * Расширение человека для проекта: только из конфига ядра или команды человека — никогда из
   * файлов репозитория и не инструментом модели. Несводимая запись ничего не открывает.
   */
  human: readonly string[];
  /**
   * Временный каталог сеанса (TMPDIR CLI): читается, даже если лежит в доме ядра, — но только
   * пока в нём самом нет пути платформы.
   */
  ownTemp?: string;
  /**
   * Копии вложений человека этой задачи (s10 G11): каталог в доме ядра, читается — на тех же
   * условиях, что `ownTemp`: только пока в нём самом нет пути платформы.
   */
  attachments?: string;
  /**
   * Вывод инструмента, который CLI сохранил сам (`ReadLayer.spill`): открыт только
   * `<store>/<одна папка>/<conversationId>/<dir>/` и на условиях `ownTemp`.
   */
  spill?: SessionSpill;
  /** Файлы учётных данных CLI: закрыты и внутри разрешённого каталога, и для оболочки. */
  credentials: readonly string[];
  /** Бюджет обхода ссылок под корнем поиска (записей); нет — `LINK_SCAN_BUDGET` платформы. */
  scanBudget?: number;
}

/** Входы чистого сборщика области чтения: каждый факт — от своего владельца. */
export interface ReadScopeInput {
  /** Корень копии: от него разрешаются относительные записи человека. */
  copyRoot: string;
  /** Временный каталог сеанса (тот, что получил CLI как TMPDIR/TEMP/TMP). */
  sessionTemp?: string;
  /** Каталог копий вложений задачи (`conductor/attachments`) — факт задачи. */
  taskAttachments?: string;
  /** Сохранённый вывод инструмента разговора: место — факт переходника, id разговора — запуска. */
  sessionSpill?: SessionSpill;
  /** Каталоги слоя CLI только для чтения и его файлы учётных данных — факты переходника. */
  layer: { dirs: readonly string[]; credentials: readonly string[] };
  /** Корни кешей и инструментов — факты платформы (`toolchainReadRoots`). */
  toolchainRoots: readonly string[];
  /** Список человека (конфиг ядра / команда человека). */
  humanAllow: readonly string[];
}

/** Запись, которую сборщик не принял, и почему (человеку — в ответ на его команду). */
export interface ReadScopeRefusal {
  entry: string;
  reason: string;
}

export type PermitRefusal =
  /** Правка вне копии; чтение вне копии и вне области чтения (`readScope`, F-87). */
  | 'outside-copy'
  /** Файл учётных данных CLI (или поиск над ним) — чтением и словом команды (F-87). */
  | 'credential-path'
  | 'denied-tool'
  /** Инструмент записи (или не доказанного чтения) сервера форжа человека — `forge-mcp-read-only`. */
  | 'forge-mcp-write'
  | 'platform-step'
  | 'platform-path'
  | 'endpoint-source'
  | 'grant-required'
  | 'read-only-step'
  | 'git-internals'
  /** Правка `<копия>/.claude/**`: настройки и хуки CLI — граница права сессии (F-12). */
  | 'cli-config'
  /** Правка под путём из `deny.editPaths` сеанса — того же списка, что получил оверлей CLI. */
  | 'denied-path'
  /** Команда, которую разбор не прошёл до конца или которая может оказаться публикацией. */
  | 'publish-unknown'
  /** Навык человека, когда навыки сеанса выключены (или фактов слоя нет). */
  | 'skills-off'
  /** Подагент, когда проба не доказала, что хук ядра и запреты держатся внутри него (G5). */
  | 'subagent-unproven'
  /** Модель подагента выше потолка: правила модели человека только понижают (06:124). */
  | 'model-above-ceiling'
  /** Ранг модели подагента или потолка неизвестен — сравнить нечем, отказ с именем (F25). */
  | 'subagent-model-unknown'
  /** Подагент из сеанса единицы под ведением (этап 11, P141): работу дробит ведущий. */
  | 'lead-worker'
  /** Правка вне `scope.edit` сеанса (этап 10, F6). */
  | 'outside-scope'
  /** Команда с префиксом из `scope.denyCommands` сеанса (этап 10, F6). */
  | 'scope-command'
  /** Вызов, который узнала защита бэкенда проекта: решает человек, пункт 3 (`guard-hold.ts`). */
  | 'backend-guard'
  | 'unknown-action';

export type PermitDecision =
  | {
      allow: true;
      signal: 'ownership' | null;
      reason: string;
      /**
       * Разрешение защиты бэкенда — один запуск: вопрос, чей ответ «allow» этим вызовом израсходован
       * (`permit-point.ts`). Строка решения несёт его, свёртка журнала помечает вопрос.
       */
      spends?: string;
      /**
       * Вызов, который израсходовал один запуск (`GuardHold.bareHash`): второй дороге тот же id
       * вызова CLI открывает только этот вызов, а не любой узнанный в шаге.
       */
      spendsCall?: string;
    }
  | {
      allow: false;
      code: PermitRefusal;
      reason: string;
      humanPoint: 3 | 5 | null;
      /**
       * Защита бэкенда узнала вызов: первое правило и все попадания (карточке), ключ вопроса — хеш
       * всего вызова с папкой (`permitDedupe`), текст вызова для человека и папка.
       */
      guard?: GuardHold;
    };

/** Вызов CLI, как его знает дорога права: вход переходника и папка хука (`null` — не названа). */
export interface PermitCall {
  input: unknown;
  cwd?: string | null;
}

/** Попадание защиты бэкенда в разрешённый вызов: из него судья права делает пункт 3. */
export type GuardFinding = { guard: GuardHold; reason: string };

/**
 * Вызов, который держит защита бэкенда (`guard-hold.ts`). Тип, а не интерфейс: решение пишется в
 * журнал как JSON, а интерфейс TypeScript под JSON-тип не подходит.
 */
export type GuardHold = {
  rule: string;
  match: string;
  hits: { rule: string; match: string }[];
  callHash: string;
  /**
   * Хеш того же вызова без папки: сервер права Claude папки не знает, а израсходованный запуск
   * обе дороги сверяют по id вызова И по этому хешу (`permit-point.ts`).
   */
  bareHash: string;
  /** Текст вызова целиком; сверх предела строки журнала — начало и конец с названным пропуском. */
  call: string;
  /** Папка, где вызов исполнится, если CLI её назвал (`cwd` хука); `null` — не назвал. */
  cwd: string | null;
};

/** Кодек вопроса о праве — факт CLI, живёт у переходника (`CliAdapter.permitCodec`). */
export type { PermitCodec } from '../../adapters/adapter.types.ts';
