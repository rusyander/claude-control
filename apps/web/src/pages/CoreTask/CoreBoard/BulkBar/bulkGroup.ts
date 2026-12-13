import type { BoardCard } from '@agentdeck/contracts/core/board';
import { inDisplayOrder } from '@entities/CoreTask';

/**
 * Можно ли связать выбранные записи общей группой (`group`, P231) и к какой записи присоединять: к
 * той, что уже в группе (номер остаётся), иначе к первой из показанных. Отказ называет причину:
 * меньше двух записей, запись, которой ядро ход не разрешило (задача, пункт группы), или записи из
 * разных групп — перенести запись из группы в группу ядро не даёт, сначала «Убрать из группы».
 */
export type GroupVerdict =
  | { ok: true; anchor: BoardCard; others: BoardCard[] }
  | { ok: false; reason: 'few' | 'notGroupable' | 'mixed' };

export function groupVerdict(selected: readonly BoardCard[]): GroupVerdict {
  const ordered = inDisplayOrder(selected);
  if (ordered.length < 2) return { ok: false, reason: 'few' };
  if (ordered.some((c) => c.kind !== 'entry' || !c.moves.includes('group'))) {
    return { ok: false, reason: 'notGroupable' };
  }
  const groups = new Set(ordered.flatMap((c) => (c.groupId ? [c.groupId] : [])));
  if (groups.size > 1) return { ok: false, reason: 'mixed' };
  const anchor = ordered.find((c) => c.groupId) ?? ordered[0]!;
  return { ok: true, anchor, others: ordered.filter((c) => c !== anchor) };
}
