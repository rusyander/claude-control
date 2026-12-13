import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { TierCapture, TierCaptureRecord } from '../../economy/tier-capture.types.ts';
import type { MaskFn } from '../../journal/journal.types.ts';
import { lowerSameLength } from '../../lib/lower-same-length.ts';
import { appendText } from '../../platform/safe-io/files.ts';
import type { Note } from '../boot/boot.types.ts';

/**
 * Приёмник снятых входов суда `tier` (этап 13, P205): строка на решение в
 * `<дом ядра>/logs/tier-inputs.jsonl` — сырьё замороженного корпуса этапа 18 (P198). Строка
 * несёт `at`, номер в процессе, ключи задачи/единицы/шага, место суда, вход-таблицы и решение.
 *
 * Не утекает лишнего: каждая строка значений идёт под маску секретов журнала, путь дома ядра и
 * домашний каталог заменены на `<coreHome>` / `<home>` — корпус переносим и не несёт имени
 * пользователя. Один и тот же вход того же места подряд (такт доски, перепроверка шага) пишется
 * один раз. Сбой записи назван в журнале ядра один раз и решения не трогает.
 */

export const TIER_INPUTS_FILE = 'tier-inputs.jsonl';

export interface TierCaptureSinkDeps {
  /** Каталог журналов дома ядра (`layout.logs`). */
  logsDir: string;
  /** Корень дома ядра — заменяется на `<coreHome>`. */
  coreHome: string;
  /** Домашний каталог пользователя — заменяется на `<home>`. */
  home: string;
  mask: MaskFn;
  note?: Note;
  now?: () => number;
  /** Запись строки; нет — дописывание в файл (тест подменяет сбой). */
  append?: (path: string, line: string) => void;
}

/** Варианты написания корня: как есть и с прямыми косыми (Windows отдаёт оба). */
function spellings(root: string): string[] {
  const trimmed = root.replace(/[\\/]+$/, '');
  if (trimmed.length < 2) return [];
  return [...new Set([trimmed, trimmed.replaceAll('\\', '/')])].sort((a, b) => b.length - a.length);
}

function relativise(text: string, roots: readonly [string, string][]): string {
  let out = text;
  for (const [root, token] of roots) {
    // Регистр пути на Windows не различается: `C:\Users` и `c:\users` — один каталог.
    const lower = lowerSameLength(out);
    const needle = lowerSameLength(root);
    const at = lower.indexOf(needle);
    if (at < 0) continue;
    let rebuilt = '';
    let from = 0;
    for (let i = at; i >= 0; i = lower.indexOf(needle, from)) {
      rebuilt += out.slice(from, i) + token;
      from = i + root.length;
    }
    out = rebuilt + out.slice(from);
  }
  return out;
}

/** Каждая строка значения (и ключа) — через замену путей и маску; числа и флаги как есть. */
function scrub(value: unknown, fix: (text: string) => string): unknown {
  if (typeof value === 'string') return fix(value);
  if (Array.isArray(value)) return value.map((v) => scrub(v, fix));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [fix(k), scrub(v, fix)]),
    );
  }
  return value;
}

export function createTierCaptureSink(deps: TierCaptureSinkDeps): TierCapture {
  const path = join(deps.logsDir, TIER_INPUTS_FILE);
  const now = deps.now ?? Date.now;
  const append = deps.append ?? appendText;
  // Дом ядра раньше дома пользователя: он обычно внутри него, длинный корень — первым.
  const roots: [string, string][] = [
    ...spellings(deps.coreHome).map((r): [string, string] => [r, '<coreHome>']),
    ...spellings(deps.home).map((r): [string, string] => [r, '<home>']),
  ];
  const fix = (text: string): string => deps.mask(relativise(text, roots)).text;
  const last = new Map<string, string>();
  let seq = 0;
  let failed = false;
  return (record: TierCaptureRecord) => {
    const { taskId, unitId, stepId } = record.input;
    const body = scrub({ input: record.input, decision: record.decision }, fix) as {
      input: unknown;
      decision: unknown;
    };
    const key = `${taskId}\u0000${record.site}\u0000${stepId ?? ''}\u0000${unitId ?? ''}`;
    const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    if (last.get(key) === digest) return;
    last.set(key, digest);
    seq += 1;
    const line = {
      v: record.v,
      at: now(),
      seq,
      taskId: fix(taskId),
      unitId,
      stepId,
      site: record.site,
      ...body,
    };
    try {
      append(path, `${JSON.stringify(line)}\n`);
    } catch (error) {
      // Повтор того же входа после сбоя должен попытаться снова, а не числиться записанным.
      last.delete(key);
      if (failed) return;
      failed = true;
      deps.note?.('tier.capture.failed', {
        file: TIER_INPUTS_FILE,
        error: fix(error instanceof Error ? error.message : String(error)),
      });
    }
  };
}
