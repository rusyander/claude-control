import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { decideTier } from '../../tier.ts';
import { replayTierInput } from '../../tier-capture.ts';
import type { TierCaptureRecord } from '../../tier-capture.types.ts';
import type { GoldenCase } from './corpus.ts';

/**
 * Механика золотого корпуса (этап 18, P198) — общая заморозке (`freeze.ts`) и проверке
 * (`tier.golden.test.ts`): снять вход случая тем же `captureTierInput`, что пишет ленту
 * `logs/tier-inputs.jsonl` живого ядра, и повторить запись через `replayTierInput`. Сравнение —
 * байт в байт по JSON: замороженный выход и выход суда сейчас должны совпасть строкой.
 */

export const GOLDEN_FILE = 'tier-golden.jsonl';
export const GOLDEN_MANIFEST = 'MANIFEST.json';

/** Запись корпуса фикстур: запись ленты суда плюс имя случая. */
export type GoldenRecord = TierCaptureRecord & { name: string };

/** Строка ленты замороженного эталона этапа 13: та же запись плюс задача библиотеки. */
export type BaselineRecord = TierCaptureRecord & { libraryId?: string };

export interface GoldenManifest {
  /** Коммит, на котором выход заморожен (до первой правки этапа 18). */
  baseSha: string;
  cases: number;
  /** sha256 файла корпуса: правка руками — красный, а не тихо новая правда. */
  sha256: string;
}

/** Снять случай: суд идёт по входу случая, приёмник получает вход-таблицы и решение. */
export function captureCase(c: GoldenCase): GoldenRecord {
  let got: TierCaptureRecord | null = null;
  decideTier(c.input, c.site, (record) => {
    got = record;
  });
  if (got === null) throw new Error(`golden: case "${c.name}" produced no capture`);
  return { name: c.name, ...(got as TierCaptureRecord) };
}

/** Строки JSONL файла; пустые строки пропущены. */
export function readJsonl<T>(path: string): T[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);
}

export const sha256Of = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * Повтор записи: выход суда по входу записи сейчас против замороженного. `null` — совпало байт в
 * байт; иначе — обе строки JSON для сообщения теста (что было и что стало).
 */
export function replayDiff(record: TierCaptureRecord): { frozen: string; now: string } | null {
  // Место вызова и приёмник — как у живого суда: путь с записью входа судит по снятому входу, и
  // зависимость выхода от `site` повторяется вместе с остальным (F-307).
  const now = JSON.stringify(
    decideTier(replayTierInput(record.input), record.site, () => undefined),
  );
  const frozen = JSON.stringify(record.decision);
  return now === frozen ? null : { frozen, now };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/**
 * Подпись решения для выжимки эталона s13 — правило `pick` манифеста `s13-baseline.MANIFEST.json`:
 * место вызова, роль, вид и класс шага, `ok` и код, запрошенное и применённое, источники, учёба,
 * переходник, модель, усилие, эскалация, повышение, предупреждения, снятые, пропущенные, замены,
 * окна, начатость, класс задачи, `lowerFailedHere`. Поле `windows` берётся как JSON с каждой
 * цепочкой цифр, замещённой `#` (проценты `cli-event N%` в причинах окон и время `resumeAt` иначе
 * дали бы 602 группы вместо 57); идентификаторы-uuid в подписи замещены `#`, как их обезличивает
 * выжимка. Выжимка = первая строка каждой подписи в порядке журнала (`firstOfEachSignature`).
 */
export function signatureOf(record: TierCaptureRecord): string {
  // Выход суда — объединение отказа и выбора: подпись читает поля обоих видов как есть.
  const d = record.decision as unknown as Record<string, unknown>;
  const i = record.input;
  const windows = JSON.stringify(i.windows ?? []).replace(/\d+/g, '#');
  return JSON.stringify([
    record.site,
    d.role,
    i.stepKind,
    i.stepClass,
    d.ok,
    d.code,
    d.asked,
    d.applied,
    d.sources,
    d.learning,
    d.adapter,
    d.model,
    d.effort,
    d.escalation,
    d.promotion,
    d.warnings,
    d.dropped,
    d.skipped,
    i.overrides,
    windows,
    d.started,
    i.taskClass,
    i.lowerFailedHere,
  ]).replace(UUID, '#');
}

/** Первая строка каждой подписи решения, в порядке журнала. */
export function firstOfEachSignature<T extends TierCaptureRecord>(records: readonly T[]): T[] {
  const seen = new Set<string>();
  return records.filter((record) => {
    const signature = signatureOf(record);
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}
