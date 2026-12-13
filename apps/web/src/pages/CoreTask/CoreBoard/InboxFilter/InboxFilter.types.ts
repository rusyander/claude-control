import type { InboxFacets, InboxFilter } from '../../model/inboxFilter.types';
import type { AreaValue } from '../../model/inboxTicket.types';

export interface InboxFilterProps {
  filter: InboxFilter;
  facets: InboxFacets;
  /** Карточек «Входящих» после фильтра и всего (без фильтра). */
  shown: number;
  total: number;
  areaName: (area: AreaValue) => string;
  onChange: (patch: Partial<InboxFilter>) => void;
  onReset: () => void;
}
