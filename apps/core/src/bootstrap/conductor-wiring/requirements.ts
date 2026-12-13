import type { Fact } from '@agentdeck/contracts/core/facts';
import type { JournalLine, RequirementVerdict } from '@agentdeck/contracts/core/journal';
import { STEP_DONE_KIND_FIELDS, toolPlanFor } from '@agentdeck/contracts/core/model-tools';
import type { RedBeforeResult } from '@agentdeck/contracts/core/records';
import { evaluateGates, type GatesDecision } from '../../conductor/gates/index.ts';
import type { SessionBinding } from '../../conductor/model-tools/model-tools.types.ts';
import {
  applyExtraction,
  extractedBefore,
  extractionReviewed,
  FROM_SOURCE,
  holdersOf,
  integrationOnly,
  moveReason,
  movedTo,
  passedOnTo,
  passesOn,
  postStepFacts,
  requirementsInputOf,
  unitRequirementScope,
  withinScope,
  type MovedTo,
  type PassedOn,
  type PostStepFacts,
} from '../../conductor/requirements/index.ts';
import { unwrapNa } from '../../conductor/requirements/na-wrap.ts';
import type { ConductorHooks, StepCtx } from '../../conductor/run/run.types.ts';
import { BIN_BUDGET, requirementHead, requirementsText } from '../../context/brief/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';

/**
 * Зона C этапа 4 — требования: вердикты, ворота шага, сверка извлечения (P93). Зона подключает
 * свои крючки здесь и только здесь; `boot.ts` и `index.ts` она не трогает.
 *
 * - `preStep` — раздел брифа `requirements`: id, текст и текущий вердикт каждого пункта; шагу
 *   разбора и плана — что извлечь, шагу плана и ревью — что сверить (G3 G4).
 * - `postStep` — извлечение шага дописывается, если крах прервал `step_done` между `step.claimed`
 *   и `requirement.extracted` (запись идемпотентна); факты после шага (записи на текущем дереве,
 *   дифф единицы); суд требований — строка `decision` класса `requirements` и `requirement.verdict`
 *   на каждый изменившийся вердикт; суд ворот шага — строка `decision` класса `gates` (вход — строка
 *   решения требований). Решает следующий шаг `next` (зона B) по
 *   фактам — крючок ничего не останавливает, кроме сомнения: факты не прочитались — шаг стоит, и
 *   ревью интеграции, оставившего открытым требование, которое судит только она (D5).
 *
 * «Красный до» пока не читается здесь (доказательство гонит исход проверок, зона B): ворото
 * `regression-red-before` закрыто с названной причиной, а не открыто молча.
 */

const MODULE = 'conductor/requirements';
const EXTRACTING = new Set(['intake', 'plan']);
const REVIEWING = new Set(['plan', 'review']);

export interface RequirementsHooksDeps extends ConductorWiringDeps {
  /** Доказательство «красный до» задачи (04:68-71); нет — ворото закрыто с причиной. */
  redBefore?: (taskId: string) => Promise<Fact<RedBeforeResult[]>>;
}

function bindingOf(s: StepCtx): SessionBinding {
  return {
    taskId: s.taskId,
    sessionId: s.sessionId ?? '',
    stepId: s.stepId,
    unitId: s.unitId,
    stepKind: s.def.kind,
  };
}

/** Последний записанный вердикт по id: вердикт выносит только судья, строки — его след. */
function journaledVerdicts(lines: readonly JournalLine[]): Map<string, RequirementVerdict> {
  const out = new Map<string, RequirementVerdict>();
  for (const line of lines)
    if (line.kind === 'requirement.verdict') {
      const d = line.data as { requirementId: string; verdict: RequirementVerdict };
      out.set(d.requirementId, d.verdict);
    }
  return out;
}

/**
 * Как шагу заявлять требования. `covered` подтверждается только номером записи проверки, а записи
 * бывают лишь у шага с инструментом `check`; шаг без него (план, разбор) сослаться не на что —
 * ему велено не заявлять, а план раскладывает требования по кускам (`units[].acRefs`).
 */
function claimNote(stepKind: string): string {
  if (toolPlanFor(stepKind)?.modelTools.includes('check'))
    return 'Report each requirement by its id (never by R-number): covered with record ids, or n/a with a reason.';
  const base =
    'This step runs no checks, so it has no record ids: claim no requirement as covered here (requirements: []).';
  return STEP_DONE_KIND_FIELDS.units.includes(stepKind as never)
    ? `${base} Name in units[].acRefs which piece closes each requirement by its id; a requirement added by requirementsReview of this call is added:<index>.`
    : base;
}

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');
/** Байты раздела: корзина `requirements` без заголовка `## requirements\n`, который добавит `renderPart`. */
const REQUIREMENTS_ROOM = BIN_BUDGET.requirements - bytesOf('## requirements\n');

/**
 * Заявления «не применимо», которые последний суд требований оставил неподтверждёнными: id → текст
 * заявления — из поля `pendingNa` судьи в его строке решения (не новый суд и не своя сборка заявлений).
 */
function pendingNa(lines: readonly JournalLine[]): Map<string, string> {
  let judged: { id: string; pendingNa?: string }[] = [];
  for (const line of lines)
    if (line.kind === 'decision' && (line.data as { class: string }).class === 'requirements')
      judged =
        (line.data as { output: { requirements?: typeof judged } }).output.requirements ?? [];
  const out = new Map<string, string>();
  for (const j of judged) if (j.pendingNa !== undefined) out.set(j.id, j.pendingNa);
  return out;
}

/**
 * Строки, которые последний суд оставил с записями проверки без подтверждения ревью (G2b): поле
 * `pendingConfirm` судьи в его строке решения, как у `pendingNa`.
 */
function pendingConfirm(lines: readonly JournalLine[]): Set<string> {
  let judged: { id: string; pendingConfirm?: true }[] = [];
  for (const line of lines)
    if (line.kind === 'decision' && (line.data as { class: string }).class === 'requirements')
      judged =
        (line.data as { output: { requirements?: typeof judged } }).output.requirements ?? [];
  return new Set(judged.filter((j) => j.pendingConfirm).map((j) => j.id));
}

/** Дочерняя задача XL (`task.created.parentTaskId`): её запрос — часть деления. */
function isSplitChild(lines: readonly JournalLine[]): boolean {
  const created = lines.find((l) => l.kind === 'task.created');
  return Boolean((created?.data as { parentTaskId?: string } | undefined)?.parentTaskId);
}

/**
 * Ревью ребёнка сверяло список с целым запросом родителя и дописывало пункты соседних частей
 * (настоящий прогон этапа 13, 001g) — их ребёнок выполнить не может, публикация закрыта.
 */
const CHILD_NOTE =
  'This task is one part of a split task: its request names its owned paths and the other parts. ' +
  'A point another part owns is not missing here — never add it.';

/** Ревью — единственный шаг, чьё подтверждение типизирует n/a и пункт без записи (02:57). */
const CONFIRM_NOTE =
  "Confirm in confirmations[] what you verified: {target: {kind: 'n/a', id}, verdict: 'confirmed' | 'refuted', reason} " +
  "for each unconfirmed n/a claim, {target: {kind: 'requirement', id}, verdict, reason} for a requirement the diff " +
  'meets; a requirement left open keeps publication closed.';

/**
 * Требование «передано» — его отпустила другая единица деления как не свою работу (P216, ts-l-03:
 * ревью docs-gate записало R2/R4 n/a «владеет core-archive»). Теперь оно за этой единицей: n/a
 * здесь не закрывает его за остальных, закрыть может лишь держатель, у которого дальше передавать
 * некому.
 */
export const PASSED_NOTE =
  "A requirement marked «passed on» was released by the named unit as not its work: it is this unit's now — " +
  "meet it in this unit's owned paths, or claim n/a with the reason; only this unit's review confirms that n/a.";

/**
 * Требование «перешло» (G1, ts-l-03): оно было выполнено другой единицей, потом эта единица изменила
 * код, на котором держался вердикт, — теперь выполнять и подтверждать заново ей, на её дереве.
 */
export const MOVED_NOTE =
  "A requirement marked «re-check» was met by another unit before this unit changed its code: meet it again on this tree; the request's words outrank the plan.";

/**
 * Единица деления закрывает строку запроса только подтверждением ревью (G2b, ts-l-04): запись
 * проверки не говорит о буквах требования, ревью сверяет имена, коды, сигнатуры и поля с деревом.
 */
export const REQUEST_CONFIRM_NOTE =
  "Each request requirement is settled only by your confirmation {target: {kind: 'requirement', id}, verdict, reason}: " +
  "in the reason put the requirement's exact names, codes, signatures and fields beside what the tree has; " +
  'the request outranks the plan and every handoff — a mismatch is refuted.';

/** Сколько знаков причины чужого отпуска идёт в строку брифа. */
const PASSED_REASON_ROOM = 300;

/**
 * Единица деления, чей объём пуст (её куски делит с соседями — `unit-scope.ts`), не пуста задача:
 * прогон ts-l-02 — бриф «требований ещё нет» велел плану единицы извлечь весь запрос заново.
 */
const UNIT_NONE =
  "This unit holds none of the task's requirements (the other units of the split hold them all). " +
  'Requirements are extracted once per task: send no step_done.extracted and add no point another unit holds.';

/**
 * Раздел требований брифа. `scope` — требования единицы деления (`unitRequirementScope`): строки
 * раздела — только её (судья чужие у неё не судит, а заявленные о них не в счёт), а заметки читают
 * всю задачу.
 */
export function briefOf(
  lines: readonly JournalLine[],
  stepKind: string,
  scope: ReadonlySet<string> | null = null,
  passed: ReadonlyMap<string, PassedOn> = new Map(),
  moved: ReadonlyMap<string, MovedTo> = new Map(),
): string | null {
  const all = requirementsInputOf(lines);
  const input = withinScope(all, scope);
  const verdicts = journaledVerdicts(lines);
  const review = stepKind === 'review';
  const na = review ? pendingNa(lines) : new Map<string, string>();
  const awaiting = review ? pendingConfirm(lines) : new Set<string>();
  const isOpen = (id: string): boolean => {
    const v = verdicts.get(id);
    return v === undefined || v === 'open' || v === 'unknown';
  };
  // Перешло к этой единице и всё ещё не закрыто: её судить заново на новом дереве (G1).
  const movedRows = new Set(
    input.requirements.filter((r) => moved.has(r.id) && isOpen(r.id)).map((r) => r.id),
  );
  // Передано единице и всё ещё не закрыто: вердикта нет или он `open`/`unknown`.
  const passedRows = new Set(
    input.requirements
      .filter((r) => {
        const v = verdicts.get(r.id);
        return passed.has(r.id) && (v === undefined || v === 'open' || v === 'unknown');
      })
      .map((r) => r.id),
  );
  const rows = [...input.requirements]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((r) => {
      const claimed = na.get(r.id);
      const from = passedRows.has(r.id) ? passed.get(r.id) : undefined;
      const move = movedRows.has(r.id) ? moved.get(r.id) : undefined;
      const text = [
        r.text,
        claimed === undefined ? '' : ` (n/a claimed, unconfirmed: ${claimed})`,
        from === undefined
          ? ''
          : ` (passed on by unit ${from.by}: ${from.reason.slice(0, PASSED_REASON_ROOM)})`,
        move === undefined
          ? ''
          : ` (re-check: met by unit ${move.from}; unit ${move.by} changed ${move.files} after that verdict)`,
        awaiting.has(r.id) ? ' (awaiting your confirmation)' : '',
      ].join('');
      // Строка раздела — одно требование: переводы строк текста (подсписок пункта) сжимаются в
      // пробел, иначе разбор строк брифа читал следующие требования заметками, и их тексты не
      // сокращались, а пол насчитывал меньше пунктов (ревью 15.11).
      return {
        head: requirementHead(r.ordinal, r.id, verdicts.get(r.id) ?? 'open'),
        text: text.replace(/\s+/g, ' ').trim(),
      };
    });
  const notes: string[] = [];
  if (EXTRACTING.has(stepKind) && all.requirements.length === 0)
    notes.push(
      'No requirements yet: list every point of the request or ticket in step_done.extracted; the core assigns the ids.',
    );
  if (
    (EXTRACTING.has(stepKind) || REVIEWING.has(stepKind)) &&
    rows.length === 0 &&
    all.requirements.length > 0
  )
    notes.push(UNIT_NONE);
  // Единица деления гонит свой разбор и план по тому же сценарию, а текст шага ведущего велит
  // «каждый пункт в extracted» — без заметки такой шаг получил бы отказ, не зная причины.
  if (
    EXTRACTING.has(stepKind) &&
    scope !== null &&
    rows.length > 0 &&
    extractedBefore(all, '', stepKind)
  )
    notes.push(
      `Requirements are already extracted by an earlier step: send no step_done.extracted.${
        REVIEWING.has(stepKind)
          ? ' A point missing from the list goes into requirementsReview.added.'
          : ''
      }`,
    );
  if (REVIEWING.has(stepKind) && rows.length > 0 && !extractionReviewed(all))
    notes.push(
      'Compare this list with the source; report requirementsReview {complete, added} — an omitted point keeps the gate closed.',
    );
  if ((EXTRACTING.has(stepKind) || REVIEWING.has(stepKind)) && isSplitChild(lines))
    notes.push(CHILD_NOTE);
  if (rows.length > 0) notes.push(claimNote(stepKind));
  if (!review && passedRows.size > 0) notes.push(PASSED_NOTE);
  if (!review && movedRows.size > 0) notes.push(MOVED_NOTE);
  if (
    review &&
    input.requirements.some(
      (r) =>
        verdicts.get(r.id) === undefined ||
        na.has(r.id) ||
        passedRows.has(r.id) ||
        movedRows.has(r.id) ||
        awaiting.has(r.id),
    )
  )
    notes.push(CONFIRM_NOTE);
  // Строки запроса единицы деления закрывает только подтверждение ревью с причиной (G2b).
  if (review && scope !== null && input.requirements.some((r) => FROM_SOURCE.has(r.source)))
    notes.push(REQUEST_CONFIRM_NOTE);
  if (rows.length === 0 && notes.length === 0) return null;
  if (rows.length === 0) return notes.join('\n');
  return requirementsText(rows, notes, REQUIREMENTS_ROOM);
}

/**
 * Строка решения и вердикты шага. Подтверждённое ревью `n/a` единицы деления, у требования которой
 * есть другой держатель, — отпуск, а не вердикт задачи (P216): в журнал идёт вердикт, который
 * оставляют держатели (`covered` держателя остаётся, иначе `open` с причиной «передано»), а строка
 * решения хранит сам `n/a` — по ней зона единицы узнаёт об отпуске (`unit-scope.ts`). Возвращает
 * номер строки решения и журнал вместе с ней.
 */
function journalJudgement(
  task: LiveTask,
  s: StepCtx,
  facts: PostStepFacts,
  before: readonly JournalLine[],
): { seq: number; after: readonly JournalLine[] } {
  const previous = journaledVerdicts(before);
  const { input, decision } = facts;
  const inputs = [
    ...input.requirements.map((r) => r.seq),
    ...input.claims.map((c) => c.seq),
    ...input.reviews.map((r) => r.seq),
    ...input.waivers.map((w) => w.seq),
    ...input.derived.map((d) => d.seq),
  ];
  const line = task.append({
    kind: 'decision',
    actor: 'core',
    stepId: s.stepId,
    data: {
      decisionId: newId(),
      class: 'requirements',
      inputs: [...new Set(inputs)].sort((a, b) => a - b),
      facts: [
        { readClass: 'git.diff-unit', kind: 'value' },
        { readClass: 'check.records', kind: 'value' },
      ],
      numbers: { requirements: decision.requirements.length, changed: facts.changed.length },
      reasons: decision.missing,
      output: JSON.parse(JSON.stringify(decision)) as never,
    },
  });
  const after = [...before, line] as readonly JournalLine[];
  const holders = holdersOf(task.state, after, s.unitId);
  const unitName = task.state.units[s.unitId]?.name ?? s.unitId;
  for (const r of decision.requirements) {
    let { verdict, evidence, reason } = r;
    // Единица отпускает требование, у которого есть другой держатель: n/a не закрывает его.
    // Ранее закрытое n/a (до деления) не открывается заново.
    if (verdict === 'n/a' && previous.get(r.id) !== 'n/a' && passesOn(holders, s.unitId, r.id)) {
      const heldBy = new Set(holders?.get(r.id));
      const kept = after
        .filter(
          (l) =>
            l.kind === 'requirement.verdict' &&
            (l.data as { requirementId: string }).requirementId === r.id &&
            heldBy.has(task.state.steps[l.stepId ?? '']?.unitId ?? ''),
        )
        .at(-1)?.data as { verdict: RequirementVerdict; evidence: string[] } | undefined;
      verdict = kept?.verdict ?? 'open';
      evidence = kept?.evidence ?? [];
      reason = `passed on by unit ${unitName}: ${unwrapNa(r.reason) ?? r.reason}`;
    }
    // `waived` пишет только команда человека; судья его лишь повторяет.
    if (verdict === 'waived' || previous.get(r.id) === verdict) continue;
    if (!previous.has(r.id) && verdict === 'open') continue;
    task.append({
      kind: 'requirement.verdict',
      actor: 'core',
      stepId: s.stepId,
      data: {
        requirementId: r.id,
        verdict,
        evidence,
        reason: reason.slice(0, 2000),
        decisionSeq: line.seq,
      },
    });
  }
  // Ничей переход (G1, параллельная правка): судить некому в зоне этого шага, вердикт держателя
  // не стоит — открытая строка с причиной, требование ждёт интеграцию (`integrationOnly`).
  for (const m of decision.moved ?? []) {
    if (m.to !== null || previous.get(m.id) === 'open') continue;
    task.append({
      kind: 'requirement.verdict',
      actor: 'core',
      stepId: s.stepId,
      data: {
        requirementId: m.id,
        verdict: 'open',
        evidence: [],
        reason: moveReason(m, task.state).slice(0, 2000),
        decisionSeq: line.seq,
      },
    });
  }
  return { seq: line.seq, after };
}

/**
 * Строка решения класса `gates`: вход — решение требований этого же шага (его строка), факты —
 * записи проверок и «красный до» с видом чтения; причины — каждое закрытое ворото (P01).
 */
function journalGates(
  task: LiveTask,
  s: StepCtx,
  gates: GatesDecision,
  requirementsSeq: number,
  redBefore: Fact<RedBeforeResult[]> | null,
): number {
  // «Красный до» выводится из записей проверок — отдельного класса чтения нет: вид чтения записей
  // худший из двух, если шагу нужно это ворото.
  let kind: 'value' | 'unknown' | 'absent' = 'value';
  if (redBefore !== null && !('value' in redBefore))
    kind = 'unknown' in redBefore ? 'unknown' : 'absent';
  return task.append({
    kind: 'decision',
    actor: 'core',
    stepId: s.stepId,
    data: {
      decisionId: newId(),
      class: 'gates',
      inputs: [requirementsSeq],
      facts: [{ readClass: 'check.records', kind }],
      numbers: { gates: s.def.gate.length, unmet: gates.unmet.length },
      reasons: gates.unmet.map((u) => `${u.kind}: ${u.reason}`),
      output: JSON.parse(JSON.stringify(gates)) as never,
    },
  }).seq;
}

export function requirementsHooks(deps: RequirementsHooksDeps): ConductorHooks {
  const lines = (task: LiveTask) => readJournalLines(task.dir, task.taskId).lines;
  return {
    async preStep(s) {
      const task = deps.registry.live(s.taskId);
      if (!task) return { verdict: { ok: true }, sections: [] };
      const read = lines(task);
      const text = briefOf(
        read,
        s.def.kind,
        unitRequirementScope(task.state, read, s.unitId),
        passedOnTo(task.state, read, s.unitId),
        movedTo(task.state, read, s.unitId),
      );
      return {
        verdict: { ok: true },
        sections: text ? [{ id: 'requirements', text, from: MODULE }] : [],
      };
    },
    async postStep(s, claim) {
      const task = deps.registry.live(s.taskId);
      if (!task)
        return {
          verdict: {
            ok: false,
            stop: 'step',
            code: 'task-not-live',
            reason: `task ${s.taskId} is not live`,
          },
          facts: {},
        };
      // Крах между `step.claimed` и извлечением: дописать (идемпотентно по шагу).
      if (claim) applyExtraction(task, s.stepId, claim);
      const evidence = deps.verifier.verify.evidence;
      if (!evidence)
        return {
          verdict: {
            ok: false,
            stop: 'step',
            code: 'facts-unknown',
            reason: 'no evidence reader wired',
          },
          facts: {},
        };
      const before = lines(task);
      const facts = await postStepFacts(task, bindingOf(s), before, s.def.id, {
        records: deps.verifier.verify.records,
        evidence,
      });
      if (!('value' in facts))
        return {
          verdict: {
            ok: false,
            stop: 'step',
            code: 'facts-unknown',
            reason: 'unknown' in facts ? facts.unknown : 'absent',
          },
          facts: {},
        };
      const { seq: decisionSeq, after } = journalJudgement(task, s, facts.value, before);
      const needsRed = s.def.gate.some((g) => g.kind === 'regression-red-before');
      const redBefore: Fact<RedBeforeResult[]> =
        needsRed && deps.redBefore
          ? await deps.redBefore(s.taskId)
          : { unknown: 'red-before proof is not read by the requirements hook yet' };
      const gates = evaluateGates(s.def.gate, {
        ...facts.value.gates,
        stepDefId: s.def.id,
        redBefore,
      });
      const gatesDecisionSeq = journalGates(
        task,
        s,
        gates,
        decisionSeq,
        needsRed ? redBefore : null,
      );
      // Читает журнал с решением этого шага: отпуск интеграции в нём — требование уже не её.
      const unheld = s.def.kind === 'review' ? integrationOpen(task, after, s.unitId) : [];
      return {
        verdict:
          unheld.length === 0
            ? { ok: true }
            : {
                ok: false,
                stop: 'step',
                code: 'integration-requirements-open',
                reason: integrationOpenReason(
                  unheld,
                  facts.value.decision.requirements,
                  (text) => deps.registry.mask(text).text,
                ),
              },
        facts: {
          requirements: facts.value.decision,
          requirementsDecisionSeq: decisionSeq,
          gates,
          gatesDecisionSeq,
          changed: facts.value.changed,
        },
      };
    },
  };
}

const SETTLED: ReadonlySet<RequirementVerdict> = new Set(['covered', 'waived', 'n/a']);

/**
 * Требования, которые судит только интеграция (`integrationOnly`) и которые после суда этого шага
 * не закрыты (D5, настоящий прогон этапа 13 ts-l-02: ревью интеграции дважды сдано «gates green»
 * с открытым R9, задача кончилась `done`). Ворота шага лишь пишутся в журнал, держит публикация, а
 * у интеграции её нет: держит красный вердикт ревью — круг, по исчерпании кругов точка 6. Лишний
 * отказ лучше молча потерянного требования (`unit-scope.ts`).
 */
function integrationOpen(
  task: LiveTask,
  lines: readonly JournalLine[],
  unitId: string,
): { id: string; ordinal: number; verdict: RequirementVerdict }[] {
  return integrationOnly(task.state, lines, unitId)
    .map((id) => ({ id, req: task.state.requirements[id] }))
    .filter(({ req }) => req !== undefined && !SETTLED.has(req.verdict))
    .map(({ id, req }) => ({ id, ordinal: req!.ordinal, verdict: req!.verdict }))
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** Сколько требований причина называет построчно: остальные — счётом. */
const OPEN_REASON_ROWS_MAX = 5;

/**
 * Причина красного вердикта ревью интеграции. Текст суда в неё идёт после маски (причина попадает в
 * журнал и в бриф следующего круга), строк не больше `OPEN_REASON_ROWS_MAX`.
 */
export function integrationOpenReason(
  unheld: readonly { id: string; ordinal: number; verdict: RequirementVerdict }[],
  judged: readonly { id: string; reason: string }[],
  mask: (text: string) => string,
): string {
  const rows = unheld.slice(0, OPEN_REASON_ROWS_MAX).map((r) => {
    const why = judged.find((j) => j.id === r.id)?.reason;
    return `R${r.ordinal} ${r.id}: ${r.verdict}${why ? ` (${mask(why.slice(0, 200))})` : ''}`;
  });
  const more = unheld.length - rows.length;
  if (more > 0) rows.push(`and ${more} more`);
  return `${rows.join('; ')} — no work unit holds ${unheld.length === 1 ? 'it' : 'them'}, only the integration judges: confirm each met (confirmations, target requirement) or claim n/a with the reason`;
}
