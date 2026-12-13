import type { BoardCard } from '@agentdeck/contracts/core/board';
import { inDisplayOrder } from '@entities/CoreTask';
import { MERGE_PICK_MAX } from '../Related/relatedMerge.lib';

/**
 * Можно ли сложить выбранные записи в одну задачу и в какую: цель — первая из показанных, остальные
 * ложатся в неё (`merge`, один ход). Отказ называет причину: меньше двух записей, больше, чем
 * берёт ход (`MERGE_PICK_MAX`), или запись, которой ядро этот ход не разрешило.
 */
export type MergeVerdict =
  | { ok: true; target: BoardCard; others: BoardCard[] }
  | { ok: false; reason: 'few' | 'many' | 'notMergeable' };

export function mergeVerdict(selected: readonly BoardCard[]): MergeVerdict {
  const ordered = inDisplayOrder(selected);
  const [target, ...others] = ordered;
  if (!target || others.length === 0) return { ok: false, reason: 'few' };
  if (ordered.some((c) => c.kind !== 'entry' || !c.moves.includes('merge'))) {
    return { ok: false, reason: 'notMergeable' };
  }
  if (others.length > MERGE_PICK_MAX) return { ok: false, reason: 'many' };
  return { ok: true, target, others };
}
