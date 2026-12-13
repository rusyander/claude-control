import { join } from 'node:path';
import {
  connectionsOf,
  type Connection,
  type ConnectionKind,
} from '@agentdeck/contracts/integration-connections';
import { isKeysError } from '@agentdeck/keys/errors';
import { integrationKeyId } from '@agentdeck/keys/integration-keys';
import { keyStoreStamp, readKeyStrict } from '@agentdeck/keys/provider-keys';
import { readBytesSync } from '../platform/safe-io/files.ts';

/**
 * Подключения внешних систем из открытого `state.json` панели — ТОЛЬКО чтение (P207, D30). Сайт,
 * почта и репозиторий читает общий читатель `contracts/integration-connections` (один на панель,
 * ядро и телефон); здесь — файл и ключ подключения из зашифрованного хранилища панели
 * (`int:<вид>` у основного, `int:<вид>:<id>` у дополнительного). Ядро в каталог панели не пишет.
 */

export type PanelCredential = 'stored' | 'missing' | 'unreadable';

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Раздел `settings.integrations` панели как есть (разбирает его читатель подключений): нет файла —
 * `absent`, не прочёлся или не JSON — причина.
 */
export function readPanelIntegrations(
  appData: string | null | undefined,
): { value: unknown } | { absent: string } | { unknown: string } {
  if (!appData) return { absent: 'no panel data directory' };
  const file = join(appData, 'state.json');
  const bytes = readBytesSync(file);
  if ('absent' in bytes) return { absent: 'panel state.json absent' };
  if (!('value' in bytes)) return { unknown: `${file}: ${bytes.unknown}` };
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.value.toString('utf8'));
  } catch (error) {
    return { unknown: `${file}: not JSON (${(error as Error).message})` };
  }
  const settings = isObj(doc) && isObj(doc.settings) ? doc.settings : {};
  return { value: isObj(settings.integrations) ? settings.integrations : {} };
}

/** Подключения вида по каталогу панели; нет файла — пусто, непрочтённый — причина. */
export function panelConnections(
  appData: string | null | undefined,
  kinds: readonly ConnectionKind[],
): { connections: Connection[]; problems: string[] } {
  const got = readPanelIntegrations(appData);
  if ('unknown' in got) return { connections: [], problems: [got.unknown] };
  if ('absent' in got) return { connections: [], problems: [] };
  return { connections: kinds.flatMap((kind) => connectionsOf(got.value, kind)), problems: [] };
}

type CredentialRead = { token: string | null; credential: PanelCredential; problem?: string };

/** Сколько подключений помнит чтение ключа; старейшее уходит первым. */
const CREDENTIAL_MEMO_MAX = 32;

/**
 * Прочитанный ключ подключения до смены хранилища на диске (`keyStoreStamp`). Расшифровка
 * хранилища — scrypt, десятки мс синхронно на каждое обращение; доска читала MR каждой части по
 * опросу и на каждом чтении расшифровывала заново (ts-s-01f: 4,7 с из 90 цикла событий ядра).
 * Значение остаётся в памяти ядра, как и в замыкании порта форжа (05: доступ форжа живёт только
 * в ядре); наружу — журнал, procs.json, след — уходит лишь вид учётки. Непрочитанное хранилище не
 * запоминается: следующее обращение читает снова.
 */
const credentialMemo = new Map<string, { stamp: string; read: CredentialRead }>();

/**
 * Ключ подключения — только его собственный (P208): дополнительное без своего ключа — `missing`,
 * ключ основного ему не подставляется. Непрочитанное хранилище — причина с кодом.
 */
export function connectionCredential(
  appData: string,
  connection: Pick<Connection, 'kind' | 'id'>,
): CredentialRead {
  const memoKey = `${appData}\u0000${connection.kind}\u0000${connection.id}`;
  let stamp: string | undefined;
  try {
    stamp = keyStoreStamp(appData);
  } catch {
    stamp = undefined;
  }
  const known = credentialMemo.get(memoKey);
  if (stamp !== undefined && known?.stamp === stamp) return known.read;
  const read = readConnectionCredential(appData, connection);
  credentialMemo.delete(memoKey);
  if (stamp !== undefined && read.credential !== 'unreadable') {
    credentialMemo.set(memoKey, { stamp, read });
    if (credentialMemo.size > CREDENTIAL_MEMO_MAX) {
      const oldest = credentialMemo.keys().next().value;
      if (oldest !== undefined) credentialMemo.delete(oldest);
    }
  }
  return read;
}

function readConnectionCredential(
  appData: string,
  connection: Pick<Connection, 'kind' | 'id'>,
): CredentialRead {
  const name =
    connection.id === connection.kind ? connection.kind : `${connection.kind} ${connection.id}`;
  try {
    const token = readKeyStrict(appData, integrationKeyId(connection.kind, connection.id)) ?? null;
    if (token) return { token, credential: 'stored' };
    return {
      token: null,
      credential: 'missing',
      problem: `no ${name} credential stored in the panel (missing)`,
    };
  } catch (error) {
    const code = isKeysError(error) ? error.code : 'unreadable';
    return {
      token: null,
      credential: 'unreadable',
      problem: `${name} key store unreadable (${code})`,
    };
  }
}
