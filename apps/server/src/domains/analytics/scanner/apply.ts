import { basename } from 'node:path';
import { estimateCost, findPricing, promptTokensOf } from '../pricing.ts';
import { localDay, normalizeProject, shortenProject } from './keys.ts';
import type { Answer, ToolCall } from './memo.ts';
import { addUsage, emptyTotals, upsert } from './totals.ts';
import type { Accumulator, RawUsage, ScanOptions } from './types.ts';

/**
 * Учёт одного ответа модели во всех разрезах отчёта. Здесь, и только здесь,
 * токены становятся деньгами: память разбора хранит числа, а цену берёт отчёт —
 * по тарифам и по моменту записи на день обхода.
 */

/** Сессия считается активной, если её файл менялся за последние 10 минут. */
export const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

/** Ключ сессии: номер из записи, а у старых транскриптов без него — имя файла. */
export function sessionKey(sessionId: string | null | undefined, filePath: string): string {
  return sessionId ?? basename(filePath, '.jsonl');
}

export interface ApplyContext {
  acc: Accumulator;
  filePath: string;
  isActive: boolean;
  options: Pick<ScanOptions, 'pricing' | 'pricingEntries' | 'strictPricing'>;
}

/** Учесть один ответ модели во всех разрезах сразу. */
export function applyAnswer(ctx: ApplyContext, answer: Answer): void {
  const { acc, options } = ctx;
  const { stamp, model } = answer;
  const time = new Date(stamp).getTime();
  const usage: RawUsage = {
    input_tokens: answer.input,
    output_tokens: answer.output,
    cache_read_input_tokens: answer.cacheRead,
    cache_creation_input_tokens: answer.cacheCreation,
  };
  const tokens = {
    input: answer.input,
    output: answer.output,
    cacheRead: answer.cacheRead,
    cacheCreation: answer.cacheCreation,
    // Часовая доля записи — по своей, более дорогой ставке.
    cacheCreation1h: answer.cache1h,
  };
  // Цену берём НА МОМЕНТ записи, а не на сегодня: цена может меняться по
  // расписанию (так объявлялся подъём Sonnet 5, потом отменённый), и пересчёт
  // старого расхода по сегодняшнему прайсу дал бы неверную историю.
  // Одна запись usage — один вызов API, поэтому размер запроса известен и
  // выбирает ступень цены (Haiku 5.5 дороже на запросах больше 100 тыс.).
  const lookup = {
    overrides: options.pricing,
    entries: options.pricingEntries,
    at: time,
    promptTokens: promptTokensOf(tokens),
  };
  // Модель чужого CLI без цены в прайсе — ноль и пометка «без цены», а не
  // запасная ставка Claude: расход GPT по тарифу Sonnet — выдуманные деньги.
  const unpriced = options.strictPricing === true && !findPricing(model, lookup);
  if (unpriced) acc.unpriced.add(model);
  const cost = unpriced ? 0 : estimateCost(model, tokens, lookup);

  addUsage(acc.overall, usage);
  acc.cost += cost;

  upsert(acc.byModel, model, usage, cost);
  // byDay берётся по ЛОКАЛЬНОЙ дате — как и час ниже (getHours). Иначе одна и
  // та же запись у пользователя в поясе ≠ UTC попадала бы в «день» и «час» из
  // разных суток. На цену это не влияет: стоимость считается по абсолютному
  // моменту записи (estimateCost выше, at: time), а не по ключу группировки.
  upsert(acc.byDay, localDay(stamp), usage, cost);

  const hour = new Date(stamp).getHours();
  const hourly = acc.byHour.get(hour) ?? { requests: 0, tokens: 0 };
  hourly.requests += 1;
  hourly.tokens += tokens.input + tokens.output + tokens.cacheRead + tokens.cacheCreation;
  acc.byHour.set(hour, hourly);

  trackProject(acc, answer, usage, cost);
  trackSession(ctx, answer, usage, cost);
}

function trackProject(acc: Accumulator, answer: Answer, usage: RawUsage, cost: number): void {
  const project = normalizeProject(answer.cwd);
  const bucket = acc.byProject.get(project) ?? {
    totals: emptyTotals(),
    cost: 0,
    sessions: new Set<string>(),
    lastActivity: answer.stamp,
  };

  addUsage(bucket.totals, usage);
  bucket.cost += cost;
  if (answer.sessionId) bucket.sessions.add(answer.sessionId);
  if (answer.stamp > bucket.lastActivity) bucket.lastActivity = answer.stamp;

  acc.byProject.set(project, bucket);
}

function trackSession(ctx: ApplyContext, answer: Answer, usage: RawUsage, cost: number): void {
  const { acc } = ctx;
  const sessionId = sessionKey(answer.sessionId, ctx.filePath);
  const existing = acc.sessions.get(sessionId);

  if (!existing) {
    const totals = emptyTotals();
    addUsage(totals, usage);
    acc.sessions.set(sessionId, {
      sessionId,
      project: normalizeProject(answer.cwd),
      displayName: shortenProject(answer.cwd),
      startedAt: answer.stamp,
      lastActivity: answer.stamp,
      totals,
      estimatedCost: cost,
      models: [answer.model],
      gitBranch: answer.branch as string | undefined,
      isActive: ctx.isActive,
    });
    return;
  }

  addUsage(existing.totals, usage);
  existing.estimatedCost += cost;
  if (!existing.models.includes(answer.model)) existing.models.push(answer.model);
  if (answer.stamp > existing.lastActivity) existing.lastActivity = answer.stamp;
  if (answer.stamp < existing.startedAt) existing.startedAt = answer.stamp;
}

/**
 * Один вызов инструмента: видно, чем агент реально пользуется — по всему
 * периоду и отдельно по сессии (из них собирается `topTools` сессии).
 */
export function applyTool(ctx: ApplyContext, call: ToolCall): void {
  const { acc } = ctx;
  acc.tools.set(call.name, (acc.tools.get(call.name) ?? 0) + 1);

  const key = sessionKey(call.sessionId, ctx.filePath);
  const own = acc.sessionTools.get(key) ?? new Map<string, number>();
  own.set(call.name, (own.get(call.name) ?? 0) + 1);
  acc.sessionTools.set(key, own);
}
