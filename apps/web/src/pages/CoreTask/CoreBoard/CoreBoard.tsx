import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { BoardCard, BoardColumn } from '@agentdeck/contracts/core/board';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import {
  cardsByColumn,
  coreRefusalOf,
  filterCards,
  groupIdsOf,
  lanesOf,
  sentPhaseOf,
  shortGroupId,
  useBoardMove,
  useCoreBoard,
  waitingCount,
  windowCardOf,
} from '@entities/CoreTask';
import { CoreFaultCard } from '@features/CoreFault';
import { EmptyState } from '@shared/ui/empty-state';
import { SkeletonList } from '@shared/ui/skeleton';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { CoreTaskCardModal } from '../CoreTaskCardModal/CoreTaskCardModal';
import { selectedCards, type Selection } from '../model/boardSelection';
import { preparedIdsOf, type CoreBoardSearch, type PreparedAction } from '../model/boardSearch';
import { BoardClosed } from './BoardClosed';
import { BoardColumns } from './BoardColumns';
import { BoardToolbar } from './BoardToolbar';
import { BulkBar } from './BulkBar/BulkBar';
import { RejectDrop } from './BulkBar/RejectDrop';
import { useBulkActions } from './BulkBar/useBulkActions';
import { useBoardDrag, type BoardDrag } from './useBoardDrag';
import { useBoardSelection, type PickMode } from './useBoardSelection';
import styles from './CoreBoard.module.scss';
import type { InboxTicketContext } from '../model/inboxTicket.types';
import { BoardInbox, type InboxDialog } from './Inbox/BoardInbox';
import { useInboxConfig } from './Inbox/inboxApi';
import { InboxFilter } from './InboxFilter/InboxFilter';
import { useInboxFilter } from './useInboxFilter';

interface CoreBoardProps {
  search: CoreBoardSearch;
}

const NO_CARDS: BoardCard[] = [];
/** Источников «Входящих» нет: тот же пустой массив на каждом рендере, памятки фильтра держатся. */
const NO_SOURCES: readonly InboxSource[] = [];

/**
 * Доска задач ядра (этап 12, B7, D13): вид раздела `/core` по умолчанию. Карточки, колонки,
 * «ждёт вас» и разрешённые ходы — из ОДНОГО ответа ядра `GET /v1/board`, перечитываемого раз в
 * 5 с; панель только раскладывает его. `?lane=group` — полосы групп (бывшая страница «Группы»),
 * `?group=<id>` — одна группа.
 */
export function CoreBoard({ search }: CoreBoardProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const board = useCoreBoard();
  const [waitingOnly, setWaitingOnly] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  // Ход из окна живёт здесь, а не в окне: перечитка доски после отказа может убрать карточку
  // (вторая страница её отклонила) или подменить её задачей — отказ остаётся виден на снимке.
  const move = useBoardMove();
  const [sentFrom, setSentFrom] = useState<BoardCard | null>(null);
  // Один и тот же обработчик на всех рендерах: плитки под `memo` не перерисовываются на выборе значения.
  const resetMove = useRef(move.reset);
  resetMove.current = move.reset;
  const openCard = useCallback((card: BoardCard) => {
    resetMove.current();
    setSentFrom(null);
    setOpenId(card.id);
  }, []);
  const refusal = coreRefusalOf(board.error);
  const config = useInboxConfig();
  // Окно источников открывается и строкой «Входящих», и из причины карточки «нет репозитория».
  const [inboxDialog, setInboxDialog] = useState<InboxDialog>(null);

  const setSearch = (patch: Partial<CoreBoardSearch>) =>
    void navigate({
      to: '/core',
      search: (prev: Record<string, unknown>) => {
        const next = { ...prev, view: 'board', ...patch } as Record<string, unknown>;
        for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
        return next;
      },
      replace: true,
    } as never);

  const all = board.data?.cards ?? NO_CARDS;
  // Тот же массив между перечитками неизменной доски: на нём держатся памятки фильтра «Входящих».
  const open = useMemo(() => all.filter((c) => c.column !== 'closed'), [all]);
  const inbox = useInboxFilter(
    search,
    open,
    config.data?.doc.inbox?.sources ?? NO_SOURCES,
    setSearch,
  );
  const picked = filterCards(open, { group: search.group, waitingOnly });
  const shown = inbox.apply(picked);
  // Выбор — из показанных карточек; окно карточки закрывается своим Escape, выбор не трогает.
  const selecting = useBoardSelection(shown, openId === null);
  const chosen = useMemo(
    () => selectedCards(selecting.selection, shown),
    [selecting.selection, shown],
  );
  const bulk = useBulkActions(chosen, selecting);
  const drag = useBoardDrag(shown, selecting.selection, bulk.request);

  // Выбор, подготовленный ассистентом панели (`?sel=…&prep=…`): читается ОДИН раз после загрузки
  // доски и настройки «Входящих» (иначе фильтр «Входящих» сузил бы список позже, чем выбор), потом
  // ключи снимаются из адреса. Ход не делается: кнопка взведена, нажимает человек.
  const [prepared, setPrepared] = useState<PreparedAction | null>(null);
  const consumed = useRef<string | null>(null);
  // Подготовка живёт, пока есть выбор и не начался прогон; объявлен ДО чтения, чтобы чтение побеждало.
  const running = Boolean(bulk.run);
  useEffect(() => {
    if (chosen.length === 0 || running) setPrepared(null);
  }, [chosen.length, running]);
  const ready = board.data !== undefined && !config.isLoading;
  useEffect(() => {
    if (search.sel === undefined) {
      consumed.current = null;
      return;
    }
    if (!ready) return;
    const key = `${search.sel}|${search.prep ?? ''}`;
    if (consumed.current === key) return;
    consumed.current = key;
    const ids = preparedIdsOf(search.sel, shown);
    selecting.replace(ids);
    setPrepared(ids.length > 0 && search.prep ? search.prep : null);
    setSearch({ sel: undefined, prep: undefined });
    // Читает `shown` и `selecting` в момент срабатывания; повтор отсекает `consumed`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.sel, search.prep, ready]);

  if (board.isLoading) return <SkeletonList rows={4} />;
  if (refusal) return <CoreFaultCard refusal={refusal} />;
  if (board.error || !board.data) {
    const reason = board.error instanceof Error ? board.error.message : String(board.error);
    return (
      <EmptyState
        icon="warning"
        title={t('coreBoard.unavailable.title')}
        text={t('coreBoard.unavailable.text', { reason })}
      />
    );
  }

  const closed = all.filter((c) => c.column === 'closed');
  const inboxPicked = picked.filter((c) => c.column === 'inbox').length;
  const inboxShown = shown.filter((c) => c.column === 'inbox').length;
  const filtered = inbox.active
    ? { picked, totals: { inbox: inboxPicked }, onReset: inbox.reset }
    : null;
  const sent = sentFrom ? { card: sentFrom, phase: sentPhaseOf(move) } : null;
  const opened = windowCardOf(all, openId, sent);
  const closeCard = () => {
    move.reset();
    setSentFrom(null);
    setOpenId(null);
  };
  const lanes = search.lane === 'group';

  return (
    <Stack gap="var(--spacing-md)" data-core-board data-board-lane={lanes ? 'group' : 'none'}>
      <BoardToolbar
        limits={board.data.limits}
        configIssues={board.data.configIssues}
        waiting={waitingCount(board.data)}
        waitingOnly={waitingOnly}
        onWaitingOnly={setWaitingOnly}
        lanes={lanes}
        onLanes={(on) => setSearch({ lane: on ? 'group' : undefined })}
        groups={groupIdsOf(open, search.group)}
        group={search.group}
        onGroup={(group) => setSearch({ group })}
      />
      <BoardInbox config={config} dialog={inboxDialog} onDialog={setInboxDialog} />
      <BulkBar cards={chosen} actions={bulk} onClear={selecting.clear} prepared={prepared} />
      <RejectDrop drag={drag} />
      {(inbox.inboxTotal > 0 || inbox.active) && (
        <InboxFilter
          filter={inbox.filter}
          facets={inbox.facets(picked)}
          shown={inboxShown}
          total={inboxPicked}
          areaName={inbox.ctx.areaName}
          onChange={inbox.patch}
          onReset={inbox.reset}
        />
      )}
      {all.length === 0 && (
        <EmptyState
          icon="layers"
          title={t('coreBoard.empty.title')}
          text={t('coreBoard.empty.text')}
        />
      )}
      {all.length > 0 && !lanes && (
        <BoardColumns
          cards={shown}
          onOpen={openCard}
          ticketCtx={inbox.ctx}
          totals={filtered?.totals}
          onResetFilter={filtered?.onReset}
          selection={selecting.selection}
          onSelect={selecting.pick}
          onSelectColumn={selecting.pickColumn}
          drag={drag}
        />
      )}
      {all.length > 0 && lanes && (
        <BoardLanes
          cards={shown}
          onOpen={openCard}
          ticketCtx={inbox.ctx}
          picked={filtered?.picked}
          onResetFilter={filtered?.onReset}
          selection={selecting.selection}
          onSelect={selecting.pick}
          onSelectColumn={selecting.pickColumn}
          drag={drag}
        />
      )}
      <BoardClosed cards={closed} onOpen={openCard} />
      {opened.card && (
        <CoreTaskCardModal
          card={opened.card}
          column={cardsByColumn(all)[opened.card.column]}
          onClose={closeCard}
          move={move}
          onSend={setSentFrom}
          stale={opened.stale}
          ticketCtx={inbox.ctx}
          onOpenSources={() => {
            // Окно карточки уступает окну источников: два окна друг на друге не держат фокус.
            closeCard();
            setInboxDialog('sources');
          }}
        />
      )}
    </Stack>
  );
}

interface BoardLanesProps {
  cards: BoardCard[];
  onOpen: (card: BoardCard) => void;
  ticketCtx: InboxTicketContext;
  /** Карточки до фильтра «Входящих» — фильтр включён: из них «N из M» колонки полосы. */
  picked?: readonly BoardCard[] | undefined;
  onResetFilter?: (() => void) | undefined;
  selection: Selection;
  onSelect: (card: BoardCard, mode: PickMode) => void;
  onSelectColumn: (column: BoardColumn) => void;
  drag: BoardDrag;
}

/** Полосы групп: по полосе на `groupId`, внутри — те же колонки стадий. */
function BoardLanes({
  cards,
  onOpen,
  ticketCtx,
  picked,
  onResetFilter,
  selection,
  onSelect,
  onSelectColumn,
  drag,
}: BoardLanesProps) {
  const { t } = useTranslation();
  const lanes = lanesOf(cards);
  const before = picked ? lanesOf([...picked]) : [];
  const totalsOf = (groupId: string) => {
    if (!picked) return undefined;
    const lane = before.find((l) => l.groupId === groupId);
    return { inbox: lane ? lane.cards.filter((c) => c.column === 'inbox').length : 0 };
  };
  if (lanes.length === 0) {
    return (
      <Typography variant="body-sm" color="subtle" as="p" data-board-lanes-empty>
        {t('coreBoard.lane.empty')}
      </Typography>
    );
  }
  return (
    <Stack gap="var(--spacing-md)">
      {lanes.map((lane) => (
        <section
          key={lane.groupId}
          className={styles.lane}
          data-board-lane-group={lane.groupId}
          data-board-lane-count={lane.cards.length}
          // Агент панели открывает `/groups` с фокусом-группой — якорь находит её полосу.
          data-agent-anchor={lane.groupId}
        >
          <Stack direction="row" gap="var(--spacing-xs)" align="center">
            <Typography variant="body" weight="medium" as="h2">
              {t('coreBoard.lane.title', { id: shortGroupId(lane.groupId) })}
            </Typography>
            <Typography variant="caption" color="subtle" as="span">
              {t('coreBoard.lane.count', { count: lane.cards.length })}
            </Typography>
          </Stack>
          <BoardColumns
            cards={lane.cards}
            onOpen={onOpen}
            lane={lane.groupId}
            ticketCtx={ticketCtx}
            totals={totalsOf(lane.groupId)}
            onResetFilter={onResetFilter}
            selection={selection}
            onSelect={onSelect}
            onSelectColumn={onSelectColumn}
            drag={drag}
          />
        </section>
      ))}
    </Stack>
  );
}
