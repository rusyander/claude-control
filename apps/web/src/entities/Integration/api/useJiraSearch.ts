import { useQuery } from '@tanstack/react-query';
import { integrationKeys } from './keys';
import type { JiraIssue } from '@agentdeck/contracts';
import { apiClient } from '@shared/api/client';
import { SEARCH_LIMIT } from './IntegrationSearchApi.constants';

/** Поиск задач; `connection` — закреплённое подключение (P207), пусто — выбор сервера. */
export function useJiraSearch(query: string, connection = '') {
  return useQuery({
    queryKey: [...integrationKeys.jiraSearch(query), connection],
    queryFn: async (): Promise<JiraIssue[]> => {
      const { data } = await apiClient.get<JiraIssue[]>('/integrations/jira/search', {
        params: { q: query, limit: SEARCH_LIMIT, ...(connection ? { connection } : {}) },
      });
      return data;
    },
    enabled: query.trim().length > 0,
  });
}
