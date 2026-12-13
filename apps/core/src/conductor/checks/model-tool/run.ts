import type { CheckCall } from '@agentdeck/contracts/core/model-tools';
import type { CheckAnswer, CheckRequest } from '@agentdeck/contracts/core/records';
import { ANSWER_BUDGET_MS, type CheckService } from '../request.ts';
import { readCheckLog, withTail } from './log.ts';
import { kindOfScope, scopeRefusal } from './scope.ts';
import type {
  CheckLogRefusal,
  CheckLogWindow,
  ModelCheckContext,
  ModelCheckReply,
  ModelCheckUnit,
} from './types.ts';
import { maskOf, maskedUnit, RANK, unitOf } from './unit.ts';

/**
 * Инструмент модели `check` (03 §Model tools, 07) поверх единого входа (G21): модель просит
 * проверку реестра по id или по argv, совпавшему с записью реестра; ядро решает тем же судьёй,
 * что и на дорогах захвата (P02), и гонит само (`exec: 'core'`). Ответ ограничен бюджетом (мост MCP рвёт вызов через 120 с): не успели —
 * `running`, повторный вызов присоединяется к тому же прогону ключа (P68), не запускает второй.
 *
 * `scope` — `./scope.ts`. Единицы не названы — изменённые единицы копии (посреди работы весь набор — 0, 04:56).
 */

const EXCERPT_CAP = 4_000;

async function withinBudget(
  work: Promise<CheckAnswer>,
  budgetMs: number,
): Promise<CheckAnswer | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Общие поля запроса модели: единица и проверка добавляются при вызове. */
function requestBase(ctx: ModelCheckContext) {
  return {
    road: 'model-tool' as const,
    origin: 'core' as const,
    taskId: ctx.taskId,
    stepId: ctx.stepId,
    project: ctx.project,
    copyDir: ctx.copyDir,
    class: ctx.class,
    phase: ctx.phase,
    changedUnits: ctx.changedUnits,
    exec: 'core' as const,
  };
}

/** Вызов, что гонит проверку: чтение журнала (`recordId`) идёт через `checkTool`. */
type RunCall = Pick<CheckCall, 'checkId' | 'argv' | 'scope'>;

export async function modelCheck(
  service: Pick<CheckService, 'requestCheck' | 'log'>,
  call: RunCall,
  ctx: ModelCheckContext,
  budgetMs = ANSWER_BUDGET_MS,
): Promise<ModelCheckReply> {
  const scope = call.scope ?? [];
  const kinds = scope.map((s) => ({ s, kind: kindOfScope(s, ctx) }));
  for (const k of kinds)
    if (k.kind === 'path' || k.kind === 'unknown-unit') return scopeRefusal(k.s, k.kind, ctx);
  const named = kinds.filter((k) => k.kind === 'unit').map((k) => k.s);
  const selection = kinds.filter((k) => k.kind !== 'unit').map((k) => k.s);
  // argv — единицу найдёт сопоставление с реестром; argv вне реестра вход отклоняет
  // (`not-registered`), ничего не запуская. Проверка не по единицам — вся копия; по единицам —
  // названные, иначе изменённые.
  let units = named.length > 0 ? named : [...ctx.changedUnits];
  if (call.argv !== undefined) units = [''];
  else if (call.checkId !== undefined && !ctx.packageChecks.includes(call.checkId)) units = ['.'];
  const base = {
    ...requestBase(ctx),
    selection,
    ...(call.checkId !== undefined ? { checkId: call.checkId } : { argv: call.argv ?? [] }),
  };
  if (units.length === 0) {
    const reply: ModelCheckUnit = {
      unit: '',
      verdict: 'narrowed',
      reason: 'mid-task: no unit changed yet, nothing to check (only changed units run mid-task)',
      recordId: null,
      failing: [],
      logTail: null,
      tailFrom: null,
    };
    return { ...reply, excerpt: reply.reason ?? '', units: [reply] };
  }
  const mask = maskOf(ctx.known);
  const deadline = Date.now() + budgetMs;
  // Единицы — параллельно: очередь сама держит слоты; общий бюджет ответа один на вызов.
  const answers = await Promise.all(
    units.map(async (unit): Promise<ModelCheckUnit> => {
      const req = { ...base, unit };
      const answer = await withinBudget(
        service.requestCheck(req),
        Math.max(0, deadline - Date.now()),
      );
      const out = maskedUnit(
        unitOf(
          unit,
          answer ?? { kind: 'running', checkRunId: '', since: Date.now() },
          ctx.registryChecks,
        ),
        mask,
      );
      return withTail(service, req, out, mask);
    }),
  );
  const worst = answers.reduce((a, b) => (RANK[b.verdict] > RANK[a.verdict] ? b : a));
  const excerpt = answers
    .map((a) => {
      const head = `${a.unit || 'argv'}: ${a.verdict}${a.recordId ? ` (${a.recordId})` : ''}`;
      const failing = a.failing.length ? `\n  failing: ${a.failing.join('; ')}` : '';
      const tail =
        a.logTail !== null
          ? `\n  log tail:\n${a.logTail}\n  read on: check ${JSON.stringify({ recordId: a.recordId, from: a.tailFrom })}`
          : '';
      return `${head}${a.reason ? ` — ${a.reason}` : ''}${failing}${tail}`;
    })
    .join('\n')
    .slice(0, EXCERPT_CAP);
  return {
    verdict: worst.verdict,
    reason: worst.reason,
    recordId: answers.length === 1 ? (answers[0]?.recordId ?? null) : null,
    excerpt,
    units: answers,
  };
}

/**
 * Вход инструмента `check`: чтение журнала записи по имени — или прогон проверки (`modelCheck`).
 * Схема вызова (`checkCallSchema`) пускает ровно одно из checkId, argv, recordId.
 */
export async function checkTool(
  service: Pick<CheckService, 'requestCheck' | 'log'>,
  call: CheckCall,
  ctx: ModelCheckContext,
  budgetMs = ANSWER_BUDGET_MS,
): Promise<ModelCheckReply | CheckLogWindow | CheckLogRefusal> {
  if (call.recordId === undefined) return modelCheck(service, call, ctx, budgetMs);
  const req: CheckRequest = { ...requestBase(ctx), selection: [], argv: [], unit: '' };
  const read = { recordId: call.recordId, ...(call.from !== undefined ? { from: call.from } : {}) };
  return readCheckLog(service, req, read, maskOf(ctx.known));
}
