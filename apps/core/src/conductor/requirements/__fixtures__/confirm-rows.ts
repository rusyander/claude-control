import { readJournalLines } from '../../../journal/read-lines.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { FROM_SOURCE } from '../decide.ts';
import { unitRequirementScope } from '../unit-scope.ts';

/**
 * Подтверждения ревью единицы деления (G2b): строка запроса закрывается только им, а `step_done`
 * ревью без подтверждения такой строки отказан. Фикстура для стендов, где ревью не о запросе:
 * подтверждает каждую строку запроса в рамках единицы (`except` — строки, о которых тест
 * говорит сам; `verdict` — один на все).
 */
export function confirmRequestRows(
  task: LiveTask,
  unitId: string,
  opts: { except?: readonly string[]; refute?: readonly string[] } = {},
): {
  target: { kind: 'requirement'; id: string };
  verdict: 'confirmed' | 'refuted';
  reason: string;
}[] {
  const lines = readJournalLines(task.dir, task.taskId).lines;
  const scope = unitRequirementScope(task.state, lines, unitId);
  if (!scope) return [];
  return Object.entries(task.state.requirements)
    .filter(([id, r]) => scope.has(id) && FROM_SOURCE.has(r.source))
    .filter(([, r]) => r.verdict !== 'waived' && r.verdict !== 'n/a')
    .filter(([id]) => !(opts.except ?? []).includes(id))
    .map(([id]) => {
      const verdict = (opts.refute ?? []).includes(id)
        ? ('refuted' as const)
        : ('confirmed' as const);
      return {
        target: { kind: 'requirement' as const, id },
        verdict,
        reason: `review verdict on this row: ${verdict}`,
      };
    });
}
