import type {
  BoardCard,
  BoardEntry,
  BoardRelated,
  BoardRelatedHint,
  BoardRelatedReason,
  BoardReply,
} from '@agentdeck/contracts/core/board';

/**
 * Подсказки «связано с …» (этап 12, D26, P186) — чистая функция фактов тикета: общий эпик или
 * родитель (или одна запись — родитель другой), связь задач трекера или форжа, путь, названный в
 * обоих тикетах. Метки, система, заголовок и автор связью НЕ считаются: общая метка источника есть
 * у всех записей опроса, и подсказка на каждой карточке не значила бы ничего. Подсказка — только
 * подсказка: объединяет записи ход человека `merge` (`board/moves.ts`), ядро не сливает никогда.
 */

/**
 * Что запись знает о своих тикетах: ключи (свой и сложенных в неё) и факты связей. Пути уже
 * приведены к сравнимому виду и без пустых — один раз на запись, а не на каждую пару.
 */
interface Side {
  keys: ReadonlySet<string>;
  related: BoardRelated | undefined;
  paths: ReadonlySet<string>;
}

/** Путь из текста тикета в сравнимом виде: косые черты одной формы, без ведущего `./`. */
export function normalPath(path: string): string {
  return path
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '');
}

function sideOf(entry: Pick<BoardEntry, 'source' | 'merged' | 'related'>): Side {
  const keys = new Set<string>();
  for (const s of [entry.source, ...(entry.merged ?? [])]) if (s.key) keys.add(s.key);
  const paths = new Set<string>();
  for (const p of entry.related?.paths ?? []) {
    const normal = normalPath(p);
    if (normal !== '') paths.add(normal);
  }
  return { keys, related: entry.related, paths };
}

/** Эпик: общий родитель у обеих, или родитель одной — тикет другой. */
function sharesEpic(a: Side, b: Side): boolean {
  const ea = a.related?.epic;
  const eb = b.related?.epic;
  if (ea !== undefined && eb !== undefined && ea === eb) return true;
  return (ea !== undefined && b.keys.has(ea)) || (eb !== undefined && a.keys.has(eb));
}

/** Связь: тикет одной назван связью другой (в любую сторону — трекер отдаёт связь с обеих). */
function linked(a: Side, b: Side): boolean {
  const la = a.related?.links ?? [];
  const lb = b.related?.links ?? [];
  return la.some((k) => b.keys.has(k)) || lb.some((k) => a.keys.has(k));
}

function sharesPath(a: Side, b: Side): boolean {
  const [small, big] = a.paths.size <= b.paths.size ? [a.paths, b.paths] : [b.paths, a.paths];
  for (const p of small) if (big.has(p)) return true;
  return false;
}

function reasonsOf(sa: Side, sb: Side): BoardRelatedReason[] {
  const out: BoardRelatedReason[] = [];
  if (sharesEpic(sa, sb)) out.push('epic');
  if (linked(sa, sb)) out.push('link');
  if (sharesPath(sa, sb)) out.push('path');
  return out;
}

/** Почему две записи связаны; пусто — не связаны. Порядок причин — порядок контракта. */
export function relatedReasons(
  a: Pick<BoardEntry, 'source' | 'merged' | 'related'>,
  b: Pick<BoardEntry, 'source' | 'merged' | 'related'>,
): BoardRelatedReason[] {
  return reasonsOf(sideOf(a), sideOf(b));
}

/** Обратный указатель: значение → номера записей (по возрастанию — это порядок колонки). */
type Posting = Map<string, number[]>;

function post(index: Posting, value: string, at: number): void {
  const list = index.get(value);
  if (list) list.push(at);
  else index.set(value, [at]);
}

/**
 * Подсказки для каждой записи «Входящих»: с какими ДРУГИМИ записями «Входящих» она связана. Только
 * входящие — объединить можно только их (`merge` из очереди — 409); порядок — порядок колонки.
 *
 * Не перебор всех пар (на 900 «Входящих» это сотни миллисекунд на КАЖДОЕ чтение доски): стороны
 * записей считаются один раз, а пару-кандидата дают только общие признаки — тот же эпик, ключ
 * записи, названный эпиком или связью другой, общий путь. Кандидата судит прежняя проверка пары,
 * так что причины и порядок те же; индекс лишь отсекает пары, у которых общего нет.
 */
export function relatedHintsOf(entries: readonly BoardEntry[]): Map<string, BoardRelatedHint[]> {
  const inbox = entries.filter((e) => e.state === 'inbox').sort((x, y) => x.rank - y.rank);
  const sides = inbox.map(sideOf);
  const byKey: Posting = new Map();
  const byEpic: Posting = new Map();
  const byLink: Posting = new Map();
  const byPath: Posting = new Map();
  sides.forEach((side, at) => {
    for (const k of side.keys) post(byKey, k, at);
    if (side.related?.epic !== undefined) post(byEpic, side.related.epic, at);
    for (const l of new Set(side.related?.links ?? [])) post(byLink, l, at);
    for (const p of side.paths) post(byPath, p, at);
  });

  const out = new Map<string, BoardRelatedHint[]>();
  inbox.forEach((a, at) => {
    const sa = sides[at] as Side;
    const candidates = new Set<number>();
    const take = (list: readonly number[] | undefined): void => {
      if (list) for (const j of list) candidates.add(j);
    };
    const epic = sa.related?.epic;
    if (epic !== undefined) {
      take(byEpic.get(epic));
      take(byKey.get(epic));
    }
    for (const k of sa.keys) {
      take(byEpic.get(k));
      take(byLink.get(k));
    }
    for (const l of sa.related?.links ?? []) take(byKey.get(l));
    for (const p of sa.paths) take(byPath.get(p));

    const hints: BoardRelatedHint[] = [];
    for (const j of [...candidates].sort((x, y) => x - y)) {
      const b = inbox[j] as BoardEntry;
      if (b.entryId === a.entryId) continue;
      const reasons = reasonsOf(sa, sides[j] as Side);
      if (reasons.length > 0) hints.push({ entryId: b.entryId, title: b.source.title, reasons });
    }
    if (hints.length > 0) out.set(a.entryId, hints);
  });
  return out;
}

/** Снимок доски с подсказками на карточках записей «Входящих»; без связей — карточка как была. */
export function withRelatedHints<R extends Pick<BoardReply, 'cards' | 'entries'>>(reply: R): R {
  const hints = relatedHintsOf(reply.entries);
  if (hints.size === 0) return reply;
  const cards: BoardCard[] = reply.cards.map((card) => {
    const own = card.kind === 'entry' && card.entryId ? hints.get(card.entryId) : undefined;
    return own ? { ...card, related: own } : card;
  });
  return { ...reply, cards };
}

const LINKS_MAX = 100;
const PATHS_MAX = 200;

/**
 * Факты связей записи после `merge`: эпик — свой, иначе первый из сложенных; связи и пути —
 * объединение без повторов в пределах схемы. Связь на тикет, ставший частью этой же записи, уже
 * ничего не подсказывает и выпадает.
 */
export function mergedRelated(
  target: Pick<BoardEntry, 'source' | 'merged' | 'related'>,
  folded: readonly Pick<BoardEntry, 'source' | 'merged' | 'related'>[],
): BoardRelated | undefined {
  const all = [target, ...folded];
  const own = new Set<string>();
  for (const e of all) for (const k of sideOf(e).keys) own.add(k);
  const epic = all.map((e) => e.related?.epic).find((v) => v !== undefined && !own.has(v));
  const links = [...new Set(all.flatMap((e) => e.related?.links ?? []))].filter((k) => !own.has(k));
  const paths = [...new Set(all.flatMap((e) => e.related?.paths ?? []))];
  if (epic === undefined && links.length === 0 && paths.length === 0 && !target.related)
    return undefined;
  return {
    ...(epic !== undefined ? { epic } : {}),
    links: links.slice(0, LINKS_MAX),
    paths: paths.slice(0, PATHS_MAX),
  };
}
