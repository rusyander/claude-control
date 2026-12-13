import { routeLabel } from './route-label.ts';
import { modelMatches } from './tier-started.ts';
import type { AllowedRoute, TierInput } from './tier.types.ts';

/**
 * Модель плана-кандидата слияния (этап 18, P229a) на маршруте с моделью в адресе (свой сервер,
 * сервер человека, шлюз, ключ — всё, кроме входа CLI). Планировщик — чужая тройка со своей ролью,
 * как делегат, и модель у него своя по тому же правилу (`tier-delegate.ts delegateModel`): точный
 * шаблон — он, иначе первая модель, которую маршрут обслуживает под шаблоном. Ступень лестницы
 * переходника (потолок задачи, пол плана, строка роли D) такому маршруту модель не называет: имя
 * `opus` в адресе `local:own` — отказ `compat` `model_absent` три раза подряд и проваленный слот
 * (сухой прогон WP13 12.12). Вход CLI — прежний путь: лестница самого переходника планировщика
 * (`ceilingOn` переводит чужую ступень по рангу, пол — `floorModelOf` своей лестницы).
 *
 * Тройка слота сужается до названной модели — тот же путь, что у планировщика с моделью в
 * настройке (`lead.fusion.planners[].model`): `routeCovers` шаблона `*` её покрывает. Модели не
 * назвать — тройка снята, отказ суда называет почему и как исправить: слот закрывается `no-route`
 * одним решением, без сеанса (кандидат без повтора, `next.ts`).
 */

const label = (r: AllowedRoute): string => `${r.adapter}/${routeLabel(r.route)}/${r.modelPattern}`;

const same = (a: AllowedRoute, b: AllowedRoute): boolean =>
  a.adapter === b.adapter &&
  a.route.kind === b.route.kind &&
  a.route.id === b.route.id &&
  a.modelPattern === b.modelPattern;

/** Список моделей маршрута слота ещё не прочитан (`servedModels` отдал `null`): отказ по нему — не вердикт. */
export const FUSION_UNREAD = 'not read yet';

/**
 * Отказ слота слияния только потому, что список моделей маршрута ещё не прочитан (F-137): исполнитель
 * такой отказ не записывает, а ждёт чтения и судит слот заново — «ещё не прочитано» не причина
 * закрыть кандидата без повтора. Читается по признаку отказа `modelsUnread`, который ставит суд
 * там, где отказ рождается; формулировка причины для человека на него не влияет.
 */
export function fusionModelsUnread(tier: { ok: boolean; modelsUnread?: true }): boolean {
  return !tier.ok && tier.modelsUnread === true;
}

export interface FusionSlotInput {
  input: TierInput;
  /** Причина в решение суда: какая модель названа слоту и почему; `null` — слот не тронут. */
  reason: string | null;
}

export function fusionSlotInput(input: TierInput): FusionSlotInput {
  const slot = input.fusionSlot;
  if (!slot || slot.unnamed !== undefined) return { input, reason: null };
  const route = slot.route;
  if (route.route.kind === 'cli-login' || !route.modelPattern.includes('*'))
    return { input, reason: null };
  const served = input.servedModels?.(route.route.id) ?? null;
  const model = served?.find((m) => modelMatches(route.modelPattern, m));
  if (model !== undefined) {
    const pinned: AllowedRoute = { ...route, modelPattern: model };
    return {
      input: {
        ...input,
        allowed: input.allowed.map((a) => (same(a, route) ? { ...a, modelPattern: model } : a)),
        fusionSlot: { ...slot, route: pinned },
      },
      reason: `fusion slot ${slot.slot}: planner ${label(route)} takes its own model ${model} (the first route ${route.route.id} serves under ${route.modelPattern}), never a model ladder rung`,
    };
  }
  const list = served === null ? FUSION_UNREAD : served.length === 0 ? 'none' : served.join(', ');
  const unnamed = `no model for fusion slot ${slot.slot}: planner ${label(route)} names none and route ${route.route.id} serves none under ${route.modelPattern} (its models: ${list}); a model ladder rung is never sent to an addressed route — name the model in lead.fusion.planners[].model`;
  return {
    input: {
      ...input,
      allowed: input.allowed.filter((a) => !same(a, route)),
      fusionSlot: { ...slot, unnamed, ...(served === null ? { unread: true as const } : {}) },
    },
    reason: null,
  };
}
