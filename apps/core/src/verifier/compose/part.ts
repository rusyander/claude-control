import type { CompositionInput, Unmet } from '@agentdeck/contracts/core/records';
import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import { closureOf, covers } from '../key/index.ts';
import { isCodePath } from './coverage.ts';
import { ref, touches, WHOLE_REPO, type Judged, type Pair } from './pairs.ts';

/**
 * Суд части деления (s13, ts-l-01): часть атомарной правки судится по своим единицам. Пара
 * пакетной проверки единицы соседа, которую изменение не задело, откладывается; проверка на весь
 * репо, красная при зелёной пакетной форме на каждой задетой своей единице и без изменённого кода
 * вне своих единиц, тоже откладывается — целое судит интеграция на слитых головах, и без её
 * зелёного часть не публикуется (`conductor/gates/integrated.ts`). Задета обвязка — суда части
 * нет (как раньше).
 */

export const SIBLING_WHY = 'owned by a sibling part; the integration judges it';
const NO_FORM = 'no package form of this check';

type Twins = { form: string; units: string[] } | { missing: string };

export interface PartPlan {
  /** что судить: прежние пары без отложенных соседских, плюс пакетные формы на своих единицах */
  required: Pair[];
  deferred: { pair: Pair; why: string }[];
  /** ref пары на весь репо → её пакетная форма на задетых своих единицах или почему её нет */
  twinsOf: Map<string, Twins>;
  /** пути всех своих единиц реестра */
  ownPaths: string[];
  /** маски владения части: по ним красное «в файле соседа» откладывается без пакетной формы */
  masks: NonNullable<CompositionInput['part']>['masks'] | null;
  /**
   * Своих единиц реестра у части нет (модуль Go, пакет Cargo — одна единица на всё): суд только по
   * месту красного; условие отказа без места названо прежним текстом, без хвоста «part gate».
   */
  masksOnly: boolean;
}

export function partPlan(input: CompositionInput, pairs: readonly Pair[]): PartPlan | null {
  const { part, registry, changed } = input;
  if (!part || touches(registry.machinery, changed)) return null;
  const masks = part.masks ?? null;
  if (part.own.length === 0) {
    if (!masks) return null;
    return {
      required: [...pairs],
      deferred: [],
      twinsOf: new Map(),
      ownPaths: [],
      masks,
      masksOnly: true,
    };
  }
  const own = new Set(part.own);
  const siblings = new Set(part.siblings);
  const pathsOf = (u: string): readonly string[] => registry.units[u]?.paths ?? [];
  const ownTouched = part.own.filter(
    (u) => registry.units[u] !== undefined && touches(closureOf(registry, u), changed),
  );
  const required: Pair[] = [];
  const deferred: PartPlan['deferred'] = [];
  for (const p of pairs) {
    const sibling =
      p.entry.unit === 'package' &&
      siblings.has(p.unit) &&
      !own.has(p.unit) &&
      !touches(pathsOf(p.unit), changed);
    if (sibling) deferred.push({ pair: p, why: SIBLING_WHY });
    else required.push(p);
  }
  const seen = new Set(required.map((p) => ref(p.entry.id, p.unit)));
  const twinsOf = new Map<string, Twins>();
  for (const w of pairs) {
    if (w.unit !== WHOLE_REPO) continue;
    const form = w.entry.unitForm;
    const twin = registry.checks.find((c) => c.id === form && c.unit === 'package');
    if (form === undefined || !twin) {
      twinsOf.set(ref(w.entry.id, WHOLE_REPO), { missing: NO_FORM });
      continue;
    }
    twinsOf.set(ref(w.entry.id, WHOLE_REPO), { form: twin.id, units: ownTouched });
    for (const u of ownTouched) {
      if (seen.has(ref(twin.id, u))) continue;
      seen.add(ref(twin.id, u));
      required.push({ entry: twin, unit: u });
    }
  }
  return {
    required,
    deferred,
    twinsOf,
    ownPaths: part.own.flatMap(pathsOf),
    masks,
    masksOnly: false,
  };
}

/**
 * Красное на весь репо, расположенное только в файлах соседних частей (go-m-01): у проверки нет
 * пакетной формы (Go, Python, Rust, .NET, Java), и «зелёная форма на своих единицах» недоказуема —
 * доказательство тогда место красного. Откладывается, если каждый названный файл вне своих масок и
 * внутри масок соседа и изменённого кода вне своих масок и единиц нет; целое судит интеграция.
 */
function locatedDefer(
  plan: PartPlan,
  files: readonly string[] | undefined,
  changed: readonly string[],
): string | null {
  const m = plan.masks;
  if (!m || !files || files.length === 0) return null;
  const inOwn = (f: string): boolean => matchesAny(toSlashes(f), m.own, m.foldCase, 'rooted');
  const inSibling = (f: string): boolean =>
    m.siblings.some((g) => matchesAny(toSlashes(f), g, m.foldCase, 'rooted'));
  if (!files.every((f) => !inOwn(f) && inSibling(f))) return null;
  const outside = changed.filter(
    (p) => isCodePath(p) && !inOwn(p) && !plan.ownPaths.some((o) => covers(o, p)),
  );
  if (outside.length > 0) return null;
  const named = `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}`;
  return `red on the whole repo located only in sibling parts: ${named}; the integration judges the whole`;
}

function verdictOf(j: Judged | undefined): string {
  if (j?.unit) {
    const cls = j.unit.redClass && j.unit.verdict !== 'pass-flaky' ? `/${j.unit.redClass}` : '';
    return `${j.unit.verdict}${cls}`;
  }
  return j?.unmet?.code ?? 'missing';
}

type WVerdict =
  | { kind: 'defer'; why: string }
  | { kind: 'pending'; condition: string }
  | { kind: 'keep'; condition: string };

/** Красное на весь репо (`red-unchanged`) против четырёх условий отсрочки; первое невыполненное — в отказ. */
function verdictForWhole(
  wRef: string,
  plan: PartPlan,
  judgedOf: ReadonlyMap<string, Judged>,
  changed: readonly string[],
  files: readonly string[] | undefined,
): WVerdict {
  const twins = plan.twinsOf.get(wRef);
  if (!twins || 'missing' in twins) {
    const why = locatedDefer(plan, files, changed);
    if (why) return { kind: 'defer', why };
    return { kind: 'keep', condition: plan.masksOnly ? '' : NO_FORM };
  }
  if (twins.units.length === 0) return { kind: 'keep', condition: 'no own unit touched' };
  const rows = twins.units.map((u) => ({ u, j: judgedOf.get(ref(twins.form, u)) }));
  // Пакетной форме ещё нужен прогон — красное на весь репо может подождать её (решает `settlePart`).
  const waiting = rows.filter((r) => r.j?.run).map((r) => r.u);
  if (waiting.length > 0)
    return { kind: 'pending', condition: `twin ${twins.form}:${waiting.join(',')} not run yet` };
  for (const { u, j } of rows) {
    const v = verdictOf(j);
    if (v !== 'pass' && v !== 'pass-flaky')
      return { kind: 'keep', condition: `twin ${twins.form}:${u} ${v}` };
  }
  const outside = changed.filter((p) => isCodePath(p) && !plan.ownPaths.some((o) => covers(o, p)));
  if (outside.length > 0)
    return { kind: 'keep', condition: `changed code outside own units: ${outside.join(', ')}` };
  return {
    kind: 'defer',
    why: `red on the whole repo; own units ${twins.units.join(',')} green by ${twins.form}; the integration judges the whole`,
  };
}

/**
 * Суд части над судом пар: отложенная пара на весь репо уходит из итога в `deferred`, остальные —
 * с названным невыполненным условием. Ждущая пакетной формы уходит в `held`, только если итог
 * раунда — прогон (других невыполненных нет): при отказе она в нём с условием «не прогнана», иначе
 * отказ неполон (P03) и модель тратит раунд, чтобы узнать о красном на весь репо.
 */
export function settlePart(
  plan: PartPlan,
  pairs: readonly Pair[],
  judged: readonly Judged[],
  changed: readonly string[],
): { judged: Judged[]; deferred: { ref: string; why: string }[]; held: Unmet[] } {
  const judgedOf = new Map(pairs.map((p, i) => [ref(p.entry.id, p.unit), judged[i] ?? {}]));
  const deferred = plan.deferred.map((d) => ({
    ref: ref(d.pair.entry.id, d.pair.unit),
    why: d.why,
  }));
  const verdicts = judged.map((j, i) => {
    const pair = pairs[i];
    if (!pair || pair.unit !== WHOLE_REPO || j.unmet?.code !== 'red-unchanged') return null;
    const wRef = ref(pair.entry.id, WHOLE_REPO);
    return { wRef, v: verdictForWhole(wRef, plan, judgedOf, changed, j.unmet.files) };
  });
  // Отказ будет и без этой пары: любое невыполненное, кроме ждущих и отложенных красных на весь репо.
  const refusing = judged.some((j, i) => {
    const w = verdicts[i];
    return w ? w.v.kind === 'keep' : j.unmet !== undefined;
  });
  const held: Unmet[] = [];
  const out = judged.map((j, i): Judged => {
    const w = verdicts[i];
    if (!w || !j.unmet) return j;
    if (w.v.kind === 'defer') {
      deferred.push({ ref: w.wRef, why: w.v.why });
      return {};
    }
    const unmet =
      w.v.kind === 'keep' && w.v.condition === ''
        ? j.unmet
        : { ...j.unmet, subject: `${j.unmet.subject}; part gate: ${w.v.condition}` };
    if (w.v.kind === 'pending' && !refusing) {
      held.push(unmet);
      return j.unit ? { unit: j.unit } : {};
    }
    return { ...j, unmet };
  });
  return { judged: out, deferred, held };
}
