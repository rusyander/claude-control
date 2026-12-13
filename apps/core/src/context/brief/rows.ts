import type { RequirementRow } from './rows.types.ts';

/**
 * Раздел требований брифа и его укладка — одна на производителя (`conductor-wiring/requirements`,
 * корзина `requirements`) и на итог вида шага (`fitBudget`): формат строки и правило среза живут
 * здесь, чтобы итог ужимал раздел тем же правилом, а не срезом хвоста. Срез хвоста первым терял бы
 * заметки «как заявлять» и старшие id (ревью 15.11: правка видела R1..R4 из R1..R9 и не знала, как
 * их заявить), а id и вердикт каждого пункта нужны шагу, чтобы его заявить.
 */

export const REQUIREMENTS_HEAD = 'Requirements:';
const CUT = '…';
const ROW = /^(- R\d+ id \S+ \[[^\]]*\]: )(.*)$/;
const BARE = /^(- R\d+ id \S+ \[[^\]]*\])$/;
const TEXTS_CUT =
  /^\(requirement texts cut to fit the brief budget: \d+ of \d+ shortened(?:, \d+ shown by id only)?\)$/;

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');
export const linesBytes = (lines: readonly string[]): number =>
  lines.reduce((n, l) => n + bytesOf(l) + 1, 0);

/** Голова строки требования: номер, id и вердикт. */
export const requirementHead = (ordinal: number, id: string, verdict: string): string =>
  `- R${ordinal} id ${id} [${verdict}]: `;

/** Начало строки не длиннее `max` байт, по целым символам (кириллица — два байта на букву). */
function headBytes(s: string, max: number): string {
  let out = '';
  let used = 0;
  for (const ch of s) {
    const b = bytesOf(ch);
    if (used + b > max) break;
    out += ch;
    used += b;
  }
  return out;
}

/** Строка без текста: номер, id и вердикт — то, без чего пункт не заявить. */
const bareRow = (head: string): string => head.replace(/: $/, '');

/** Строка пункта, текст которого урезан до `cap` байт; от текста ничего не осталось — голая. */
function rowAt(r: RequirementRow, cap: number): string {
  if (bytesOf(r.text) <= cap) return r.text === '' && r.cut ? bareRow(r.head) : rowOf(r);
  const kept = headBytes(r.text, cap);
  return kept === '' ? bareRow(r.head) : `${r.head}${kept}${CUT}`;
}

const rowOf = (r: RequirementRow): string => `${r.head}${r.text}${r.cut ? CUT : ''}`;

/** Метка среза текстов: сколько пунктов урезано и сколько из них — до одного id. */
const textsCut = (cut: number, total: number, bare: number): string =>
  `(requirement texts cut to fit the brief budget: ${cut} of ${total} shortened${bare > 0 ? `, ${bare} shown by id only` : ''})`;

/**
 * Первые `k` пунктов с текстами, урезанными до одной доли `cap`, хвост — голыми id, и метка.
 */
function shaped(rows: readonly RequirementRow[], k: number, cap: number): string[] {
  const lines = rows.map((r, i) => (i < k ? rowAt(r, cap) : bareRow(r.head)));
  const bare = lines.filter((l, i) => l === bareRow(rows[i]!.head)).length;
  const cut = rows.filter((r, i) => r.cut || lines[i] !== rowOf(r)).length;
  return [...lines, textsCut(cut, rows.length, bare)];
}

/**
 * Строки требований в `room` байт (03:136: срез только помеченный). Id и вердикт каждого пункта
 * остаются всегда — по id план раскладывает пункты по кускам, а шаг их заявляет; ни один
 * инструмент модели требований не отдаёт, так что спрятанный id шаг не заявит никогда и финал
 * краснеет по кругу (ревью 15.11: 19 из 20 id у правки). Не влезли целиком — тексты режутся до
 * одной доли на всех (короткий текст отдаёт излишек); не влезли и так — хвост по порядку теряет
 * тексты, остаются голые id; срез назван числом. Не влезли и голые id — строки возвращаются
 * голыми сверх `room`: сборка отказывает шагу с числом пунктов (`BriefOverBudget`), а не прячет
 * их (настоящий прогон этапа 13: план дочерней задачи XL — 2290 байт при корзине 2000).
 */
export function fitRows(rows: readonly RequirementRow[], room: number): string[] {
  const whole = rows.map(rowOf);
  if (!rows.some((r) => r.cut) && linesBytes(whole) <= room) return whole;
  const widest = Math.max(...rows.map((r) => bytesOf(r.text)));
  /** Наибольшая доля текста для первых `k` пунктов, при которой строки влезают; `null` — никакая. */
  const best = (k: number): string[] | null => {
    let found: string[] | null = null;
    let lo = 1;
    let hi = widest;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const lines = shaped(rows, k, mid);
      if (linesBytes(lines) <= room) {
        found = lines;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };
  for (let k = rows.length; k > 0; k -= 1) {
    const got = best(k);
    if (got) return got;
  }
  return shaped(rows, 0, 0);
}

/** Байты строк раздела, где от каждого пункта остался один id, — меньше раздел не бывает. */
function bareBytes(rows: readonly RequirementRow[], notes: readonly string[]): number {
  return linesBytes([REQUIREMENTS_HEAD, ...shaped(rows, 0, 0), ...notes]);
}

/** Раздел целиком: заголовок, строки в остаток после заметок, заметки — всегда целиком и в конце. */
export function requirementsText(
  rows: readonly RequirementRow[],
  notes: readonly string[],
  room: number,
): string {
  const left = room - linesBytes([REQUIREMENTS_HEAD, ...notes]);
  return [REQUIREMENTS_HEAD, ...fitRows(rows, left), ...notes].join('\n');
}

/**
 * Строки и заметки уже отрисованного раздела (под маской — id и вердикты маска не трогает).
 * Прежний срез помнится: метка текста снята, а пункт помечен урезанным — он входит в число.
 * `null` — это не раздел строк требований.
 */
function parseRequirements(text: string): { rows: RequirementRow[]; notes: string[] } | null {
  const lines = text.split('\n');
  if (lines[0] !== REQUIREMENTS_HEAD) return null;
  const rows: RequirementRow[] = [];
  let at = 1;
  for (; at < lines.length; at += 1) {
    const m = ROW.exec(lines[at]!);
    const bare = m ? null : BARE.exec(lines[at]!);
    if (m) rows.push({ head: m[1]!, text: m[2]! });
    else if (bare) rows.push({ head: `${bare[1]!}: `, text: '', cut: true });
    else break;
  }
  if (rows.length === 0) return null;
  const mark = lines[at];
  const wasCut = mark !== undefined && TEXTS_CUT.test(mark);
  return {
    rows: wasCut
      ? rows.map((r) =>
          r.text.endsWith(CUT)
            ? { head: r.head, text: r.text.slice(0, -CUT.length), cut: true }
            : r,
        )
      : rows,
    notes: lines.slice(wasCut ? at + 1 : at),
  };
}

/**
 * Тот же раздел, уложенный заново в `room` байт текста: тексты режутся той же долей, хвост — до
 * голых id, id и заметки остаются (`fitRows`). Голые id не влезли — раздел длиннее `room`, и
 * сборка отказывает. `null` — это не раздел строк требований.
 */
export function refitRequirements(text: string, room: number): string | null {
  const got = parseRequirements(text);
  return got ? requirementsText(got.rows, got.notes, room) : null;
}

/**
 * Меньше раздел не бывает: число пунктов и байты текста, где от каждого остался один id.
 * `null` — это не раздел строк требований.
 */
export function requirementsFloor(text: string): { count: number; bytes: number } | null {
  const got = parseRequirements(text);
  if (!got) return null;
  return { count: got.rows.length, bytes: bareBytes(got.rows, got.notes) - 1 };
}
