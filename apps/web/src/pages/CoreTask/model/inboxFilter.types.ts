/**
 * Типы и пустое значение фильтра «Входящих» живут в контрактах (`core/board-filter`): тот же фильтр
 * читает ассистент панели, второй копии нет.
 */
export {
  EMPTY_INBOX_FILTER,
  type AssigneePick,
  type FacetOption,
  type InboxFacets,
  type InboxFilter,
  type InboxFilterContext,
  type LabelFacet,
} from '@agentdeck/contracts/core/board-filter';
