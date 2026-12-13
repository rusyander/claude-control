import type {
  AppSettings,
  AtlassianConnectionSettings,
  AtlassianSiteSettings,
  ForgeConnectionSettings,
  ForgeSiteSettings,
  IntegrationId,
  IntegrationsSettings,
  TelegramEvent,
  TelegramSettings,
  TmsSystemSettings,
} from '@agentdeck/contracts';
import { INTEGRATION_ORDER } from '@agentdeck/contracts/integrations';

/**
 * Настройки внешних интеграций, прочитанные из общих настроек панели.
 *
 * Читаем защищённо, с умолчаниями на каждое поле, и вот почему: настройки —
 * ОДИН файл на диске, который панель могла записать любой прошлой версией, а
 * секция интеграций появилась позже всего остального. Полагаться на её наличие
 * значит уронить весь раздел настроек на конфиге, заведённом вчера. То же
 * защищает от неполной секции: связка «Jira есть, Confluence нет» — обычное
 * состояние на середине настройки, а не ошибка.
 *
 * Сами значения сюда возвращаются как есть — токенов среди них нет и быть не
 * может: секрет живёт в зашифрованном хранилище сервера и наружу уходит только
 * маской в `IntegrationStatus.maskedToken`.
 */

/**
 * Порядок карточек на вкладке — тот же, что у сервера: каждая система — своя
 * интеграция (владелец 10.10.2026), сверху то, без чего остальное бессмысленно.
 */
export const INTEGRATION_IDS = INTEGRATION_ORDER;

/**
 * События уведомлений в порядке от частого к редкому.
 *
 * Список ОДИН на Telegram и вебхук намеренно: это одни и те же события панели,
 * и разойтись им было бы не в чем — разное здесь только то, куда они уходят.
 */
export const TELEGRAM_EVENTS: readonly TelegramEvent[] = [
  'runDone',
  'runError',
  'testFailed',
  'permission',
  'question',
  // Порог бюджета контура — одно событие на оба порога (85 % и «дошли до
  // бюджета»): подписываются на «сообщать ли про бюджет», а какой именно порог,
  // сказано в тексте.
  'budget',
];

const NO_SITE: AtlassianSiteSettings = { enabled: false, baseUrl: '', email: '', deployment: '' };
const NO_FORGE: ForgeSiteSettings = { enabled: false, baseUrl: '', repo: '' };
const NO_TMS: TmsSystemSettings = { enabled: false, baseUrl: '', projectKey: '', groupId: '' };

export const DEFAULT_INTEGRATIONS: IntegrationsSettings = {
  jira: NO_SITE,
  confluence: NO_SITE,
  gitlab: NO_FORGE,
  github: NO_FORGE,
  telegram: { enabled: false, chatId: '', events: [] },
  zephyr: NO_TMS,
  xray: NO_TMS,
  testit: NO_TMS,
  ci: { enabled: false, kind: '', repo: '', workflow: '', artifact: '' },
  webhook: { enabled: false, url: '', events: [] },
};

/**
 * Секция читается как ЧАСТИЧНАЯ, хотя в схеме сервера она полная: настройки —
 * один файл на диске, записанный любой прошлой версией панели, и связка «Jira
 * есть, Confluence нет» — обычное состояние на середине настройки.
 */
type PartialIntegrations = {
  [K in IntegrationId]?: Partial<IntegrationsSettings[K]>;
};

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');
const asFlag = (value: unknown): boolean => value === true;

/** Значение из закрытого списка: чужое — как будто не задано. */
function asOneOf<T extends string>(value: unknown, allowed: readonly T[]): T | '' {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : '';
}

function readTelegramEvents(value: unknown): TelegramEvent[] {
  if (!Array.isArray(value)) return [];
  return TELEGRAM_EVENTS.filter((event) => value.includes(event));
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Telegram с порогом «закончил» и тихими часами: без них карточка показывала умолчание
 * вместо сохранённого, и первое же «Сохранить» затирало порог и выключало тишину.
 */
function readTelegram(raw: Partial<TelegramSettings>): TelegramSettings {
  const done = raw.doneAfterMinutes;
  const quiet = raw.quiet;
  return {
    enabled: asFlag(raw.enabled),
    chatId: asText(raw.chatId),
    events: readTelegramEvents(raw.events),
    ...(typeof done === 'number' && Number.isInteger(done) && done >= 0
      ? { doneAfterMinutes: done }
      : {}),
    ...(quiet && HHMM.test(asText(quiet.from)) && HHMM.test(asText(quiet.to))
      ? { quiet: { from: quiet.from, to: quiet.to, asks: asFlag(quiet.asks) } }
      : {}),
  };
}

/** Имя подключения — то же правило, что у сервера: строка без него не адресуема источником. */
const CONNECTION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Подпись основного и список дополнительных подключений (P207). Без них карточка не
 * видела вторых сайтов, а полоса и выбор «Подключение» называли их по хосту. Поле
 * отсутствует, если его нет в файле: старый конфиг читается ровно как раньше.
 */
function readConnections<T extends { id: string }>(
  raw: { label?: unknown; extra?: unknown },
  row: (item: Record<string, unknown>) => Omit<T, 'id' | 'label' | 'enabled'>,
): { label?: string; extra?: T[] } {
  const extra = Array.isArray(raw.extra)
    ? raw.extra
        .filter(
          (item): item is Record<string, unknown> =>
            typeof item === 'object' &&
            item !== null &&
            CONNECTION_ID.test(asText((item as { id?: unknown }).id)),
        )
        .map(
          (item) =>
            ({
              id: item.id as string,
              label: asText(item.label),
              enabled: asFlag(item.enabled),
              ...row(item),
            }) as unknown as T,
        )
    : undefined;
  return {
    ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
    ...(extra ? { extra } : {}),
  };
}

function readSite(raw: Partial<AtlassianSiteSettings> = {}): AtlassianSiteSettings {
  const site = (item: { baseUrl?: unknown; email?: unknown; deployment?: unknown }) => ({
    baseUrl: asText(item.baseUrl),
    email: asText(item.email),
    deployment: asOneOf(item.deployment, ['cloud', 'server'] as const),
  });
  return {
    enabled: asFlag(raw.enabled),
    ...site(raw),
    ...readConnections<AtlassianConnectionSettings>(raw, site),
  };
}

function readForge(raw: Partial<ForgeSiteSettings> = {}): ForgeSiteSettings {
  const forge = (item: { baseUrl?: unknown; repo?: unknown }) => ({
    baseUrl: asText(item.baseUrl),
    repo: asText(item.repo),
  });
  return {
    enabled: asFlag(raw.enabled),
    ...forge(raw),
    ...readConnections<ForgeConnectionSettings>(raw, forge),
  };
}

function readTms(raw: Partial<TmsSystemSettings> = {}): TmsSystemSettings {
  return {
    enabled: asFlag(raw.enabled),
    baseUrl: asText(raw.baseUrl),
    projectKey: asText(raw.projectKey),
    groupId: asText(raw.groupId),
  };
}

/** Настройки всех коннекторов с умолчаниями вместо дыр. */
export function readIntegrations(settings: AppSettings | undefined): IntegrationsSettings {
  const raw: PartialIntegrations = settings?.integrations ?? {};
  const telegram: PartialIntegrations['telegram'] = raw.telegram ?? {};
  const ci: PartialIntegrations['ci'] = raw.ci ?? {};
  const webhook: PartialIntegrations['webhook'] = raw.webhook ?? {};

  return {
    jira: readSite(raw.jira),
    confluence: readSite(raw.confluence),
    gitlab: readForge(raw.gitlab),
    github: readForge(raw.github),
    telegram: readTelegram(telegram),
    zephyr: readTms(raw.zephyr),
    xray: readTms(raw.xray),
    testit: readTms(raw.testit),
    ci: {
      enabled: asFlag(ci.enabled),
      kind: asOneOf(ci.kind, ['github', 'gitlab'] as const),
      repo: asText(ci.repo),
      workflow: asText(ci.workflow),
      artifact: asText(ci.artifact),
    },
    webhook: {
      enabled: asFlag(webhook.enabled),
      url: asText(webhook.url),
      events: readTelegramEvents(webhook.events),
    },
  };
}
