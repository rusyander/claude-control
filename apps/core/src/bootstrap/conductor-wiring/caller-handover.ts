import type { ComposeDecision, Unmet } from '@agentdeck/contracts/core/records';
import { consequenceViewOf } from '../../conductor/gates/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { consequenceOf } from '../../policy/ownership/index.ts';

/**
 * Красное в файле соседа по делению получает одного владельца (go-m-01, этап 13): единица изменила
 * сигнатуру `httpapi.New`, вызов в `cmd/ledgerd/main.go` план отдал идущей позже единице, итоговый `go vet`
 * красен в чужом файле, правка по брифу «чужое не твоё» гоняла круги до предела, единица закрыта.
 * Суд — `policy/ownership/handover.ts` (только пути); здесь его ответ ложится в журнал и в условия
 * отказа: файл передан этой единице строкой `unit.owned` (дальше его правит она, ворота ждут зелёный
 * на её ветке) либо отказ назван `split-conflict` — правка кода его не лечит, он идёт к человеку.
 */

const FROM_NAMES = 3;

export function settleConsequences(
  task: LiveTask,
  unitId: string,
  decision: Extract<ComposeDecision, { kind: 'refuse' }>,
): Unmet[] {
  const located = decision.unmet.filter((u) => u.code === 'red-unchanged' && u.files?.length);
  const view = consequenceViewOf(task.state.units, unitId);
  if (located.length === 0 || !view) return decision.unmet;
  const files = [...new Set(located.flatMap((u) => u.files ?? []))];
  const verdict = consequenceOf(files, view);
  if (verdict.files.every((f) => f.owner === 'self')) return decision.unmet;
  const decisionId = newId();
  const line = task.append({
    kind: 'decision',
    actor: 'core',
    unitId,
    data: {
      decisionId,
      class: 'ownership',
      inputs: [],
      facts: [{ readClass: 'check.records', kind: 'value' }],
      numbers: { files: verdict.files.length, share: verdict.share.paths.length },
      reasons: verdict.reasons,
      output: { verdict: 'consequence', files: verdict.files },
    },
  });
  if (verdict.share.paths.length > 0) {
    task.append({
      kind: 'unit.owned',
      actor: 'core',
      unitId,
      cause: line.seq,
      data: { unitId, paths: verdict.share.paths, from: verdict.share.from, decisionId },
    });
  }
  const ownerOf = new Map(verdict.files.map((f) => [f.path, f]));
  return decision.unmet.map((u) => {
    const mine = (u.files ?? []).flatMap((p) => ownerOf.get(p) ?? []);
    if (u.code !== 'red-unchanged' || mine.length === 0) return u;
    if (!mine.every((f) => f.owner === 'conflict')) return u;
    const names = [
      ...new Set(
        mine.flatMap((f) =>
          f.mates.map((id) => view.mates.find((m) => m.unitId === id)?.name ?? id),
        ),
      ),
    ];
    const shown = names.slice(0, FROM_NAMES).join(', ');
    return {
      ...u,
      code: 'split-conflict' as const,
      subject: `${u.subject}; owned by ${shown}${names.length > FROM_NAMES ? ` +${names.length - FROM_NAMES}` : ''} (parallel or already started)`,
      next: 'красное лежит в файле соседней единицы деления, которую эта единица не может взять: решение за человеком (разделить иначе, дождаться соседа или объединить единицы)',
    };
  });
}
