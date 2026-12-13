import type {
  AtlassianConnectionSettings,
  ForgeConnectionSettings,
  IntegrationId,
} from '@agentdeck/contracts';
import {
  CONNECTION_ID_PATTERN,
  hostOfUrl,
  type ConnectionKind,
} from '@agentdeck/contracts/integration-connections';
import type { IntegrationDraft } from './draft.types';
import { missingFields } from './missingFields';

/**
 * Дополнительные подключения одной системы в Настройках (P207, D30): второй сайт Jira, второй
 * GitLab. Основное подключение — сама карточка; здесь — записи `extra[]` (≤10), каждая со своим
 * ключом, который сервер хранит отдельно и в ответах не отдаёт. Telegram, тест-кейсы, CI и вебхук
 * остаются одиночными (умолчание 13 плана).
 */

export type ExtraRow = AtlassianConnectionSettings | ForgeConnectionSettings;

const EXTRA_KINDS: ReadonlySet<string> = new Set(['jira', 'confluence', 'gitlab', 'github']);

/** Вид, у которого бывают дополнительные подключения; иначе — null. */
export function extraKindOf(id: IntegrationId | string): ConnectionKind | null {
  return EXTRA_KINDS.has(id) ? (id as ConnectionKind) : null;
}

const isAtlassian = (kind: ConnectionKind): boolean => kind === 'jira' || kind === 'confluence';

const slug = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56)
    .replace(/-+$/g, '');

/**
 * Id нового подключения: латиница из имени, иначе из хоста адреса, иначе от вида. Id неизменен
 * (на нём держатся источники входящих и ключ), поэтому выбирается один раз при создании. Имя вида
 * занято всегда — это основное подключение; занятое получает -2, -3…
 */
export function connectionIdFor(
  kind: ConnectionKind,
  label: string,
  baseUrl: string,
  taken: readonly string[],
): string {
  const used = new Set([kind, ...taken]);
  const base = slug(label) || slug(hostOfUrl(baseUrl)) || kind;
  if (!used.has(base) && CONNECTION_ID_PATTERN.test(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Черновик формы из сохранённой записи (или пустой для новой). Ключа в черновике нет. */
export function extraDraftFrom(kind: ConnectionKind, row: ExtraRow | undefined): IntegrationDraft {
  if (isAtlassian(kind)) {
    const site = row as AtlassianConnectionSettings | undefined;
    return {
      label: site?.label ?? '',
      baseUrl: site?.baseUrl ?? '',
      email: site?.email ?? '',
      deployment: site?.deployment ?? '',
    };
  }
  const forge = row as ForgeConnectionSettings | undefined;
  return { label: forge?.label ?? '', baseUrl: forge?.baseUrl ?? '', repo: forge?.repo ?? '' };
}

/** Тело `PUT /api/integrations/connections/:kind/:connId` — ровно поля своей системы. */
export function connectionBody(
  kind: ConnectionKind,
  draft: IntegrationDraft,
  enabled: boolean,
): Record<string, unknown> {
  const common = {
    label: (draft.label ?? '').trim(),
    enabled,
    baseUrl: (draft.baseUrl ?? '').trim(),
  };
  if (isAtlassian(kind)) {
    return {
      ...common,
      email: (draft.email ?? '').trim(),
      deployment: (draft.deployment ?? '') as AtlassianConnectionSettings['deployment'],
    };
  }
  return { ...common, repo: (draft.repo ?? '').trim() };
}

/** Незаполненные обязательные поля — те же, что у основной карточки этого вида. */
export function extraMissing(kind: ConnectionKind, draft: IntegrationDraft): string[] {
  return missingFields(kind, draft);
}
