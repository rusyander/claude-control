import type { BoardCard } from '@agentdeck/contracts/core/board';
import type { BoardMove } from '@entities/CoreTask';
import type { InboxTicketContext } from '../model/inboxTicket.types';

export interface CoreTaskCardModalProps {
  card: BoardCard;
  /** Колонка карточки в порядке доски — сосед сверху для хода «Выше». */
  column: readonly BoardCard[];
  onClose: () => void;
  /** Ход карточки — состояние доски, не окна (отказ переживает перечитку). */
  move: BoardMove;
  /** Снимок карточки в миг хода из окна. */
  onSend: (card: BoardCard) => void;
  /** Окно держит снимок: карточка на доске уже ушла или стала другой. */
  stale: boolean;
  /** Классы меток «Входящих» — строки тикета в фактах. */
  ticketCtx?: InboxTicketContext;
  /** Причина «нет репозитория» предлагает открыть окно источников доски. */
  onOpenSources?: () => void;
}
