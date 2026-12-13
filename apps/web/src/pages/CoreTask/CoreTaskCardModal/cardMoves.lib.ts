import type { TFunction } from 'i18next';
import { keyedRefusalOf, type KeyedRefusal, type RefusalRule } from '@entities/CoreTask';

/**
 * Отказ хода карточки для человека: проза `moves.ts` `applyMove` английская по контракту (какой ход,
 * из какого состояния), поэтому на экран идёт строка `coreBoard.moves.refusals.*`, а проза —
 * подсказкой. Отказы хода `group` (P231) — те же строки: запись в другой группе, пункт группы, не та колонка. Ход `merge` говорит свой раздел (`relatedMerge.lib.ts`), смену пресета — выбор
 * сценария (`entryPreset.lib.ts`).
 */
const MOVE_REFUSAL_RULES: readonly RefusalRule[] = [
  [
    /^move (\S+) is not allowed from (\S+)/,
    'notAllowed',
    (m) => ({ move: m[1] ?? '', state: m[2] ?? '' }),
  ],
  [/^a started task moves by its journal/, 'startedTask', () => ({})],
  [/^a task card has no board moves/, 'taskCard', () => ({})],
  [/^"before" orders only the queue or the inbox/, 'beforeOnly', () => ({})],
  [/^entry \S+ is not in the \S+ column/, 'anchorGone', () => ({})],
  [/^entry \S+ \(.*\) is in another group/, 'otherGroup', () => ({})],
  [/^entry \S+ \(.*\) is already a group of items/, 'groupOfItems', () => ({})],
  [/^entry \S+ \(.*\) is \S+: only inbox and queued entries group/, 'groupState', () => ({})],
  [/^entry \S+ \(.*\) answers reviewers/, 'answersReviewers', () => ({})],
  [/^no board entry /, 'gone', () => ({})],
];

export function moveRefusalOf(error: unknown): KeyedRefusal {
  return keyedRefusalOf(error, MOVE_REFUSAL_RULES);
}

/**
 * Отказ хода словами панели: ход и состояние из прозы ядра — словами интерфейса, незнакомое слово
 * остаётся как есть. Тем же голосом говорят окно карточки и итог массового хода.
 */
export function moveReasonText(r: KeyedRefusal, t: TFunction): string {
  return t(`coreBoard.moves.refusals.${r.key}`, {
    move: r.values.move
      ? t(`coreBoard.moves.${r.values.move}`, { defaultValue: r.values.move })
      : '',
    state: r.values.state
      ? t(`coreBoard.entryState.${r.values.state}`, { defaultValue: r.values.state })
      : '',
  });
}
