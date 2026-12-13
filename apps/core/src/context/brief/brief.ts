import { createHash } from 'node:crypto';
import { SECRET_MASK } from '@agentdeck/dlp/secret-mask';
import { maskSink, type Sink } from '../sinks/index.ts';
import {
  BRIEF_SECTION_IDS,
  type Brief,
  type BriefPart,
  type BriefPartId,
  type BudgetBin,
  type BudgetBreach,
  type RenderedPart,
} from './brief.types.ts';
import { FUSION_BIN_BYTES } from './fusion.ts';
import { refitRequirements, requirementsFloor } from './rows.ts';

/**
 * Бриф шага (03 §Context, R:S2-28/29, P13): части из журнала в постоянном порядке, каждая — в своей
 * корзине бюджета, весь текст — через маску выхода (`context/sinks`), до того как его увидит
 * модель. Сверх бюджета — отказ сборки `BriefOverBudget` с названными корзинами (03:136:
 * «over budget = build failure, no unmarked truncation»): срез молча терял бы требование или
 * находку, а модель не знала бы, что чего-то нет. Помеченный срез — можно: части без своего
 * предела (`BIN_YIELD`, `TOTAL_YIELD`) уступают место головой и меткой, а то и одной меткой,
 * требования итогу — своим правилом, с каждым id (`fitBudget`); прочие не режутся. Текст человека (сообщение в шаг, ответ) в итог не входит: его предел — команда (16k); планы-кандидаты (P229b) — тоже, у них своя корзина.
 *
 * Части с одним id сливаются в одну секцию: набор отданного (`brief.sent`) ведётся по id, и две
 * секции «profile» двух репозиториев иначе затирали бы отпечаток друг друга (повтор в сессии).
 */

const BIN_OF: Record<BriefPartId, BudgetBin> = {
  task: 'task',
  step: 'step',
  'human-message': 'human',
  answer: 'human',
  requirements: 'requirements',
  knowledge: 'knowledge',
  handoff: 'unit-state',
  findings: 'unit-state',
  'external-edits': 'unit-state',
  'previous-attempt': 'unit-state',
  'recon-map': 'recon',
  'plan-handoff': 'plan-handoff',
  fusion: 'fusion',
  failing: 'check-scope',
  // Реестр проверок плана — та же область «что проверять»; в корзине платформы он теснил бы
  // настройку копии и профиль (настоящий прогон этапа 13: 1090 > 1000, план не собрался).
  checks: 'check-scope',
  // Владение с соседями деления растёт с числом единиц; в корзине платформы оно теснило настройку
  // копии и профиль (эталон этапа 13 ts-l-03: 1111 > 1000, разведка единицы не собралась). Свою
  // корзину раздел держит сам: соседей сверх места урезает с названным числом (`policy/ownership`).
  ownership: 'ownership',
  'copy-setup': 'platform',
  profile: 'platform',
  reminder: 'platform',
  // Слова ревьюеров — слова людей: обрезка середины нити дала бы ответ не на то (заметка — до
  // `THREAD_NOTE_MAX`, обрезает её `publisher/after`).
  threads: 'human',
};

/** Байты корзин (03 §Context); `human` — без предела (`Infinity`). */
export const BIN_BUDGET: Record<BudgetBin, number> = {
  task: 1000,
  step: 2000,
  requirements: 2000,
  knowledge: 1000,
  'unit-state': 3000,
  recon: 3000,
  'plan-handoff': 2000,
  // Слоты кандидатов, шапка части и запас на маску — выведено в `fusion.ts`, не набрано руками.
  fusion: FUSION_BIN_BYTES,
  'check-scope': 1000,
  ownership: 2000,
  platform: 1000,
  human: Number.POSITIVE_INFINITY,
};

/** Итог брифа по виду шага; у прочих видов итога нет — только корзины. */
export const KIND_TOTAL: Readonly<Record<string, number>> = {
  plan: 12_000,
  work: 10_000,
  review: 8000,
  fix: 6000,
};

/**
 * Корзины вне итога вида шага: текст человека (его предел — команда) и планы-кандидаты (P229b) —
 * у судьи плана свой бриф целиком плюс до `FUSION_BIN_BYTES` чужих планов; в итоге плана (12k) кандидаты
 * отказом сборки срывали бы шаг судьи, а свой предел их корзина держит сама.
 */
const OUTSIDE_TOTAL: ReadonlySet<BudgetBin> = new Set(['human', 'fusion']);

export const binOf = (id: BriefPartId): BudgetBin => BIN_OF[id];

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** Сборка не уложилась в бюджет: что и насколько — в `breaches`, текста брифа нет. */
export class BriefOverBudget extends Error {
  readonly code = 'brief-over-budget' as const;
  readonly stepKind: string;
  readonly breaches: readonly BudgetBreach[];

  constructor(stepKind: string, breaches: readonly BudgetBreach[]) {
    super(
      `brief over budget for step kind ${stepKind}: ` +
        breaches
          .map(
            (b) =>
              (b.part === null
                ? `total ${b.bytes} bytes > ${b.budget}`
                : `${b.part} (${b.from}) fills the ${b.bin} bin to ${b.bytes} bytes > ${b.budget}`) +
              (b.detail ? ` (${b.detail})` : ''),
          )
          .join('; '),
    );
    this.name = 'BriefOverBudget';
    this.stepKind = stepKind;
    this.breaches = breaches;
  }
}

const ORDER = new Map<BriefPartId, number>(BRIEF_SECTION_IDS.map((id, i) => [id, i]));

/** Пустые части выпадают, части одного id сливаются (порядок прихода), порядок — по списку секций. */
export function orderParts(parts: readonly BriefPart[]): BriefPart[] {
  const merged = new Map<BriefPartId, BriefPart>();
  for (const part of parts) {
    if (part.text.trim() === '') continue;
    const had = merged.get(part.id);
    merged.set(
      part.id,
      had
        ? {
            id: part.id,
            text: `${had.text}\n\n${part.text}`,
            from: had.from === part.from ? had.from : `${had.from}, ${part.from}`,
          }
        : part,
    );
  }
  return [...merged.values()].sort((a, b) => (ORDER.get(a.id) ?? 0) - (ORDER.get(b.id) ?? 0));
}

/** Часть, какой её увидит модель: под маской выхода, с заголовком, с отпечатком показанного. */
export function renderPart(
  part: BriefPart,
  sink: Sink,
  known: readonly string[] = [],
): RenderedPart {
  const clean = maskSink(part.text, sink, known);
  const block = `## ${part.id}\n${clean.text}`;
  return {
    id: part.id,
    from: part.from,
    block,
    bytes: bytesOf(block),
    sha256: sha256(block),
    masked: clean.masked,
  };
}

/** Нарушения корзин и итога вида шага и байты без человеческого текста — без отказа. */
function breachesOf(
  rendered: readonly RenderedPart[],
  stepKind: string,
): { breaches: BudgetBreach[]; bytes: number } {
  const used = new Map<BudgetBin, number>();
  const crossed = new Map<BudgetBin, RenderedPart>();
  let bytes = 0;
  for (const part of rendered) {
    const bin = BIN_OF[part.id];
    const now = (used.get(bin) ?? 0) + part.bytes;
    used.set(bin, now);
    if (now > BIN_BUDGET[bin] && !crossed.has(bin)) crossed.set(bin, part);
    if (!OUTSIDE_TOTAL.has(bin)) bytes += part.bytes;
  }
  const breaches: BudgetBreach[] = [...crossed].map(([bin, part]) => ({
    part: part.id,
    from: part.from,
    bin,
    bytes: used.get(bin) ?? 0,
    budget: BIN_BUDGET[bin],
  }));
  const total = KIND_TOTAL[stepKind];
  if (total !== undefined && bytes > total)
    breaches.push({ part: null, from: null, bin: 'total', bytes, budget: total });
  return { breaches, bytes };
}

/**
 * Бюджет корзин и итога по виду шага; нарушение — `BriefOverBudget`. Возвращает байты без
 * человеческого текста. Дельта зовёт его же на своём подмножестве секций.
 *
 * Отказ называет то, что осталось сверх бюджета после лучшей укладки (`fitAttempt`), а не
 * неурезанный набор: тот называл корзину, которую укладка разрешила бы (ревью 15.11: «handoff
 * fills the unit-state bin to 9845 > 3000»), хотя упёрлось в голые id требований. Уложилась бы
 * укладка целиком (подмножество дельты), — называются нарушения набора как он есть.
 */
export function enforceBudget(rendered: readonly RenderedPart[], stepKind: string): number {
  const { breaches, bytes } = breachesOf(rendered, stepKind);
  if (breaches.length === 0) return bytes;
  const left = breachesOf(fitAttempt(rendered, stepKind), stepKind).breaches;
  // Пол требований меряется по исходному набору: метка уже сжатой части, сжатая ещё раз, короче
  // («1 line cut» вместо «12 lines cut») — остаток итога вышел бы больше настоящего.
  throw new BriefOverBudget(
    stepKind,
    idsNamed(rendered, stepKind, left.length > 0 ? left : breaches),
  );
}

/**
 * Отказ из-за требований называет их число: id не прячется никогда (спрятанный пункт шаг не
 * заявит, а инструмента, что отдал бы требования, у модели нет), и если не влезают даже голые
 * id — в корзину или в остаток итога при сжатых до метки уступающих частях, — человек должен
 * видеть, что упёрлось в число пунктов, а не в текст.
 */
function idsNamed(
  rendered: readonly RenderedPart[],
  stepKind: string,
  breaches: readonly BudgetBreach[],
): BudgetBreach[] {
  const req = rendered.find((p) => p.id === 'requirements');
  const floor = req ? requirementsFloor(req.block.slice(headOf(req).length)) : null;
  if (!req || !floor) return [...breaches];
  const need = bytesOf(headOf(req)) + floor.bytes;
  const total = KIND_TOTAL[stepKind];
  const others = rendered.reduce((n, p) => {
    if (p.id === 'requirements' || OUTSIDE_TOTAL.has(BIN_OF[p.id])) return n;
    return n + (TOTAL_YIELD.includes(p.id) ? Math.min(p.bytes, collapsePart(p).bytes) : p.bytes);
  }, 0);
  const detail = `${floor.count} requirement ids alone take ${need} bytes; no id is hidden`;
  return breaches.map((b) =>
    (b.bin === 'requirements' && need > BIN_BUDGET.requirements) ||
    (b.bin === 'total' && total !== undefined && need > total - others)
      ? { ...b, detail }
      : b,
  );
}

/**
 * Части корзины, что уступают ей место: своего предела у производителя нет — отказы хуков человека
 * (`hookBriefOf`, до 10 строк по 300 знаков) и ручные правки копии (до 50 путей), а корзину
 * `unit-state` они делят с замечаниями ревью и прошлой попыткой, у которых предел свой и по которым
 * правка работает (замер на пределах производителей: 9845 байт при корзине 3000). Первая — режется
 * первой.
 */
const BIN_YIELD: readonly BriefPartId[] = ['external-edits', 'handoff'];

/**
 * Части, что уступают место итогу вида шага, в том же порядке: сначала то, без чего шаг обойдётся
 * (ручные правки, отказы хуков, ссылки на знания) — срезом строк, вплоть до одной метки. Задача,
 * шаг, замечания и прошлая попытка не режутся: по ним шаг и работает (красный круг правки при
 * полных требованиях — 6610 байт при итоге `fix` 6000 даже без отказов хуков и правок).
 * Требования уступают последними и не срезом строк, а своим правилом (`refitRequirements`).
 */
const TOTAL_YIELD: readonly BriefPartId[] = ['external-edits', 'handoff', 'knowledge'];

/**
 * Метка среза (03:136: срез только помеченный): сколько строк и байт не показано.
 */
const cutMark = (lines: number, bytes: number): string =>
  `… [${lines} more line${lines === 1 ? '' : 's'}, ${bytes} bytes, cut to fit the brief budget]`;

/** Метка части, сжатой до одной строки: голове места нет, а число срезанного модель знать должна. */
const collapsedMark = (lines: number): string => `… [${lines} line${lines === 1 ? '' : 's'} cut]`;

const countOf = (text: string, what: string): number => text.split(what).length - 1;

/**
 * Часть с новым блоком. Число масок — показанных: маска в срезанном хвосте модели не видна, и
 * отчёт о спрятанных секретах не должен её считать.
 */
function reblocked(part: RenderedPart, block: string): RenderedPart {
  const hidden = countOf(part.block, SECRET_MASK) - countOf(block, SECRET_MASK);
  return {
    ...part,
    block,
    bytes: bytesOf(block),
    sha256: sha256(block),
    masked: Math.max(0, part.masked - hidden),
  };
}

const headOf = (part: RenderedPart): string => `## ${part.id}\n`;

/** Часть одной меткой: заголовок секции и число срезанных строк. */
function collapsePart(part: RenderedPart): RenderedPart {
  const lines = part.block.slice(headOf(part).length).split('\n');
  return reblocked(part, `${headOf(part)}${collapsedMark(lines.length)}`);
}

/**
 * Часть, урезанная до `max` байт блока: голова по целым строкам и метка срезанного — метка
 * мерится точно, по настоящему остатку, так что ни одна влезающая строка не выброшена. Первая
 * строка остаётся всегда — она говорит, что это за список (без неё «… 52 more lines» модели ничего
 * не значит), даже если с ней часть длиннее `max`: дальше уступает только `collapsePart`. Режется
 * уже маскированный текст: маска может удлинить строку, и мерить надо то, что увидит модель.
 */
function cutPart(part: RenderedPart, max: number): RenderedPart {
  const head = headOf(part);
  const lines = part.block.slice(head.length).split('\n');
  if (lines.length < 2) return collapsePart(part);
  let shown = bytesOf(head);
  let rest = part.bytes - shown;
  let kept = 1;
  for (let k = 1; k < lines.length; k += 1) {
    // Показаны k строк: каждая с переводом строки, остаток — прочие строки через перевод строки.
    shown += bytesOf(lines[k - 1]!) + 1;
    rest -= bytesOf(lines[k - 1]!) + 1;
    if (shown + bytesOf(cutMark(lines.length - k, rest)) > max) break;
    kept = k;
  }
  const block = `${head}${lines
    .slice(0, kept)
    .map((l) => `${l}\n`)
    .join('')}${cutMark(lines.length - kept, bytesOf(lines.slice(kept).join('\n')))}`;
  return reblocked(part, block);
}

/**
 * Требования, уложенные заново в `max` байт блока — тем же правилом, что у производителя
 * (`refitRequirements`): тексты пунктов короче, id, вердикты и заметки «как заявлять» целы. Срез
 * хвоста терял бы старшие id и заметки (ревью 15.11: правка видела R1..R4 из R1..R9). `null` —
 * не раздел строк требований: такой раздел итогу не уступает.
 */
function refitPart(part: RenderedPart, max: number): RenderedPart | null {
  const head = headOf(part);
  const text = refitRequirements(part.block.slice(head.length), max - bytesOf(head));
  return text === null ? null : reblocked(part, `${head}${text}`);
}

type Shape = (part: RenderedPart, max: number) => RenderedPart | null;

/**
 * Укладка в бюджет помеченным срезом: переполненная корзина берёт место у своих частей из
 * `BIN_YIELD`, переполненный итог — у частей из `TOTAL_YIELD`, по порядку и не больше нужного:
 * сначала срезом до головы, потом — каждая до одной метки (на пределах производителей голове
 * места нет: замечания 2289 и прошлая попытка 600 с заголовками оставляют корзине 79 байт), и
 * лишь затем итог ужимает требования их правилом — тексты короче, хвост до голых id. Не уложилось и так — части возвращаются как были, и
 * `enforceBudget` отказывает, называя остаток лучшей укладки: полсреза без толку модели не нужны. Бриф и
 * дельта зовут её над всем набором частей — срез один и тот же, отпечаток отданной секции
 * совпадает, повторно она не уходит.
 */
export function fitBudget(rendered: readonly RenderedPart[], stepKind: string): RenderedPart[] {
  const out = fitAttempt(rendered, stepKind);
  return breachesOf(out, stepKind).breaches.length === 0 ? out : [...rendered];
}

/** Лучшая укладка набора правилами `fitBudget` — и когда она в бюджет так и не легла. */
function fitAttempt(rendered: readonly RenderedPart[], stepKind: string): RenderedPart[] {
  const out = [...rendered];
  const shrink = (yielders: readonly BriefPartId[], over: () => number, shape: Shape): void => {
    for (const id of yielders) {
      const excess = over();
      if (excess <= 0) return;
      const at = out.findIndex((p) => p.id === id);
      if (at < 0) continue;
      // Режется всегда исходная часть: срез среза назвал бы числом строк прежнюю метку, а не
      // настоящий остаток.
      const cut = shape(rendered[at]!, out[at]!.bytes - excess);
      if (cut && cut.bytes < out[at]!.bytes) out[at] = cut;
    }
  };
  const lines = (yielders: readonly BriefPartId[], over: () => number): void => {
    shrink(yielders, over, cutPart);
    shrink(yielders, over, collapsePart);
  };
  const binBytes = (bin: BudgetBin): number =>
    out.reduce((n, p) => (BIN_OF[p.id] === bin ? n + p.bytes : n), 0);
  for (const bin of new Set(out.map((p) => BIN_OF[p.id])))
    lines(
      BIN_YIELD.filter((id) => BIN_OF[id] === bin),
      () => binBytes(bin) - BIN_BUDGET[bin],
    );
  const total = KIND_TOTAL[stepKind];
  if (total !== undefined) {
    const over = (): number => breachesOf(out, stepKind).bytes - total;
    lines(TOTAL_YIELD, over);
    shrink(['requirements'], over, refitPart);
  }
  return out;
}

/**
 * Бриф первого хода сессии. `known` — значения, которые ядро знает секретом (окружение сеанса):
 * прячутся по значению, до детектора формы.
 */
export function buildBrief(
  parts: readonly BriefPart[],
  stepKind: string,
  known: readonly string[] = [],
): Brief {
  const rendered = fitBudget(
    orderParts(parts).map((p) => renderPart(p, 'brief', known)),
    stepKind,
  );
  const bytes = enforceBudget(rendered, stepKind);
  return {
    text: rendered.map((p) => p.block).join('\n\n'),
    bytes,
    total: KIND_TOTAL[stepKind] ?? null,
    placed: rendered.map(({ block: _block, ...placed }) => placed),
    masked: rendered.reduce((sum, p) => sum + p.masked, 0),
  };
}
