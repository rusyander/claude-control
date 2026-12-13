import type { FastifyInstance } from 'fastify';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type {
  CapabilityClass,
  CapabilityFacts,
  CapabilityRow,
} from '@agentdeck/contracts/core/capability';
import { PROMOTION_DEFAULT, type Promotion } from '@agentdeck/contracts/core/lead';
import { delegationOf } from '@agentdeck/contracts/core/lead-resolve';
import type {
  LearnedRingsReply,
  RoutesReply,
  RouteView,
} from '@agentdeck/contracts/core/panel-api';
import type { Route, RouteLimit } from '@agentdeck/contracts/core/routes';
import type { LearnedTable } from '../economy/learned/index.ts';
import { readCoreConfig } from '../platform/core-config/read.ts';
import { apiError } from './errors.ts';
import { learnedRingsOf, routeDemotionsOf } from './learned-rings.ts';
import { routeAdapterOf, routeModelClassOf } from './route-capability.ts';
import type { RouteContext } from './route-context.types.ts';

/**
 * `GET /v1/routes` (07:3-16, 11 §Policy, F8) — маршруты моделей этой загрузки для панели: вид,
 * наличие доступа, цена, предел, модели, исчерпание. Значение доступа не уходит никогда (P111):
 * из ответа читателя `credential` берутся ровно два поля — вид и наличие, — а не весь объект,
 * поэтому читатель, по ошибке вернувший ключ, его в ответ не протащит. Факт, который ядро не
 * прочитало, — `null`, не догадка; один нечитаемый маршрут не валит список.
 */

const valueOf = <T>(fact: Fact<T>): T | null => ('value' in fact ? fact.value : null);

/** Чтение маршрута не бросает наружу: сбой читателя — это `unknown`, а не 500 всего списка. */
async function settle<T>(read: () => Promise<Fact<T>>): Promise<Fact<T>> {
  try {
    return await read();
  } catch (error) {
    return { unknown: error instanceof Error ? error.message : String(error) };
  }
}

/** 402 маршрута держится до `clear-exhausted` человека (P122): предел вида `budget` с моментом. */
function exhaustedOf(limit: RouteLimit | null): boolean {
  return limit?.kind === 'budget' && limit.exhaustedAt !== undefined;
}

/**
 * Всё, чем ядро называет класс способности модели маршрута (этап 18, §5): факты поставщика, классы
 * конфига маршрутов, таблица обучения. Порт отдаёт загрузка; нет порта — маршруты без классов.
 */
export interface RouteClassPort {
  facts(): Record<string, CapabilityFacts>;
  routeCapabilities(): Record<string, Record<string, CapabilityClass>>;
  /** Сбой чтения таблицы — отказ порта (ответ без колец); `null` — таблицы нет, но чтение не падало. */
  table(): Promise<LearnedTable | null>;
}

/** Данные класса, прочитанные один раз на запрос: строки конфига, таблица обучения, окно подъёма. */
export interface RouteClassContext {
  facts: Record<string, CapabilityFacts>;
  routeCapabilities: Record<string, Record<string, CapabilityClass>>;
  machine: readonly CapabilityRow[];
  projects: Record<string, readonly CapabilityRow[]>;
  /** Таблица выученного; `null` — не прочиталась или обучения нет: разжалований нет. */
  table: LearnedTable | null;
  /** Окно подъёма проекта (`delegation.promotion` его настройки), как у суда единицы. */
  promotionOf(project: string): Promotion;
}

async function classContextOf(
  port: RouteClassPort,
  ctx: RouteContext,
): Promise<{ classes: RouteClassContext; rings: LearnedRingsReply | undefined }> {
  const read = readCoreConfig(ctx.env.layout);
  const lead = 'value' in read ? read.value.doc.lead : undefined;
  const machine = delegationOf({ section: lead, repoKey: null }).delegation;
  const projects: Record<string, readonly CapabilityRow[]> = {};
  for (const repoKey of Object.keys(lead?.projects ?? {})) {
    const own = delegationOf({ section: lead, repoKey }).delegation.capabilities;
    // Строка проекта заменяет строку машины целиком (P203): совпадающий набор класса не меняет.
    if (own !== machine.capabilities) projects[repoKey] = own;
  }
  let table: LearnedTable | null = null;
  let unread = false;
  try {
    table = await port.table();
  } catch {
    // Выученное не прочиталось — классы остаются, колец нет (поле опущено): экран не падает из-за истории.
    unread = true;
  }
  return {
    classes: {
      facts: port.facts(),
      routeCapabilities: port.routeCapabilities(),
      machine: machine.capabilities,
      projects,
      table,
      // Раздел проекта заменяет раздел машины целиком (P203): без своего `promotion` у суда единицы
      // (`delegation-facts` → `route-step`) окно по умолчанию, а не окно машины.
      promotionOf: (project) =>
        delegationOf({ section: lead, repoKey: project }).delegation.promotion ?? PROMOTION_DEFAULT,
    },
    rings: unread ? undefined : learnedRingsOf(table),
  };
}

/**
 * Класс модели маршрута с разжалованием обучением: сначала класс без него, по нему (для проекта пары —
 * класс строки проекта) и по переходнику маршрута суд обучения (`routeDemotionsOf`), затем тот же класс с названными разжалованиями.
 */
function classOfModel(
  route: Route,
  model: string,
  classes: RouteClassContext,
): ReturnType<typeof routeModelClassOf> {
  const input = { route, model, ...classes, demotions: [] };
  const base = routeModelClassOf(input);
  const demotions = routeDemotionsOf(classes.table, classes.promotionOf, {
    route: route.id,
    model,
    adapter: routeAdapterOf(route, model, classes.facts),
    // Класс по проекту пары — тот же источник, что у карточки (`base.projects`) и у суда шага: строка
    // проекта заменяет строку машины и поднимает класс, и опускает его.
    capability: (project) => base.projects?.find((p) => p.repoKey === project)?.class ?? base.class,
  });
  return demotions.length === 0 ? base : routeModelClassOf({ ...input, demotions });
}

export async function routeViewOf(route: Route, classes?: RouteClassContext): Promise<RouteView> {
  const [credential, limit, models] = await Promise.all([
    settle(() => route.read.credential()),
    settle(() => route.read.limit()),
    settle(() => route.read.models()),
  ]);
  const modelList = valueOf(models);
  // Цена — по первой модели маршрута; маршруту без списка моделей цена всё равно говорит единицу
  // (подписка, время карты), а деньги по пустой модели таблица не даст — `null`.
  const price = await settle(() => route.read.price(modelList?.[0]?.id ?? ''));
  const cred = valueOf(credential);
  const lim = valueOf(limit);
  return {
    id: route.id,
    kind: route.kind,
    credential: cred ? { kind: cred.kind, present: cred.present === true } : null,
    // Возможности — статичное описание маршрута из реестра: доступа в них нет по построению.
    caps: route.caps,
    price: valueOf(price),
    limit: lim,
    models: classes
      ? (modelList?.map((m) => ({ ...m, capability: classOfModel(route, m.id, classes) })) ?? null)
      : modelList,
    exhausted: exhaustedOf(lim),
  };
}

export function registerRoutesView(
  app: FastifyInstance,
  ctx: RouteContext,
  routes: () => readonly Route[] | undefined,
  classPort: () => RouteClassPort | undefined = () => undefined,
  defaultAdapter: () => string | null | undefined = () => undefined,
): void {
  app.get('/v1/routes', async (request, reply) => {
    if (!ctx.requireRead(request, reply)) return reply;
    const list = routes();
    if (!list) {
      return reply.code(501).send(apiError('not-implemented', 'Реестр маршрутов не подключён'));
    }
    const port = classPort();
    const read = port ? await classContextOf(port, ctx) : undefined;
    // D называет загрузка; порта нет — поля нет, и панель пишет «неизвестно», а не угадывает.
    const d = defaultAdapter();
    const body: RoutesReply = {
      routes: await Promise.all(list.map((route) => routeViewOf(route, read?.classes))),
      ...(read ? { rings: read.rings } : {}),
      ...(d !== undefined ? { defaultAdapter: d } : {}),
    };
    return body;
  });
}
