import { useEffect, useMemo } from 'react';
import type { AgentRun } from '@shared/lib/agent-runs';
import { isStreamShown, type StreamState } from '@shared/lib/chat-stream';
import { useChatAutoRefresh, useChatMessages, useChatProgress } from '@entities/Chat';
import { useAgentPane } from '@entities/AgentTree';
import { lastTurnFacts, useTurnToolHint } from '@entities/Platform';
import { withCarriedAnswer, withoutLiveTurn } from '../lib/liveTurn';
import { cleanPending } from '../lib/pending';
import type { ChatSession } from './useChatSession';
import { useMessagesLimit } from './useMessagesLimit';

export interface ChatFeedInput {
  /**
   * Открытый разговор (у черновика его ещё нет) и оптимистичные реплики — встают в ленту после
   * истории и снимаются, когда история их принесла.
   */
  session: Pick<ChatSession, 'activeChat' | 'pending' | 'setPending'>;
  /**
   * Потребитель маршрута контура: `groups` у звена разделения, иначе по CLI разговора — `chat`
   * у Claude, `foreign:<cli>` у другого (`chatConsumerOf`).
   */
  consumer: string;
  run: AgentRun;
  stream: StreamState;
  isRunning: boolean;
}

/**
 * Что показывает лента открытого разговора: окно истории, сама история без
 * текущего хода, лента целиком (с пузырями и ответом, перенесённым через
 * границу хода), подсказка контура под лентой, автообновление мимо панели,
 * прогресс агента и ход субагента справа. Вынесено из `ChatPage` целиком.
 */
export function useChatFeed({ session, consumer, run, stream, isRunning }: ChatFeedInput) {
  const activeChatId = session.activeChat?.id;
  const { pending, setPending } = session;
  // Размер окна ленты: «Загрузить ещё» растит его, возврат в отлистанный
  // разговор возвращает и его окно (подробности — в хуке).
  const messagesLimit = useMessagesLimit(activeChatId);
  const messages = useChatMessages(activeChatId, messagesLimit.limit);
  const messageList = messages.data?.messages ?? [];
  // Пока потоковый пузырь на экране, текущий ход агента рисует он один: из
  // истории такой ход убираем, иначе перечитка ленты посреди прогона
  // показывает те же вызовы дважды — по разу из каждого источника.
  // Граница — начало ТЕКУЩЕГО хода: прогон чата на ядре ведёт и ход слова «на ходу» (`turnAt`),
  // и ответ прошлого хода к этому времени уже в истории, а не в пузыре.
  const shownHistory = withoutLiveTurn(
    messageList,
    run.turnAt ?? run.startedAt,
    isStreamShown(stream),
  );
  // Лента целиком: история, пузыри и ответ хода, закрытого границей `nextTurn`, пока перечитка
  // истории его не принесла (иначе он пропадал на эти секунды — core-chat-097).
  const carried = run.carried;
  const runFrom = run.startedAt;
  // Отправка прогона по часам окна: пузыри раньше неё — прошлых прогонов (общее правило).
  const sentAt = run.sentAt;
  const feedMessages = useMemo(
    () => withCarriedAnswer(shownHistory, pending, carried, runFrom, sentAt),
    [shownHistory, pending, carried, runFrom, sentAt],
  );
  // Снятие оптимистичных пузырей из состояния (`cleanPending`): в своём прогоне — только
  // пришедшие репликой этого прогона, после него — общее правило `keepPending` со страховкой по
  // времени. Лента выше сверяет их и сама, при рисовании: этот эффект срабатывает после кадра.
  useEffect(() => {
    if (pending.length === 0 || !messages.data) return;
    setPending((current) =>
      cleanPending(current, messageList, { running: isRunning, runFrom, sentAt }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.data]);
  // Ход через контур без вызовов или с вызовом текстом — назвать под лентой
  // (развилки 3 и 5): иначе «агент ничего не сделал» выглядит поломкой панели.
  const toolHint = useTurnToolHint(consumer, lastTurnFacts(messageList), isRunning);
  // Разговор мог продолжиться мимо панели — из терминала или расширения
  // редактора. Такой ход не даёт потока событий, и лента жила бы снимком на
  // момент открытия: вопрос агента человек увидел бы только после F5. То же
  // с припаркованным прогоном — потока к нему нет, правда в транскрипте. Граница хода (`turnAt`)
  // перечитывает переписку сразу: ответ прошлого хода пузырь уже отдал истории.
  useChatAutoRefresh(
    activeChatId,
    isRunning,
    run.stalled === true || run.parked === true,
    run.turnAt,
  );
  // Прогресс агента читается из транскрипта, поэтому нужен настоящий id сессии:
  // у нового разговора он появляется только с первым событием потока.
  const progressChatId = activeChatId ?? run.sessionId;
  const progress = useChatProgress(progressChatId, isRunning);
  // Ход субагента справа — открыт деревом или переходом из карточки группы.
  const agentPane = useAgentPane(progressChatId);
  return {
    messagesLimit,
    messages,
    messageList,
    shownHistory,
    feedMessages,
    toolHint,
    progressChatId,
    progress,
    agentPane,
  };
}
