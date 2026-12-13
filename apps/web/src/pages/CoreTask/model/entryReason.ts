/**
 * Причина записи «Входящих» на языке человека. Ядро пишет причины английской прозой (так их читает
 * журнал и агент); известные начала лежат в контрактах, панель узнаёт их дословно и рисует своей
 * строкой, а прозу оставляет подсказкой. Сырую строку «no local repository for …» человек не видит
 * никогда — только перевод и кнопку к источникам.
 *
 * Пометка «тикет изменён» склеивается с причиной записи через `; ` (`dedupe.ts`), поэтому делится
 * только она; прочая проза остаётся одним куском, даже если сама содержит `; `.
 */
import {
  INBOX_CHANGED_QUEUED_REASON,
  INBOX_CHANGED_REASON,
  INBOX_NO_REPO_PREFIX,
} from '@agentdeck/contracts/core/inbox';

export type ReasonPart =
  /** Нет локальной папки для проекта тикета; `source` — id источника, где её привязать. */
  | { kind: 'no-repo'; project: string; source: string | null }
  | { kind: 'changed' }
  | { kind: 'changed-queued' }
  | { kind: 'raw'; text: string };

export interface ReasonView {
  parts: ReasonPart[];
  /** Проза ядра целиком — для подсказки. */
  raw: string;
}

const NO_REPO_TAIL = /: add it to repos of inbox source (.+)$/;

function partOf(text: string): ReasonPart {
  if (text === INBOX_CHANGED_REASON) return { kind: 'changed' };
  if (text === INBOX_CHANGED_QUEUED_REASON) return { kind: 'changed-queued' };
  if (text.startsWith(INBOX_NO_REPO_PREFIX)) {
    const rest = text.slice(INBOX_NO_REPO_PREFIX.length);
    const tail = NO_REPO_TAIL.exec(rest);
    let end = tail ? tail.index : rest.indexOf(': ');
    if (end < 0) end = rest.length;
    const project = rest.slice(0, end).trim();
    return { kind: 'no-repo', project, source: tail ? tail[1]!.trim() : null };
  }
  return { kind: 'raw', text };
}

/** Части причины по порядку; пустая причина — `null`. */
export function reasonView(reason: string | undefined): ReasonView | null {
  const raw = reason?.trim() ?? '';
  if (!raw) return null;
  const head = `${INBOX_CHANGED_REASON}; `;
  const parts = raw.startsWith(head)
    ? [partOf(INBOX_CHANGED_REASON), partOf(raw.slice(head.length).trim())]
    : [partOf(raw)];
  return { parts, raw };
}

/** Первая причина «нет репозитория» — для кнопки «Открыть источники». */
export function noRepoOf(view: ReasonView | null): Extract<ReasonPart, { kind: 'no-repo' }> | null {
  const part = view?.parts.find((p) => p.kind === 'no-repo');
  return part && part.kind === 'no-repo' ? part : null;
}
