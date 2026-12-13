import {
  object,
  string,
  boolean,
  number,
  record,
  array,
  enum as zodEnum,
  type infer as Infer,
} from 'zod';
import { endpointProfileSchema } from './endpoints';
import { modelSources } from './models';
import { dlpSettingsSchema } from './dlp';
import { NOTIFY_EVENTS } from './integrations';
import { platformGatewaySettingsSchema, platformSchema } from './platform';
import { promptGateSettingsSchema } from './prompt-gate';
import { remoteAccessSettingsSchema } from './remote';

/**
 * Тариф за миллион токенов. Панель считает по нему справочную стоимость —
 * на подписке за токены не списывают, поэтому число означает «столько же
 * работы через API стоило бы вот столько».
 */
export const modelPricingSchema = object({
  input: number().nonnegative(),
  output: number().nonnegative(),
  cacheRead: number().nonnegative(),
  /** Запись кэша со сроком жизни 5 минут — обычный режим. */
  cacheWrite: number().nonnegative(),
  /**
   * Запись кэша со сроком жизни 1 час — в прайсе это ОТДЕЛЬНАЯ колонка (2×
   * базового входа против 1.25× у пятиминутной). Поле необязательное, но
   * молчаливо домножать чужую цену на этот множитель нельзя: пока схема знала
   * четыре поля, zod срезал часовую ставку из своих цен пользователя, и
   * введённые $6.25 превращались в счёте в $10. Пусто у СВОЕЙ цены означает
   * «часовая равна пятиминутной, как введено», а не «выведи множителем».
   */
  cacheWrite1h: number().nonnegative().optional(),
});

export type ModelPricing = Infer<typeof modelPricingSchema>;

/**
 * Строка прайса. Цена привязана к конкретной версии модели, а не к семейству:
 * Opus 4.1 стоит втрое дороже Opus 4.8, и считать их одной ценой — врать в разы.
 * Срок действия нужен ценам, которые меняются по расписанию (вводные тарифы).
 */
export interface PricingEntry {
  id: string;
  label: string;
  price: ModelPricing;
  /** Действует с этой даты (YYYY-MM-DD). */
  from?: string;
  /** Действует по эту дату включительно (YYYY-MM-DD). */
  until?: string;
  /**
   * Ступень цены по размеру ОДНОГО запроса (вход + чтение кэша + запись кэша):
   * строка действует для запросов не длиннее стольких токенов. Ступень у
   * Haiku 5.5 — до 100 тыс. токенов одна цена, больше — другая.
   */
  promptUpTo?: number;
  /**
   * Строка действует для запросов длиннее стольких токенов. Без известного
   * размера запроса (сумма за ход, за шаг конвейера) такая строка не
   * выбирается: сумма многих коротких запросов не делает каждый из них длинным.
   */
  promptAbove?: number;
}

/**
 * Ответ `/api/analytics/pricing`: актуальный прайс и свои цены пользователя.
 * `source` и `fetchedAt` показывают, насколько ценам можно верить — панель
 * обязана это отображать, иначе стоимость снова окажется посчитанной по
 * прошлогоднему прайсу молча.
 */
export interface AnalyticsPricing {
  entries: PricingEntry[];
  /** `anthropic` — прайс с сайта, `built-in` — запасная таблица в коде. */
  source: 'anthropic' | 'built-in';
  fetchedAt: string;
  url: string;
  /** Прайс старше суток либо ни разу не загружался. */
  stale: boolean;
  custom: Record<string, ModelPricing>;
}

/**
 * Внешние интеграции: адреса, почта, ключи проектов — всё, что человек ВИДИТ.
 *
 * Токенов здесь нет и быть не может: они лежат в зашифрованном хранилище панели
 * (`lib/provider-keys/provider-keys.ts`, идентификаторы `int:*`), а `state.json` — открытый
 * текст, который уезжает с машины на машину экспортом настроек. Формы полей
 * описаны типами в `integrations.ts`; значения (эта схема) живут здесь, потому
 * что сервер идёт под `--experimental-strip-types` и ЗНАЧЕНИЕ из бочки
 * контрактов взять не может.
 */
/**
 * Несколько подключений одной системы (P207, D30): основное — сам объект вида (id = вид, токен
 * `int:<вид>`), дополнительные — `extra` (≤10, токен `int:<вид>:<id>`). Хранение добавочное:
 * старый файл, старый APK и откат версии читают основное как раньше (zod `object` срезает
 * незнакомые поля), ни один токен не переезжает. Чтение — только через
 * `integration-connections.ts`.
 */
const connectionIdSchema = string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'connection id');

const atlassianFields = {
  enabled: boolean().default(false),
  baseUrl: string().default(''),
  email: string().default(''),
  // Пусто — определить живой проверкой: облако отвечает на /rest/api/3, своя
  // установка — нет. Записывается тем, что ответил сервер, а не выбором в форме.
  deployment: zodEnum(['', 'cloud', 'server']).default(''),
};

export const atlassianConnectionSettingsSchema = object({
  id: connectionIdSchema,
  label: string().default(''),
  ...atlassianFields,
});

export const atlassianSiteSettingsSchema = object({
  ...atlassianFields,
  // Необязательны: старый файл без них читается как «одно подключение» (хранение добавочное).
  label: string().optional(),
  extra: array(atlassianConnectionSettingsSchema).max(10).optional(),
});

const forgeFields = {
  enabled: boolean().default(false),
  baseUrl: string().default(''),
  repo: string().default(''),
};

export const forgeConnectionSettingsSchema = object({
  id: connectionIdSchema,
  label: string().default(''),
  ...forgeFields,
});

export const forgeSiteSettingsSchema = object({
  ...forgeFields,
  label: string().optional(),
  extra: array(forgeConnectionSettingsSchema).max(10).optional(),
});

export const telegramSettingsSchema = object({
  enabled: boolean().default(false),
  chatId: string().default(''),
  events: array(zodEnum(NOTIFY_EVENTS)).default([
    'runError',
    'testFailed',
    // Бюджет — в подписке по умолчанию: про порог узнают ровно затем, чтобы
    // успеть до отказа 402, а канал всё равно молчит, пока его не включили.
    'budget',
  ]),
  // «Закончил» после долгой работы; не задано — порог по умолчанию (`integrations.ts`).
  doneAfterMinutes: number().int().min(0).max(1440).optional(),
  // Тихие часы (этап 12, P194): уведомления и неблокирующие вопросы копятся до конца окна и
  // уходят одной сводкой; блокирующий вопрос держится, только если `asks` включён. Нет — тишины нет.
  quiet: object({
    from: string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM'),
    to: string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM'),
    asks: boolean().default(false),
  }).optional(),
});

export const tmsSystemSettingsSchema = object({
  enabled: boolean().default(false),
  baseUrl: string().default(''),
  projectKey: string().default(''),
  groupId: string().default(''),
});

export const ciSettingsSchema = object({
  enabled: boolean().default(false),
  kind: zodEnum(['', 'github', 'gitlab']).default(''),
  repo: string().default(''),
  workflow: string().default(''),
  artifact: string().default(''),
});

/**
 * Вебхук: адрес и подписка. Секрет подписи — токен, поэтому его здесь нет: он
 * лежит в зашифрованном хранилище под тем же `int:webhook`, что и прочие ключи.
 */
export const webhookSettingsSchema = object({
  enabled: boolean().default(false),
  url: string().default(''),
  events: array(zodEnum(NOTIFY_EVENTS)).default([
    'runError',
    'testFailed',
    // Бюджет — в подписке по умолчанию: про порог узнают ровно затем, чтобы
    // успеть до отказа 402, а канал всё равно молчит, пока его не включили.
    'budget',
  ]),
});

export const integrationsSettingsSchema = object({
  jira: atlassianSiteSettingsSchema.default(() => atlassianSiteSettingsSchema.parse({})),
  confluence: atlassianSiteSettingsSchema.default(() => atlassianSiteSettingsSchema.parse({})),
  gitlab: forgeSiteSettingsSchema.default(() => forgeSiteSettingsSchema.parse({})),
  github: forgeSiteSettingsSchema.default(() => forgeSiteSettingsSchema.parse({})),
  telegram: telegramSettingsSchema.default(() => telegramSettingsSchema.parse({})),
  zephyr: tmsSystemSettingsSchema.default(() => tmsSystemSettingsSchema.parse({})),
  xray: tmsSystemSettingsSchema.default(() => tmsSystemSettingsSchema.parse({})),
  testit: tmsSystemSettingsSchema.default(() => tmsSystemSettingsSchema.parse({})),
  ci: ciSettingsSchema.default(() => ciSettingsSchema.parse({})),
  webhook: webhookSettingsSchema.default(() => webhookSettingsSchema.parse({})),
});

export const themeSchema = zodEnum(['light', 'dark', 'system']);
export type Theme = Infer<typeof themeSchema>;

export const languageSchema = zodEnum(['ru', 'en']);
export type Language = Infer<typeof languageSchema>;

/**
 * Цветовой акцент интерфейса. Пресеты, а не произвольный hex: значения берутся
 * из палитры дизайн-системы, поэтому акцент остаётся на токенах и согласуется с
 * обеими темами. `default` — базовый индиго темы.
 */
export const accentSchema = zodEnum(['default', 'blue', 'green', 'purple', 'amber']);
export type Accent = Infer<typeof accentSchema>;

/** Настройки самого приложения — хранятся отдельно от конфигов Claude Code. */
export const appSettingsSchema = object({
  theme: themeSchema.default('system'),
  language: languageSchema.default('ru'),
  /**
   * Цветовой акцент поверх темы — пресет палитры ДС (см. accentSchema).
   * `default` — базовый индиго; остальные переопределяют токены --color-accent*.
   */
  accent: accentSchema.default('default'),
  /**
   * Активный провайдер конфигурации (id из реестра провайдеров). По умолчанию
   * `claude` — панель работает с Claude Code. Пока это единственное валидное
   * значение; сервер сверяет его с реестром. Задел под мульти-провайдерность:
   * в будущих фазах отсюда выбирается адаптер путей/CLI/форматов.
   */
  provider: string().default('claude'),
  /**
   * Пользователь прошёл приветственный мастер первого запуска. Пока false —
   * при открытии панели показывается онбординг (или пока каталог .claude невалиден).
   */
  onboardingDone: boolean().default(false),
  /**
   * Ручной путь к каталогу .claude. Пустая строка — определять автоматически.
   * Заполняется, когда автоопределение не сработало или каталог нестандартный.
   */
  claudeDirOverride: string().default(''),
  /** Показывать значения секретов сразу, без клика по «глазу». */
  revealSecretsByDefault: boolean().default(false),
  /** Делать резервную копию файла перед каждой записью. */
  backupBeforeWrite: boolean().default(true),
  /**
   * Сколько резервных копий одного файла хранить (ротация). Больше — глубже
   * история отката; меньше — меньше копий, в том числе секретов, на диске.
   */
  backupKeep: number().int().min(1).max(100).default(10),
  /** Следить за файлами и обновлять интерфейс при внешних изменениях. */
  watchFiles: boolean().default(true),
  /** Крупнее шрифт и заметнее фокус — для доступности. */
  largeText: boolean().default(false),
  /** Отключить анимации: для чувствительных к движению и слабых машин. */
  reduceMotion: boolean().default(false),
  /** Усиленный контраст интерфейса. */
  highContrast: boolean().default(false),
  /**
   * Команда редактора кода для «Открыть в редакторе» (например, code, cursor,
   * webstorm). Пустая строка — брать первый найденный в системе.
   */
  editor: string().default(''),
  /** Показывать расход в токенах или в деньгах. По умолчанию — токены. */
  costUnit: zodEnum(['tokens', 'money']).default('tokens'),
  /**
   * Потолок ожидания подключения к сетевым MCP-серверам (http/sse), мс. stdio
   * этим не управляется: там в рукопожатие входит запуск процесса, и у него
   * свой потолок в 45с. Меньше — быстрее сдаётся на молчащем адресе; больше —
   * терпит медленные серверы за прокси/туннелем.
   */
  mcpNetworkTimeoutMs: number().int().min(2_000).max(120_000).default(10_000),
  /**
   * Автоматически проверять связь всех включённых MCP-серверов при открытии
   * раздела MCP. Выключено — проверка только по кнопке на карточке.
   */
  mcpAutoCheck: boolean().default(false),
  /**
   * Модель по умолчанию для чата: алиас (opus/sonnet/haiku/fable) или полное имя.
   * Пустая строка — как выберет сам Claude: CLI решает по учётной записи.
   * Централизованный дефолт; в конкретном чате его можно переопределить локально.
   */
  chatModel: string().default(''),
  /**
   * Глубина продумывания по умолчанию для чата (--effort). Пусто — по умолчанию
   * CLI; наш дефолт — очень глубокое обдумывание (xhigh).
   */
  chatEffort: zodEnum(['', 'low', 'medium', 'high', 'xhigh', 'max']).default('xhigh'),
  /**
   * Агент сам предлагает продолжить работу в чистой сессии, когда задача закрыта:
   * к прогону дописывается строка о формате предложения и о том, что перед ним
   * надо привести в порядок рабочие файлы (`.agent/PROGRESS.md`, `TASKS.md`).
   * Само предложение НИЧЕГО не стирает — оно показывается карточкой, а
   * продолжение начинается кнопкой человека либо, если он это включил, само.
   * Выключено — инициативы нет, но кнопка в поле ввода работает по-прежнему.
   */
  handoffInitiative: boolean().default(true),
  /**
   * Порог контекста, после которого панель предлагает продолжить в чистой
   * сессии, в токенах. Ноль — не следить.
   *
   * Инициатива выше отдаёт решение агенту: он предложит продолжение, когда
   * СЧИТАЕТ задачу закрытой. Разговор же дорожает независимо от того, закрыта
   * задача или нет: каждый запрос перевыставляет накопленное окно целиком, и
   * длинная работа доезжает до автосжатия, где сводка становится сводкой сводок.
   * Этот порог — второй, независимый повод: не «задача кончилась», а «окно
   * стало дорогим». Ничего не стирает сам — предохранители продолжения те же.
   */
  handoffContextLimit: number().int().nonnegative().default(0),
  /**
   * Продолжать автоматически во ВСЕХ разговорах, а не только в тех, где взвели
   * тумблер на карточке. Из коробки выключено, и это не осторожность вообще:
   * тумблер ставят, увидев, ЧТО именно панель собирается сделать, а глобальное
   * «всегда» действует и там, где человек ничего не видел.
   *
   * Это значение по умолчанию, а не приказ: тумблер конкретного разговора
   * сильнее, поэтому выключенный руками остаётся выключенным. Предохранители
   * продолжения (свежий файл-опора, успешный прогон, потолок цепочки, изменившийся
   * чекпойнт) не отменяются ничем.
   *
   * Включено из коробки (09.09.2026): цепочка без человека у панели — штатный
   * режим ночной работы, а не исключение; тот, кто хочет решать каждый переход
   * кнопкой, выключает здесь. Явное `false` в settings.json уважается.
   */
  handoffAutoDefault: boolean().default(true),
  /**
   * Доводить задачи до готового MR — главный выключатель доставки (24.09.2026).
   * Включено — в шапке чата проекта с удалённым репозиторием стоит кнопка «До
   * MR» с настройкой ЭТОГО проекта, и включённая там доставка доходит до агента:
   * обычному чату — строкой в прогоне, группе разделения — заданием. Выключено —
   * кнопки нет, и ни один проект не доставляет, что бы в нём ни стояло.
   */
  deliverToMr: boolean().default(true),
  /**
   * Авторежим прав во всех чатах (владелец, 24.09.2026). Включено — обычный
   * чат с правом правок идёт как авторежим Claude Code: CLI получает
   * `--permission-mode auto`, а там, где у CLI авторежима нет (haiku, чужие
   * CLI), то же даёт автоподтверждение панели. Безвозвратное и правила
   * `ask`/`deny` по-прежнему уходят человеку. Тумблер в меню чата сильнее этой
   * настройки в обе стороны; не тронут — чат идёт за ней.
   */
  chatAutoMode: boolean().default(true),
  /**
   * Облегчённый набор инструментов в чатах панели (владелец, 18.10.2026).
   * Включено — каждый прогон Claude из панели запускается без схем Artifact и
   * Workflow (`--disallowedTools`): около 10,6 тыс. токенов в начале каждого
   * запроса, а вызовов за неделю — ноль. Выключено — CLI получает полный набор.
   */
  chatLeanTools: boolean().default(true),
  /** Сколько суток отложенный вопрос D-n ждёт ответа, прежде чем истечь. */
  deferredTtlDays: number().int().min(1).max(90).default(7),
  /**
   * Свои тарифы: фрагмент имени модели → цена за миллион токенов. Пустой
   * объект — считать по встроенным. Заведено потому, что тарифы меняются, а
   * зашитые в код цифры устаревают молча: пользователь видит стоимость, не
   * зная, что она посчитана по прошлогоднему прайсу.
   */
  modelPricing: record(string(), modelPricingSchema).default({}),
  /**
   * Шифровать резервные копии файла секретов `.mcp-secrets.env`. По умолчанию
   * выключено — копии лежат открытым текстом. Когда включено, копии этого файла
   * пишутся зашифрованными (AES-256-GCM, ключ из парольной фразы). Сама фраза
   * НЕ хранится: её запрашивают при включении и при восстановлении.
   */
  encryptSecretBackups: boolean().default(false),
  /**
   * Самой обновлять список моделей активного провайдера (не чаще раза в сутки)
   * и переставлять модель по умолчанию, когда вышло новое поколение того же
   * семейства. Выключено — список обновляется только по кнопке, а дефолт не
   * трогается вовсе.
   */
  autoUpdateModels: boolean().default(true),
  /**
   * Откуда брать каталог моделей.
   *
   * `models.dev` — открытый каталог всех вендоров: полный, но про права ключа
   * ничего не знает. `platform` — список КЛЮЧА из контура: короче ровно на то,
   * чего ключу не выдали, и в этом его ценность — показывается то, чем реально
   * можно пользоваться, а не то, что бывает на свете.
   *
   * Переключение не трогает кэш models.dev: списки лежат в разных местах
   * (`models-cache.json` и след пробы контура), и вернуться обратно можно без
   * похода в сеть.
   */
  modelSource: zodEnum(modelSources).default('models.dev'),
  /**
   * Какой именно контур служит источником каталога. Отдельным полем, а не
   * «первый включённый»: контуров может быть несколько, и молча выбранный за
   * человека источник моделей — это молча выбранный список того, что ему
   * доступно. Пусто при `modelSource: 'platform'` — честный откат на models.dev.
   */
  modelSourcePlatform: string().default(''),
  /**
   * Показывать дифф перед записью в конфигурацию ЧУЖОГО CLI. Включено по
   * умолчанию: файлы этих провайдеров человек вёл руками, и «сохранить» вслепую
   * в незнакомом формате — самый неприятный вид доверия. Для Claude
   * предпросмотра нет: его разделы давно свои и проверены.
   */
  previewProviderWrites: boolean().default(true),
  /**
   * Профили своего эндпоинта: адрес модели, вид API и модель. Уровень панели, а
   * не провайдера: один и тот же локальный сервер или корпоративный шлюз обычно
   * раздают на все CLI сразу, и держать его копию в каждом разделе — тот самый
   * ручной ввод `ANTHROPIC_BASE_URL`, ради отмены которого профиль и заведён.
   * ТОКЕНА здесь нет: он в зашифрованном хранилище панели (см. endpoints.ts).
   */
  endpointProfiles: array(endpointProfileSchema).default([]),
  /**
   * Контуры — корпоративные платформы, к которым панель ходит по ключу. Рядом с
   * профилями эндпоинта намеренно: это тот же уровень (панель, а не провайдер),
   * и применение контура ПОРОЖДАЕТ управляемый профиль, а не второй механизм.
   * КЛЮЧА здесь нет: он в зашифрованном хранилище панели (`platform:<id>`).
   */
  platforms: array(platformSchema).default([]),
  /**
   * Активный контур — идентификатор ОДНОГО из `platforms` или пусто (инвариант
   * 1 партии контура). Пусто означает «панель и CLI работают на провайдере по
   * умолчанию», и это же значение возвращает кнопка «Вернуть провайдер по
   * умолчанию».
   *
   * Почему отдельным полем, а не флагом внутри контура: флаг на каждом сделал
   * бы «активных двое» состоянием, которое надо чинить, а не состоянием,
   * которого не бывает. Активация — транзакция (Р3): откат применений прежнего,
   * запись сюда, проба и пробный запрос.
   */
  activePlatformId: string().default(''),
  /**
   * Локальный шлюз контуров: слушатель на петле, через который CLI ходят в
   * контур, не зная ключа. Отдельно от списка контуров, потому что слушатель
   * один на все — порт и включённость общие, а контуры на нём различаются
   * первым сегментом адреса.
   */
  /**
   * Раз во сколько минут панель САМА перепроверяет активный контур (A-2). Ноль —
   * не перепроверять вовсе.
   *
   * Настройкой, а не константой, ровно по одной причине: проба оставляет след в
   * журнале контура, и как часто панель вправе там появляться, решает компания, а
   * не панель. Двенадцать часов по умолчанию — это «раз в несколько часов» из
   * находки: каталог ключа, объявленные цены и валидность ключа иначе застывают
   * на моменте последнего нажатия «Обновить», и расход уходит в `unpricedTokens`
   * по каталогу, которого уже нет.
   */
  platformProbeMinutes: number().int().min(0).max(10080).default(720),
  platformGateway: platformGatewaySettingsSchema.default(() =>
    platformGatewaySettingsSchema.parse({}),
  ),
  /**
   * Профиль, по которому ходит ассистент САМОЙ панели (формы, проверка
   * провайдера). Пусто — ассистент идёт в облако вендора, как раньше. Отдельно
   * от применения к CLI: панель и CLI могут смотреть в разные стороны, и молча
   * переводить ассистента на чужой адрес вслед за правкой профиля нельзя.
   */
  assistantEndpointId: string().default(''),
  /**
   * Защита данных: локальный прокси между CLI и моделью. Здесь только
   * настройки слушателя — САМИ правила лежат отдельным файлом (`dlp-rules.json`),
   * потому что в их словарях стоят настоящие фамилии и телефоны, а `state.json`
   * ездит между машинами экспортом настроек.
   */
  dlp: dlpSettingsSchema.default(() => dlpSettingsSchema.parse({})),
  /**
   * Гейт на промпте. Правила у него общие с прокси — второго словаря нет
   * намеренно: два списка «что защищать» разошлись бы в первую же неделю.
   */
  promptGate: promptGateSettingsSchema.default(() => promptGateSettingsSchema.parse({})),
  /**
   * Доступ с телефона. Выключено — API живёт как жил, на петле и без токена;
   * включено — токен обязателен всем, включая свой интерфейс (его подставляет
   * прокси Vite, потому что он на той же машине и читает файл токена сам).
   */
  remoteAccess: remoteAccessSettingsSchema.default(() => remoteAccessSettingsSchema.parse({})),
  /**
   * Внешние системы: Atlassian, фордж по токену, Telegram, тест-менеджмент, CI.
   * Здесь только видимая половина настройки — токен каждой из пяти лежит в
   * зашифрованном хранилище панели и в снимок настроек не попадает никогда.
   */
  integrations: integrationsSettingsSchema.default(() => integrationsSettingsSchema.parse({})),
});

export type AppSettings = Infer<typeof appSettingsSchema>;

/**
 * Тело `PATCH /settings`: только изменённые поля. Блоки экономии и сторожа групп
 * разделения сняты (этап 10, G15): рычаги экономии шагов задачи — раздел `economy`
 * настройки ядра, своего сторожа у панели нет.
 */
export type AppSettingsPatch = Partial<AppSettings>;
