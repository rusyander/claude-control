import type { COMMAND_FIELDS } from '@agentdeck/contracts/core/commands';
import type { z } from 'zod';
import { defaultProviderOf, rolesOf } from '../../economy/route-grants.ts';
import { effectiveLevelValues } from '../../economy/tier-override.ts';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { routeCovers } from '../../policy/resolve/resolve.ts';
import type { AllowedRoute } from '../../policy/resolve/resolve.types.ts';
import { gatewayRouteId } from '../../routes/gateway/gateway.ts';
import type { ApplyCommand, SetRoutePorts } from './commands.types.ts';
import { applied, reject } from './outcome.ts';

/**
 * Смена разрешённых маршрутов живой командой человека — уровень 2 (06 §Precedence, P118). Это
 * ЕДИНСТВЕННАЯ дорога расширить набор: слои 3–5 только сужают (`policy/resolve`). Команда судит:
 * каждый маршрут есть в реестре и того вида, что назван; обязательный контур (уровень 1) не
 * обходится и командой — тройка мимо его шлюза отвергается с именем, шлюз лежит — отказ.
 *
 * Прошедший суд набор ложится строкой `routes.set` (с названным расширением), и свёртка читает
 * его (`allowedRoutesOf`) вместо набора `task.created`.
 */

export type SetRouteDecision =
  | { ok: true; allowedRoutes: AllowedRoute[]; widened: AllowedRoute[]; narrowed: AllowedRoute[] }
  | {
      ok: false;
      code: 'outside-allowed-set' | 'route_unavailable' | 'unknown-route';
      reasons: string[];
    };

const label = (r: AllowedRoute): string => `${r.adapter}/${r.route.id}/${r.modelPattern}`;

/**
 * Причина отказа набора, где у D нет тройки ведущего: тройки нет совсем или у каждой названы
 * `roles` (роли ведущего среди них нет — шаг ведущего остался бы без маршрута, F-115).
 */
function defaultLostReason(d: string, wanted: readonly AllowedRoute[]): string {
  return wanted.some((w) => w.adapter === d)
    ? `default provider ${d} keeps no lead triple in the new set: every triple of it names roles, and no roles list carries the lead role, so the steps of the lead role would have no route; omit roles on one of them`
    : `default provider ${d} has no triple in the new set`;
}

/**
 * Тройка шире прежней: её нет в наборе или роль сверх прежних (этап 18) — по выводу ролей суда
 * `tier` при провайдере по умолчанию `d` (`rolesOf`): голая чужая тройка — только второе ревью.
 */
function widens(current: readonly AllowedRoute[], w: AllowedRoute, d: string | undefined): boolean {
  const have = current.filter((c) => routeCovers(c, w));
  if (have.length === 0) return true;
  const want = rolesOf(w, d);
  if (want === 'all') return have.every((c) => rolesOf(c, d) !== 'all');
  return want.some((role) =>
    have.every((c) => {
      const roles = rolesOf(c, d);
      return roles !== 'all' && !roles.includes(role);
    }),
  );
}

/**
 * Прежняя тройка у́же в новом наборе: её нет там или роль, что она держала, ушла (F-226) — зеркало
 * `widens`: набор, где у тройки остались меньше ролей, сужен, хоть сама тройка и стоит на месте.
 */
function narrows(
  wanted: readonly AllowedRoute[],
  have: AllowedRoute,
  d: string | undefined,
): boolean {
  const covering = wanted.filter((w) => routeCovers(w, have));
  if (covering.length === 0) return true;
  const was = rolesOf(have, d);
  if (was === 'all') return !covering.some((w) => rolesOf(w, d) === 'all');
  return was.some((role) =>
    covering.every((w) => {
      const roles = rolesOf(w, d);
      return roles !== 'all' && !roles.includes(role);
    }),
  );
}

/**
 * Суд нового набора против текущего. Расширение здесь разрешено (уровень 2) и НАЗВАНО
 * (`widened`) — экран и журнал видят, что набор стал шире, а не узнают об этом по факту.
 * `d` — провайдер по умолчанию задачи: по нему видно расширение ролей.
 */
export function decideSetRoute(
  current: readonly AllowedRoute[],
  wanted: readonly AllowedRoute[],
  ports: SetRoutePorts,
  d?: string | readonly (string | undefined)[],
): SetRouteDecision {
  // D суда шага — задачи, единицы или шага (`set-cli mode:'default'` на любом уровне): тройка
  // расширяет набор, если расширяет при любом из них (F-149).
  const ds: readonly (string | undefined)[] = typeof d === 'string' || d === undefined ? [d] : d;
  const unknown: string[] = [];
  for (const triple of wanted) {
    const route = ports.routeOf(triple.route.id);
    if (!route) unknown.push(`${label(triple)}: ${triple.route.id} is not in the route registry`);
    else if (route.kind !== triple.route.kind)
      unknown.push(
        `${label(triple)}: registry kind ${route.kind}, command names ${triple.route.kind}`,
      );
  }
  if (unknown.length > 0) return { ok: false, code: 'unknown-route', reasons: unknown };
  // Пустой явный список ролей не даёт тройке ничего (`rolesOf` → «ничего»), а ответ назвал бы набор
  // «сужено: ничего»; «роли выводит суд» — это отсутствие поля, а не пустой список (F-110). Вторая
  // линия после схемы команды (`commandGrantedRouteSchema`, `min(1)`, код `invalid`): сюда доходит
  // вход ответа человека (`ask.ts`), чья схема маршрутов `min(1)` не требует; коды двух входов разные
  // намеренно (F-252).
  const bare = wanted.filter((w) => w.roles !== undefined && w.roles.length === 0);
  if (bare.length > 0)
    return {
      ok: false,
      code: 'outside-allowed-set',
      reasons: bare.map(
        (w) => `${label(w)}: an empty roles list grants nothing, omit roles instead`,
      ),
    };
  // Зеркало `set-cli mode:'default'`: CLI без тройки в наборе D быть не может. Набор без тройки D
  // принял бы команду, а каждый шаг ведущего потом отказывался бы через роли чужих троек (F-157).
  // Тройка D с явными `roles` несёт только их и шаг ведущего не ведёт (`rolesOf`, `grants`): нужна
  // тройка D без `roles` (F-115), иначе у шагов ведущего не остаётся маршрута.
  const lost = [...new Set(ds.filter((one): one is string => one !== undefined))].filter(
    (one) => !wanted.some((w) => w.adapter === one && w.roles === undefined),
  );
  if (lost.length > 0)
    return {
      ok: false,
      code: 'outside-allowed-set',
      reasons: lost.map((one) => defaultLostReason(one, wanted)),
    };
  const contour = ports.contour;
  if (contour?.mode === 'required') {
    const gatewayId = gatewayRouteId(contour.contourId);
    if (contour.gateway === 'down')
      return {
        ok: false,
        code: 'route_unavailable',
        reasons: [`contour ${contour.contourId} is required and its gateway is down`],
      };
    const past = wanted.filter((t) => t.route.kind !== 'gateway' || t.route.id !== gatewayId);
    if (past.length > 0)
      return {
        ok: false,
        code: 'outside-allowed-set',
        reasons: past.map(
          (t) =>
            `${label(t)}: contour ${contour.contourId} is required, only ${gatewayId} is allowed`,
        ),
      };
  }
  return {
    ok: true,
    allowedRoutes: [...wanted],
    widened: wanted.filter((w) => ds.some((one) => widens(current, w, one))),
    narrowed: current.filter((have) => ds.some((one) => narrows(wanted, have, one))),
  };
}

const FINISHED_UNIT = new Set(['done', 'closed']);
const FINISHED_STEP = new Set(['done', 'failed', 'skipped']);

/** Единица или шаг, которым суд шага больше не нужен: запись есть и она кончена. */
function finished(state: TaskFoldState, scope: 'unit' | 'step', scopeId: string): boolean {
  if (scope === 'unit') {
    const unit = Object.hasOwn(state.units, scopeId) ? state.units[scopeId] : undefined;
    return unit !== undefined && FINISHED_UNIT.has(unit.state);
  }
  const step = Object.hasOwn(state.steps, scopeId) ? state.steps[scopeId] : undefined;
  return step !== undefined && FINISHED_STEP.has(step.state);
}

export const applySetRoute: ApplyCommand = async (task, command, env) => {
  const f = command.fields as z.infer<(typeof COMMAND_FIELDS)['set-route']>;
  const { state } = task;
  if (!state.created || state.ended)
    return reject(
      task,
      command.cmdId,
      'state-conflict',
      state.ended ? `task already ended (${state.ended})` : 'task is not created yet',
    );
  // Набор маршрутов в журнале — свойство задачи; набора единицы или шага свёртка не знает.
  if (f.scope !== 'task' || f.scopeId !== state.taskId)
    return reject(
      task,
      command.cmdId,
      'unknown-scope',
      `set-route applies to the task scope only (${f.scope}:${f.scopeId})`,
    );
  const ports = env.routes?.();
  if (!ports)
    return reject(
      task,
      command.cmdId,
      'routes-unwired',
      'the conductor has no route registry wired',
    );
  const decision = decideSetRoute(
    allowedRoutesOf(state),
    f.allowedRoutes,
    ports,
    // D задачи с правкой «провайдер по умолчанию» (`set-cli` `mode:'default'`) и действующий D
    // каждой незавершённой единицы или шага — последняя строка уровня, снятая и замещённая не
    // считаются: суд шага читает правку своего уровня (F-64).
    [
      defaultProviderOf(
        { overrides: state.overrides, defaultAdapter: state.created.defaultAdapter },
        { taskId: state.taskId, unitId: null, stepId: null },
      ).adapter,
      ...effectiveLevelValues(state.overrides, 'defaultAdapter')
        .filter((o) => !finished(state, o.scope, o.scopeId))
        .map((o) => o.value),
    ],
  );
  if (!decision.ok) return reject(task, command.cmdId, decision.code, decision.reasons.join('; '));
  task.append({
    kind: 'routes.set',
    actor: 'core',
    cmdId: command.cmdId,
    data: {
      cmdId: command.cmdId,
      allowedRoutes: decision.allowedRoutes,
      widened: decision.widened,
    },
  });
  const list = (rs: AllowedRoute[]): string => rs.map(label).join(', ') || 'none';
  return applied(task, command.cmdId, {
    scope: `task:${state.taskId}`,
    allowed: list(decision.allowedRoutes),
    widened: list(decision.widened),
    narrowed: list(decision.narrowed),
  });
};
