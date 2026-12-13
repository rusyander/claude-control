import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import { inboxFilterOf, inboxSearchOf, type CoreBoardSearch } from '../model/boardSearch';
import { applyInboxFilter, facetsOf, isActive } from '../model/inboxFilter';
import {
  EMPTY_INBOX_FILTER,
  type InboxFilter,
  type InboxFilterContext,
} from '../model/inboxFilter.types';
import { areaLabel, inboxTicketContextOf } from '../model/inboxTicket';
import type { AreaId, AreaValue } from '../model/inboxTicket.types';

/** Подпись области на языке панели: словарь — из i18n, своё имя — как есть. */
export function useAreaName(): (area: AreaValue) => string {
  const { t } = useTranslation();
  return useCallback(
    (area: AreaValue) => areaLabel(area, (id: AreaId) => t(`coreBoard.inbox.areas.${id}`)),
    [t],
  );
}

/**
 * Проводка фильтра «Входящих» для доски: фильтр из адреса, контекст колонки (классы меток считаются
 * по ВСЕМ её карточкам без фильтра — класс не мигает при сужении), варианты со счётом и запись
 * выбора назад в адрес. Фильтр сужает только «Входящие», остальные колонки идут как есть.
 */
export function useInboxFilter(
  search: CoreBoardSearch,
  open: readonly BoardCard[],
  sources: readonly InboxSource[],
  setSearch: (patch: Partial<CoreBoardSearch>) => void,
) {
  const areaName = useAreaName();
  const filter = inboxFilterOf(search);
  const inbox = useMemo(() => open.filter((c) => c.column === 'inbox'), [open]);
  const base = useMemo(() => inboxTicketContextOf(inbox, sources), [inbox, sources]);
  const ctx: InboxFilterContext = useMemo(() => ({ ...base, areaName }), [base, areaName]);
  const patch = (next: Partial<InboxFilter>) => setSearch(inboxSearchOf({ ...filter, ...next }));
  return {
    filter,
    ctx,
    active: isActive(filter),
    /** Все карточки «Входящих» (до фильтра) — для решения, показывать ли строку. */
    inboxTotal: inbox.length,
    /**
     * Варианты со счётом — по тем карточкам, что колонка может показать (`picked`: после чипа
     * группы и «Ждёт вас»), как и «M» в «N из M»: число не называет карточку, которой не видно.
     */
    facets: (picked: readonly BoardCard[]) =>
      facetsOf(
        picked.filter((c) => c.column === 'inbox'),
        filter,
        ctx,
      ),
    apply: (cards: readonly BoardCard[]) => applyInboxFilter(cards, filter, ctx),
    patch,
    reset: () => setSearch(inboxSearchOf(EMPTY_INBOX_FILTER)),
  };
}
