import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import { BULK_TARGETS, movableCount, tallyOf } from '@entities/CoreTask';
import { Button } from '@shared/ui/button';
import { ConfirmDialog } from '@shared/ui/confirm-dialog';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { moveReasonText, moveRefusalOf } from '../../CoreTaskCardModal/cardMoves.lib';
import type { PreparedAction } from '../../model/boardSearch';
import { MERGE_PICK_MAX, mergeRefusalOf } from '../Related/relatedMerge.lib';
import styles from './BulkBar.module.scss';
import type { useBulkActions } from './useBulkActions';

export type BulkActions = ReturnType<typeof useBulkActions>;

interface BulkBarProps {
  /** Выбранные карточки в порядке показа. */
  cards: readonly BoardCard[];
  actions: BulkActions;
  onClear: () => void;
  /** Кнопка, которую ассистент панели подвёл под руку (`core_board_prepare`); ход делает человек. */
  prepared?: PreparedAction | null;
}

/** Кнопка панели выбора по ходу, который подготовил ассистент. */
export function preparedSelector(action: PreparedAction): string {
  if (action === 'merge') return '[data-board-bulk-merge]';
  if (action === 'group') return '[data-board-bulk-group]';
  return `[data-board-bulk-move="${action}"]`;
}

/**
 * Строка над доской. Над выбранными карточками — ходы, каждый со счётом тех, кому ядро его
 * разрешило («В очередь (12 из 14)»), и «Объединить в одну задачу»; ниже, пока идёт ход и после
 * него, — ход прогона и отказы. Счёт выбранных живёт в вежливой области объявления, которая
 * есть всегда: диктор читает «Выбрано: N», а не появление новой полосы.
 */
export function BulkBar({ cards, actions, onClear, prepared = null }: BulkBarProps) {
  const { t } = useTranslation();
  const C = 'coreBoard.bulk';
  const count = cards.length;
  const barRef = useRef<HTMLDivElement>(null);
  const armed = prepared;
  // Подготовленная кнопка получает фокус один раз, когда строка появилась с выбором: нажатие — человека.
  useEffect(() => {
    if (!armed) return;
    const button = barRef.current?.querySelector<HTMLButtonElement>(preparedSelector(armed));
    if (button && !button.disabled) button.focus();
  }, [armed]);
  const { run, verdict, merge, groupVerdict: group } = actions;
  const [stopping, setStopping] = useState(false);
  const tally = run ? tallyOf(run.results) : null;
  const failed = run
    ? run.results.filter((r) => r.outcome === 'refused' || r.outcome === 'noAnswer')
    : [];
  const mergeReason = merge.isError ? mergeRefusalOf(merge.error) : null;
  const moveLabel = (to: string) => t(`coreBoard.moves.${to}`);

  return (
    <>
      <span className={styles.live} role="status" aria-live="polite">
        {count > 0 ? t(`${C}.bar.selected`, { count }) : ''}
      </span>
      {count > 0 && (
        <div
          ref={barRef}
          className={styles.bar}
          role="toolbar"
          aria-label={t(`${C}.bar.label`)}
          data-board-bulk
        >
          <Typography variant="body-sm" weight="medium" as="span" data-board-bulk-count={count}>
            {t(`${C}.bar.selected`, { count })}
          </Typography>
          {BULK_TARGETS.map((to) => {
            const ok = movableCount(cards, to);
            return (
              <Button
                key={to}
                variant={to === 'rejected' ? 'danger' : 'secondary'}
                size="sm"
                disabled={ok === 0 || actions.busy}
                title={ok === 0 ? t(`${C}.move.none`) : undefined}
                onClick={() => {
                  setStopping(false);
                  actions.request(cards, to, 'bar');
                }}
                data-board-bulk-move={to}
                data-board-bulk-ok={ok}
                data-board-bulk-armed={armed === to ? 'true' : undefined}
              >
                {t(ok === count ? `${C}.move.all` : `${C}.move.partial`, {
                  label: moveLabel(to),
                  ok,
                  total: count,
                })}
              </Button>
            );
          })}
          <Button
            variant="secondary"
            size="sm"
            disabled={!verdict.ok || actions.busy}
            title={
              verdict.ok
                ? t(`${C}.merge.hint`, { title: verdict.target.title })
                : t(`${C}.merge.${verdict.reason}`, { max: MERGE_PICK_MAX + 1 })
            }
            isLoading={merge.isPending}
            onClick={actions.mergeNow}
            data-board-bulk-merge={verdict.ok ? 'ok' : verdict.reason}
            data-board-bulk-armed={armed === 'merge' ? 'true' : undefined}
          >
            {t(`${C}.merge.label`)}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={!group.ok || actions.busy}
            title={
              group.ok
                ? t(`${C}.group.hint`, { title: group.anchor.title })
                : t(`${C}.group.${group.reason}`)
            }
            onClick={() => {
              setStopping(false);
              actions.groupNow();
            }}
            data-board-bulk-group={group.ok ? 'ok' : group.reason}
            data-board-bulk-armed={armed === 'group' ? 'true' : undefined}
          >
            {t(`${C}.group.label`)}
          </Button>
          {armed && (
            <Typography variant="caption" color="subtle" as="span" data-board-bulk-prepared={armed}>
              {t(`${C}.prepared`, {
                action: t(
                  armed === 'group' || armed === 'merge'
                    ? `${C}.${armed}.label`
                    : `coreBoard.moves.${armed}`,
                ),
              })}
            </Typography>
          )}
          <Button variant="ghost" size="sm" onClick={onClear} data-board-bulk-clear>
            {t(`${C}.bar.clear`)}
          </Button>
        </div>
      )}
      {run && tally && (
        <div className={styles.result} data-board-bulk-run={run.running ? 'running' : 'done'}>
          <Stack direction="row" gap="var(--spacing-xs)" align="center" wrap>
            <Typography
              variant="body-sm"
              weight="medium"
              as="span"
              role="status"
              aria-live="polite"
              data-board-bulk-progress
            >
              {run.running
                ? t(run.plan.to === 'group' ? `${C}.run.groupedProgress` : `${C}.run.progress`, {
                    done: run.done,
                    total: run.plan.items.length,
                  })
                : [
                    t(run.plan.to === 'group' ? `${C}.run.grouped` : `${C}.run.moved`, {
                      n: tally.moved,
                    }),
                    tally.refused > 0 ? t(`${C}.run.refused`, { n: tally.refused }) : '',
                    tally.rest > 0 ? t(`${C}.run.rest`, { n: tally.rest }) : '',
                  ]
                    .filter(Boolean)
                    .join(', ')}
            </Typography>
            {run.running ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  actions.stop();
                }}
                data-board-bulk-stop
              >
                {t(`${C}.run.stop`)}
              </Button>
            ) : (
              <>
                {tally.refused + tally.rest > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={actions.retry}
                    data-board-bulk-retry
                  >
                    {t(`${C}.run.retry`, { n: tally.refused + tally.rest })}
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={actions.dismiss} data-board-bulk-dismiss>
                  {t(`${C}.run.dismiss`)}
                </Button>
              </>
            )}
            {run.running && stopping && (
              <Typography variant="caption" color="subtle" as="span">
                {t(`${C}.run.stopping`)}
              </Typography>
            )}
          </Stack>
          {!run.running && run.plan.skipped.length > 0 && (
            <Typography variant="caption" color="subtle" as="p" data-board-bulk-skipped>
              {t(`${C}.run.skipped`, { n: run.plan.skipped.length })}
            </Typography>
          )}
          {!run.running && failed.length > 0 && (
            <details className={styles.refusals} data-board-bulk-refusals>
              <summary>{t(`${C}.run.refusals`)}</summary>
              <ul>
                {failed.map((r) => {
                  const keyed = moveRefusalOf(r.error);
                  return (
                    <li key={r.item.cmdId} title={keyed.raw} data-board-bulk-refusal={keyed.key}>
                      {t(`${C}.run.line`, {
                        title: r.item.card.title,
                        reason: moveReasonText(keyed, t),
                      })}
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
        </div>
      )}
      {(merge.isError || merge.isSuccess) && (
        <div
          className={styles.result}
          data-board-bulk-merge-result={merge.isError ? 'refused' : 'done'}
        >
          <Stack direction="row" gap="var(--spacing-xs)" align="center" wrap>
            <Typography
              variant="body-sm"
              color={merge.isError ? 'danger' : undefined}
              as="span"
              role={merge.isError ? 'alert' : 'status'}
              title={mergeReason?.raw}
            >
              {mergeReason
                ? t('coreBoard.related.refused', {
                    reason: t(`coreBoard.related.refusals.${mergeReason.key}`, mergeReason.values),
                  })
                : t(`${C}.merge.done`)}
            </Typography>
            <Button variant="ghost" size="sm" onClick={() => merge.reset()}>
              {t(`${C}.run.dismiss`)}
            </Button>
          </Stack>
        </div>
      )}
      <ConfirmDialog
        isOpen={actions.pending !== null}
        onOpenChange={(open) => {
          if (!open) actions.cancel();
        }}
        onConfirm={actions.confirm}
        title={t(`${C}.confirm.title`)}
        description={t(`${C}.confirm.description`, {
          move: actions.pending ? moveLabel(actions.pending.to) : '',
          n: actions.pending?.items.length ?? 0,
        })}
        confirmLabel={t(`${C}.confirm.confirm`)}
      />
    </>
  );
}
