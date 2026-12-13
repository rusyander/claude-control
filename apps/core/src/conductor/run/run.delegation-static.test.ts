import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { CheckEntry, CheckRegistry } from '@agentdeck/contracts/core/records';
import {
  STATIC_NOT_RUN_SIGNAL,
  STATIC_RED_CODE,
} from '../../bootstrap/conductor-wiring/delegation-static.ts';
import {
  PIECE,
  runDelegation,
  tierRows,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';
import { STEP_RED_SIGNAL } from './red-reason.ts';

/**
 * Ступень L3 делегата (этап 18, WP4, P222) на настоящем цикле дирижёра: делегат оставляет ошибку
 * типов, которой не касается ни один тест. Ступень гонит статические проверки реестра копии (класс
 * `static`), суженные до тронутых единиц, через настоящий вход проверок ядра (очередь, хранилище
 * записей, суд, раннер) — проверка здесь настоящий `tsc` (typescript7) в репозитории стенда.
 * Красная — отказ шага и повтор на D (`delegated-failure`, P197); статического класса в реестре нет —
 * ступень названа «не прогнана», не пропущена молча. Модель — заглушка по HTTP, как у S1–S8.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const TSC = join(
  dirname(createRequire(import.meta.url).resolve('typescript7/package.json')),
  'bin',
  'tsc',
);
const TSCONFIG = `${JSON.stringify({
  compilerOptions: {
    strict: true,
    noEmit: true,
    types: [],
    module: 'nodenext',
    target: 'es2022',
    allowImportingTsExtensions: true,
  },
  include: ['.'],
})}\n`;
/** Единица `lib` с ошибкой типов уже в базе: ступень, не суженная до тронутых единиц, краснела бы. */
const BASE_FILES = {
  'src/tsconfig.json': TSCONFIG,
  'lib/tsconfig.json': TSCONFIG,
  'lib/b.ts': "export const b: number = 'base';\n",
};

const entry = (over: Partial<CheckEntry>): CheckEntry => ({
  id: 'unit-tests',
  class: 'test-runner',
  argv: ['vitest', 'run'],
  cwd: '',
  unit: 'package',
  requiredAt: ['publish'],
  baseDependent: false,
  inputs: [],
  envAllow: [],
  tools: [],
  artifacts: [],
  needs: [],
  source: 'detected',
  ...over,
});

/** Реестр копии: единицы названы каталогом (`{units}` → `tsc -p src`), проверка типов — `static`. */
function registry(withStatic: boolean): CheckRegistry {
  return {
    units: {
      src: { paths: ['src'], consumes: [] },
      lib: { paths: ['lib'], consumes: [] },
    },
    machinery: [],
    checks: [
      entry({}),
      ...(withStatic
        ? [entry({ id: 'types', class: 'static', argv: [process.execPath, TSC, '-p', '{units}'] })]
        : []),
    ],
    rejected: [],
  };
}

const TYPE_ERROR = "export const a: number = 'two';\n";
const CLEAN = 'export const a: number = 2;\n';

const signals = (r: DelegationRun, name: string): { subject: string; detail: string }[] =>
  r.lines().flatMap((l) => {
    if (l.kind !== 'signal') return [];
    const d = (l as JournalLine<'signal'>).data;
    return d.signal === name ? [{ subject: d.subject, detail: d.detail }] : [];
  });

/** Запрошенные проверки по шагам: вид шага, круг, id проверки, единица. */
const checksAsked = (r: DelegationRun): string[] =>
  r.lines().flatMap((l) => {
    if (l.kind !== 'check.requested' || !l.stepId) return [];
    const d = (l as JournalLine<'check.requested'>).data;
    const step = r.stand.task.state.steps[l.stepId];
    return [`${step?.stepDefId}:${step?.round}:${d.checkId}@${d.unit}`];
  });

describe('stage 18 WP4: L3 static rung on the delegate edit (P222)', () => {
  it('a delegate type error no test touches is caught by the static check: step refused, redo on D', async () => {
    run = await runDelegation({
      staticChecks: true,
      baseFiles: BASE_FILES,
      registry: registry(true),
      untilMs: 60_000,
      timeoutMs: 30_000,
      edits: { 'work:0': { [PIECE]: TYPE_ERROR }, 'work:1': { [PIECE]: CLEAN } },
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(tierRows(run).map((t) => `${t.stepDefId}:${t.round}`)).toEqual([
      'work:0',
      'work:1',
      'review:0',
    ]);
    expect(tierRows(run)[0]?.out.delegated).toBe(true);
    expect(tierRows(run)[1]?.out).toMatchObject({
      delegated: false,
      cause: { why: 'delegated-failure' },
    });
    // Красный вердикт ступени назван: проверка, единица и строка компилятора.
    const red = signals(run, STEP_RED_SIGNAL);
    expect(red.map((s) => s.subject)).toEqual([STATIC_RED_CODE]);
    expect(red[0]?.detail).toContain('types@src');
    expect(red[0]?.detail).toContain('TS2322');
    // Суженная ступень: только тронутая единица `src`, не `lib` с ошибкой базы; повтор на D её не гонит.
    expect(checksAsked(run)).toEqual(['work:0:types@src']);
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe(CLEAN);
  }, 120_000);

  it('a clean delegate edit passes the static check of the touched unit only: accepted', async () => {
    run = await runDelegation({
      staticChecks: true,
      baseFiles: BASE_FILES,
      registry: registry(true),
      untilMs: 60_000,
      timeoutMs: 30_000,
      edits: { 'work:0': { [PIECE]: CLEAN } },
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(
      tierRows(run).map((t) => `${t.stepDefId}:${t.round}:${t.out.delegated ?? false}`),
    ).toEqual(['work:0:true', 'review:0:false']);
    expect(checksAsked(run)).toEqual(['work:0:types@src']);
    expect(signals(run, STEP_RED_SIGNAL)).toEqual([]);
    expect(signals(run, STATIC_NOT_RUN_SIGNAL)).toEqual([]);
  }, 120_000);

  it('a copy registry without a static class: the rung is named not run, never silently skipped', async () => {
    run = await runDelegation({
      staticChecks: true,
      baseFiles: BASE_FILES,
      registry: registry(false),
      untilMs: 60_000,
      timeoutMs: 30_000,
      edits: { 'work:0': { [PIECE]: TYPE_ERROR } },
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(
      tierRows(run).map((t) => `${t.stepDefId}:${t.round}:${t.out.delegated ?? false}`),
    ).toEqual(['work:0:true', 'review:0:false']);
    expect(checksAsked(run)).toEqual([]);
    expect(signals(run, STATIC_NOT_RUN_SIGNAL)).toEqual([
      { subject: 'L3', detail: 'not run: no static check in the copy registry' },
    ]);
  }, 120_000);
});
