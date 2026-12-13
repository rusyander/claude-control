import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { delegationOf } from '@agentdeck/contracts/core/lead-resolve';
import { delegationPiecesOf, expectedSavingTotal } from '../../economy/delegate/view.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { pinnedLeadSection, type LeadConfigRead } from '../classify/flow.ts';
import { routeLabel } from '../../economy/route-label.ts';
import { taskDefaultAdapterOf } from '../scenario/judged-set.ts';

type DelegationReply = NonNullable<EstimateReply['lead']>['delegation'];

/**
 * Строка делегирования в ответе оценки (этап 18, §5): действующее делегирование по настройке
 * проекта задачи и её приколотому профилю, маршруты набора задачи с ролью `mechanical`, кроме
 * входа CLI самого D. Куски и ожидаемая экономия — это записанные в журнале вердикты суда
 * `delegate` (`lines`): суд решает у каждого шага после деления, поэтому первый ответ оценки их
 * не несёт, а повтор ответа после плана — несёт. Ничего не записано — поля нет.
 */
export function delegationReplyOf(
  state: TaskFoldState,
  read: LeadConfigRead,
  lines: readonly JournalLine[] = [],
): DelegationReply {
  const created = state.created;
  const repoKey = created?.repos[0]?.repoKey ?? null;
  // Профиль приколот при создании и судит в обе стороны, как в прогоне (`delegation-facts.ts`):
  // «Максимум качества» задачи держит делегирование выключенным, а смена профиля в настройке
  // после запуска ни выключает его, ни включает.
  const got = delegationOf({ section: pinnedLeadSection(state, read.section), repoKey });
  if (got.source === 'profile') return undefined;
  const forcedOff = got.forcedOff;
  // D суда шага (правка `set-cli default` поверх `created`), как у слияния и у прогона.
  const d = taskDefaultAdapterOf(state) ?? null;
  // Вход CLI самого D выпадает только с шаблоном `*` (как в наборе запуска): D со своей моделью — делегат.
  const routes = (created?.allowedRoutes ?? [])
    .filter((r) => r.roles?.includes('mechanical') === true)
    .filter((r) => !(r.adapter === d && r.route.kind === 'cli-login' && r.modelPattern === '*'))
    .map((r) => `${r.adapter}/${routeLabel(r.route)}/${r.modelPattern}`);
  const pieces = delegationPiecesOf(lines);
  return {
    enabled: got.delegation.enabled && forcedOff === null,
    forcedOff,
    routes,
    ...(pieces.length > 0 ? { pieces, expectedSaving: expectedSavingTotal(pieces) } : {}),
  };
}
