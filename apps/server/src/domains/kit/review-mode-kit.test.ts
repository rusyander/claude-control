import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  REVIEW_MODES,
  REVIEW_MODE_MODELS,
  parseReviewModeTag,
  recogniseReviewMode,
  reviewModeTag,
  type ReviewMode,
  type ReviewModeModels,
  type ReviewModel,
} from '@agentdeck/contracts/review-mode';
import { describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Режим моделей ревью у набора и у ядра — одна таблица. Ядро вписывает в бриф сеанса метку
 * `[review-mode …]` по `REVIEW_MODE_MODELS`, а сеанс с набором запускает дорожки и проверяющих по
 * таблице своего скилла deep-review. Разойдутся — сеанс позовёт помощников не на тех моделях, что
 * обещает панель. Проверка читает таблицу и шаблон метки из текстов набора; правка любой стороны
 * без второй краснеет здесь.
 */

const KIT = process.env.AGENTDECK_KIT_UNDER_TEST || builtinKitDir();
const SKILL = join(KIT, 'skills', 'deep-review', 'SKILL.md');
const LANES = join(KIT, 'skills', 'deep-review', 'references', 'lanes.md');

const COLUMNS = ['lanes', 'twin', 'provers', 'green'] as const;

/** Ячейка таблицы → модель: `sonnet` — поле `model: 'sonnet'`, Opus — без поля, none — субагента нет. */
function modelOf(cell: string): ReviewModel | null {
  if (/\bsonnet\b/i.test(cell)) return 'sonnet';
  if (/\bopus\b/i.test(cell)) return 'opus';
  if (/^none$/i.test(cell.trim())) return null;
  throw new Error(`ячейка таблицы режима без модели: «${cell}»`);
}

/** Таблица «Model mode» из SKILL.md набора: строки режимов после заголовка `| mode |`. */
function kitModeTable(text: string): Record<string, ReviewModeModels> {
  const at = text.indexOf('**Model mode**');
  if (at < 0) throw new Error('в SKILL.md набора нет раздела **Model mode**');
  const lines = text.slice(at).split('\n');
  const head = lines.findIndex((l) => /^\|\s*mode\s*\|/.test(l));
  if (head < 0) throw new Error('в разделе **Model mode** нет таблицы');
  const rows: Record<string, ReviewModeModels> = {};
  for (const line of lines.slice(head + 2)) {
    if (!line.startsWith('|')) break;
    const [mode, ...cells] = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length !== COLUMNS.length)
      throw new Error(`строка режима ${mode}: ${cells.length} ячеек вместо ${COLUMNS.length}`);
    const [lanes, twin, provers, green] = cells.map(modelOf);
    if (!lanes || !provers)
      throw new Error(`строка режима ${mode}: у дорожек и проверяющих нет модели`);
    rows[mode!] = { lanes, twin: twin ?? null, provers, green: green ?? null };
  }
  return rows;
}

/** Шаблон метки из lanes.md набора, переносы строк markdown сжаты в пробел. */
function kitTagTemplate(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  const m = /\[review-mode <mode>[^\]]*\]/.exec(flat);
  if (!m) throw new Error('в lanes.md набора нет шаблона метки [review-mode <mode> …]');
  return m[0];
}

const fill = (template: string, mode: ReviewMode, models: ReviewModeModels): string =>
  template
    .replace('<mode>', mode)
    .replace(
      /(\w+)=<[^>]+>/g,
      (_, key: keyof ReviewModeModels) => `${key}=${models[key] ?? 'none'}`,
    );

/** Слова режима из lanes.md: `"a", "b" … → strict` — кавычки перед стрелкой. */
function kitWords(text: string, mode: 'strict' | 'fast'): string[] {
  const flat = text.replace(/\s+/g, ' ');
  const m = new RegExp(`((?:"[^"]+",? )+)→ ${mode}\\b`).exec(flat);
  if (!m) throw new Error(`в lanes.md набора нет слов режима ${mode}`);
  return Array.from(m[1]!.matchAll(/"([^"]+)"/g), (w) => w[1]!);
}

describe('набор: режим моделей ревью совпадает с REVIEW_MODE_MODELS ядра', () => {
  it('таблица скилла deep-review набора — те же режимы и те же модели', () => {
    const table = kitModeTable(readFileSync(SKILL, 'utf8'));
    expect(Object.keys(table).sort()).toEqual([...REVIEW_MODES].sort());
    for (const mode of REVIEW_MODES) expect(table[mode], mode).toEqual(REVIEW_MODE_MODELS[mode]);
  });

  it('шаблон метки в lanes.md даёт ровно метку ядра для каждого режима, и ядро её разбирает', () => {
    const template = kitTagTemplate(readFileSync(LANES, 'utf8'));
    for (const mode of REVIEW_MODES) {
      const tag = fill(template, mode, REVIEW_MODE_MODELS[mode]);
      expect(tag, mode).toBe(reviewModeTag(mode));
      expect(parseReviewModeTag(tag), mode).toEqual({ mode, ...REVIEW_MODE_MODELS[mode] });
    }
  });

  it('слова режима в lanes.md ядро читает тем же режимом', () => {
    const text = readFileSync(LANES, 'utf8');
    for (const mode of ['strict', 'fast'] as const) {
      const words = kitWords(text, mode);
      expect(words.length, mode).toBeGreaterThan(2);
      for (const word of words)
        expect(recogniseReviewMode(`${word} review`)?.mode, word).toBe(mode);
    }
    expect(recogniseReviewMode('review on Sonnet')?.mode).toBe('mixed');
  });

  it('разбор таблицы краснеет на чужой модели и на пропавшей строке', () => {
    const text = readFileSync(SKILL, 'utf8');
    const swapped = text.replace(/^\| mixed(\s*)\| `sonnet`/m, '| mixed$1| Opus    ');
    expect(swapped).not.toBe(text);
    expect(kitModeTable(swapped).mixed?.lanes).toBe('opus');
    const dropped = text.replace(/^\| fast .*\n/m, '');
    expect(Object.keys(kitModeTable(dropped))).not.toContain('fast');
  });
});
