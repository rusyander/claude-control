import type { ProjectTestDefectState, ProjectTestGroup } from '@agentdeck/contracts';
import type { AppStore } from '../../../lib/app-store/app-store.ts';
import { toAccess } from '../../integrations/atlassian/client.ts';
import { readIssue } from '../../integrations/atlassian/jira.ts';
import { readForgeIssue, toForgeAccess } from '../../integrations/forge.ts';
import { pinsForCwd } from '../../integrations/links.ts';
import { hostOfUrl } from '@agentdeck/contracts/integration-connections';
import {
  findConnection,
  pickForge,
  type PickedForge,
} from '../../integrations/connections/connections.ts';
import { applyDefectStates, type DefectStatePatch } from '../store/store.ts';

/**
 * Судьба заведённых дефектов: закрыт ли уже тот баг, из-за которого кейс красный.
 *
 * Без этого связь одностороння: панель умеет завести дефект и забыть о нём.
 * Кейс остаётся проваленным ровно до следующего полного прогона, а «дефект
 * починили» узнаётся из чужого разговора. Закрытый дефект на красном кейсе —
 * это и есть список «перепроверить», ради которого дефекты вообще связывают.
 *
 * Статус кейса здесь НЕ меняется ни при каких условиях: результат ставит только
 * прогон. Трекер отвечает на вопрос «починили ли», а не «работает ли».
 */

/** Что панель поняла из адреса дефекта: где спрашивать и о чём. */
export type DefectRef =
  | { kind: 'jira'; key: string }
  | { kind: 'forge'; number: number }
  | undefined;

/**
 * Опознать дефект по его адресу.
 *
 * Только по адресу — потому что он единственное, что есть у всех четырёх путей
 * заведения: `gh`, `glab`, фордж по токену и Jira возвращают панели ссылку, а
 * ключ задачи знают не все.
 */
export function defectRef(url: string): DefectRef {
  const jira = url.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)/i);
  if (jira?.[1]) return { kind: 'jira', key: jira[1].toUpperCase() };

  // `/-/issues/12` у GitLab и `/issues/12` у GitHub; хвост (#note_1, ?foo)
  // отбрасывается — он часть ссылки на комментарий, а не на задачу.
  const forge = url.match(/\/issues\/(\d+)(?:[/?#]|$)/);
  if (forge?.[1]) return { kind: 'forge', number: Number(forge[1]) };

  return undefined;
}

export interface DefectStatusDeps {
  store: AppStore;
  appDataDir: string;
  /** Корень проверяемого проекта: из него выводится репозиторий форджа. */
  root: string;
}

/** Кейс, который стоит перепроверить: провален, а дефект уже закрыт. */
interface DefectRecheck {
  groupId: string;
  caseId: string;
  title: string;
  url: string;
  key?: string;
}

export interface DefectStatusResult {
  /** Сколько дефектов удалось спросить. */
  checked: number;
  closed: number;
  recheck: DefectRecheck[];
  /**
   * Почему часть дефектов осталась без ответа — по одной строке на причину.
   * Пустой список не означает «всё хорошо»: дефектов могло не быть вовсе.
   */
  skipped: string[];
}

/**
 * Спросить трекеры о каждом дефекте и записать ответ в файлы кейсов.
 *
 * Отказ одной системы не отменяет вторую: у команды бывает и Jira, и фордж, и
 * выключенная интеграция — это не ошибка запроса, а причина, названная в
 * `skipped`. Падать здесь нечему: человек нажал «обновить статусы», а не
 * «сломай мне раздел».
 */
export async function refreshDefectStates(
  deps: DefectStatusDeps,
  groups: ProjectTestGroup[],
): Promise<DefectStatusResult> {
  const patches: DefectStatePatch[] = [];
  const recheck: DefectRecheck[] = [];
  const skipped = new Set<string>();
  let closed = 0;

  const jira = lazyJira(deps, skipped);
  const forge = lazyForge(deps, skipped);

  for (const group of groups) {
    if (group.error) continue;
    for (const item of group.cases) {
      for (const defect of item.defects ?? []) {
        const ref = defectRef(defect.url);
        if (!ref) {
          skipped.add('Адрес дефекта не похож ни на задачу Jira, ни на issue форджа.');
          continue;
        }

        const answer =
          ref.kind === 'jira'
            ? await jira(ref.key, defect.url)
            : await forge(ref.number, defect.url);
        if (!answer) continue;

        patches.push({
          groupId: group.id,
          caseId: item.id,
          url: defect.url,
          state: answer.state,
          stateLabel: answer.label,
          key: answer.key,
        });
        if (answer.state === 'closed') {
          closed += 1;
          // Перепроверять стоит только то, что СЕЙЧАС красное: закрытый дефект
          // на зелёном кейсе — обычная история починенного бага, и звать
          // человека к ней незачем.
          if (item.status === 'failed' || item.status === 'blocked') {
            recheck.push({
              groupId: group.id,
              caseId: item.id,
              title: item.title,
              url: defect.url,
              key: answer.key,
            });
          }
        }
      }
    }
  }

  if (patches.length > 0) applyDefectStates(deps.root, patches, new Date().toISOString());
  return { checked: patches.length, closed, recheck, skipped: [...skipped] };
}

interface Answer {
  state: ProjectTestDefectState;
  label?: string;
  key?: string;
}

/**
 * Спрашиватель Jira, собираемый по первому обращению.
 *
 * Лениво — потому что у проекта без единого дефекта Jira требовать подключение
 * не за что, а собранный заранее доступ означал бы отказ там, где спрашивать
 * было нечего.
 */
function lazyJira(
  deps: DefectStatusDeps,
  skipped: Set<string>,
): (key: string, url: string) => Promise<Answer | undefined> {
  // По подключению (P207): дефекты двух сайтов Jira читаются каждый своим ключом на своём хосте.
  // `undefined` в кэше — отказ этого подключения, спрашивать его снова незачем.
  const accesses = new Map<string, ReturnType<typeof toAccess> | undefined>();

  return async (key, url) => {
    const picked = findConnection(deps.store, deps.appDataDir, 'jira', {
      url,
      pin: pinsForCwd(deps.store, deps.root).jira,
    });
    if (!picked) {
      skipped.add('Jira не подключена — статусы задач не спрашивали.');
      return undefined;
    }
    const id = picked.connection.id;
    if (!accesses.has(id)) {
      try {
        accesses.set(id, toAccess(picked.connection, picked.token));
      } catch (error) {
        // Адрес Jira не заполнен: подключение есть, спрашивать некуда.
        accesses.set(id, undefined);
        skipped.add(`Адрес Jira не задан: ${reasonOf(error)}`);
      }
    }
    const access = accesses.get(id);
    if (!access) return undefined;

    try {
      const issue = await readIssue(access, key);
      return {
        // Судим ТОЛЬКО по категории: имена статусов у каждой команды свои, и
        // «Готово» у одной означает выкат, а у другой — принятое решение не
        // чинить. Категорию считает сама Jira.
        state: issue.statusCategory === 'done' ? 'closed' : 'open',
        label: issue.status,
        key: issue.key,
      };
    } catch (error) {
      skipped.add(`Jira не ответила про ${key}: ${reasonOf(error)}`);
      return undefined;
    }
  };
}

function lazyForge(
  deps: DefectStatusDeps,
  skipped: Set<string>,
): (issueNumber: number, url: string) => Promise<Answer | undefined> {
  // Доступ — по подключению КАЖДОЙ ссылки (дефект 10.11.2026: прежде первый дефект решал за все,
  // и issue второго хоста уходило ключом первого на чужой адрес). Ключ кэша — подключение и
  // проект: два проекта одного GitLab — два доступа, ключ один.
  const accesses = new Map<string, ReturnType<typeof toForgeAccess> | undefined>();

  return async (issueNumber, url) => {
    const forge = pickForge(deps.store, deps.appDataDir, {
      root: deps.root,
      url,
      pin: pinsForCwd(deps.store, deps.root).forge,
    });
    if (!forge) {
      skipped.add('GitLab и GitHub не подключены по токену — статусы issue не спрашивали.');
      return undefined;
    }
    const repo = forge.settings.repo.trim() || repoOfIssueUrl(url, forge);
    const cacheKey = `${forge.kind}:${forge.connection}:${repo}`;
    if (!accesses.has(cacheKey)) {
      try {
        accesses.set(cacheKey, toForgeAccess({ ...forge.settings, repo }, forge.token, deps.root));
      } catch (error) {
        accesses.set(cacheKey, undefined);
        skipped.add(`Репозиторий форджа не определён: ${reasonOf(error)}`);
      }
    }
    const access = accesses.get(cacheKey);
    if (!access) return undefined;

    try {
      const issue = await readForgeIssue(access, issueNumber);
      return {
        state: issue.state === 'closed' ? 'closed' : 'open',
        label: issue.state === 'closed' ? 'закрыт' : 'открыт',
        key: `#${issueNumber}`,
      };
    } catch (error) {
      skipped.add(`Не удалось узнать статус ${url}: ${reasonOf(error)}`);
      return undefined;
    }
  };
}

/**
 * Проект issue из его ссылки, когда ссылка — на хост выбранного подключения: `group/sub/app` из
 * `…/group/sub/app/-/issues/7`, `owner/repo` из `…/owner/repo/issues/7`. Иначе пусто — репозиторий
 * выводится из origin, как раньше.
 */
function repoOfIssueUrl(url: string, forge: PickedForge): string {
  const site =
    forge.settings.baseUrl.trim().replace(/\/+$/, '') ||
    (forge.kind === 'github' ? 'https://github.com' : 'https://gitlab.com');
  if (hostOfUrl(url) !== hostOfUrl(site)) return '';
  const path = url.match(/^https?:\/\/[^/]+(\/[^?#]*)/i)?.[1] ?? '';
  const sitePath = site.replace(/^https?:\/\/[^/]+/i, '');
  const rel = sitePath && path.startsWith(`${sitePath}/`) ? path.slice(sitePath.length) : path;
  return (
    rel
      .match(/^\/(.+?)\/(?:-\/)?issues\/\d+/)?.[1]
      ?.split('/')
      .map(decodeURIComponent)
      .join('/') ?? ''
  );
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
