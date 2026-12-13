import { dirOf, extOf, fileCoveredBy, join, minusBase, outcomeOf, withoutBom } from './common.ts';
import type { KindCheckClass, KindFinding } from './kinds.types.ts';

/**
 * Класс `docs` (этап 18, WP6, P227): тронутые документы Markdown. Правила: относительная ссылка
 * ведёт на существующий путь внутри копии (`link-broken`), якорь — на заголовок (ATX и setext) или
 * `id`/`name` любого тега цели (`anchor-broken`), ссылка не пуста (`link-empty`), блок кода закрыт
 * (`fence-unclosed`), уровень заголовка не прыгает через ступень (`heading-skip`, MD001), размер не
 * больше `DOCS_MAX_BYTES` (`size`). Внешние ссылки (схема `http:`, `mailto:`, `//`) не судятся — сеть
 * не факт копии. Ссылки внутри блоков и строк кода, HTML-комментариев и YAML front matter не ссылки.
 * Есть основа правки (`input.base`) — судится правка: находка, которая была в основе (давняя битая
 * ссылка, документ, уже большой), шаг не красит. Все разборы линейны: класс идёт в цикле событий ядра
 * (работа разбора ссылок строки ограничена бюджетом, окно цели — `TARGET_MAX_CHARS`).
 */

const GLOBS = ['**/*.md', '**/*.mdx', '**/*.markdown', 'docs/**'];
const MARKDOWN: ReadonlySet<string> = new Set(['md', 'mdx', 'markdown']);
export const DOCS_MAX_BYTES = 64 * 1024;
/** Документ больше этого не судится дальше `size`: разбор линеен, но цикл ядра не место для мегабайт. */
export const DOCS_JUDGE_MAX_BYTES = 1024 * 1024;
/** Цель ссылки длиннее этого — не ссылка (предел скана, не правило документа). */
const TARGET_MAX_CHARS = 2048;

/** Ограда блока кода; у отступа предела нет (вложенные списки), строка кода `` ```x``` `` — не ограда. */
const FENCE = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_OR_QUOTE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]|^ {0,3}>/;

interface ProseLine {
  no: number;
  text: string;
}

/**
 * Строка с теми же позициями, где строки кода `…` заменены пробелами: `<!--` и `-->` внутри строки
 * кода — текст, не комментарий (CommonMark: строка кода связывает раньше сырого HTML). Закрывает
 * строку кода серия обратных кавычек той же длины; один проход по сериям, без перебора.
 */
function codeMasked(line: string): string {
  if (!line.includes('`')) return line;
  const runs: { at: number; len: number }[] = [];
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] !== '`') continue;
    let j = i;
    while (line[j] === '`') j += 1;
    runs.push({ at: i, len: j - i });
    i = j - 1;
  }
  // По единицам UTF-16, как индексы строки: `[...line]` склеил бы суррогатные пары и сдвинул позиции.
  const chars = line.split('');
  const cursor = new Map<number, number>();
  for (let k = 0; k < runs.length; k += 1) {
    const open = runs[k] as { at: number; len: number };
    let m = Math.max(cursor.get(open.len) ?? 0, k + 1);
    while (m < runs.length && (runs[m] as { len: number }).len !== open.len) m += 1;
    cursor.set(open.len, m);
    if (m >= runs.length) continue;
    const close = runs[m] as { at: number; len: number };
    for (let c = open.at; c < close.at + close.len; c += 1) chars[c] = ' ';
    k = m;
  }
  return chars.join('');
}

/**
 * Состояние комментария: `open` — идёт со прошлой строки; `block` — он начался с начала строки
 * (HTML-блок, кончается только на `-->`). Комментарий из середины абзаца без `-->` в абзаце —
 * текст: пустая строка его закрывает, и дальше документ судится как обычно.
 */
interface CommentState {
  open: boolean;
  block: boolean;
}

/** Текст строки без HTML-комментариев. */
function stripComments(line: string, state: CommentState): string {
  if (state.open && !state.block && line.trim() === '') state.open = false;
  if (!state.open && !line.includes('<!--')) return line;
  const masked = state.open ? line : codeMasked(line);
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (state.open) {
      const end = line.indexOf('-->', i);
      if (end < 0) return out;
      state.open = false;
      i = end + 3;
    } else {
      const start = masked.indexOf('<!--', i);
      if (start < 0) {
        out += line.slice(i);
        break;
      }
      out += line.slice(i, start);
      state.open = true;
      state.block = start <= 3 && out.trim() === '';
      i = start + 4;
    }
  }
  return out;
}

/** Ограда закрывает блок кода, если на строке только её знаки не короче открывшей (info string закрыть не может). */
function closesFence(line: string, mark: string): boolean {
  const t = line.trim();
  if (t.length < mark.length) return false;
  for (const ch of t) if (ch !== mark[0]) return false;
  return true;
}

/** Строка похожа на ключ YAML (`title: X`): начало front matter, а не заголовок или текст. */
function looksLikeKey(line: string): boolean {
  const colon = line.indexOf(':');
  const first = line[0] ?? '';
  if (colon <= 0 || first === '#' || first === ' ' || first === '\t' || '[{<|>!`'.includes(first))
    return false;
  const after = line[colon + 1];
  return after === undefined || after === ' ' || after === '\t';
}

/** Индекс первой строки после YAML front matter (`---` … `---`/`...` с первой строки); нет — 0. */
function afterFrontMatter(lines: readonly string[]): number {
  if (lines[0]?.trimEnd() !== '---') return 0;
  const second = (lines[1] ?? '').trimEnd();
  if (second !== '---' && second !== '...' && !looksLikeKey(second)) return 0;
  for (let i = 1; i < lines.length; i += 1) {
    const l = (lines[i] as string).trimEnd();
    if (l === '---' || l === '...') return i + 1;
  }
  return 0;
}

/** Строки вне блоков кода, комментариев и front matter (номер строки с 1) и признак незакрытого блока. */
function proseOf(text: string): { lines: ProseLine[]; unclosed: number | null } {
  const lines: ProseLine[] = [];
  const raws = text.split('\n');
  const comment: CommentState = { open: false, block: false };
  let open: { mark: string; no: number } | null = null;
  for (let i = afterFrontMatter(raws); i < raws.length; i += 1) {
    const raw = raws[i] as string;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (open !== null) {
      if (closesFence(line, open.mark)) open = null;
      continue;
    }
    const shown = stripComments(line, comment);
    const f = FENCE.exec(shown);
    if (f) {
      open = { mark: f[1] as string, no: i + 1 };
      continue;
    }
    lines.push({ no: i + 1, text: shown });
  }
  return { lines, unclosed: open?.no ?? null };
}

/** ATX-заголовок: уровень и текст без закрывающих `#`; не заголовок — `null`. Без перебора, линейно. */
function atxOf(line: string): { level: number; text: string } | null {
  const m = ATX.exec(line);
  if (!m) return null;
  let rest = line.slice(m[0].length).trimEnd();
  let end = rest.length;
  while (end > 0 && rest[end - 1] === '#') end -= 1;
  if (end < rest.length && (end === 0 || rest[end - 1] === ' ' || rest[end - 1] === '\t'))
    rest = rest.slice(0, end).trimEnd();
  return { level: (m[1] as string).length, text: rest };
}

/** Строка абзаца, под которой подчёркивание `===`/`---` делает её заголовком. */
function isParagraph(text: string): boolean {
  return (
    /^ {0,3}[^\s<|]/.test(text) &&
    !ATX.test(text) &&
    !SETEXT_UNDERLINE.test(text) &&
    !LIST_OR_QUOTE.test(text)
  );
}

interface Heading {
  no: number;
  level: number;
  text: string;
}

/** Заголовки документа по порядку: ATX и setext (абзац и подчёркивание строкой ниже). */
function headingsOf(lines: readonly ProseLine[]): Heading[] {
  const out: Heading[] = [];
  for (const [i, { no, text }] of lines.entries()) {
    const atx = atxOf(text);
    if (atx) {
      out.push({ no, ...atx });
      continue;
    }
    const under = SETEXT_UNDERLINE.exec(text);
    const prev = lines[i - 1];
    if (under && prev && prev.no === no - 1 && isParagraph(prev.text)) {
      // Заголовок — весь абзац над подчёркиванием, не только его последняя строка.
      let first = i - 1;
      for (;;) {
        const before = lines[first - 1];
        const at = lines[first] as ProseLine;
        if (!before || before.no !== at.no - 1 || !isParagraph(before.text)) break;
        first -= 1;
      }
      out.push({
        no: (lines[first] as ProseLine).no,
        level: (under[1] as string).startsWith('=') ? 1 : 2,
        text: lines
          .slice(first, i)
          .map((l) => l.text.trim())
          .join(' '),
      });
    }
  }
  return out;
}

/** Якорь заголовка, как его строит GitHub: нижний регистр, без знаков, пробел → `-`. */
export function slugOf(heading: string): string {
  return heading
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^[\]]*)\]\([^)]{0,300}\)/g, '$1')
    .replace(/<[^<>]+>/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

const TAG = /<[a-z][\w-]*\s[^<>]*>/gi;
const TAG_ID = /(?:^|\s)(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/** Якоря документа: слаги заголовков (с суффиксом повтора) и `id`/`name` любого тега, всё в нижнем регистре. */
function anchorsOf(lines: readonly ProseLine[], headings: readonly Heading[]): Set<string> {
  const out = new Set<string>();
  const count = new Map<string, number>();
  for (const h of headings) {
    const base = slugOf(h.text);
    const n = count.get(base) ?? 0;
    count.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  for (const { text } of lines) {
    if (!text.includes('<')) continue;
    for (const tag of text.matchAll(TAG))
      for (const m of tag[0].matchAll(TAG_ID)) {
        const id = m[1] ?? m[2];
        if (id) out.add(id.toLowerCase());
      }
  }
  return out;
}

const SCHEME = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';

/** Счёт работы разбора строки: неудачные открытия ссылки не должны сканировать хвост строки заново. */
interface Budget {
  left: number;
}

/**
 * Цель ссылки `(цель "заголовок")` от `(` на `at`: сбалансированные скобки, `<…>`; не ссылка — `null`.
 * Каждый скан ограничен окном `TARGET_MAX_CHARS` (цель длиннее — не ссылка) и списывается из `budget`.
 * В `<…>` знака `<` быть не может (CommonMark): открывающая `<` без `>` в окне — цель без скобок.
 */
function destinationAt(
  s: string,
  at: number,
  budget: Budget,
): { target: string; end: number } | null {
  let i = at + 1;
  while (isBlank(s[i])) i += 1;
  let target: string | null = null;
  if (s[i] === '<') {
    const limit = Math.min(s.length, i + 1 + TARGET_MAX_CHARS);
    let j = i + 1;
    while (j < limit && s[j] !== '>' && s[j] !== '<') j += 1;
    budget.left -= j - i;
    if (j < limit && s[j] === '>') {
      target = s.slice(i + 1, j);
      i = j + 1;
    }
  }
  if (target === null) {
    const start = i;
    let depth = 0;
    for (; i < s.length && i - start <= TARGET_MAX_CHARS; i += 1) {
      const c = s[i] as string;
      if (c === '\\') i += 1;
      else if (isBlank(c)) break;
      else if (c === '(') depth += 1;
      else if (c === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
    }
    budget.left -= i - start;
    if (i - start > TARGET_MAX_CHARS) return null;
    target = s.slice(start, i);
  }
  while (isBlank(s[i])) i += 1;
  if (s[i] === '"' || s[i] === "'") {
    const close = s.indexOf(s[i] as string, i + 1);
    if (close < 0) return null;
    i = close + 1;
    while (isBlank(s[i])) i += 1;
  }
  return s[i] === ')' ? { target, end: i } : null;
}

/**
 * Цели ссылок строки: `[t](x)`, `![a](x)`, значок `[![a](x)](y)`, `[id]: x`; строки кода `…` вырезаны.
 * Работа разбора строки ограничена (в разы длины строки): строка из сплошных неудачных открытий
 * `[](<` не держит цикл событий ядра, остаток такой строки не судится — `exhausted`.
 */
function targetsOf(line: string): { targets: string[]; exhausted: boolean } {
  const bare = line.includes('`') ? line.replace(/`[^`]*`/g, '') : line;
  const out: string[] = [];
  const budget: Budget = { left: bare.length * 8 + 16_384 };
  let exhausted = false;
  let open = 0;
  for (let i = 0; i < bare.length; i += 1) {
    const ch = bare[i];
    if (ch === '\\') i += 1;
    else if (ch === '[') open += 1;
    else if (ch === ']' && open > 0) {
      open -= 1;
      if (bare[i + 1] !== '(') continue;
      if (budget.left <= 0) {
        exhausted = true;
        break;
      }
      const dest = destinationAt(bare, i + 1, budget);
      if (!dest) continue;
      out.push(dest.target);
      i = dest.end;
    }
  }
  // Сноска GFM `[^1]: текст` — не определение ссылки.
  const def = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(bare);
  if (def) out.push((def[1] as string).replace(/^<|>$/g, ''));
  return { targets: out, exhausted };
}

/** `%20` → пробел; кривая последовательность — текст как есть (ссылка тогда судится буквально). */
function decoded(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Путь цели от корня копии; `\` — разделитель; выход выше корня — `null`. */
function resolve(from: string, target: string): string | null {
  const slashed = target.replace(/\\/g, '/');
  const parts = (slashed.startsWith('/') ? slashed.slice(1) : join(dirOf(from), slashed)).split(
    '/',
  );
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(p);
  }
  return out.join('/');
}

interface Judge {
  /** Находки по тексту файла; `skipped` — почему дальше `size` не судилось. */
  run(path: string, text: string): { findings: KindFinding[]; skipped: string | null };
}

/** Судья над видом дерева (текущим или основой): якоря целей строятся один раз на цель. */
function judgeOver(view: {
  read(path: string): string | null;
  exists(path: string): boolean;
}): Judge {
  const targetAnchors = new Map<string, Set<string> | null>();
  const anchorsOfTarget = (target: string): Set<string> | null => {
    if (!targetAnchors.has(target)) {
      const text = view.read(target);
      // Цель больше предела не разбирается: якоря не судятся, как и её собственные ссылки (F-351).
      if (text === null || Buffer.byteLength(text, 'utf8') > DOCS_JUDGE_MAX_BYTES)
        targetAnchors.set(target, null);
      else {
        const prose = proseOf(text);
        targetAnchors.set(target, anchorsOf(prose.lines, headingsOf(prose.lines)));
      }
    }
    return targetAnchors.get(target) ?? null;
  };
  return {
    run(path, text) {
      const out: KindFinding[] = [];
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > DOCS_MAX_BYTES)
        out.push({
          rule: 'size',
          file: path,
          detail: `${bytes} bytes, more than ${DOCS_MAX_BYTES}`,
        });
      if (bytes > DOCS_JUDGE_MAX_BYTES)
        return {
          findings: out,
          skipped: `${path}: ${bytes} bytes, links and headings not judged beyond ${DOCS_JUDGE_MAX_BYTES}`,
        };
      const prose = proseOf(text);
      if (prose.unclosed !== null)
        out.push({
          rule: 'fence-unclosed',
          file: path,
          detail: `code block opened at line ${prose.unclosed} is never closed`,
        });
      const headings = headingsOf(prose.lines);
      let level = 0;
      for (const h of headings) {
        if (level > 0 && h.level > level + 1)
          out.push({
            rule: 'heading-skip',
            file: path,
            detail: `line ${h.no}: h${level} → h${h.level}`,
          });
        level = h.level;
      }
      let own: Set<string> | null = null;
      let skipped: string | null = null;
      for (const { no, text: line } of prose.lines) {
        const found = targetsOf(line);
        if (found.exhausted && skipped === null)
          skipped = `${path}: line ${no} has too many unfinished link openings, its later links not judged`;
        for (const raw of found.targets) {
          if (raw === '') {
            out.push({
              rule: 'link-empty',
              file: path,
              detail: `line ${no}: a link with no target`,
            });
            continue;
          }
          if (SCHEME.test(raw)) continue;
          const hash = raw.indexOf('#');
          const file = decoded(hash < 0 ? raw : raw.slice(0, hash)).replace(/\?.*$/, '');
          const anchor = hash < 0 ? null : decoded(raw.slice(hash + 1));
          const target = file === '' ? path : resolve(path, file);
          if (target === null) {
            out.push({
              rule: 'link-broken',
              file: path,
              detail: `line ${no}: ${raw} → leaves the copy`,
            });
            continue;
          }
          if (file !== '' && !view.exists(target)) {
            out.push({
              rule: 'link-broken',
              file: path,
              detail: `line ${no}: ${raw} → ${target} does not exist`,
            });
            continue;
          }
          if (anchor === null || anchor === '' || !MARKDOWN.has(extOf(target))) continue;
          let anchors: Set<string> | null;
          if (target === path) {
            own ??= anchorsOf(prose.lines, headings);
            anchors = own;
          } else anchors = anchorsOfTarget(target);
          if (anchors !== null && !anchors.has(anchor.toLowerCase()))
            out.push({
              rule: 'anchor-broken',
              file: path,
              detail: `line ${no}: ${raw} → no heading #${anchor} in ${target}`,
            });
        }
      }
      return { findings: out, skipped };
    },
  };
}

export const docsCheck: KindCheckClass = {
  id: 'docs',
  kind: 'docs',
  globs: GLOBS,
  run(raw) {
    const input = withoutBom(raw);
    const findings: KindFinding[] = [];
    const reasons: string[] = [];
    const judged: string[] = [];
    const now = judgeOver(input);
    const before = input.base ? judgeOver(input.base) : null;
    for (const path of input.changed) {
      if (!fileCoveredBy(path, GLOBS)) continue;
      if (!MARKDOWN.has(extOf(path))) {
        reasons.push(`${path}: not Markdown, not judged`);
        continue;
      }
      const text = input.read(path);
      if (text === null) {
        reasons.push(`${path}: deleted or unreadable, not judged`);
        continue;
      }
      judged.push(path);
      const got = now.run(path, text);
      if (got.skipped) reasons.push(got.skipped);
      // Правка судится по тому, что она внесла: что было в основе, то красит не этот шаг.
      const baseText = before ? (input.base as NonNullable<typeof input.base>).read(path) : null;
      const old = before && baseText !== null ? before.run(path, baseText).findings : [];
      findings.push(...minusBase(got.findings, old));
    }
    return outcomeOf('docs', judged, findings, reasons);
  },
};
