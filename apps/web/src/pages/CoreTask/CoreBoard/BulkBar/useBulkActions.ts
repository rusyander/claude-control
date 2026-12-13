import { useCallback, useRef, useState } from 'react';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import {
  planBulk,
  planGroup,
  retryPlan,
  useBoardBulkMove,
  type BulkPlan,
  type BulkRun,
  type BulkTarget,
} from '@entities/CoreTask';
import { useBoardMerge } from '../Related/relatedMerge.lib';
import type { BoardSelection } from '../useBoardSelection';
import { groupVerdict } from './bulkGroup';
import { mergeVerdict } from './bulkMerge';

/** Больше стольких карточек за раз — сначала подтверждение: так ход по ошибке не уходит целой доской. */
export const BULK_CONFIRM_ABOVE = 20;

/** Откуда пришёл ход: строка над доской (она ведёт выбор дальше) или перетаскивание. */
export type BulkSource = 'bar' | 'drag';

interface Pending {
  plan: BulkPlan;
  source: BulkSource;
}

/**
 * Массовые действия доски: ход выбранных или перетащенных карточек, «Сделать группой» (ходы `group`
 * по одной карточке к первой записи группы) и «Объединить в одну задачу».
 * Ход больше `BULK_CONFIRM_ABOVE` карточек ждёт подтверждения. После хода из строки выбор
 * остаётся на тех карточках, что не сдвинулись, — «Повторить» берёт их же; перетаскивание выбор
 * не трогает.
 */
export function useBulkActions(selected: readonly BoardCard[], selecting: BoardSelection) {
  const source = useRef<BulkSource>('bar');
  const replace = useRef(selecting.replace);
  replace.current = selecting.replace;
  const mover = useBoardBulkMove(
    useCallback((run: BulkRun) => {
      if (source.current !== 'bar') return;
      replace.current(run.results.filter((r) => r.outcome !== 'moved').map((r) => r.item.card.id));
    }, []),
  );
  const [pending, setPending] = useState<Pending | null>(null);
  const merge = useBoardMerge();

  const { start } = mover;
  const launch = useCallback(
    (plan: BulkPlan, from: BulkSource) => {
      source.current = from;
      void start(plan);
    },
    [start],
  );

  /** Ход карточек `cards` в `to`: план по порядку показа, подтверждение выше предела. */
  const request = useCallback(
    (cards: readonly BoardCard[], to: BulkTarget, from: BulkSource) => {
      const plan = planBulk(cards, to);
      if (plan.items.length === 0) return;
      if (plan.items.length > BULK_CONFIRM_ABOVE) setPending({ plan, source: from });
      else launch(plan, from);
    },
    [launch],
  );

  const verdictGroup = groupVerdict(selected);
  const groupNow = useCallback(() => {
    if (!verdictGroup.ok) return;
    const plan = planGroup(verdictGroup.anchor, verdictGroup.others);
    if (plan.items.length > BULK_CONFIRM_ABOVE) setPending({ plan, source: 'bar' });
    else launch(plan, 'bar');
  }, [verdictGroup, launch]);

  const confirm = useCallback(() => {
    if (pending) launch(pending.plan, pending.source);
    setPending(null);
  }, [pending, launch]);
  const cancel = useCallback(() => setPending(null), []);

  const retry = useCallback(() => {
    if (!mover.run || mover.run.running) return;
    launch(retryPlan(mover.run.plan, mover.run.results), 'bar');
  }, [mover.run, launch]);

  const verdict = mergeVerdict(selected);
  const mergeNow = useCallback(() => {
    if (!verdict.ok) return;
    merge.mutate(
      {
        entryId: verdict.target.entryId ?? verdict.target.id,
        entryIds: verdict.others.map((c) => c.entryId ?? c.id),
      },
      { onSuccess: () => selecting.clear() },
    );
  }, [verdict, merge, selecting]);

  return {
    run: mover.run,
    stop: mover.stop,
    dismiss: mover.dismiss,
    request,
    pending: pending?.plan ?? null,
    confirm,
    cancel,
    retry,
    verdict,
    groupVerdict: verdictGroup,
    groupNow,
    merge,
    mergeNow,
    busy: mover.run?.running === true || merge.isPending,
  };
}
