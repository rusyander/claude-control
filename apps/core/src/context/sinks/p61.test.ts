import { describe, expect, it } from 'vitest';
import type { CheckAnswer } from '@agentdeck/contracts/core/records';
import {
  checkTool,
  modelCheck,
  type ModelCheckContext,
} from '../../conductor/checks/model-tool.ts';
import { unitDiff } from '../../conductor/model-tools/unit-diff.ts';
import { buildBrief } from '../brief/brief.ts';
import type { BriefPart } from '../brief/brief.types.ts';
import { reviewPack } from '../review-pack/review-pack.ts';
import { deltaOf } from '../sent/sent.ts';
import { maskSink } from './sinks.ts';

/**
 * P61 по выходам к модели: ключ из окружения, из файла копии и из вывода проверки не доходит ни
 * до брифа, ни до дельты, ни до пакета ревью, ни до выдержки проверки, ни до `unit_diff`. Один
 * набор посадок на все выходы — мутант «нет маски на одном выходе» краснит ровно свой случай.
 */

const ENV_SECRET = 'hunter2-session-pass'; // форма не узнаётся детектором — только по значению
const FILE_SECRET = `glpat-${'f'.repeat(20)}`;
const CHECK_SECRET = `sk-ant-${'c'.repeat(30)}`;
const SHA = 'e'.repeat(40);
const planted = `env ${ENV_SECRET} file ${FILE_SECRET} check ${CHECK_SECRET} commit ${SHA}`;
const known = [ENV_SECRET];

function noSecret(text: string): void {
  for (const s of [ENV_SECRET, FILE_SECRET, CHECK_SECRET]) expect(text).not.toContain(s);
  // Срез посреди ключа оставил бы узнаваемый хвост.
  expect(text).not.toContain('f'.repeat(12));
  expect(text).not.toContain('c'.repeat(12));
}

const part = (id: BriefPart['id'], text: string): BriefPart => ({ id, text, from: 'test' });

const ctx: ModelCheckContext = {
  taskId: '0192f000-0000-7000-8000-0000000000aa',
  stepId: '0192f000-0000-7000-8000-0000000000bb',
  project: 'p',
  copyDir: 'C:/copy',
  class: 'work',
  phase: 'mid-task',
  registryUnits: ['pkg'],
  changedUnits: ['pkg'],
  packageChecks: ['unit'],
  registryChecks: ['unit'],
  known,
};

describe('P61 — a planted secret never reaches a model sink', () => {
  it('brief', () => {
    const got = buildBrief([part('handoff', planted)], 'work', known);
    noSecret(got.text);
    expect(got.text).toContain(SHA);
  });

  it('delta', () => {
    const got = deltaOf({}, [part('handoff', planted)], 'work', known)!;
    noSecret(got.text);
    expect(got.text).toContain(SHA);
  });

  it('review pack', () => {
    const got = reviewPack({
      unitId: 'u1',
      baseRef: 'main',
      files: [{ path: '.env', added: 1, deleted: 0, binary: false, diff: `+${planted}` }],
      records: [{ checkId: 'unit', unit: `use ${FILE_SECRET}`, state: 'recorded', recordId: null }],
      known,
    });
    noSecret(got.text);
  });

  it('check excerpt (model tool `check`): reason, failing names, every unit, before the 4000 slice', async () => {
    const answer: CheckAnswer = {
      kind: 'ran',
      recordId: 'rec-1',
      checkRunId: '0192f000-0000-7000-8000-0000000000cc',
      verdict: { kind: 'fail', reason: 'red' },
      exit: 1,
      failing: [{ file: 'a.test.ts', name: `token ${CHECK_SECRET} leaked` }],
      note: `output: ${planted}`,
    };
    const reply = await modelCheck(
      {
        requestCheck: async () => answer,
        log: () => ({ unknown: 'no store' }),
      } as unknown as Parameters<typeof modelCheck>[0],
      { checkId: 'unit' },
      ctx,
    );
    expect(reply.verdict).toBe('fail');
    noSecret(reply.excerpt);
    noSecret(reply.reason ?? '');
    noSecret(JSON.stringify(reply.units));
  });

  // Журнал записи: 300 строк, ключи — в строках 152 (в окне чтения) и 290 (в хвосте).
  const logRows = Array.from({ length: 300 }, (_, n) =>
    n === 152 || n === 290 ? `row ${n} ${planted}` : `row ${n}`,
  );
  const logService = {
    requestCheck: async (): Promise<CheckAnswer> => ({
      kind: 'ran',
      recordId: 'rec-2',
      checkRunId: '0192f000-0000-7000-8000-0000000000cc',
      verdict: { kind: 'fail', reason: 'red' },
      exit: 1,
      failing: [],
    }),
    log: () => ({ value: `${logRows.join('\n')}\n` }),
  } as unknown as Parameters<typeof modelCheck>[0];

  it('check log tail (red unit, no failing names): masked before the cut, no file path in the reply', async () => {
    const reply = await modelCheck(logService, { checkId: 'unit' }, ctx);
    expect(reply.units[0]?.failing).toEqual([]);
    expect(reply.units[0]?.logTail).toContain('row 299');
    expect(reply.units[0]?.tailFrom).toBe(260);
    noSecret(reply.excerpt);
    noSecret(JSON.stringify(reply));
    expect(reply.excerpt).toContain('read on: check {"recordId":"rec-2","from":260}');
    expect(JSON.stringify(reply)).not.toMatch(/logPath|\.log\.gz/);
  });

  it('check {recordId, from}: the window starts at line K, is masked, and next is the line after it', async () => {
    const got = await checkTool(logService, { recordId: 'rec-2', from: 150 }, ctx);
    expect(got).toMatchObject({ recordId: 'rec-2', from: 150, next: 230 });
    if (!('text' in got)) throw new Error('window expected');
    expect(got.text.split('\n')[0]).toBe('row 150');
    expect(got.text.split('\n')).toHaveLength(80);
    expect(got.text).toContain('row 152 ');
    noSecret(JSON.stringify(got));
    const end = await checkTool(logService, { recordId: 'rec-2', from: 290 }, ctx);
    expect(end).toMatchObject({ from: 290, next: null });
    noSecret(JSON.stringify(end));
  });

  it('an unreadable log is refused with a reason that carries no store path, in the tail and in the read', async () => {
    const broken = {
      ...logService,
      log: () => ({
        unknown: String.raw`log of rec-2: ENOENT C:\repo\.git\agentdeck-verify\v2\logs\33\rec-2.log.gz`,
      }),
    } as unknown as Parameters<typeof modelCheck>[0];
    const run = await modelCheck(broken, { checkId: 'unit' }, ctx);
    expect(run.units[0]?.logTail).toBeNull();
    expect(run.excerpt).toContain('log unreadable: ');
    const read = await checkTool(broken, { recordId: 'rec-2' }, ctx);
    expect(read).toMatchObject({ verdict: 'no-verdict' });
    for (const text of [run.excerpt, JSON.stringify(run), JSON.stringify(read)]) {
      expect(text).not.toMatch(/\.git|agentdeck-verify|\.log\.gz/);
    }
  });

  it('unit_diff', async () => {
    const got = await unitDiff(
      { file: '.env' },
      {
        changed: async () => ({ value: ['.env'] }),
        diffOf: async () => ({ value: planted }),
        known,
      },
    );
    expect(got.ok).toBe(true);
    if (got.ok) noSecret(got.diff);
  });

  it('the env value shorter than 8 chars is left as a word (no eaten text)', () => {
    expect(maskSink('a short pw', 'brief', ['pw']).text).toBe('a short pw');
  });
});
