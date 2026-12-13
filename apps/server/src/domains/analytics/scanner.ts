/**
 * Сканер транскриптов. Файлы читаются построчно потоком: их больше тысячи,
 * отдельные весят десятки мегабайт, и читать их целиком в память нельзя.
 *
 * Строки, которые не разбираются, просто пропускаются: транскрипт активной
 * сессии может дописываться прямо во время чтения, и последняя строка
 * оказывается обрезанной — это нормально, а не повод падать.
 *
 * Модули: `scanner/scan.ts` — обход файлов за период, `scanner/scan-file.ts` —
 * один транскрипт в отчёт, `scanner/parse.ts` — разбор транскрипта без периода,
 * `scanner/memo.ts` — память разбора на диске (ключ: путь + размер + время
 * изменения), `scanner/apply.ts` — токены → цена и разрезы отчёта,
 * `scanner/off-thread.ts` + `scan-worker.ts` — обход в рабочем потоке,
 * `scanner/totals.ts` — арифметика токенов, `scanner/keys.ts` — ключи
 * группировки, `scanner/report.ts` — сборка отчёта.
 */

export { scanAnalytics } from './scanner/scan.ts';
export { scanAnalyticsOffThread } from './scanner/off-thread.ts';
export type { ScanOptions } from './scanner/types.ts';
