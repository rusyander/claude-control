import { useTranslation } from 'react-i18next';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import { Badge } from '@shared/ui/badge';
import { useAreaName } from '../CoreBoard/useInboxFilter';
import { ticketView } from '../model/inboxTicket';
import type { InboxTicketContext, TicketView } from '../model/inboxTicket.types';
import { Fact } from './CardFact';
import styles from './CoreTaskCardModal.module.scss';

const M = 'coreBoard.inbox.modal';

type Hidden = TicketView['hidden'];

/** Скрытые метки строками по причине, в порядке первой встречи: причина пишется раз на строку. */
function hiddenByClass(hidden: Hidden): [Hidden[number]['cls'], string[]][] {
  const rows = new Map<Hidden[number]['cls'], string[]>();
  for (const { label, cls } of hidden) rows.set(cls, [...(rows.get(cls) ?? []), label]);
  return [...rows];
}

/**
 * Свойства тикета в окне карточки «Входящих»: исполнитель, автор, статус в трекере, области и ВСЕ
 * метки. Метки, скрытые с карточки (отбор источника, ошибка, общие), здесь приглушены, и рядом
 * текстом написано, почему их нет на карточке, — не подсказкой наведения: её не достать ни с
 * клавиатуры, ни пальцем. Нет блока тикета — строк нет (старая запись, не трекер).
 */
export function CardTicketFacts({ card, ctx }: { card: BoardCard; ctx: InboxTicketContext }) {
  const { t } = useTranslation();
  const areaName = useAreaName();
  const view = card.kind === 'entry' ? ticketView(card, ctx) : null;
  const ticket = card.ticket;
  if (!view || !ticket) return null;
  return (
    <>
      <Fact name="assignee" term={t(`${M}.assignee`)}>
        {ticket.assignees.length > 0 ? ticket.assignees.join(', ') : null}
      </Fact>
      <Fact name="author" term={t(`${M}.author`)}>
        {ticket.author ?? null}
      </Fact>
      <Fact name="tracker-status" term={t(`${M}.status`)}>
        {[ticket.status, ticket.type, ticket.priority].filter(Boolean).join(' · ') || null}
      </Fact>
      <Fact name="areas" term={t(`${M}.areas`)}>
        {view.areas.length > 0 ? (
          <span className={styles.chips}>
            {view.areas.map((area) => (
              <Badge key={area} tone="info">
                {areaName(area)}
              </Badge>
            ))}
          </span>
        ) : null}
      </Fact>
      <Fact name="labels" term={t(`${M}.labels`)}>
        {ticket.labels.length > 0 ? (
          <span className={styles.labelRows}>
            {view.shown.length > 0 && (
              <span className={styles.chips}>
                {view.shown.map((label) => (
                  <span key={label} className={styles.label} data-card-label={label}>
                    {label}
                  </span>
                ))}
              </span>
            )}
            {hiddenByClass(view.hidden).map(([cls, labels]) => (
              <span key={cls} className={styles.hiddenRow} data-card-label-reason={cls}>
                <span className={styles.chips}>
                  {labels.map((label) => (
                    <span
                      key={label}
                      className={styles.labelHidden}
                      data-card-label={label}
                      data-card-label-class={cls}
                    >
                      {label}
                    </span>
                  ))}
                </span>
                <span className={styles.hiddenWhy}>
                  {t(`${M}.hidden`, { reason: t(`coreBoard.inbox.labelClass.${cls}`) })}
                </span>
              </span>
            ))}
          </span>
        ) : null}
      </Fact>
    </>
  );
}
