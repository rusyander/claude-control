import { memo, useId, type DragEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import { shortGroupId } from '@entities/CoreTask';
import { cn } from '@shared/lib/cn';
import { Badge } from '@shared/ui/badge';
import { Typography } from '@shared/ui/typography';
import { clickIntent, selectable } from '../model/boardSelection';
import { reasonView } from '../model/entryReason';
import { NO_TICKET_CONTEXT, sourceChipOf, ticketView } from '../model/inboxTicket';
import type { InboxTicketContext } from '../model/inboxTicket.types';
import styles from './CoreBoard.module.scss';
import { reasonText } from './InboxTicket/reasonText';
import { TicketFacts } from './InboxTicket/TicketFacts';
import { RelatedHint } from './Related/RelatedHint';
import type { PickMode } from './useBoardSelection';
import { useAreaName } from './useInboxFilter';

interface BoardCardTileProps {
  card: BoardCard;
  onOpen: (card: BoardCard) => void;
  /** Классы меток и типичный приоритет «Входящих»; нет — все метки видны, приоритет пишется. */
  ticketCtx?: InboxTicketContext;
  /** Карточка выбрана для массового хода. */
  selected?: boolean;
  /** Есть — запись с разрешённым ходом можно выбрать; нет (закрытые, окно) — чекбокса нет. */
  onSelect?: (card: BoardCard, mode: PickMode) => void;
  /** Начало и конец перетаскивания: карточку, которую можно выбрать, можно и тянуть. */
  onDragStart?: (card: BoardCard, e: DragEvent) => void;
  onDragEnd?: () => void;
}

/**
 * Карточка на доске: название и значки фактов от ядра — «ждёт вас», неблокирующие вопросы, единицы,
 * источник, группа, перехват. Нажатие открывает окно карточки — у любой карточки, без исключений;
 * Ctrl/Cmd и Shift с нажатием, как и чекбокс рядом, выбирают запись для массового хода.
 */
export const BoardCardTile = memo(function BoardCardTile({
  card,
  onOpen,
  ticketCtx,
  selected = false,
  onSelect,
  onDragStart,
  onDragEnd,
}: BoardCardTileProps) {
  const { t } = useTranslation();
  const areaName = useAreaName();
  const id = useId();
  const C = 'coreBoard.card';
  const title = card.title || t(`${C}.untitled`);
  // Свойства тикета видны и у задачи, начатой из записи: исполнитель, автор, тип остаются на доске.
  const ticket = ticketView(card, ticketCtx ?? NO_TICKET_CONTEXT);
  const chip = sourceChipOf(card.source);
  const reason = reasonView(card.reason);
  const described = ticket
    ? [ticket.meta.length > 0 ? `${id}-meta` : '', `${id}-facts`].filter(Boolean).join(' ')
    : undefined;
  const select = onSelect !== undefined && selectable(card) ? onSelect : undefined;
  // Ctrl/Cmd — переключить карточку, Shift — диапазон; без клавиш — окно карточки, как всегда.
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    const intent = clickIntent(select !== undefined, e);
    if (select && intent !== 'open') select(card, intent);
    else onOpen(card);
  };
  return (
    <div
      className={cn(styles.cardWrap, selected && styles.cardSelected)}
      data-board-card-wrap={card.id}
      data-board-card-selected={selected || undefined}
      draggable={select !== undefined && onDragStart !== undefined ? true : undefined}
      onDragStart={select && onDragStart ? (e) => onDragStart(card, e) : undefined}
      onDragEnd={select && onDragEnd ? onDragEnd : undefined}
    >
      {select && (
        <input
          type="checkbox"
          className={styles.cardSelect}
          checked={selected}
          // Состояние решает щелчок: в нём видно Shift, а `change` его не несёт.
          onChange={() => {}}
          onClick={(e) => select(card, e.shiftKey ? 'range' : 'toggle')}
          aria-label={t('coreBoard.bulk.select.card', { title })}
          data-board-card-select={card.id}
        />
      )}
      <button
        type="button"
        className={cn(
          styles.card,
          card.waiting && styles.cardWaiting,
          select && styles.cardPickable,
        )}
        onClick={onClick}
        aria-label={t(`${C}.open`, { title })}
        aria-describedby={described}
        data-board-card={card.id}
        data-board-card-kind={card.kind}
        data-board-card-column={card.column}
        data-board-card-waiting={card.waiting || undefined}
      >
        {ticket ? (
          <TicketFacts
            view={ticket}
            title={title}
            id={id}
            areaName={areaName}
            compact={card.kind === 'task'}
          />
        ) : (
          <Typography variant="body-sm" weight="medium" as="span" className={styles.cardTitle}>
            {title}
          </Typography>
        )}
        <span className={styles.chips}>
          {card.waiting && <Badge tone="warning">{t(`${C}.waiting`)}</Badge>}
          {card.questions > 0 && (
            <span title={t(`${C}.questionsHint`)} data-board-card-questions={card.questions}>
              <Badge tone="info">{t(`${C}.questions`, { count: card.questions })}</Badge>
            </span>
          )}
          {card.units && (
            <Badge tone="neutral">
              {t(`${C}.units`, { done: card.units.done, total: card.units.total })}
            </Badge>
          )}
          {card.source && (
            <span
              data-board-card-source={chip ? `${chip.system}:${chip.project}` : card.source.kind}
            >
              <Badge tone="neutral">
                {chip
                  ? `${t(`coreBoard.inbox.filter.system.${chip.system}`)} · ${chip.project}`
                  : t(`coreBoard.source.${card.source.kind}`)}
              </Badge>
            </span>
          )}
          {card.launchOrigin && <Badge tone="accent">{t(`${C}.fromChat`)}</Badge>}
          {card.groupId && (
            <Badge tone="neutral">{`${t(`${C}.group`)} ${shortGroupId(card.groupId)}`}</Badge>
          )}
          {card.takeover && <Badge tone="warning">{t(`${C}.takeover`)}</Badge>}
          <RelatedHint card={card} />
        </span>
        {reason && (
          // Причина словами панели; проза ядра — только подсказкой (A6).
          <Typography
            variant="caption"
            color="subtle"
            as="span"
            truncate
            title={reason.raw}
            data-board-card-reason={reason.parts.map((p) => p.kind).join(' ')}
          >
            {reasonText(reason, t)}
          </Typography>
        )}
      </button>
    </div>
  );
});
