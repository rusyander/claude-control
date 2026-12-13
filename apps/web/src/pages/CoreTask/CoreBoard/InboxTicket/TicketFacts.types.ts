import type { AreaValue, TicketView } from '../../model/inboxTicket.types';

export interface TicketFactsProps {
  view: TicketView;
  title: string;
  /** Основа id: кнопка карточки ссылается на `<id>-meta` и `<id>-facts` через `aria-describedby`. */
  id: string;
  areaName: (area: AreaValue) => string;
  /** Карточка начатой задачи: только исполнитель и автор — области и метки остаются записи. */
  compact?: boolean;
}
