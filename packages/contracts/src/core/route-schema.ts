import { z } from 'zod';
import { registryId } from './ids.ts';

/**
 * Схемы маршрута модели отдельным листом: их читают и журнал, и сценарий (`model.routes`), а
 * сценарий сам входит в журнал — общий лист снимает круг импортов, на котором ESM отдаёт
 * `undefined` до объявления константы. `journal-data.ts` реэкспортирует всё отсюда.
 */

/**
 * Куда идут запросы модели и кто держит доступ (11 §Two axes): собственный вход CLI, ключ API,
 * локальный сервер моделей, шлюз контура или заглушка. Заглушка — такой же маршрут, а не особый
 * случай (владелец, 28.10). `id` — из реестра маршрутов (`cli-login:<adapter>`, `local:own`…).
 */
export const ROUTE_KINDS = ['cli-login', 'api-key', 'local', 'gateway', 'stub'] as const;
export const routeSchema = z.strictObject({ kind: z.enum(ROUTE_KINDS), id: registryId });

/** Разрешённая тройка (переходник, маршрут, шаблон модели) (11 §Policy). */
export const allowedRouteSchema = z.strictObject({
  adapter: registryId,
  route: routeSchema,
  modelPattern: z.string().min(1).max(200),
});

/**
 * Роли, которые разрешённая тройка ЧУЖОГО переходника может нести (этап 18, §3.4): роли ведущего
 * (разбор, план, ревью, интеграция) никогда не уходят с провайдера по умолчанию, поэтому их здесь
 * нет; `cross-review` — второе ревью на другом семействе моделей (P185).
 */
export const DELEGATE_GRANT_ROLES = ['mechanical', 'implement', 'cross-review'] as const;
export type DelegateGrantRole = (typeof DELEGATE_GRANT_ROLES)[number];

/**
 * Роли тройки набора задачи: роли делегата и `plan` — план-кандидат слияния планов (этап 18, P229).
 * `plan` — никогда не сам шаг плана (P195 держит судью на D): только кандидат, чьи куски не идут на
 * деление. Её пишет список планировщиков (`lead.fusion`), а не разрешение делегата.
 */
export const ROUTE_GRANT_ROLES = [...DELEGATE_GRANT_ROLES, 'plan'] as const;
export type RouteGrantRole = (typeof ROUTE_GRANT_ROLES)[number];

/**
 * Тройка набора задачи с ролями (`task.created.allowedRoutes`). Нет `roles` — роли выводит суд:
 * тройка провайдера по умолчанию — все, чужая — только `cross-review` (`economy/route-grants.ts`).
 * Сценарий пишет голую тройку: её роли решает тот же вывод; `routes.set` (команда `set-route`)
 * несёт роли, которые назвал человек.
 */
const rolesSchema = z
  .array(z.enum(ROUTE_GRANT_ROLES))
  .max(ROUTE_GRANT_ROLES.length)
  .refine((roles) => new Set(roles).size === roles.length, { message: 'roles: no repeats' });

export const grantedRouteSchema = allowedRouteSchema.extend({ roles: rolesSchema.optional() });

/**
 * Тройка в команде `set-route` (живой ход человека): список ролей не пуст, как у разрешения
 * делегата. Пустой список снял бы с тройки провайдера по умолчанию все роли, включая роли ведущего, а
 * ответ команды назвал бы «сужено: ничего»; «роли выводит суд» — это отсутствие поля. Журнал читает
 * `grantedRouteSchema` без этого условия: в старых журналах `roles: []` могло уцелеть.
 */
export const commandGrantedRouteSchema = allowedRouteSchema.extend({
  roles: rolesSchema.min(1).optional(),
});
