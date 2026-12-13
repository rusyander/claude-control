import { useTranslation } from 'react-i18next';
import { Badge } from '@shared/ui/badge';
import { Typography } from '@shared/ui/typography';
import { CARD_LABELS_SHOWN } from '../../model/inboxTicket.types';
import styles from './TicketFacts.module.scss';
import type { TicketFactsProps } from './TicketFacts.types';

const C = 'coreBoard.inbox.card';

/**
 * Свойства тикета на карточке «Входящих» (A4): строка «ключ · тип · статус · приоритет», название в
 * три строки, исполнитель (или приглушённое «не назначена»), области и до трёх различающих меток
 * с «+N». Служебные метки (отбор источника, ошибка, общие для всех) сюда не попадают — их видно в
 * окне карточки. Всё внутри — фразовые span: карточка целиком — кнопка.
 */
export function TicketFacts({ view, title, id, areaName, compact = false }: TicketFactsProps) {
  const { t } = useTranslation();
  const labels = compact ? [] : view.shown.slice(0, CARD_LABELS_SHOWN);
  const areas = compact ? [] : view.areas;
  return (
    <span className={styles.facts} data-ticket-facts>
      {view.meta.length > 0 && (
        <span className={styles.meta} id={`${id}-meta`} data-ticket-meta>
          {view.meta.join(' · ')}
        </span>
      )}
      <Typography variant="body-sm" weight="medium" as="span" clamp={3} className={styles.title}>
        {title}
      </Typography>
      <span className={styles.details} id={`${id}-facts`}>
        <span className={styles.person} data-ticket-assignee={view.assignee ?? ''}>
          {view.assignee ?? <span className={styles.unassigned}>{t(`${C}.unassigned`)}</span>}
          {view.moreAssignees > 0 && ` ${t(`${C}.moreAssignees`, { count: view.moreAssignees })}`}
        </span>
        {view.author && (
          <span className={styles.author} title={view.author} data-ticket-author={view.author}>
            {t(`${C}.by`, { name: view.author })}
          </span>
        )}
        {areas.length > 0 && (
          <span className={styles.row} data-ticket-areas>
            {areas.map((area) => (
              <Badge key={area} tone="info">
                {areaName(area)}
              </Badge>
            ))}
          </span>
        )}
        {labels.length > 0 && (
          <span className={styles.row} data-ticket-labels>
            {labels.map((label) => (
              <span key={label} className={styles.label} title={label} data-ticket-label={label}>
                {label}
              </span>
            ))}
            {view.extraCount > 0 && (
              <span
                className={styles.more}
                aria-label={t(`${C}.moreAria`, { count: view.extraCount })}
                data-ticket-more={view.extraCount}
              >
                {t(`${C}.more`, { count: view.extraCount })}
              </span>
            )}
          </span>
        )}
      </span>
    </span>
  );
}
