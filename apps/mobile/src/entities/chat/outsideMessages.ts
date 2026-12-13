import { useRef } from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { OutsideMessages } from '@agentdeck/contracts/chat-inbox';
import { ApiError, api } from '../../shared/api/client';
import { dict } from '../../shared/config/i18n';
import { createOutsideSendIds } from './outsideSendIds';

/** Как часто перечитывать статус сообщений: «ждёт шага» сменяется «передано». */
const POLL_MS = 3_000;

const key = (sessionId: string) => ['outside-messages', sessionId] as const;

/**
 * Сообщения с телефона в ход, идущий в терминале или VS Code: что ещё ждёт
 * ближайшего шага агента, а что хук панели уже отдал ему.
 */
export function useOutsideMessages(sessionId: string): UseQueryResult<OutsideMessages> {
  return useQuery({
    queryKey: key(sessionId),
    queryFn: () => api.get<OutsideMessages>('/outside/messages', { sessionId }),
    enabled: Boolean(sessionId),
    refetchInterval: POLL_MS,
  });
}

/**
 * Отправка со своей меткой: связь оборвалась после того, как панель сообщение приняла, —
 * повтор того же текста панель узнаёт и второй раз не ставит (15.1 ack). До панели не дошли
 * вовсе (`status 0`) — говорим прямо, что текст остался в поле и повтор безопасен.
 */
export function useSendOutsideMessage(
  sessionId: string,
): UseMutationResult<{ id: string }, Error, string> {
  const queryClient = useQueryClient();
  const ids = useRef(createOutsideSendIds()).current;
  return useMutation<{ id: string }, Error, string>({
    mutationFn: async (text) => {
      try {
        return await api.post<{ id: string }>('/outside/messages', {
          sessionId,
          text,
          clientId: ids.idFor(text),
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 0) {
          throw new Error(dict().delivery.outsideNotSent, { cause: error });
        }
        throw error;
      }
    },
    onSuccess: () => {
      ids.delivered();
      void queryClient.invalidateQueries({ queryKey: key(sessionId) });
    },
  });
}
