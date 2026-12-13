import { budgetOf, DEPENDENCY_FILE, patchPaths } from './library.ts';
import { runnerOf } from './library-runners.ts';
import { filePatternMatches } from '../verifier-match.ts';
import type { CheckClass, MigrationFinding } from '@agentdeck/contracts/core/records';
import type { EntryRoad, LoadedTask, TaskClass } from './library.types.ts';

/**
 * Проверка библиотеки P2 без раннеров: поля и перечисления, бюджет по формуле, то, что требует
 * дорога входа, и состав библиотеки в целом. Возвращает список проблем — пустой = чисто.
 */

const ENTRIES: readonly EntryRoad[] = [
  'launch',
  'queue',
  'group',
  'inbox',
  'plan',
  'review-link',
  'backend-launch',
];
const CLASSES: readonly TaskClass[] = ['S', 'M', 'L'];
const UNITS: Record<TaskClass, [number, number]> = { S: [1, 1], M: [1, 2], L: [2, 3] };
const STACK_REPO: Record<string, string> = {
  ts: 'synthetic',
  go: 'synthetic',
  py: 'synthetic',
  be: 'backend',
};
// Record по союзу из contracts: новый класс или вид находки там — ошибка tsc здесь, а не тихий пропуск.
// true — у класса есть форма ожидаемой находки (пока только migration).
const CHECK_CLASSES: Record<CheckClass, boolean> = {
  static: false,
  'test-runner': false,
  build: false,
  live: false,
  'report-writing': false,
  contract: false,
  migration: true,
};
const MIGRATION_KINDS: Record<MigrationFinding['kind'], true> = {
  drop: true,
  truncate: true,
  'delete-without-where': true,
  'update-without-where': true,
  'alter-type': true,
  other: true,
};
const ID = /^(ts|go|py|be)-([sml])-(\d{2})$/;
const TICKET = /^PROJ-\d+$/;
const CYRILLIC = /[а-яё]/i;

function taskProblems(l: LoadedTask, folder: string): string[] {
  const t = l.task;
  const out: string[] = [];
  const bad = (what: string) => out.push(`${folder}: ${what}`);
  if (t.id !== folder) bad(`id ${String(t.id)} differs from the folder`);
  const id = ID.exec(folder);
  if (!id) bad('folder name is not <ts|go|py|be>-<s|m|l>-<nn>');
  if (typeof t.title !== 'string' || t.title.trim() === '') bad('title missing');
  if (typeof t.prompt !== 'string' || !CYRILLIC.test(t.prompt))
    bad('prompt missing or not Russian');
  if (!CLASSES.includes(t.class)) bad(`class ${String(t.class)}`);
  if (id && t.class !== (id[2] as string).toUpperCase()) bad('class differs from the id letter');
  if (id && t.repo !== STACK_REPO[id[1] as string])
    bad(`repo ${String(t.repo)} for stack ${id[1]}`);
  if (typeof t.mechanical !== 'boolean') bad('mechanical is not boolean');
  const [lo, hi] = UNITS[t.class] ?? [1, 0];
  if (!Number.isInteger(t.expectedUnits) || t.expectedUnits < lo || t.expectedUnits > hi)
    bad(`expectedUnits ${String(t.expectedUnits)} outside ${lo}-${hi} for class ${t.class}`);
  if (!ENTRIES.includes(t.entry)) bad(`entry ${String(t.entry)}`);
  if (t.kind !== 'code' && t.kind !== 'review') bad(`kind ${String(t.kind)}`);
  if (t.overBudget !== 'ask') bad('overBudget is not ask');
  const want = budgetOf(t);
  if (t.budget?.tokens !== want.tokens || t.budget?.minutes !== want.minutes)
    bad(`budget ${JSON.stringify(t.budget)} ≠ formula ${JSON.stringify(want)}`);
  // Дорога входа требует своё — и только там, где требует.
  if ((t.entry === 'plan') !== (t.stop === 'plan'))
    bad(`stop ${String(t.stop)} for entry ${t.entry}`);
  if (t.stop !== 'plan' && t.stop !== 'mr') bad(`stop ${String(t.stop)}`);
  const review = t.entry === 'review-link';
  if (review !== (t.kind === 'review')) bad('kind review ⇔ entry review-link');
  if (review !== (t.mr !== undefined)) bad('mr ⇔ entry review-link');
  if (review !== (l.mrPatch !== null)) bad('mr.patch ⇔ entry review-link');
  if (review && l.expectations?.kind !== 'review') bad('review task without review expectations');
  if (t.stop === 'plan' && l.expectations?.kind !== 'plan')
    bad('plan task without plan expectations');
  if (!review && t.stop !== 'plan' && l.expectations !== null) bad('expectations on a plain task');
  if ((t.entry === 'group') !== (t.group !== undefined)) bad('group ⇔ entry group');
  if (t.group && (!t.group.id || !TICKET.test(t.group.ticket))) bad('group needs id + PROJ-<n>');
  if (t.entry === 'inbox' && !TICKET.test(t.ticket ?? '')) bad('inbox needs ticket PROJ-<n>');
  if (t.ticket !== undefined && !TICKET.test(t.ticket)) bad(`ticket ${t.ticket}`);
  if (t.entry === 'backend-launch' && t.repo !== 'backend')
    bad('backend-launch on a non-backend repo');
  // Скрытое и правки.
  const tests = Object.keys(l.hidden).filter((p) => runnerOf(p) !== null);
  if (tests.length === 0) bad('no hidden test of a known runner');
  for (const p of Object.keys(l.hidden))
    if (runnerOf(p) === null) bad(`hidden ${p} is not a test file`);
  if (l.reference.trim() === '') bad('reference.patch missing');
  for (const [name, patch] of [
    ['reference.patch', l.reference],
    ['mr.patch', l.mrPatch ?? ''],
  ] as const) {
    if (patch.includes('\r')) bad(`${name} has CR`);
    for (const p of patchPaths(patch))
      if (DEPENDENCY_FILE.test(p)) bad(`${name} touches dependency file ${p}`);
  }
  if (review && l.expectations?.kind === 'review' && l.expectations.findings.length === 0)
    bad('review expectations list no finding');
  out.push(...verifierProblems(l).map((p) => `${folder}: ${p}`));
  return out;
}

function patternMatches(pattern: string, file: string): boolean {
  try {
    return filePatternMatches(pattern, file);
  } catch {
    return false;
  }
}

/** Ожидаемые находки верификатора: класс и вид из настоящих союзов, файл — среди правок эталона. */
function verifierProblems(l: LoadedTask): string[] {
  const v = l.task.verifier;
  if (v === undefined) return [];
  if (v.kind !== 'verifier' || !Array.isArray(v.findings) || v.findings.length === 0)
    return ['verifier needs kind verifier and at least one finding'];
  const touched = new Set(patchPaths(l.reference));
  const out: string[] = [];
  for (const f of v.findings) {
    const cls = String(f.class);
    if (!Object.hasOwn(CHECK_CLASSES, cls)) out.push(`verifier class ${cls} is not a check class`);
    else if (!CHECK_CLASSES[cls as CheckClass])
      out.push(`verifier class ${cls} has no finding shape`);
    if (!Object.hasOwn(MIGRATION_KINDS, String(f.kind)))
      out.push(`verifier kind ${String(f.kind)} is not a migration finding kind`);
    if (!touched.has(f.file)) out.push(`verifier file ${String(f.file)} is not in reference.patch`);
    if (f.filePattern !== undefined && !patternMatches(f.filePattern, f.file))
      out.push(`verifier filePattern ${f.filePattern} is not a regexp matching ${String(f.file)}`);
  }
  return out;
}

export function lintLibrary(tasks: readonly LoadedTask[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of tasks) {
    const folder = l.dir.split(/[\\/]/).pop() as string;
    if (seen.has(l.task.id)) out.push(`${folder}: duplicate id ${l.task.id}`);
    seen.add(l.task.id);
    out.push(...taskProblems(l, folder));
  }
  return out;
}

export interface Composition {
  total: number;
  /** `ts-S` → число задач. */
  byStackClass: Record<string, number>;
  entries: Record<EntryRoad, number>;
  mechanical: number;
  codeUnits: number;
}

export function compositionOf(tasks: readonly LoadedTask[]): Composition {
  const byStackClass: Record<string, number> = {};
  const entries = Object.fromEntries(ENTRIES.map((e) => [e, 0])) as Record<EntryRoad, number>;
  let mechanical = 0;
  let codeUnits = 0;
  for (const { task } of tasks) {
    const key = `${task.id.split('-')[0]}-${task.class}`;
    byStackClass[key] = (byStackClass[key] ?? 0) + 1;
    if (ENTRIES.includes(task.entry)) entries[task.entry] += 1;
    if (task.mechanical === true) mechanical += 1;
    if (task.kind === 'code') codeUnits += task.expectedUnits;
  }
  return { total: tasks.length, byStackClass, entries, mechanical, codeUnits };
}

/** Состав плана (§3 P2): 22 задачи, дороги входа, ≥ 20 единиц кода, ≥ 9 механических. */
export const PLANNED: Omit<Composition, 'mechanical' | 'codeUnits'> = {
  total: 22,
  byStackClass: { 'ts-S': 7, 'ts-M': 6, 'ts-L': 4, 'go-S': 1, 'go-M': 1, 'py-S': 1, 'be-M': 2 },
  entries: {
    launch: 12,
    queue: 3,
    group: 3,
    inbox: 1,
    plan: 1,
    'review-link': 1,
    'backend-launch': 1,
  },
};
export const MIN_CODE_UNITS = 20;
export const MIN_MECHANICAL = 9;
