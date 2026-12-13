import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { EconFixture, FreshRow, ResumeRow } from '../../../../economy/econ/oracle.ts';

/**
 * Образцы оракула P14 (`economy/econ/oracle.ts`) из журналов прогонов, а не из транскриптов:
 * те же строки, что у `tools/econ-extract.mjs`, только источник — `turn.usage` и `tool.event`
 * ядра. Ход — сообщение главного контекста сессии (без субагентов и строк-остатков), повтор
 * сообщения заменяет прежние числа, время хода — первая его строка. Разговор — цепочка сессий
 * по `resumeOf`: продолжение ядра — та же беседа CLI, возврат в неё считается как в транскрипте.
 *
 * - `fresh` — сессия без `resumeOf`, дошедшая до правки файла (`effectClass: 'edit'`) не первым
 *   ходом: [ходов до хода с правкой, четыре числа первого хода, те же суммой до правки];
 * - `resumes` — ход после простоя ≥ 2 мин в том же разговоре, без сжатия окна (контекст ≥ 80 %
 *   прошлого): [простой с, контекст прошлого, часовая запись 0/1, контекст, четыре числа хода].
 */

const RESUME_GAP_S = 120;

interface Turn {
  at: number;
  input: number;
  read: number;
  write: number;
  w1h: number;
}

const ctxOf = (t: Turn) => t.input + t.read + t.write;

export interface EconSamples {
  fixture: EconFixture;
  sessions: number;
}

function turnsBySession(lines: readonly JournalLine[]): Map<string, Turn[]> {
  const byMsg = new Map<string, Turn & { sessionId: string }>();
  for (const l of lines) {
    if (l.kind !== 'turn.usage') continue;
    const u = (l as JournalLine<'turn.usage'>).data;
    if (u.remainder || u.subagent || (u.parentToolUseId ?? null) !== null) continue;
    const key = `${u.sessionId}|${u.messageId}`;
    const prev = byMsg.get(key);
    byMsg.set(key, {
      sessionId: u.sessionId,
      at: prev?.at ?? l.at,
      input: u.input,
      read: u.cacheRead,
      write: u.cacheWrite,
      w1h: u.cacheWrite1h,
    });
  }
  const out = new Map<string, Turn[]>();
  for (const t of byMsg.values()) {
    const list = out.get(t.sessionId) ?? [];
    list.push(t);
    out.set(t.sessionId, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.at - b.at);
  return out;
}

function freshRow(turns: readonly Turn[], editAt: number | undefined): FreshRow | null {
  if (editAt === undefined || turns.length < 2) return null;
  // Ход с правкой — последний, начатый не позже строки правки; ход строки пишется раньше вызова.
  let idx = -1;
  turns.forEach((t, i) => {
    if (t.at <= editAt) idx = i;
  });
  if (idx < 1) return null;
  const before = turns.slice(0, idx);
  const sum = (k: keyof Turn) => before.reduce((s, t) => s + t[k], 0);
  const t1 = turns[0] as Turn;
  return [
    idx,
    t1.input,
    t1.read,
    t1.write,
    t1.w1h,
    sum('input'),
    sum('read'),
    sum('write'),
    sum('w1h'),
  ];
}

function resumeRows(turns: readonly Turn[], into: ResumeRow[]): void {
  let ttlLong = 0;
  for (let i = 1; i < turns.length; i += 1) {
    const prev = turns[i - 1] as Turn;
    if (prev.write > 0) ttlLong = prev.w1h > 0 ? 1 : 0;
    const t = turns[i] as Turn;
    const gap = Math.round((t.at - prev.at) / 1000);
    const prevCtx = ctxOf(prev);
    if (gap < RESUME_GAP_S || prevCtx === 0 || ctxOf(t) < 0.8 * prevCtx) continue;
    into.push([gap, prevCtx, ttlLong, ctxOf(t), t.input, t.read, t.write, t.w1h]);
  }
}

/** Образцы по журналам по порядку (порядок задаёт деление учёба/проверка оракула). */
export function econSamplesOf(journals: readonly (readonly JournalLine[])[]): EconSamples {
  const fresh: FreshRow[] = [];
  const resumes: ResumeRow[] = [];
  let sessions = 0;
  for (const lines of journals) {
    const turns = turnsBySession(lines);
    const order: string[] = [];
    const rootOf = new Map<string, string>();
    for (const l of lines) {
      if (l.kind !== 'session.started') continue;
      const d = (l as JournalLine<'session.started'>).data;
      order.push(d.sessionId);
      rootOf.set(d.sessionId, d.resumeOf ? (rootOf.get(d.resumeOf) ?? d.resumeOf) : d.sessionId);
    }
    const firstEdit = new Map<string, number>();
    for (const l of lines) {
      if (l.kind !== 'tool.event') continue;
      const d = (l as JournalLine<'tool.event'>).data;
      if (d.effectClass !== 'edit' || d.parentToolUseId !== null) continue;
      if (!firstEdit.has(d.sessionId)) firstEdit.set(d.sessionId, l.at);
    }
    const chains = new Map<string, Turn[]>();
    for (const id of order) {
      const own = turns.get(id) ?? [];
      if (own.length > 0) sessions += 1;
      const root = rootOf.get(id) ?? id;
      if (root === id) {
        const row = freshRow(own, firstEdit.get(id));
        if (row) fresh.push(row);
      }
      chains.set(root, [...(chains.get(root) ?? []), ...own]);
    }
    for (const chain of chains.values())
      resumeRows(
        [...chain].sort((a, b) => a.at - b.at),
        resumes,
      );
  }
  return { fixture: { resumes, fresh }, sessions };
}
