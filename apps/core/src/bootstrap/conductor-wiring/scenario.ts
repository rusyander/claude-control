import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { SkillFlow, UserLayerInventory } from '@agentdeck/contracts/core/user-layer';
import { BIN_BUDGET, type BriefPartId } from '../../context/brief/index.ts';
import { chatOpeningOf } from '../../conductor/estimate/index.ts';
import type {
  BriefSection,
  BriefSectionId,
  ConductorHooks,
  StepCtx,
} from '../../conductor/run/run.types.ts';
import { previousRedOf } from '../../conductor/run/red-reason.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';

/**
 * Зона A этапа 4 — сценарий: части брифа шага, которые знает сценарий (задача, шаг и его ворота,
 * знания ссылками). Уровень модели и продолжение (`decideTier`, `decideContinuation`) зовёт
 * исполнитель на старте сессии: у `preStep` шва нет места для маршрута (CONTRACT REQUEST
 * `routing`). Сборка и маска — `buildBrief` из `context/brief`, один раз над частями всех зон.
 */

/** Списки id шва и брифа обязаны совпасть: иначе часть одной зоны бриф не разместит. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const BRIEF_IDS_MATCH: Same<BriefSectionId, BriefPartId> = true;

const FROM = 'conductor/scenario';
/** Виды шагов, которые читают запрос человека сами: проход по стенду и разбор запроса. */
const REQUEST_READERS: ReadonlySet<string> = new Set(['walk', 'intake']);

/** Порядок шагов навыка по имени навыка — из описи слоя (`agentdeck.steps`, 02:33). */
export type SkillFlows = ReadonlyMap<string, SkillFlow>;
const NO_FLOWS: SkillFlows = new Map();

/**
 * Уровень 5 — только порядок шагов навыка (G4): опись слоя пользователя даёт `flow` навыков шага,
 * бриф раскладывает их в подшаги. Порт родителя (опись читает переходник); нет порта или описи —
 * остаётся место подшага из «Пути», как до фазы 7.
 */
export type ScenarioWiringDeps = ConductorWiringDeps & {
  userLayerInventory?(s: StepCtx): UserLayerInventory | null | Promise<UserLayerInventory | null>;
};

function gateLines(def: StepDef): string[] {
  return def.gate.map((g) => ('criterion' in g ? `- ${g.kind}: ${g.criterion}` : `- ${g.kind}`));
}

function flowLines(skillId: string, flow: SkillFlow): string[] {
  return [
    `skill ${skillId} steps, in order:`,
    ...flow.steps.map((st, i) => `  ${i + 1}. ${st.title} (${st.id})`),
  ];
}

/**
 * Место подшага в порядке навыка: шаг навыка узнаётся по заголовку (`after`), номер — запасной
 * путь, если заголовок переименовали; `index: -1` и пустой `after` — до первого шага (02:26).
 */
function withinLine(within: NonNullable<StepDef['within']>, flow: SkillFlow | undefined): string {
  const pathOnly =
    `this is sub-step ${within.index} of skill ${within.skillId}` +
    (within.after ? `, after "${within.after}"` : '');
  if (!flow) return pathOnly;
  if (within.index === -1 && !within.after)
    return `this sub-step goes before step 1 of skill ${within.skillId}`;
  const byTitle = within.after ? flow.steps.findIndex((st) => st.title === within.after) : -1;
  const at = byTitle >= 0 ? byTitle : within.index;
  const anchor = flow.steps[at];
  // Якорь не нашёлся ни по заголовку, ни по номеру — сказать прямо, а не угадать место.
  if (!anchor) return `${pathOnly} (not found in the skill's steps: place it by the text)`;
  return `this sub-step goes right after step ${at + 1} "${anchor.title}" of skill ${within.skillId}`;
}

function knowledgeLines(def: StepDef, flows: SkillFlows): string[] {
  const k = def.knowledge;
  const refs = [
    ...k.skills.map((id) => `skill ${id}`),
    ...k.rules.map((id) => `rule ${id}`),
    ...k.hooks.map((id) => `hook ${id}`),
    ...k.scripts.map((id) => `script ${id}`),
  ];
  const shown = new Set<string>();
  for (const id of [...k.skills, ...(def.within ? [def.within.skillId] : [])]) {
    const flow = flows.get(id);
    if (!flow || shown.has(id)) continue;
    shown.add(id);
    refs.push(...flowLines(id, flow));
  }
  if (def.within) refs.push(withinLine(def.within, flows.get(def.within.skillId)));
  return refs;
}

/** Порядки навыков описи; навык без `agentdeck.steps` порядка не даёт. */
export function skillFlowsOf(inventory: UserLayerInventory | null | undefined): SkillFlows {
  if (!inventory) return NO_FLOWS;
  return new Map(inventory.skills.flatMap((s) => (s.flow ? [[s.name, s.flow] as const] : [])));
}

/** Виды шага, которые пишут план (роль `plan`, D7). */
const PLAN_CONTRACT_KINDS: ReadonlySet<string> = new Set(['plan', 'split']);

/**
 * Договор плана (D7, чек-лист владельца): план исполняет модель слабее и без другого контекста,
 * поэтому каждая единица самодостаточна — цель, критерий готовности, якоря file:line, проверка,
 * красный-до, мутант, справка и changelog. Строки — в части `step` (корзина 2000 байт): у шагов
 * плана пресетов своего текста знаний нет, договору места хватает.
 */
export const PLAN_CONTRACT: readonly string[] = [
  'Plan contract: a weaker model with no other context executes each unit.',
  'handoff: Goal; Done when; Out of scope; Assumptions; Risks (callers, rollback); Premortem (how this plan fails); one rejected alternative and why.',
  'Each unit is one session of work, ordered by deps; inputs name the unit and interface taken.',
  'inputs.from is a unit of THIS plan listed in its deps; recon findings go into spec.files anchors, never inputs.',
  'Each unit: acRefs (every unit traces to a requirement, every requirement to a unit); check (registry id); spec.files with file:line anchors; spec.interface = the exact change and its done-criterion; red-before then green-after on the real path; the test and the mutant it must kill; help and changelog when user-visible.',
  'spec.interface keeps every literal a requirement names (identifiers, codes, messages, routes, flags, signatures, field sets) exactly as the requirement writes it.',
  'Decide open forks yourself (default) and list them in forks.',
];

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Обрезка по байтам UTF-8 без разрыва символа. */
function clipBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  let end = Math.max(0, max);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/** Запас корзины `step` на заголовок части и маску выхода (заглушка секрета бывает длиннее его). */
const STEP_BIN_SLACK = 64;
const RED_HEAD = 'The previous round of this step was red: ';
const redCut = (cut: number): string =>
  ` … [${cut} more bytes cut; the full reason is the step-red signal in the journal]`;

/**
 * Красная причина прежнего круга — только в остаток корзины `step` (настоящий прогон P11 15.11:
 * причина отказа плана до 2000 знаков поверх договора плана дала 2611 > 2000 байт, и задача
 * кончилась отказом сборки брифа вместо нового круга плана). Не влезает — голова причины и
 * сколько байт срезано; полная причина остаётся сигналом `step-red` в журнале.
 */
function redLine(red: string, rest: string): string {
  const line = RED_HEAD + red;
  const room = BIN_BUDGET.step - STEP_BIN_SLACK - bytesOf(`## step\n${rest}\n`);
  if (bytesOf(line) <= room) return line;
  const kept = clipBytes(red, room - bytesOf(RED_HEAD) - bytesOf(redCut(BIN_BUDGET.step * 10)));
  return RED_HEAD + kept + redCut(bytesOf(red) - bytesOf(kept));
}

/** Части сценария для шага; чистая — тест зовёт её без загрузки. */
export function scenarioSections(
  state: TaskFoldState,
  s: StepCtx,
  flows: SkillFlows = NO_FLOWS,
  /** Красная причина прежнего круга этого шага (`previousRedOf`): новый круг знает, что чинить. */
  previousRed: string | null = null,
): BriefSection[] {
  const out: BriefSection[] = [];
  const title = state.created?.title;
  if (title) out.push({ id: 'task', text: title, from: FROM });
  const ref = state.scenario?.ref;
  const head = [
    `${s.def.title} (${s.def.kind}, step ${s.def.id}${ref ? ` of ${ref.id}@${ref.version}` : ''}, round ${s.round})`,
    // id экземпляра шага — и здесь, не только в системной части: продолженная сессия (новый круг)
    // системную часть не перечитывает, а секция шага с новым id уходит ей дельтой.
    `agentdeck-step: ${s.stepId}`,
    'Call step_done and blocker of this step with that stepId.',
  ];
  const tail = [
    ...(s.def.knowledge.text ? [s.def.knowledge.text] : []),
    ...(s.def.gate.length > 0 ? ['Done when:', ...gateLines(s.def)] : []),
    ...(PLAN_CONTRACT_KINDS.has(s.def.kind) ? PLAN_CONTRACT : []),
  ];
  const red = previousRed ? [redLine(previousRed, [...head, ...tail].join('\n'))] : [];
  out.push({ id: 'step', text: [...head, ...red, ...tail].join('\n'), from: FROM });
  const knowledge = knowledgeLines(s.def, flows);
  if (knowledge.length > 0) out.push({ id: 'knowledge', text: knowledge.join('\n'), from: FROM });
  return out;
}

export function scenarioHooks(deps: ScenarioWiringDeps): ConductorHooks {
  return {
    async preStep(s) {
      const state = deps.registry.view(s.taskId);
      if (!state)
        return {
          verdict: { ok: false, stop: 'step', code: 'task-unknown', reason: `no task ${s.taskId}` },
          sections: [],
        };
      // Опись не прочлась — шаг не стоит: бриф идёт с местом из «Пути», причина названа (F25).
      const read = await Promise.resolve()
        .then(() => deps.userLayerInventory?.(s))
        .then(
          (inv) => ({ flows: skillFlowsOf(inv), note: null }),
          (e: unknown) => ({
            flows: NO_FLOWS,
            note: `skill steps unknown: user layer inventory unread (${e instanceof Error ? e.message : String(e)})`,
          }),
        );
      const live = deps.registry.live(s.taskId);
      const red =
        live && s.round > 0
          ? previousRedOf(readJournalLines(live.dir, live.taskId).lines, state, {
              unitId: s.unitId,
              stepDefId: s.def.id,
              round: s.round,
            })
          : null;
      const sections = scenarioSections(state, s, read.flows, red);
      // Запрос человека живёт только в `request.md`. Проход по стенду (этап 12) берёт из него стенд,
      // окружение, имена доступов и цель — разбора у прохода нет; разбор запроса (`intake`) обязан
      // перечислить каждый его пункт. Без этой части модель видит одну подпись задачи. Дальше по
      // пути шаги читают извлечённые требования, а не вторую копию запроса.
      if (REQUEST_READERS.has(s.def.kind)) {
        const asked = live ? chatOpeningOf(live) : null;
        if (asked) sections.push({ id: 'human-message', text: asked, from: FROM });
      }
      const known = sections.find((x) => x.id === 'knowledge');
      if (read.note && known) known.text = `${known.text}\n${read.note}`;
      else if (read.note) sections.push({ id: 'knowledge', text: read.note, from: FROM });
      return { verdict: { ok: true }, sections };
    },
  };
}
