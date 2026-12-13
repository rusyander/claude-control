import { useQuery } from '@tanstack/react-query';
import type { JiraProject } from '@agentdeck/contracts';
import { apiClient } from '@shared/api/client';
import { integrationKeys } from './keys';

/**
 * Проекты Jira; `connection` — закреплённое подключение (P207): список читается с ЕГО сайта.
 * Ключ запроса продолжает общий префикс, поэтому сброс `jiraProjects` задевает все подключения.
 */
export function useJiraProjects(isEnabled: boolean, connection = '') {
  return useQuery({
    queryKey: [...integrationKeys.jiraProjects, connection],
    queryFn: async (): Promise<JiraProject[]> => {
      const { data } = await apiClient.get<JiraProject[]>('/integrations/jira/projects', {
        params: connection ? { connection } : undefined,
      });
      return data;
    },
    enabled: isEnabled,
  });
}
