import { round } from './metric.ts';
import type { LegName, LoadedRun, NoiseBand, NoiseRow, RunFacts, RunStep } from './rollup.types.ts';
import { runFactsOf } from './run-facts.ts';

/**
 * Ноги P7 (один агент, запасной ход, повтор базы) для сводки: факты прогонов ноги, условия, при
 * которых прогон ноги вообще меряет то, что нога называет, и полоса шума. Нога не доверяется
 * каталогу: прогон, не выдержавший условий своей ноги, остаётся в таблице задач ноги, но вне чисел
 * и назван с причиной — иначе повтор с чужой настройкой или «один агент» с планом и ревью встал бы
 * в пары и сказал бы не про то.
 */

export const LEG_NAMES = ['solo', 'fallback', 'noise'] as const;

export interface LegFacts {
  solo?: RunFacts[];
  fallback?: RunFacts[];
  noise?: RunFacts[];
  /** Прогоны ног вне чисел — по ноге; их ошибки — с именем ноги. */
  uncounted: Partial<Record<LegName, number>>;
  errors: string[];
}

/** Виды шагов, которых в сценарии «один агент» нет: их появление — прогон шёл не `solo@1`. */
const NOT_SOLO_KINDS = new Set(['research', 'intake', 'plan', 'split', 'review', 'fix']);
/** Ступень Opus: просьба `opus` и любой `claude-opus-*` — одна ступень лестницы (`providers/claude.ts`). */
const OPUS_RUNG = /^(opus|claude-opus)/;

function soloProblems(loaded: LoadedRun, facts: RunFacts): string[] {
  const { run } = loaded;
  const why: string[] = [];
  if (run.preset !== 'solo')
    why.push(`пресет ${run.preset ?? '?'}, а нога solo — только прогон solo`);
  if (!run.solo) why.push('в run.json нет блока solo — пункты одного агента не судились');
  else {
    const red = (run.solo.checks ?? []).filter((c) => c.ok === false).map((c) => c.what ?? '?');
    if (red.length) why.push(`красные пункты solo: ${red.join(', ')}`);
  }
  if (facts.units > 1) why.push(`единиц ${facts.units}, а у одного агента одна`);
  const foreign = [
    ...new Set(facts.steps.filter((s) => NOT_SOLO_KINDS.has(s.kind)).map((s) => s.kind)),
  ];
  if (foreign.length) why.push(`шаги не из сценария одного агента: ${foreign.join(', ')}`);
  const wrong = facts.steps.filter((s) => s.sessions > 0 && !opusStep(s));
  if (wrong.length)
    why.push(
      `модель не Opus: ${wrong.map((s) => `${s.kind} ${s.model ?? '?'}/${s.modelServed ?? '?'}`).join('; ')}`,
    );
  return why;
}

/** Шаг с сеансом на ступени Opus: названная модель и поданная — обе Opus, хоть одна названа. */
function opusStep(s: RunStep): boolean {
  if (s.model === null && s.modelServed === null) return false;
  return (
    (s.model === null || OPUS_RUNG.test(s.model)) &&
    (s.modelServed === null || OPUS_RUNG.test(s.modelServed))
  );
}

function fallbackProblems(loaded: LoadedRun, facts: RunFacts): string[] {
  const why: string[] = [];
  if (!loaded.run.flags?.configOverlay)
    why.push('нет наложения настройки (--config-overlay) — запасной ход не включался');
  if (facts.maxParallel > 1)
    why.push(`параллель ${facts.maxParallel}, а запасной ход идёт одним агентом`);
  return why;
}

function noiseProblems(loaded: LoadedRun, base: LoadedRun | undefined): string[] {
  const { run } = loaded;
  const why: string[] = [];
  if (run.flags?.configOverlay)
    why.push(`наложение настройки ${run.flags.configOverlay} — повтор идёт на настройке базы`);
  if (base) {
    if ((run.preset ?? null) !== (base.run.preset ?? null))
      why.push(`пресет ${run.preset ?? '?'}, а у базы ${base.run.preset ?? '?'}`);
    if ((run.road ?? null) !== (base.run.road ?? null))
      why.push(`дорога ${run.road ?? '?'}, а у базы ${base.run.road ?? '?'}`);
  }
  return why;
}

/** Почему прогон ноги не меряет то, что нога называет (пустой список — меряет). */
export function legProblems(
  name: LegName,
  loaded: LoadedRun,
  facts: RunFacts,
  baseByLib: ReadonlyMap<string, LoadedRun>,
): string[] {
  if (name === 'solo') return soloProblems(loaded, facts);
  if (name === 'fallback') return fallbackProblems(loaded, facts);
  return noiseProblems(loaded, baseByLib.get(loaded.run.libraryTask));
}

/**
 * Ноги по тому же правилу, что и основное плечо: непрочитанный прогон вне чисел и назван; сверх
 * того — прогон, не выдержавший условий ноги (`legProblems`). `base` — прогоны базового плеча:
 * повтору нужны их пресет и дорога.
 */
export function legFactsOf(
  legs: Partial<Record<LegName, LoadedRun[]>>,
  base: readonly LoadedRun[] = [],
): LegFacts {
  const out: LegFacts = { uncounted: {}, errors: [] };
  const baseByLib = new Map(base.map((b) => [b.run.libraryTask, b]));
  for (const name of LEG_NAMES) {
    const loaded = legs[name];
    if (!loaded) continue;
    const facts = loaded.map((l) => {
      const f = runFactsOf(l);
      // Нечитаемый прогон уже назван своей ошибкой; условия ноги судятся по читаемому.
      if (f.counted) {
        const why = legProblems(name, l, f, baseByLib);
        if (why.length) {
          f.counted = false;
          f.errors.push(...why.map((w) => `${l.name}: ${w} — прогон вне чисел`));
        }
      }
      return f;
    });
    const counted = facts.filter((f) => f.counted);
    out[name] = counted;
    out.uncounted[name] = facts.length - counted.length;
    out.errors.push(...facts.flatMap((f) => f.errors.map((e) => `нога ${name}: ${e}`)));
  }
  return out;
}

/** Отношение повтор / база; нет значения или база нулевая — `null`. */
const ratioOf = (base: number | null, repeat: number | null): number | null =>
  base === null || repeat === null || !(base > 0) ? null : round(repeat / base);

const span = (xs: (number | null)[]): [number, number] | null => {
  const v = xs.filter((x): x is number => x !== null);
  return v.length ? [Math.min(...v), Math.max(...v)] : null;
};

/**
 * Полоса шума: повтор базы той же настройкой против самой базы, по задачам. Отношение — повтор / база;
 * полоса — наименьшее и наибольшее по задачам. Это калибровка размаха от прогона к прогону, не
 * доказательство: n повторов на задачу — один.
 */
export function noiseOf(base: readonly RunFacts[], noise: readonly RunFacts[]): NoiseBand {
  const byLib = new Map(base.map((b) => [b.libraryId, b]));
  const rows: NoiseRow[] = noise
    .flatMap((r) => {
      const b = byLib.get(r.libraryId);
      return b ? [{ b, r }] : [];
    })
    .map(({ b, r }) => ({
      libraryId: b.libraryId,
      passed: [b.passed, r.passed] as NoiseRow['passed'],
      spentTokens: [b.spentTokens, r.spentTokens] as NoiseRow['spentTokens'],
      wallMs: [b.wallMs, r.wallMs] as NoiseRow['wallMs'],
      relCostW: [b.relCostW, r.relCostW] as NoiseRow['relCostW'],
      units: [b.units, r.units] as NoiseRow['units'],
      cls: [b.classifierClass, r.classifierClass] as NoiseRow['cls'],
      ratios: {
        tokens: ratioOf(b.spentTokens, r.spentTokens),
        wall: ratioOf(b.wallMs, r.wallMs),
        relCostW: ratioOf(b.relCostW, r.relCostW),
      },
    }))
    .sort((a, b) => a.libraryId.localeCompare(b.libraryId));
  return {
    n: rows.length,
    rows,
    band: {
      tokens: span(rows.map((x) => x.ratios.tokens)),
      wall: span(rows.map((x) => x.ratios.wall)),
      relCostW: span(rows.map((x) => x.ratios.relCostW)),
    },
  };
}
