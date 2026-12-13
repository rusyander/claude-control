import { useQuery } from '@tanstack/react-query';
import type { CatalogReply, IntegrationConnection } from '@agentdeck/contracts';
import { apiClient } from '@shared/api/client';
import { integrationKeys } from './keys';

/**
 * Подключения систем (P207) и их каталоги — только чтение. Токен сюда не приходит никогда: в ответе
 * `hasToken` и маска; причина непрочитанного каталога — код, текст выбирает экран.
 */

export type CatalogKind = 'jira' | 'gitlab';
export type CatalogName = 'projects' | 'boards' | 'labels';

export interface CatalogQuery {
  /** Поиск на стороне системы — когда каталог обрезан по потолку. */
  q?: string;
  /** Метки GitLab — из этих проектов. */
  projects?: readonly string[];
}

async function listConnections(): Promise<IntegrationConnection[]> {
  const { data } = await apiClient.get<IntegrationConnection[]>('/integrations/connections');
  return data;
}

export function useIntegrationConnections() {
  // Читается заново при каждом открытии окна (общие 30 с здесь не годятся): подключение, удалённое
  // с телефона или через MCP, иначе полминуты висело бы в полосе и в выборе «Подключение».
  return useQuery({
    queryKey: integrationKeys.connections,
    queryFn: listConnections,
    staleTime: 0,
  });
}

/** Каталог подключения; `enabled` — окно выбора открыто (каталог не тянут заранее). */
export function useConnectionCatalog(
  kind: CatalogKind,
  connId: string,
  catalog: CatalogName,
  query: CatalogQuery,
  enabled: boolean,
) {
  const q = query.q?.trim() ?? '';
  const projects = (query.projects ?? []).join(',');
  return useQuery({
    queryKey: integrationKeys.catalog(kind, connId, catalog, q, projects),
    enabled,
    // Сервер держит ответ 60 с; окно не переспрашивает чаще.
    staleTime: 60_000,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (projects) params.set('projects', projects);
      const tail = params.size > 0 ? `?${params}` : '';
      const { data } = await apiClient.get<CatalogReply>(
        `/integrations/${kind}/${encodeURIComponent(connId)}/catalog/${catalog}${tail}`,
      );
      return data;
    },
  });
}
