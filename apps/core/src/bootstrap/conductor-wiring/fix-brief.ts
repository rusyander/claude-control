import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { expandTemplate } from '../../verifier/run/argv.ts';
import { ownFindingsOf } from '../../conductor/gates/index.ts';
import { endCode } from '../../conductor/next/attempts.ts';
import { ENV_ONLY_UNMET, gateRedItems } from '../../conductor/next/final-gate-red.ts';
import { refusalNext } from '../../conductor/next/publish.ts';
import { END_REASON, type GateUnmet, type PublishNext } from '../../conductor/next/next.types.ts';
import type { StepRecord, TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { maskSink } from '../../context/sinks/index.ts';

/**
 * Бриф шага правки любой задачи (секция `findings`): что нашло ревью единицы и, если правка идёт
 * после отказа финальной проверки или публикации, какие условия они сочли несоблюдёнными (ts-s-01d:
 * красный `js:lint` финала — правке нужны id проверки и её команда). Раньше замечания ехали
 * только задаче ревью по ссылке, отказ — никому: настоящий прогон этапа 13 (ts-s-01, be-m-01) —
 * правка после блокирующего ревью и после `publish-refused: fix-step` видела лишь задачу и шаг.
 *
 * Чистая функция над свёрткой; маску выхода передаёт проводка (`lead.ts`), и строки мерятся уже
 * под ней. Текст укладывается
 * в `FIX_BRIEF_BYTES` целыми строками с названным остатком: корзина `unit-state` (3000) делит его с
 * прошлой попыткой, а сверх корзины сборка брифа отказывает шагу (03:136).
 */

export type Finding = NonNullable<StepDoneCall['findings']>[number];

/** Маска выхода к модели над строкой брифа. */
type Mask = (text: string) => string;

/**
 * Выход строки к модели: `mask` — что уедет, `reserve` — значения, которые маска брифа сессии ещё
 * может закрыть (ключи маршрута: до запуска не известно, чьи они). Строка мерится так, будто они
 * уже под маской, но сами в тексте остаются — под несекретным именем лежат и имена пользователей.
 * `guard` — значения, чьё начало срез не оставляет открытым (все значения пина, любой длины): на
 * мерку не влияет, длинный ключ маска укорачивает.
 */
interface Out {
  mask: Mask;
  reserve: readonly string[];
  guard: readonly string[];
}

/** Байты строки, какой её увидит бриф сессии: значения запаса — под маской. */
const sizeOf = (line: string, out: Out): number =>
  bytesOf(out.reserve.length > 0 ? maskSink(line, 'brief', out.reserve).text : line);

/**
 * Голова без начатого значения стража на конце: срез посреди ключа маршрута (`llamak […]`,
 * `localrouteke […]`) оставил бы его часть открытой — целый ключ бриф сессии замаскирует, часть
 * уже нет. Повтор до неподвижности: убранное начало одного значения могло открыть начало другого.
 */
function dropCutValue(head: string, whole: string, guard: readonly string[]): string {
  let out = head;
  for (let moved = true; moved;) {
    moved = false;
    for (const value of guard)
      for (let k = Math.min(value.length - 1, out.length); k > 0; k -= 1)
        if (whole.startsWith(value, out.length - k)) {
          out = out.slice(0, out.length - k);
          moved = true;
          break;
        }
  }
  return out;
}

/** Предел текста одного замечания в заметке MR и брифе: длинная простыня не съедает ни то ни другое. */
export const FINDING_TEXT_MAX = 1000;
/**
 * Байты текста секции: корзина `unit-state` 3000 − прошлая попытка (600 + заголовок 20) − свой
 * заголовок (12) − метки сжатых до одной строки отказов хуков (36) и ручных правок (43). Метку
 * считаем с 9-значным числом строк: причина хука и путь из `status -z` несут переводы строк как
 * есть, а длиннее 9 цифр число строк строки JS не бывает (V8: до 2^29 − 24 знаков). При 2300
 * многострочные причины и пути пробивали корзину (ревью 15.11: 3002 > 3000).
 */
export const FIX_BRIEF_BYTES = 2289;
/** Байты блока отказа публикации: замечаниям ревью остаётся не меньше 1400. */
export const REFUSAL_BRIEF_BYTES = 900;
/** Байты одной строки замечания и одного условия отказа в брифе (дальше — `[…]`). */
export const FINDING_LINE_BYTES = 700;
export const UNMET_LINE_BYTES = 400;

const CUT = ' […]';
const FIX_NEXTS: ReadonlySet<PublishNext> = new Set(['fix-step', 'resolve-conflict']);

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');
const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)} […]` : s);

/** Строка замечания — одна на заметку MR и бриф правки. */
export const findingLine = (f: Finding): string =>
  `\`${f.file}:${f.line}\` [${f.severity}] — ${clip(f.text.replace(/\s+/g, ' ').trim(), FINDING_TEXT_MAX)}`;

/** Хвост из точек маски: срез мог пройти посреди `••••••`. */
const MASK_TAIL = /•+$/u;

/** Голова строки в `room` байт UTF-8 по кодовым точкам (не посреди суррогатной пары). */
function headBytes(s: string, room: number): string {
  let out = '';
  let used = 0;
  for (const ch of s) {
    const size = bytesOf(ch);
    if (used + size > room) break;
    out += ch;
    used += size;
  }
  return out;
}

/**
 * Строка под маской в `max` байт, с меткой обрезки. Мерится то, что уедет: срез посреди маски
 * (`password=•• […]`) финальная маска выращивает обратно до шести точек (ревью 15.11: строки 715 >
 * 700), поэтому хвост точек у среза уходит целиком (неполный от целого не отличить), а срезанная строка снова идёт под ту же маску и
 * перемеряется — пока не влезет.
 */
function clipBytes(s: string, max: number, out: Out): string {
  const whole = out.mask(s);
  if (sizeOf(whole, out) <= max) return whole;
  let room = max - bytesOf(CUT);
  while (room > 0) {
    const head = dropCutValue(headBytes(whole, room), whole, out.guard);
    const line = out.mask(`${head.replace(MASK_TAIL, '').trimEnd()}${CUT}`);
    const over = sizeOf(line, out) - max;
    if (over <= 0) return line;
    room -= over;
  }
  return CUT.trimStart();
}

/**
 * Заголовок и строки в `room` байт (строки через `\n`): строка идёт под маской и мерится под ней
 * (с запасом `Out.reserve`), длиннее `lineMax` режется с меткой, не влезшие выпадают ЦЕЛИКОМ и
 * называются строкой `more(n)` — под неё место держится заранее.
 */
function fitLines(
  head: string,
  items: readonly string[],
  room: number,
  lineMax: number,
  more: (n: number) => string,
  out: Out,
): string[] {
  const lines = [head];
  let used = bytesOf(head);
  const reserve = bytesOf(more(items.length)) + 1;
  let kept = 0;
  for (const [i, item] of items.entries()) {
    const line = clipBytes(item, lineMax, out);
    const size = sizeOf(line, out) + 1;
    const tail = i === items.length - 1 ? 0 : reserve;
    if (used + size + tail > room) break;
    lines.push(line);
    used += size;
    kept++;
  }
  if (kept < items.length) lines.push(more(items.length - kept));
  return lines;
}

/** Круг ревью единицы: сданные ревью круга (по порядку), их замечания и строка старта последнего. */
export interface ReviewRound {
  stepIds: string[];
  findings: Finding[];
  lastStartedSeq: number;
}

/**
 * Замечания последнего круга ревью единицы: каждое сданное ревью после последней правки, что
 * началась до последнего ревью (первое ревью и второе, `review-cross`), — по последней попытке
 * каждого шага, без повторов (файл, строка, текст). Одно последнее ревью теряло бы замечания
 * второго (этап 12, W3-D).
 */
export function reviewRoundOf(state: TaskFoldState, unitId: string): ReviewRound | null {
  const steps = Object.entries(state.steps).filter(([, st]) => st.unitId === unitId);
  const reviews = steps
    .filter(([, st]) => st.stepKind === 'review' && st.state === 'done')
    .sort((a, b) => b[1].startedSeq - a[1].startedSeq);
  const last = reviews[0]?.[1];
  if (!last) return null;
  const fixedAt = Math.max(
    0,
    ...steps
      .filter(([, st]) => st.stepKind === 'fix' && st.startedSeq < last.startedSeq)
      .map(([, st]) => st.startedSeq),
  );
  const latestPerDef = new Map<string, [string, StepRecord]>();
  for (const entry of reviews)
    if (entry[1].startedSeq > fixedAt && !latestPerDef.has(entry[1].stepDefId))
      latestPerDef.set(entry[1].stepDefId, entry);
  const round = [...latestPerDef.values()].sort((a, b) => a[1].startedSeq - b[1].startedSeq);
  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const [, st] of round)
    for (const f of st.claim?.call.findings ?? []) {
      const key = `${f.file}|${f.line}|${f.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(f);
    }
  return { stepIds: round.map(([id]) => id), findings, lastStartedSeq: last.startedSeq };
}

/** Замечания последнего круга ревью единицы (итог в MR ревью по ссылке и бриф правки). */
export function findingsOf(state: TaskFoldState, unitId: string): Finding[] {
  return reviewRoundOf(state, unitId)?.findings ?? [];
}

/** Отказ публикации, после которого идёт правка: шаг, что дальше, несоблюдённые условия. */
export interface PublishRefusal {
  stepId: string;
  next: PublishNext;
  unmet: string[];
  startedSeq: number;
}

/**
 * Последний шаг публикации единицы, если он кончился отказом, ведущим в правку (`fix-step`,
 * `resolve-conflict`). Условия — хвост причины `publish-refused: <next>: a; b` (P03, `core-step.ts`).
 */
export function publishRefusalOf(state: TaskFoldState, unitId: string): PublishRefusal | null {
  let latest: [string, StepRecord] | null = null;
  for (const entry of Object.entries(state.steps)) {
    const st = entry[1];
    if (st.unitId !== unitId || st.stepKind !== 'publish') continue;
    if (!latest || st.startedSeq > latest[1].startedSeq) latest = entry;
  }
  if (!latest || latest[1].state !== 'failed') return null;
  const [stepId, st] = latest;
  const next = refusalNext(st.reason);
  if (!next || !FIX_NEXTS.has(next)) return null;
  const tail = (st.reason ?? '').replace(
    new RegExp(`^\\s*${END_REASON.publishRefused}\\s*:[^:]*:`),
    '',
  );
  const unmet = tail
    .split(';')
    .map((u) => u.replace(/\s+/g, ' ').trim())
    .filter((u) => u !== '');
  return { stepId, next, unmet, startedSeq: st.startedSeq };
}

/** Правку, начатую после `seq`, уже сдали: её повод закрыт (повтор упавшей правки — не закрыт). */
function fixedSince(state: TaskFoldState, unitId: string, seq: number, current: string): boolean {
  return Object.entries(state.steps).some(
    ([id, st]) =>
      id !== current &&
      st.unitId === unitId &&
      st.stepKind === 'fix' &&
      st.state === 'done' &&
      st.startedSeq > seq,
  );
}

function refusalLines(refusal: PublishRefusal, out: Out): string[] {
  const head =
    refusal.next === 'resolve-conflict'
      ? `Publishing was refused on a conflict with the base (publish step ${refusal.stepId}): resolve it, then it runs again:`
      : `Publishing was refused (publish step ${refusal.stepId}): fix every unmet condition, then it runs again:`;
  return fitLines(
    head,
    refusal.unmet.map((u) => `- ${u}`),
    REFUSAL_BRIEF_BYTES,
    UNMET_LINE_BYTES,
    (n) => `+${n} more unmet conditions: the reason of publish step ${refusal.stepId}.`,
    out,
  );
}

/** Отказ финальной проверки, после которого идёт правка (`gate-red`, `final-gate-red.ts`). */
export interface GateRefusal {
  stepId: string;
  unmet: GateUnmet[];
  /** Условий за пределом причины (`+N more`). */
  more: number;
  startedSeq: number;
}

/** Последняя попытка финальной проверки единицы (любой шаг вида `final-gate`), если она `gate-red`. */
export function gateRefusalOf(state: TaskFoldState, unitId: string): GateRefusal | null {
  let latest: [string, StepRecord] | null = null;
  for (const entry of Object.entries(state.steps)) {
    const st = entry[1];
    if (st.unitId !== unitId || st.stepKind !== 'final-gate') continue;
    if (!latest || st.startedSeq > latest[1].startedSeq) latest = entry;
  }
  if (!latest || latest[1].state !== 'failed') return null;
  const [stepId, st] = latest;
  if (endCode(st) !== END_REASON.gateRed) return null;
  const { items, more } = gateRedItems(st.reason);
  return { stepId, unmet: items, more, startedSeq: st.startedSeq };
}

/** Проверка реестра за ссылкой условия: id, единица и команда (argv шаблона на всю единицу). */
export interface CheckCommand {
  checkId: string;
  unit: string;
  command: string;
}

/**
 * Проверка по ссылке `<checkId>:<unit>` (предмет условия до « (»): её находит проводка в реестре
 * профиля (id сами бывают с «:»); `null` — проверки нет или реестр не прочитан.
 */
export type CommandOf = (ref: string) => CheckCommand | null;

/** Элемент argv с пробелом — в кавычках: строка команды читается обратно тем же argv. */
const shellPart = (part: string): string => (/\s|"/.test(part) ? JSON.stringify(part) : part);

/**
 * Поиск проверки по ссылке над реестром профиля: самый длинный id, за которым идёт «:» и единица;
 * команда — шаблон argv, развёрнутый на всю единицу (без выборки, базы и файлов), и её каталог.
 */
export function commandOfRegistry(checks: readonly CheckEntry[]): CommandOf {
  return (ref) => {
    let best: CheckEntry | null = null;
    for (const c of checks)
      if (ref.startsWith(`${c.id}:`) && (!best || c.id.length > best.id.length)) best = c;
    if (!best) return null;
    const unit = ref.slice(best.id.length + 1);
    const argv = expandTemplate(best.argv, { unit, selection: [], base: null, files: [] });
    const cwd = best.cwd ? ` (in ${best.cwd})` : '';
    return { checkId: best.id, unit, command: `${argv.map(shellPart).join(' ')}${cwd}` };
  };
}

/** Ссылка на проверку в предмете условия (`js:lint:. (defect: …)` → `js:lint:.`). */
const checkRefOf = (subject: string): string => subject.split(' ')[0] ?? '';

/** Реестр не прочитан: единица — после последнего «:» ссылки (id проверки может нести «:»). */
function splitRef(ref: string): { checkId: string; unit: string } {
  const at = ref.lastIndexOf(':');
  return at <= 0
    ? { checkId: ref, unit: '.' }
    : { checkId: ref.slice(0, at), unit: ref.slice(at + 1) };
}

/** Вызов инструмента `check`, который гонит ту же проверку: id и единица (не вся копия — `scope`). */
function checkCall(checkId: string, unit: string): string {
  const scope = unit === '.' || unit === '' ? '' : `,"scope":[${JSON.stringify(unit)}]`;
  return `check {"checkId":${JSON.stringify(checkId)}${scope}}`;
}

/** Условие, которое называет прогон проверки: его модель воспроизводит командой или инструментом `check`. */
const CHECK_UNMET: ReadonlySet<string> = new Set([
  'red-unchanged',
  'record-missing',
  'selection-empty',
  'service-env',
]);

function gateLine(u: GateUnmet, commandOf: CommandOf | undefined): string {
  const env = ENV_ONLY_UNMET.has(u.code) ? ' (environment, not a code change)' : '';
  const base = `- ${u.code} ${u.subject}${env}`;
  if (!CHECK_UNMET.has(u.code)) return base;
  const ref = checkRefOf(u.subject);
  const found = commandOf?.(ref) ?? null;
  const { checkId, unit } = found ?? splitRef(ref);
  // Красный воспроизводится самой проверкой реестра: модель без другого контекста зовёт её тем же
  // id через инструмент `check` или командой (реестр не прочитан — команды нет, так и сказано).
  const command = found ? `command: ${found.command}` : 'command: not read (registry unavailable)';
  return `${base} — reproduce: ${checkCall(checkId, unit)}; ${command}`;
}

function gateRefusalLines(
  refusal: GateRefusal,
  commandOf: CommandOf | undefined,
  out: Out,
): string[] {
  const more = (n: number) =>
    `+${n} more unmet conditions: the reason of final check step ${refusal.stepId}.`;
  // Остаток причины (`+N more` за её пределом) складывается с тем, что не влезло в бриф.
  const lines = fitLines(
    `The final check refused (step ${refusal.stepId}): fix every unmet condition, then it runs again:`,
    refusal.unmet.map((u) => gateLine(u, commandOf)),
    REFUSAL_BRIEF_BYTES,
    UNMET_LINE_BYTES,
    (n) => more(n + refusal.more),
    out,
  );
  if (refusal.more > 0 && !lines[lines.length - 1]!.startsWith('+')) lines.push(more(refusal.more));
  return lines;
}

/** Байты строки о переданных файлах: путь и имя единицы режутся, смысл строки — нет. */
export const HANDOVER_LINE_BYTES = 460;
const HANDOVER_PATHS_MAX = 5;

/**
 * Файлы соседей, которые красная проверка назвала и ядро передало этой единице СВОЕЙ последней
 * попыткой (`unit.owned` после её старта, go-m-01): правка чинит их здесь, иначе бриф владения
 * («пути соседа — не твои») удерживал бы её от правки вызова. Передача старше попытки — давно
 * сдана или уже не её красное: строки нет.
 */
function handoverLine(
  state: TaskFoldState,
  unitId: string,
  startedSeq: number,
  out: Out,
): string | null {
  const fresh = (state.units[unitId]?.handedOver ?? []).filter((h) => h.seq > startedSeq);
  if (fresh.length === 0) return null;
  const paths = fresh.slice(0, HANDOVER_PATHS_MAX).map((h) => h.path);
  const more = fresh.length - paths.length;
  const names = [...new Set(fresh.flatMap((h) => h.from))].map((id) => state.units[id]?.name ?? id);
  const text =
    `Owned now by this unit too: ${paths.join(', ')}${more > 0 ? ` (+${more} more)` : ''} — ` +
    `named by the red final check, shared by ${names.join(', ')} along the split order. ` +
    "Fix them here; this overrides any note that this red is expected or that these files are another unit's.";
  return clipBytes(text, HANDOVER_LINE_BYTES, out);
}

/** Строка о замечаниях по файлам соседних единиц деления: они не работа этой правки. */
export const siblingFindingsLine = (n: number): string =>
  `${n} review finding(s) on files owned by other units of this split are theirs: do not edit those files.`;

function findingLines(
  findings: readonly Finding[],
  stepIds: readonly string[],
  room: number,
  out: Out,
): string[] {
  return fitLines(
    `Review findings to fix (${findings.length}):`,
    findings.map((f, i) => `${i + 1}. ${findingLine(f)}`),
    room,
    FINDING_LINE_BYTES,
    (n) => `+${n} more findings did not fit this brief: review step ${stepIds.join(', ')}.`,
    out,
  );
}

/**
 * Текст секции `findings` для шага правки `stepId` единицы `unitId`: отказ финальной проверки
 * (`gate-red`, проверки — с командой из `commandOf`), отказ публикации (если правка идёт по ним),
 * затем замечания круга ревью. Что уже закрыла сданная правка после него, не едет.
 * Замечания по файлам соседних единиц деления не едут — только их число строкой «не трогать»:
 * правка be-m-01 (этап 13) чинила по ним чужие файлы. `null` — правке нечего брифовать.
 *
 * `mask` — маска выхода к модели (проводка, `lead.ts`): каждая строка мерится уже под маской.
 * Короткое значение секрета маска удлиняет до `••••••` (18 байт): меренный до маски текст у
 * предела пробивал корзину брифа одним `password=a` (ревью 15.11: 3002+ > 3000).
 * `reserve` — запас мерки (`Out`): короткие значения пина, которые бриф сессии может замаскировать;
 * `guard` — страж среза (все значения пина): их начало срез строки не оставляет открытым.
 */
export function fixBriefText(
  state: TaskFoldState,
  unitId: string,
  stepId: string,
  commandOf?: CommandOf,
  mask: Mask = (s) => s,
  reserve: readonly string[] = [],
  guard: readonly string[] = reserve,
): string | null {
  const out: Out = { mask, reserve, guard: [...new Set([...reserve, ...guard])] };
  const gate = gateRefusalOf(state, unitId);
  const refusal = publishRefusalOf(state, unitId);
  const round = reviewRoundOf(state, unitId);
  const lines: string[] = [];
  if (gate && !fixedSince(state, unitId, gate.startedSeq, stepId)) {
    lines.push(...gateRefusalLines(gate, commandOf, out));
    const handed = handoverLine(state, unitId, gate.startedSeq, out);
    if (handed) lines.push(handed);
  }
  if (refusal && !fixedSince(state, unitId, refusal.startedSeq, stepId))
    lines.push(...refusalLines(refusal, out));
  if (
    round &&
    round.findings.length > 0 &&
    !fixedSince(state, unitId, round.lastStartedSeq, stepId)
  ) {
    const { own, sibling } = ownFindingsOf(round.findings, state.units, unitId);
    const note = sibling > 0 ? siblingFindingsLine(sibling) : null;
    const used =
      (lines.length > 0 ? sizeOf(lines.join('\n'), out) + 1 : 0) + (note ? bytesOf(note) + 1 : 0);
    if (own.length > 0)
      lines.push(...findingLines(own, round.stepIds, FIX_BRIEF_BYTES - used, out));
    if (note) lines.push(note);
  }
  return lines.length > 0 ? lines.join('\n') : null;
}
