import { existsSync, readFileSync } from 'node:fs';
import type {
  BoardEntry,
  BoardRelated,
  BoardRelatedHint,
  BoardRelatedReason,
} from '@agentdeck/contracts/core/board';
import { describe, expect, it } from 'vitest';
import { normalPath, relatedHintsOf } from './related.ts';

/**
 * Паритет подсказок «связано с …» (план perf-panel P0-3): индекс по общим признакам обязан давать
 * ТЕ ЖЕ подсказки в ТОМ ЖЕ порядке, что прежний перебор всех пар. Ниже — прежняя реализация дословно
 * (эталон); сравнение идёт на синтетической доске в 300 записей и, если рядом лежит копия живой
 * `board.json` (`BOARD_LIVE_FIXTURE`), на ней.
 */

interface LegacySide {
  keys: ReadonlySet<string>;
  related: BoardRelated | undefined;
}
type LegacyEntry = Pick<BoardEntry, 'source' | 'merged' | 'related'>;

function legacySideOf(entry: LegacyEntry): LegacySide {
  const keys = new Set<string>();
  for (const s of [entry.source, ...(entry.merged ?? [])]) if (s.key) keys.add(s.key);
  return { keys, related: entry.related };
}
function legacySharesEpic(a: LegacySide, b: LegacySide): boolean {
  const ea = a.related?.epic;
  const eb = b.related?.epic;
  if (ea !== undefined && eb !== undefined && ea === eb) return true;
  return (ea !== undefined && b.keys.has(ea)) || (eb !== undefined && a.keys.has(eb));
}
function legacyLinked(a: LegacySide, b: LegacySide): boolean {
  const la = a.related?.links ?? [];
  const lb = b.related?.links ?? [];
  return la.some((k) => b.keys.has(k)) || lb.some((k) => a.keys.has(k));
}
function legacySharesPath(a: LegacySide, b: LegacySide): boolean {
  const pa = new Set((a.related?.paths ?? []).map(normalPath).filter((p) => p !== ''));
  return (b.related?.paths ?? []).some((p) => pa.has(normalPath(p)));
}
function legacyReasons(a: LegacyEntry, b: LegacyEntry): BoardRelatedReason[] {
  const sa = legacySideOf(a);
  const sb = legacySideOf(b);
  const out: BoardRelatedReason[] = [];
  if (legacySharesEpic(sa, sb)) out.push('epic');
  if (legacyLinked(sa, sb)) out.push('link');
  if (legacySharesPath(sa, sb)) out.push('path');
  return out;
}
function legacyHintsOf(entries: readonly BoardEntry[]): Map<string, BoardRelatedHint[]> {
  const inbox = entries.filter((e) => e.state === 'inbox').sort((x, y) => x.rank - y.rank);
  const out = new Map<string, BoardRelatedHint[]>();
  for (const a of inbox) {
    const hints: BoardRelatedHint[] = [];
    for (const b of inbox) {
      if (b.entryId === a.entryId) continue;
      const reasons = legacyReasons(a, b);
      if (reasons.length > 0) hints.push({ entryId: b.entryId, title: b.source.title, reasons });
    }
    if (hints.length > 0) out.set(a.entryId, hints);
  }
  return out;
}

/** Детерминированный генератор: тот же набор на каждом прогоне. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function syntheticBoard(count: number): BoardEntry[] {
  const rnd = prng(20261213);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  const pathPool = Array.from({ length: 60 }, (_, i) => `src/mod${i}/file${i}.ts`);
  const pathForms = (p: string): string =>
    pick([p, `./${p}`, p.replace(/\//g, '\\'), `  ${p} `, `././${p}`]);
  const states = ['inbox', 'inbox', 'inbox', 'inbox', 'queue', 'rejected', 'started'] as const;
  const entries: BoardEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const key = `PROJ-${i + 1}`;
    const epic =
      rnd() < 0.5
        ? pick([`EPIC-${Math.floor(rnd() * 25)}`, `PROJ-${1 + Math.floor(rnd() * count)}`])
        : undefined;
    const links = Array.from(
      { length: Math.floor(rnd() * 4) },
      () => `PROJ-${1 + Math.floor(rnd() * count)}`,
    );
    const paths = Array.from({ length: Math.floor(rnd() * 6) }, () => pathForms(pick(pathPool)));
    if (rnd() < 0.05) paths.push('', '   ', './');
    const merged =
      rnd() < 0.1
        ? [{ kind: 'tracker' as const, system: 'jira-main', key: `MERGED-${i}`, title: `m ${i}` }]
        : undefined;
    const related: BoardRelated | undefined =
      rnd() < 0.85 ? { ...(epic !== undefined ? { epic } : {}), links, paths } : undefined;
    entries.push({
      entryId: `01900000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`,
      state: pick(states),
      // Повторы рангов: порядок равных держит устойчивая сортировка, и он часть паритета.
      rank: Math.floor(rnd() * (count / 3)),
      stop: 'mr',
      preset: 'tracker-ticket',
      source: { kind: 'tracker', system: 'jira-main', key, title: `${key} title` },
      launch: { kind: 'fields', fields: { title: key, request: key } },
      createdAt: 1,
      ...(related ? { related } : {}),
      ...(merged ? { merged } : {}),
    });
  }
  // Связи на ключ, сложенный в чужую запись, и запись без ключа источника.
  entries.push({
    ...(entries[0] as BoardEntry),
    entryId: '01900000-0000-7000-8000-0000000fffff',
    state: 'inbox',
    rank: 3,
    source: { kind: 'telegram', system: 'tg', title: 'no key' },
    related: { epic: 'MERGED-3', links: ['MERGED-5'], paths: [] },
  });
  // Пара с тремя причинами сразу: общий эпик, связь с ключом, общий путь в разной записи.
  const trio = { ...(entries[2] as BoardEntry), state: 'inbox' as const };
  entries.push(
    {
      ...trio,
      entryId: '01900000-0000-7000-8000-0000000ffff1',
      source: { kind: 'tracker', system: 'jira-main', key: 'TRIO-1', title: 'trio 1' },
      related: { epic: 'EPIC-TRIO', links: ['TRIO-2'], paths: ['trio/a.ts'] },
    },
    {
      ...trio,
      entryId: '01900000-0000-7000-8000-0000000ffff2',
      source: { kind: 'tracker', system: 'jira-main', key: 'TRIO-2', title: 'trio 2' },
      related: { epic: 'EPIC-TRIO', links: [], paths: ['.\\trio\\a.ts'] },
    },
  );
  // Два экземпляра одного `entryId`: прежний перебор пропускает пару по равенству id.
  entries.push({ ...(entries[1] as BoardEntry), rank: 5 });
  return entries;
}

describe('related hints index keeps the all-pairs result', () => {
  it('300-entry synthetic board: same hints, same reasons, same order', () => {
    const board = syntheticBoard(300);
    const want = legacyHintsOf(board);
    const got = relatedHintsOf(board);
    expect(want.size).toBeGreaterThan(50);
    expect([...got.keys()]).toEqual([...want.keys()]);
    expect(Object.fromEntries(got)).toEqual(Object.fromEntries(want));
    // Все три причины встречаются — иначе паритет ничего не говорит про порядок причин.
    const seen = new Set([...want.values()].flatMap((hs) => hs.flatMap((h) => h.reasons)));
    expect([...seen].sort()).toEqual(['epic', 'link', 'path']);
    expect([...want.values()].some((hs) => hs.some((h) => h.reasons.length === 3))).toBe(true);
  });

  it('does not change the input order of entries', () => {
    const board = syntheticBoard(40);
    const ids = board.map((e) => e.entryId);
    relatedHintsOf(board);
    expect(board.map((e) => e.entryId)).toEqual(ids);
  });

  const live = process.env.BOARD_LIVE_FIXTURE;
  it.skipIf(!live || !existsSync(live))('live board.json copy: same hints', () => {
    const file = JSON.parse(readFileSync(live as string, 'utf8')) as { entries: BoardEntry[] };
    const want = legacyHintsOf(file.entries);
    const got = relatedHintsOf(file.entries);
    expect([...got.keys()]).toEqual([...want.keys()]);
    expect(Object.fromEntries(got)).toEqual(Object.fromEntries(want));
  });
});
