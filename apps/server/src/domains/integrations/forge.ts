import type { ForgeSettings } from '@agentdeck/contracts';
import { gitSync } from '../project-git/exec/exec.ts';
import { invalidField } from './errors.ts';
import { failedResponse, parseJson, sendRequest } from './http/http.ts';

/**
 * Фордж по ТОКЕНУ: дефекты и комментарии без установленных `gh`/`glab`.
 *
 * Зачем, если CLI уже умеет то же самое: `gh` и `glab` есть далеко не везде —
 * на рабочей машине с закрытым интернетом, на чужом ноутбуке, на своей
 * инсталляции GitLab за прокси. Токен же есть у каждого, кто вообще работает с
 * форджем. CLI остаётся запасным путём и НЕ убирается: он не требует от панели
 * хранить чужой секрет, и там, где он есть, он и лучше.
 *
 * Репозиторий берётся из настройки, а не угадывается всегда: `owner/repo` из
 * origin верен, пока origin один и указывает туда, куда человек думает. Но
 * пустая настройка — не повод сдаться, поэтому origin читается как подсказка.
 */

export type ForgeKind = 'github' | 'gitlab';

/**
 * Чего достаточно, чтобы спросить «кто я»: вид форджа, корень API и токен.
 *
 * Отдельно от полного доступа, потому что проверка связи не должна требовать
 * репозитория: человек сохраняет ключ раньше, чем выбирает проект, и отказ
 * «не указан репозиторий» на кнопке «Проверить связь» отправил бы его чинить
 * не то.
 */
export interface ForgeIdentity {
  kind: ForgeKind;
  /** Корень API: `https://api.github.com` или `https://gitlab.com/api/v4`. */
  api: string;
  token: string;
}

export interface ForgeAccess extends ForgeIdentity {
  /** Корень сайта — для ссылок, которые API не вернул. */
  site: string;
  repo: string;
}

const GITHUB_CLOUD = 'https://github.com';
const GITLAB_CLOUD = 'https://gitlab.com';

function trim(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Собрать доступ. `projectRoot` нужен ровно для одного: вывести `owner/repo` из
 * origin, когда настройка пуста.
 */
export function toForgeAccess(
  settings: ForgeSettings,
  token: string,
  projectRoot?: string,
): ForgeAccess {
  const kind = settings.kind;
  if (kind !== 'github' && kind !== 'gitlab') {
    throw invalidField(
      'kind',
      'не выбран вид форджа (github или gitlab)',
      'request-forge-kind-missing',
      { field: 'kind' },
    );
  }

  const repo = settings.repo.trim() || (projectRoot ? repoFromOrigin(projectRoot) : '');
  if (!repo) {
    throw invalidField(
      'repo',
      'не указан репозиторий и его не удалось вывести из origin',
      'request-repo-missing',
      { field: 'repo' },
    );
  }

  const site = trim(settings.baseUrl) || (kind === 'github' ? GITHUB_CLOUD : GITLAB_CLOUD);
  return { kind, api: apiRoot(kind, site), site, repo, token };
}

/**
 * Корень API. У github.com он живёт на отдельном хосте, у GitHub Enterprise —
 * на своём под `/api/v3`; у GitLab он всегда `/api/v4` того же сайта.
 */
function apiRoot(kind: ForgeKind, site: string): string {
  if (kind === 'gitlab') return `${site}/api/v4`;
  return site === GITHUB_CLOUD ? 'https://api.github.com' : `${site}/api/v3`;
}

/**
 * Доступ без репозитория — для проверки связи. Адрес инсталляции учитывается:
 * у своего GitHub Enterprise и своего GitLab корень API другой.
 */
export function toForgeIdentity(settings: ForgeSettings, token: string): ForgeIdentity {
  const kind = settings.kind;
  if (kind !== 'github' && kind !== 'gitlab') {
    throw invalidField(
      'kind',
      'не выбран вид форджа (github или gitlab)',
      'request-forge-kind-missing',
      { field: 'kind' },
    );
  }
  const site = trim(settings.baseUrl) || (kind === 'github' ? GITHUB_CLOUD : GITLAB_CLOUD);
  return { kind, api: apiRoot(kind, site), token };
}

/** Заголовки: у GitHub Bearer, у GitLab свой `PRIVATE-TOKEN`. */
function headers(access: ForgeIdentity): Record<string, string> {
  return access.kind === 'github'
    ? {
        Authorization: `Bearer ${access.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      }
    : { 'PRIVATE-TOKEN': access.token };
}

/** Заголовки авторизации доступа — для чтений вне этого файла (каталог подключения, P212). */
export function forgeAuthHeaders(access: ForgeIdentity): Record<string, string> {
  return headers(access);
}

function systemName(access: ForgeIdentity): string {
  return access.kind === 'github' ? 'GitHub' : 'GitLab';
}

/** Путь проекта в адресе GitLab кодируется целиком, вместе со слэшами. */
function projectRef(access: ForgeAccess): string {
  return access.kind === 'github' ? access.repo : encodeURIComponent(access.repo);
}

/** GET к API форджа тем же доступом — для чтений вне этого файла (`mr-review.ts`). */
export async function forgeGet<T>(access: ForgeAccess, path: string): Promise<T> {
  const response = await sendRequest({
    url: `${access.api}${path}`,
    system: systemName(access),
    headers: { ...headers(access), Accept: 'application/json' },
  });
  if (!response.ok) {
    throw failedResponse(systemName(access), response, 300);
  }
  return parseJson<T>(systemName(access), response);
}

/** Путь проекта в адресе API — для чтений вне этого файла. */
export function forgeProjectRef(access: ForgeAccess): string {
  return projectRef(access);
}

/**
 * Запрос GraphQL к GitHub — для чтений вне этого файла (`mr-review.ts`): «ветка
 * ревью решена» REST не отдаёт. Адрес — не под корнем REST: у github.com
 * `api.github.com/graphql`, у своей инсталляции `<сайт>/api/graphql`, а не
 * `/api/v3/graphql`. Ошибки GraphQL приходят с кодом 200 в `errors` — и
 * бросаются так же, как отказ HTTP: «не прочиталось» не равно «пусто».
 */
export async function forgeGraphql<T>(
  access: ForgeAccess,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const cloud = access.api === apiRoot('github', GITHUB_CLOUD);
  const response = await sendRequest({
    url: cloud ? `${access.api}/graphql` : `${access.site}/api/graphql`,
    method: 'POST',
    system: systemName(access),
    headers: { ...headers(access), 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw failedResponse(systemName(access), response, 300);
  const parsed = parseJson<{ data?: T | null; errors?: { message?: string }[] }>(
    systemName(access),
    response,
  );
  if (parsed?.errors?.length || !parsed?.data) {
    const reasons = (parsed?.errors ?? []).map((error) => error.message ?? '').join('; ');
    throw new Error(`GitHub GraphQL: ${reasons || 'no data'}`);
  }
  return parsed.data;
}

async function post<T>(access: ForgeAccess, path: string, body: unknown): Promise<T> {
  const response = await sendRequest({
    url: `${access.api}${path}`,
    method: 'POST',
    system: systemName(access),
    headers: { ...headers(access), 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw failedResponse(systemName(access), response, 500);
  }
  return parseJson<T>(systemName(access), response);
}

export interface ForgeIssue {
  url: string;
  /** Номер задачи: у GitHub `number`, у GitLab `iid`. */
  number: number;
}

/** Завести задачу. Возвращает ссылку — её панель пишет обратно в кейс. */
export async function createForgeIssue(
  access: ForgeAccess,
  title: string,
  body: string,
): Promise<ForgeIssue> {
  if (!title.trim())
    throw invalidField('title', 'не указан заголовок', 'request-title-missing', { field: 'title' });

  if (access.kind === 'github') {
    const created = await post<{ html_url?: string; number?: number }>(
      access,
      `/repos/${projectRef(access)}/issues`,
      { title, body },
    );
    return {
      url: created.html_url ?? `${access.site}/${access.repo}/issues/${created.number ?? ''}`,
      number: created.number ?? 0,
    };
  }

  const created = await post<{ web_url?: string; iid?: number }>(
    access,
    `/projects/${projectRef(access)}/issues`,
    { title, description: body },
  );
  return {
    url: created.web_url ?? `${access.site}/${access.repo}/-/issues/${created.iid ?? ''}`,
    number: created.iid ?? 0,
  };
}

/** Судьба заведённого issue: открыт он ещё или уже закрыт. */
export interface ForgeIssueState {
  /** `open` | `closed`; у GitLab `opened`/`closed` приводится к тому же. */
  state: 'open' | 'closed';
  title?: string;
  url?: string;
}

/**
 * Прочитать issue. Нужен ровно для одного: узнать, закрыт ли заведённый по
 * провалу дефект, — иначе кейс остаётся красным и после починки, до следующего
 * полного прогона.
 */
export async function readForgeIssue(
  access: ForgeAccess,
  issueNumber: number,
): Promise<ForgeIssueState> {
  const path =
    access.kind === 'github'
      ? `/repos/${projectRef(access)}/issues/${issueNumber}`
      : `/projects/${projectRef(access)}/issues/${issueNumber}`;
  const response = await sendRequest({
    url: `${access.api}${path}`,
    system: systemName(access),
    headers: { ...headers(access), Accept: 'application/json' },
  });
  if (!response.ok) {
    throw failedResponse(systemName(access), response, 300);
  }
  const issue = parseJson<{
    state?: string;
    title?: string;
    html_url?: string;
    web_url?: string;
  }>(systemName(access), response);
  return {
    // GitHub отвечает `open`/`closed`, GitLab — `opened`/`closed`/`locked`.
    // Всё, что не закрыто, для панели открыто: промежуточных состояний у
    // вопроса «чинить ли кейс» не бывает.
    state: issue.state === 'closed' ? 'closed' : 'open',
    title: issue.title,
    url: issue.html_url ?? issue.web_url,
  };
}

/** Комментарий к задаче. */
export async function commentForgeIssue(
  access: ForgeAccess,
  issueNumber: number,
  body: string,
): Promise<void> {
  if (!body.trim())
    throw invalidField('body', 'пустой комментарий', 'request-comment-empty', { field: 'body' });
  const path =
    access.kind === 'github'
      ? `/repos/${projectRef(access)}/issues/${issueNumber}/comments`
      : `/projects/${projectRef(access)}/issues/${issueNumber}/notes`;
  await post<unknown>(access, path, { body });
}

/** Кто мы для форджа — то же «представились», что и у Atlassian. */
export async function whoAmI(access: ForgeIdentity): Promise<string> {
  // Ручка называется одинаково у обоих: `/user` отдаёт владельца токена.
  const response = await sendRequest({
    url: `${access.api}/user`,
    system: systemName(access),
    headers: { ...headers(access), Accept: 'application/json' },
  });
  if (!response.ok) {
    throw failedResponse(systemName(access), response, 500);
  }
  const me = parseJson<{ login?: string; username?: string; name?: string }>(
    systemName(access),
    response,
  );
  return me.login || me.username || me.name || 'учётная запись без имени';
}

/**
 * `owner/repo` из адреса origin. Понимает обе формы, ssh и https, с `.git` и
 * без; чужой хост (своя инсталляция GitLab) тоже даёт правильный путь проекта,
 * потому что берётся всё после хоста.
 */
export function repoFromOrigin(projectRoot: string): string {
  const url = gitSync(projectRoot, ['remote', 'get-url', 'origin'])?.trim();
  if (!url) return '';
  const ssh = url.match(/^[^@]+@[^:]+:(.+?)(?:\.git)?$/);
  if (ssh?.[1]) return ssh[1];
  const https = url.match(/^https?:\/\/[^/]+\/(.+?)(?:\.git)?$/);
  return https?.[1] ?? '';
}
