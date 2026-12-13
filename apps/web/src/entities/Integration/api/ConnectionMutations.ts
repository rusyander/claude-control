import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { IntegrationConnection, IntegrationStatus } from '@agentdeck/contracts';
import { apiClient } from '@shared/api/client';
import { queryKeys } from '@shared/api/query-keys';
import { integrationKeys } from './keys';

/**
 * Запись подключений (P207): сохранить, удалить дополнительное, проверить. Ключ уходит отдельным
 * полем и только когда его вписали; ответы его не несут. Каждая команда сбрасывает настройки и
 * весь корень интеграций — полоса окна источников и выбор «Подключение» перечитываются сами.
 */

export interface SaveConnectionPayload {
  kind: IntegrationConnection['kind'];
  connId: string;
  settings: Record<string, unknown>;
  /** Не задан — ключ не трогать; пустая строка — стереть. */
  token?: string;
}

const path = (kind: string, connId: string): string =>
  `/integrations/connections/${encodeURIComponent(kind)}/${encodeURIComponent(connId)}`;

function useConnectionMutation<TVariables, TResult>(
  send: (variables: TVariables) => Promise<TResult>,
  successMessage?: string,
) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: integrationKeys.root });
      void client.invalidateQueries({ queryKey: queryKeys.settings });
    },
    meta: successMessage ? { successMessage } : undefined,
  });
}

export function useSaveConnection() {
  return useConnectionMutation(async ({ kind, connId, settings, token }: SaveConnectionPayload) => {
    const { data } = await apiClient.put<unknown>(path(kind, connId), {
      settings,
      ...(token === undefined ? {} : { token }),
    });
    return data;
  }, 'toasts.saved');
}

export function useRemoveConnection() {
  return useConnectionMutation(
    async ({ kind, connId }: { kind: IntegrationConnection['kind']; connId: string }) => {
      await apiClient.delete(path(kind, connId));
      return true;
    },
  );
}

export function useCheckConnection() {
  return useConnectionMutation(
    async ({ kind, connId }: { kind: IntegrationConnection['kind']; connId: string }) => {
      const { data } = await apiClient.post<IntegrationStatus>(`${path(kind, connId)}/check`);
      return data;
    },
  );
}
