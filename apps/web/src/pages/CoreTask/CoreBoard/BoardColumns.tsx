import { useTranslation } from 'react-i18next';
import type { BoardCard, BoardColumn } from '@agentdeck/contracts/core/board';
import { STAGE_COLUMNS, cardsByColumn } from '@entities/CoreTask';
import { Badge } from '@shared/ui/badge';
import { Button } from '@shared/ui/button';
import { Typography } from '@shared/ui/typography';
import { cn } from '@shared/lib/cn';
import { selectable, type Selection } from '../model/boardSelection';
import type { InboxTicketContext } from '../model/inboxTicket.types';
import { BoardCardTile } from './BoardCardTile';
import styles from './CoreBoard.module.scss';
import type { BoardDrag } from './useBoardDrag';
import type { PickMode } from './useBoardSelection';

interface BoardColumnsProps {
  cards: readonly BoardCard[];
  onOpen: (card: BoardCard) => void;
  /** Метка ряда для QA и экранного диктора: вся доска или полоса группы. */
  lane?: string;
  /** Классы меток и типичный приоритет «Входящих» — для свойств тикета на карточке. */
  ticketCtx: InboxTicketContext;
  /** Сколько карточек в колонке до фильтра; отличается — значок «N из M». */
  totals?: Partial<Record<BoardColumn, number>> | undefined;
  /** Фильтр включён: пустая под ним колонка предлагает его сбросить. */
  onResetFilter?: (() => void) | undefined;
  /** Выбранные карточки; без `onSelect` выбора на этой доске нет. */
  selection?: Selection | undefined;
  onSelect?: ((card: BoardCard, mode: PickMode) => void) | undefined;
  /** «Выбрать все» колонки: то, что она показывает сейчас, и можно выбрать. */
  onSelectColumn?: ((column: BoardColumn) => void) | undefined;
  /** Перетаскивание: колонки «Входящие» и «Очередь» принимают, остальные называют причину. */
  drag?: BoardDrag | undefined;
}

/**
 * Колонки стадий слева направо — порядок контракта; в какой колонке карточка, решило ядро.
 * Ход карточки — кнопками её окна, только разрешённые; записи можно выбрать (чекбокс, Ctrl/Shift
 * с нажатием, «Выбрать все» колонки) и сдвинуть вместе — кнопками строки действий или перетаскиванием
 * во «Входящие», «Очередь» и «Отклонить». Свободного перетаскивания по стадиям нет: остальные
 * колонки ведёт журнал задачи, и на время перетаскивания они говорят это. Список колонки
 * прокручивается сам: триста карточек «Входящих» не растягивают доску и соседние колонки.
 */
export function BoardColumns({
  cards,
  onOpen,
  lane,
  ticketCtx,
  totals,
  onResetFilter,
  selection,
  onSelect,
  onSelectColumn,
  drag,
}: BoardColumnsProps) {
  const { t } = useTranslation();
  const byColumn = cardsByColumn(cards);
  return (
    <div
      className={styles.columns}
      data-board-columns={lane ?? 'all'}
      data-board-selecting={selection && selection.size > 0 ? '' : undefined}
    >
      {STAGE_COLUMNS.map((column) => {
        const list = byColumn[column];
        const name = t(`coreBoard.columns.${column}`);
        const total = totals?.[column];
        const narrowed = total !== undefined && total !== list.length;
        const pickable = onSelect ? list.filter(selectable).length : 0;
        // Приёмник — «Входящие» и «Очередь», и только если тянутым карточкам ядро этот ход разрешило.
        const target = column === 'inbox' || column === 'queue' ? column : null;
        const accepts = drag?.active === true && target !== null && drag.canDrop(target);
        const refuses = drag?.active === true && target === null;
        return (
          <section
            key={column}
            className={cn(
              styles.column,
              accepts && styles.columnDrop,
              refuses && styles.columnNoDrop,
            )}
            onDragOver={accepts ? (e) => e.preventDefault() : undefined}
            onDrop={
              accepts && target
                ? (e) => {
                    e.preventDefault();
                    drag.drop(target);
                  }
                : undefined
            }
            data-board-drop={accepts ? column : undefined}
            aria-label={
              narrowed
                ? t('coreBoard.inbox.column.aria', { name, shown: list.length, total })
                : t('coreBoard.columnAria', { name, count: list.length })
            }
            data-board-column={column}
            data-board-column-count={list.length}
            data-board-column-total={narrowed ? total : undefined}
          >
            <div className={styles.columnHead}>
              <Typography variant="body-sm" weight="medium" as="h3">
                {name}
              </Typography>
              <Badge tone={column === 'waiting' && list.length > 0 ? 'warning' : 'neutral'}>
                {narrowed
                  ? t('coreBoard.inbox.column.count', { shown: list.length, total })
                  : list.length}
              </Badge>
            </div>
            {refuses && (
              <Typography variant="caption" color="subtle" as="span" data-board-no-drop>
                {t('coreBoard.bulk.drag.noDrop')}
              </Typography>
            )}
            {pickable > 0 && onSelectColumn && (
              <div className={styles.columnSelectAll}>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => onSelectColumn(column)}
                  data-board-column-select-all={column}
                >
                  {t(narrowed ? 'coreBoard.bulk.select.allFiltered' : 'coreBoard.bulk.select.all', {
                    count: pickable,
                  })}
                </Button>
              </div>
            )}
            {list.length === 0 && !narrowed && (
              <Typography variant="caption" color="muted" as="span">
                {t('coreBoard.columnEmpty')}
              </Typography>
            )}
            {list.length === 0 && narrowed && (
              <div className={styles.columnFiltered} data-board-column-filtered>
                <Typography variant="caption" color="subtle" as="span">
                  {t('coreBoard.inbox.column.empty')}
                </Typography>
                {onResetFilter && (
                  <Button variant="ghost" size="sm" onClick={onResetFilter}>
                    {t('coreBoard.inbox.column.reset')}
                  </Button>
                )}
              </div>
            )}
            {list.length > 0 && (
              // Своя прокрутка колонки — намеренная, как у канбан-досок: 300 карточек «Входящих»
              // не растягивают доску, а страница прокручивает остальное (data-scroll-own для замеров).
              <div className={styles.columnList} data-board-column-list data-scroll-own>
                {list.map((card) => (
                  <BoardCardTile
                    key={card.id}
                    card={card}
                    onOpen={onOpen}
                    ticketCtx={ticketCtx}
                    selected={selection?.has(card.id) ?? false}
                    onSelect={onSelect}
                    onDragStart={drag?.start}
                    onDragEnd={drag?.end}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
