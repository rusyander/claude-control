import type { IntegrationLink, IntegrationLinks } from '@agentdeck/contracts';
import {
  CONNECTION_ID_PATTERN,
  type ConnectionKind,
} from '@agentdeck/contracts/integration-connections';
import type { AppStore } from '../../lib/app-store/app-store.ts';
import { connectionsFor } from './connections/connections.ts';
import { normalizeProjectPath } from '../../lib/app-store/projects.ts';
import { matchesProject } from '../group-activation/group-activation.ts';
import { invalidField } from './errors.ts';

/**
 * Привязка проекта к внешнему миру: какой проект Jira, какая задача, какая
 * страница Confluence.
 *
 * Это единственное, чего агент не может узнать сам: в репозитории нигде не
 * написано, что работа относится к тикету PRJ-1234, а требования лежат на
 * такой-то странице. Человек говорит это один раз, и дальше строку получают все
 * — и панель, и агент через свой MCP.
 */

export function readLinks(store: AppStore, path: string): IntegrationLinks {
  return store.getIntegrationLinks(requirePath(path));
}

export function writeLink(
  store: AppStore,
  path: string,
  groupId: string | undefined,
  link: IntegrationLink,
): IntegrationLinks {
  const where = requirePath(path);
  requireKnownPins(store, link);
  return store.setIntegrationLink(where, groupId, link);
}

/** Поле закрепления → системы, среди подключений которых ищется id (P207). */
const PIN_KINDS: Record<PinField, readonly ConnectionKind[]> = {
  jiraConnection: ['jira'],
  confluenceConnection: ['confluence'],
  forgeConnection: ['gitlab', 'github'],
};

type PinField = 'jiraConnection' | 'confluenceConnection' | 'forgeConnection';

/**
 * Закрепление называет СУЩЕСТВУЮЩЕЕ подключение. Названное и пропавшее читатели считают отказом
 * (никакого соседнего сайта), поэтому опечатка, принятая молча, выключила бы публикацию и дефекты
 * проекта до первого «почему не работает». Удалённое позже — та же красная строка у читателя.
 */
function requireKnownPins(store: AppStore, link: IntegrationLink): void {
  for (const field of Object.keys(PIN_KINDS) as PinField[]) {
    const id = link[field];
    if (id === undefined) continue;
    const known =
      CONNECTION_ID_PATTERN.test(id) &&
      PIN_KINDS[field].some((kind) => connectionsFor(store, kind).some((c) => c.id === id));
    if (!known) {
      throw invalidField(
        `link.${field}`,
        `подключения «${id}» нет в настройках`,
        'link-connection-unknown',
        { field: `link.${field}`, id },
      );
    }
  }
}

/** Закрепления подключений для рабочей папки — то, что передают читателям как `pin`. */
export function pinsForCwd(
  store: AppStore,
  cwd: string | undefined,
): { jira?: string; confluence?: string; forge?: string } {
  const link = cwd ? linkForCwd(store, cwd)?.link : undefined;
  return {
    ...(link?.jiraConnection ? { jira: link.jiraConnection } : {}),
    ...(link?.confluenceConnection ? { confluence: link.confluenceConnection } : {}),
    ...(link?.forgeConnection ? { forge: link.forgeConnection } : {}),
  };
}

export function dropLink(
  store: AppStore,
  path: string,
  groupId: string | undefined,
): IntegrationLinks {
  return store.removeIntegrationLink(requirePath(path), groupId);
}

/**
 * Привязка, действующая для рабочей папки прогона: сначала своя группа, потом
 * сам проект. Копия ветки (`<репозиторий>-worktrees/<ветка>`) — тот же проект:
 * тикет и требования от смены ветки не меняются.
 */
export function linkForCwd(
  store: AppStore,
  cwd: string,
  groupId?: string,
): { link: IntegrationLink; projectPath: string } | undefined {
  if (!normalizeProjectPath(cwd)) return undefined;

  for (const [projectPath, links] of Object.entries(store.getAllIntegrationLinks())) {
    // То же правило, что у привязки групп: сам проект, вложенное, копии рядом и на рабочем томе.
    if (!matchesProject(projectPath, cwd)) continue;

    const group = groupId ? links.groups[groupId] : undefined;
    const link = { ...links.project, ...group };
    if (Object.keys(link).length === 0) continue;
    return { link, projectPath };
  }
  return undefined;
}

function requirePath(path: string): string {
  const value = String(path ?? '').trim();
  if (!value)
    throw invalidField('path', 'не указан каталог проекта', 'request-project-dir-missing', {
      field: 'path',
    });
  return value;
}
