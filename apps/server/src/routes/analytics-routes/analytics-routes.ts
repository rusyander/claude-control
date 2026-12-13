import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Analytics, AnalyticsLive, AnalyticsPricing } from '@agentdeck/contracts';
import type { ServerContext } from '../../context.ts';
import { scanAnalyticsOffThread } from '../../domains/analytics/scanner.ts';
import { getRunningAgents, getSkillUsage } from '../../domains/analytics/runtime.ts';
import { PRICING_URL } from '../../domains/analytics/pricing-source.ts';
import { longCacheRate, withOwnLongCacheRate } from '../../domains/analytics/pricing.ts';
import { foreignHomes } from '../../domains/analytics/scanner/foreign.ts';
import type { ForeignSource } from '../../domains/analytics/scanner/types.ts';
import { getActiveProvider } from '../../providers/registry.ts';
import { brandEnv, panelHomeDir } from '../../lib/brand.mjs';
import { serverText } from '../../lib/server-texts/server-texts.ts';

/**
 * Аналитика. Полный обход транскриптов стоит секунд, поэтому результат
 * кэшируется: открытие страницы и переключение фильтров не должны каждый раз
 * перечитывать тысячу файлов. Список процессов живёт на своём коротком кэше
 * (`runtime.ts`) — он показывает происходящее прямо сейчас, но на Windows его
 * обход стоит секунды, а не копейки.
 */
const CACHE_TTL_MS = 60_000;

/** Сколько периодов держим сразу: хватает на «сегодня», неделю, месяц и пару диапазонов. */
const CACHE_MAX_ENTRIES = 8;

type ScanData = Omit<Analytics, 'runningAgents' | 'topSkills'>;

/**
 * Память разбора транскриптов (`scanner/memo.ts`) живёт в доме панели, не в
 * `~/.claude`: это кэш панели, а не данные CLI, и его можно удалить без потерь.
 * `AGENTDECK_ANALYTICS_MEMO_DIR` переносит её — тесты и проверки не трогают настоящую.
 */
function memoDir(): string {
  return brandEnv('ANALYTICS_MEMO_DIR') ?? join(panelHomeDir(), 'analytics-memo');
}

/**
 * Потоков разбора для холодного обхода: половина ядер, не больше восьми — панель
 * живёт на машине человека, и обход не должен занимать её целиком.
 */
const PARSE_THREADS = Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2)));

interface CacheEntry {
  /** Момент, когда обход ЗАКОНЧИЛСЯ: срок жизни считается от готового отчёта, не от старта. */
  at: number;
  data: ScanData;
}

const cache = new Map<string, CacheEntry>();

/** Идущие обходы по ключу: второй запрос того же периода ждёт первый, а не начинает свой. */
const inFlight = new Map<string, Promise<ScanData>>();

/**
 * Отчёт по ключу: свежий из кэша, идущий обход или новый. Раньше метка времени
 * ставилась ДО обхода: обход дольше минуты (на десятках гигабайт транскриптов —
 * минуты) оказывался «просроченным» в момент готовности и кэш не срабатывал
 * вовсе, а параллельные запросы (повторный опрос, вторая вкладка) запускали
 * каждый свой полный обход.
 */
async function reportFor(
  key: string,
  forceRefresh: boolean,
  scan: () => Promise<ScanData>,
): Promise<ScanData> {
  const hit = cache.get(key);
  if (!forceRefresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

  const running = forceRefresh ? undefined : inFlight.get(key);
  if (running) return running;

  const started: Promise<ScanData> = scan()
    .then((data) => {
      // Вставка в конец порядка Map: самый давний ключ уходит первым.
      cache.delete(key);
      cache.set(key, { at: Date.now(), data });
      for (const oldest of cache.keys()) {
        if (cache.size <= CACHE_MAX_ENTRIES) break;
        cache.delete(oldest);
      }
      return data;
    })
    .finally(() => {
      if (inFlight.get(key) === started) inFlight.delete(key);
    });
  inFlight.set(key, started);
  return started;
}

/**
 * Границы периода «сегодня» — ровно одни календарные сутки: от местной полуночи
 * текущего дня до полуночи следующего. Правый край — не «сейчас»: запись с
 * меткой позже текущего момента (часы машины ушли вперёд) относится к этому же
 * дню и попадает в столбец `byDay` за сегодня, значит обязана попасть и в итоги.
 */
function todayRange(): { since: number; until: number } {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return { since: start.getTime(), until: endOfLocalDay(start.getTime()) };
}

/**
 * Последняя миллисекунда местных суток, начавшихся в `start`. Конец берём
 * следующей полуночью ПО КАЛЕНДАРЮ, а не «плюс 24 часа»: в день перевода часов
 * сутки длятся 23 или 25 часов, и арифметика на миллисекундах отрезала бы час
 * своего дня или прихватывала час соседнего.
 */
function endOfLocalDay(start: number): number {
  const next = new Date(start);
  next.setDate(next.getDate() + 1);
  return next.getTime() - 1;
}

/**
 * Границы произвольного диапазона из `?from=YYYY-MM-DD&to=YYYY-MM-DD`.
 *
 * Даты разбираются как МЕСТНЫЕ сутки, а не UTC (`new Date('2026-07-26')` — это
 * полночь по Гринвичу, в поясе +3 она уже вчерашний вечер): группировка по дням
 * и часам в `scanner.ts` тоже локальная, границы обязаны совпадать с ней.
 * Правая граница включительна — до 23:59:59.999 выбранного дня.
 *
 * Мусор или неполная пара («только from») — не диапазон: возвращаем undefined и
 * маршрут молча падает на период по дням, вместо 500 на NaN.
 */
/**
 * Пресет в N дней — календарные сутки: сегодня и N−1 предыдущих, от местной
 * полуночи. Скользящие N×24 часа давали лишний, частичный день в начале ряда:
 * «7 дней» рисовались восемью точками, первая — обрезок вчерашнего вечера.
 */
function presetRange(days: number): { since: number; until: number } {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return { since: start.getTime(), until: endOfLocalDay(today.getTime()) };
}

function parseRange(from?: string, to?: string): { since: number; until: number } | undefined {
  const start = parseLocalDay(from);
  const end = parseLocalDay(to);
  if (start === undefined || end === undefined) return undefined;

  // Перепутанные местами даты выбираются пикером на раз — не ошибка, а порядок.
  const [since, endDay] = start <= end ? [start, end] : [end, start];
  return { since, until: endOfLocalDay(endDay) };
}

function parseLocalDay(value?: string): number | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year = 0, month = 1, day = 1] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  return Number.isNaN(date.getTime()) ? undefined : date.getTime();
}

/**
 * Чьи сессии считать: аналитика идёт за активным CLI, как и вся панель. У Qwen
 * два дома — свой человека и `QWEN_HOME` набора панели (режим «Наши»): чат
 * панели в нём — тоже расход человека.
 */
function foreignSource(ctx: ServerContext): ForeignSource | undefined {
  const id = getActiveProvider(ctx.store).id;
  return id === 'codex' || id === 'qwen'
    ? { kind: id, homes: foreignHomes(id, ctx.location.paths.appData) }
    : undefined;
}

/**
 * Отказ для CLI, журналы которого аналитика не читает (gemini, goose, kimi,
 * cursor, opencode, aider, continue). Раньше маршрут молча падал на
 * `~/.claude/projects` — и под чужим CLI показывал расход Claude, а телефон, у
 * которого нет гейта возможностей, рисовал эти цифры как есть. Честный отказ с
 * именем CLI лучше чужого отчёта под своей вывеской.
 */
function unsupportedRefusal(ctx: ServerContext) {
  const provider = getActiveProvider(ctx.store);
  if (provider.id === 'claude' || foreignSource(ctx)) return undefined;
  return {
    error: 'provider_unsupported',
    message: serverText('analytics-provider-unsupported', { provider: provider.name }),
    messageCode: 'analytics-provider-unsupported',
    params: { provider: provider.name },
  } as const;
}

export function registerAnalyticsRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get<{ Querystring: { days?: string; from?: string; to?: string; refresh?: string } }>(
    '/api/analytics',
    async (request, reply): Promise<Analytics | FastifyReply> => {
      const refusal = unsupportedRefusal(ctx);
      if (refusal) return reply.code(409).send(refusal);
      // Явный диапазон из пикера перебивает период по дням.
      const range = parseRange(request.query.from, request.query.to);
      // days=today — календарные сутки целиком: от местной полуночи текущего дня
      // до полуночи следующего, а не скользящие 24 часа до текущего момента
      // (иначе утром в отчёт попадала бы половина вчерашнего дня). Дата дня и
      // час берутся по локальному времени (`scanner.ts`), поэтому и границы
      // периода — локальные.
      //
      // days=0 означает «за всё время»: берём заведомо больший интервал,
      // чем возраст любых транскриптов, вместо отдельной ветки без фильтра.
      // Нечисловой ввод (`?days=abc` → NaN) откатываем к периоду по умолчанию:
      // иначе NaN пролез бы в расчёт since и уронил сборку отчёта.
      const raw = request.query.days ?? 'today';
      const isToday = raw === 'today';
      const requested = Number(raw);
      const normalized = Number.isFinite(requested) ? requested : 30;
      const days = isToday
        ? 1
        : normalized === 0
          ? 36_500
          : Math.min(Math.max(normalized, 1), 3650);
      // Явный диапазон перебивает пресет; пресеты в днях — календарные, от
      // местной полуночи; границ нет только у «за всё время» — сканер сам
      // отсчитает `days` назад от текущего момента.
      const bounds =
        range ?? (isToday ? todayRange() : normalized === 0 ? undefined : presetRange(days));
      const since = bounds?.since;
      const until = bounds?.until;
      const snapshot = ctx.pricing.current();
      const projectsDir = join(ctx.location.paths.root, 'projects');
      const source = foreignSource(ctx);
      // Тарифы входят в ключ: иначе после правки цен (или после обновления
      // прайса) панель ещё минуту показывала бы стоимость по старым.
      //
      // Каталог конфигурации — тоже: при переключении на другой ~/.claude всё
      // остальное в ключе совпадает (у свежего каталога нет своего кэша прайса,
      // и обе стороны падают на встроенный снимок с одной и той же датой), и
      // панель ещё минуту выдавала бы расход ПРЕЖНЕГО каталога за новый.
      const key = [
        // В ключе стоят сами границы, а не пресет: «сегодня» и «1 день» — разные
        // периоды при одном days, а ещё ответ за вчера не должен доживать в кэше
        // до сегодняшнего запроса «сегодня» — с полуночью меняются и границы.
        bounds ? `range:${bounds.since}-${bounds.until}` : `days:${days}`,
        // Переключили CLI — отчёт другого CLI, а не минутный кэш прежнего.
        source ? `${source.kind}:${source.homes.join(';')}` : projectsDir,
        JSON.stringify(ctx.store.getSettings().modelPricing),
        snapshot.fetchedAt,
      ].join('|');
      const data = await reportFor(key, request.query.refresh === 'true', () =>
        scanAnalyticsOffThread(projectsDir, {
          days,
          since,
          until,
          recentSessionsLimit: 25,
          memoDir: memoDir(),
          parseThreads: PARSE_THREADS,
          // Свои тарифы из настроек перебивают прайс: пользователь мог
          // считать по своим условиям.
          pricing: ctx.store.getSettings().modelPricing,
          // Актуальный прайс Anthropic из кэша. В сеть здесь не ходим:
          // аналитика и так тяжёлая, обновление живёт на своей точке.
          pricingEntries: snapshot.entries,
          ...(source ? { source, strictPricing: true } : {}),
        }),
      );

      // Процессы `claude` и счётчик скиллов из ~/.claude.json — данные Claude Code;
      // в отчёте чужого CLI они были бы чужими.
      const [runningAgents, topSkills] = source
        ? [[], []]
        : [await getRunningAgents(), getSkillUsage(ctx.location.paths.mcpConfig)];

      return { ...data, runningAgents, topSkills };
    },
  );

  /** Отдельная точка для живых данных: обновляется чаще, чем тяжёлая аналитика. */
  app.get('/api/analytics/live', async (_request, reply): Promise<AnalyticsLive | FastifyReply> => {
    // Список здесь — процессы `claude`: под CLI без своей аналитики это те же
    // данные Claude под чужой вывеской, что и в отчёте выше.
    const refusal = unsupportedRefusal(ctx);
    if (refusal) return reply.code(409).send(refusal);
    const at = new Date().toISOString();
    // Под Codex и Qwen Code отчёт уже их собственный, а свои процессы этих CLI
    // обход не опознаёт (он ищет `claude` и `node …claude-code`). Процессы claude
    // под их вывеской выглядели бы как их собственные — поэтому список пуст, и
    // ответ говорит почему (решение владельца, Z-fix 07.10.2026).
    if (foreignSource(ctx)) {
      const provider = getActiveProvider(ctx.store).name;
      return {
        runningAgents: [],
        at,
        unavailable: {
          message: serverText('analytics-live-foreign', { provider }),
          messageCode: 'analytics-live-foreign',
          params: { provider },
        },
      };
    }
    return { runningAgents: await getRunningAgents(), at };
  });

  /**
   * Тарифы: актуальный прайс и свои цены. Нужны настройкам, чтобы показать,
   * по каким ценам считается стоимость, и дать их поправить — не заставляя
   * вспоминать прайс с нуля.
   *
   * Открытие настроек — и есть повод обновиться: прайс тянется с сайта, если
   * кэшу больше суток. Сеть недоступна — отдаём прошлый кэш, а `source` и
   * `fetchedAt` честно скажут интерфейсу, какой он давности.
   *
   * Исключение — явное `refresh=true`: нажатая кнопка обязана уметь провалиться.
   * Ответ 200 с прежними строками неотличим от «цены и так свежие», поэтому
   * неудачное принудительное обновление отвечает ошибкой (её покажет тост), а
   * карточка остаётся на прошлых ценах — они верны, просто не обновились.
   */
  app.get<{ Querystring: { refresh?: string } }>(
    '/api/analytics/pricing',
    async (request, reply) => {
      const force = request.query.refresh === 'true';
      const snapshot = await ctx.pricing.refresh({ force });

      const failure = ctx.pricing.lastError();
      if (force && failure)
        return reply.code(502).send({
          message: `Не удалось обновить прайс: ${failure}`,
          messageCode: 'analytics-pricing-refresh-failed',
          params: { failure },
        });

      const custom = ctx.store.getSettings().modelPricing;

      const body: AnalyticsPricing = {
        // Часовую ставку проставляем ЗДЕСЬ, а не на фронте: правило вывода
        // (×1.6 для прайса, «как введено» для своей цены) живёт в одном месте,
        // иначе таблица настроек показывала бы одну цифру, а счёт считался бы
        // по другой. На сам расчёт это не влияет — там те же функции.
        entries: snapshot.entries.map((entry) => ({
          ...entry,
          price: { ...entry.price, cacheWrite1h: longCacheRate(entry.price) },
        })),
        source: snapshot.source,
        fetchedAt: snapshot.fetchedAt,
        url: snapshot.url ?? PRICING_URL,
        stale: ctx.pricing.isStale(),
        custom: Object.fromEntries(
          Object.entries(custom).map(([fragment, price]) => [
            fragment,
            withOwnLongCacheRate(price),
          ]),
        ),
      };

      return body;
    },
  );
}
