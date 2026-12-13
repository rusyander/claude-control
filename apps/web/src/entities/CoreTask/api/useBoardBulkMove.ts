import { useCallback, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { BoardMoveBody } from '@agentdeck/contracts/core/panel-api';
import { moveTargetOf } from '../model/board';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import type { BulkPlan, BulkResult } from '../model/bulkMove';
import { pageLoadId } from '../model/command';
import { corePost, fetchNonce } from './coreApi';
import { CORE_BOARD_KEY, boardMoveBody, boardMoveRefusalOf } from './useCoreBoard';

const entryIdOf = (card: BoardCard): string => card.entryId ?? card.id;

/** Чем прогон пользуется снаружи: число страницы у ядра и отправка хода (в тесте — подделка). */
export interface BulkDeps {
  nonce: (page: string) => Promise<string>;
  post: (body: BoardMoveBody) => Promise<unknown>;
  page: string;
}

/**
 * Прогон плана по очереди: у каждого хода своё число страницы (ядро отдаёт каждое один раз и
 * держит их не больше восьми на страницу), ход следующей карточки ждёт ответа предыдущей.
 * Параллельно нельзя: порядок хода — порядок колонки. Остановка или молчание ядра обрывают
 * очередь: остальные карточки получают исход `stopped`, ключи повтора у них прежние.
 */
export async function runBulkMoves(
  plan: Pick<BulkPlan, 'to' | 'items' | 'anchor'>,
  deps: BulkDeps,
  control: {
    stopped: () => boolean;
    onStep?: (results: readonly BulkResult[]) => void;
  },
): Promise<BulkResult[]> {
  const results: BulkResult[] = [];
  let cut = false;
  for (const item of plan.items) {
    if (cut || control.stopped()) {
      results.push({ item, outcome: 'stopped' });
      continue;
    }
    try {
      const nonce = await deps.nonce(deps.page);
      await deps.post(
        boardMoveBody(
          plan.anchor
            ? { ...moveTargetOf(plan.anchor), to: plan.to, entryIds: [entryIdOf(item.card)] }
            : { ...moveTargetOf(item.card), to: plan.to },
          { nonce, page: deps.page },
          item.cmdId,
        ),
      );
      results.push({ item, outcome: 'moved' });
    } catch (error) {
      const silent = boardMoveRefusalOf(error).status === undefined;
      results.push({ item, outcome: silent ? 'noAnswer' : 'refused', error });
      if (silent) cut = true;
    }
    control.onStep?.(results);
  }
  return results;
}

/** Состояние прогона для строки над доской. */
export interface BulkRun {
  plan: BulkPlan;
  running: boolean;
  /** Сколько ходов уже имеют исход (в том числе отказ). */
  done: number;
  results: readonly BulkResult[];
}

/**
 * Массовый ход выбранных карточек (`POST /v1/board/move` по одной): доска перечитывается один
 * раз после последнего хода, а не на каждый — колонку показывает ядро, не догадка панели.
 */
export function useBoardBulkMove(onFinished?: (run: BulkRun) => void) {
  const queryClient = useQueryClient();
  const [run, setRun] = useState<BulkRun | null>(null);
  const busy = useRef(false);
  const stopRef = useRef(false);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  const start = useCallback(
    async (plan: BulkPlan) => {
      if (busy.current || plan.items.length === 0) return;
      busy.current = true;
      stopRef.current = false;
      setRun({ plan, running: true, done: 0, results: [] });
      const results = await runBulkMoves(
        plan,
        {
          page: pageLoadId(),
          nonce: (page) => fetchNonce(page),
          post: (body) => corePost<unknown>('/board/move', body),
        },
        {
          stopped: () => stopRef.current,
          onStep: (done) => setRun({ plan, running: true, done: done.length, results: done }),
        },
      );
      const last: BulkRun = { plan, running: false, done: results.length, results };
      setRun(last);
      busy.current = false;
      finished.current?.(last);
      await queryClient.invalidateQueries({ queryKey: CORE_BOARD_KEY });
    },
    [queryClient],
  );

  const stop = useCallback(() => {
    stopRef.current = true;
  }, []);
  const dismiss = useCallback(() => setRun(null), []);
  return { run, start, stop, dismiss };
}
