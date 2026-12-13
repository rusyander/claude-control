import { describe, expect, it } from 'vitest';
import { BUDGET_SCOPE_SHAPE } from '@agentdeck/contracts/core/journal';
import { dlpSecretMask } from '../bootstrap/secret-mask.ts';
import { tokenScope, tokenLimit } from '../conductor/next/window.ts';
import { presetStep } from '../conductor/scenario/presets.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { CREATED, deps, openFresh } from './__fixtures__/journal-harness.ts';
import { maskData } from './line.ts';
import { readJournalLines } from './read-lines.ts';
import { resume, type LiveTask } from './resume.ts';

/**
 * Поле, по значению которого свёртка ищет запись (`budget.state.scope`), доходит до диска как есть, пока
 * значение — ровно названный вид (`JOURNAL_KEY_FIELDS`); маска секретов при этом не ослаблена: другое поле,
 * другой вид, значение с хвостом маскируются как прежде. Маска журнала — настоящая (`dlpSecretMask`).
 * Исходный сбой — `tokens:step:<id>` ложился `tokens:••••••` (ts-s-01, 23.11).
 */

const ID = newId();
const def = { ...presetStep('work', 'work', 'Работа', []), budget: { tokens: 100 } };

async function journalWith(scopes: string[], overrides: Parameters<typeof deps>[0] = {}) {
  const { task, dir, taskId } = await openFresh(
    undefined,
    deps({ mask: dlpSecretMask, ...overrides }),
  );
  task.append({ kind: 'task.created', actor: 'core', data: CREATED });
  for (const scope of scopes)
    task.append({ kind: 'budget.state', actor: 'core', data: { scope, spent: 10, limit: 200 } });
  return { task, dir, taskId };
}

/** Что легло на диск по каждому `budget.state`: область и число спрятанных мест строки. */
function written(dir: string, taskId: string) {
  return readJournalLines(dir, taskId)
    .lines.filter((l) => l.kind === 'budget.state')
    .map((l) => ({ scope: (l.data as { scope: string }).scope, masked: l.masked }));
}

describe('journal key fields through the real mask', () => {
  it('every scope shape of the budget row reaches the journal verbatim', async () => {
    const scopes = [tokenScope(ID), `step:${ID}`, `tokens:task:${ID}`, `tokens:session:${ID}`];
    const { task, dir, taskId } = await journalWith(scopes);
    task.close();
    expect(written(dir, taskId)).toEqual(scopes.map((scope) => ({ scope, masked: undefined })));
  });

  it('a value that is not exactly the shape is still masked', async () => {
    const scopes = [
      'tokens:step:hunter2!x9',
      `tokens:sk-ant-api03-${'a1b2c3d4e5'.repeat(3)}`,
      `tokens:step:${ID};password=hunter2!`,
      `tokens:step:${ID}x`,
      `TOKENS:STEP:${ID.toUpperCase()}`,
      `tokens:step:${ID.toUpperCase()}`,
    ];
    const { task, dir, taskId } = await journalWith(scopes);
    task.close();
    for (const row of written(dir, taskId)) {
      expect(row.masked, row.scope).toBeGreaterThan(0);
      expect(row.scope).toContain('••••••');
    }
  });

  it('the exemption is by field, not by text: the same value in another field stays masked', async () => {
    const { task, dir, taskId } = await journalWith([]);
    task.append({
      kind: 'signal',
      actor: 'core',
      data: {
        signal: 'x',
        severity: 'info',
        subject: task.taskId,
        detail: tokenScope(ID),
      },
    });
    task.close();
    const sig = readJournalLines(dir, taskId).lines.find((l) => l.kind === 'signal')!;
    expect(sig.masked).toBe(1);
    expect((sig.data as { detail: string }).detail).toBe('tokens:••••••');
  });

  it('maskData keeps only a TOP-LEVEL string of a named field; the same value elsewhere is masked', () => {
    const value = tokenScope(ID);
    const keep = { scope: BUDGET_SCOPE_SHAPE };
    const got = maskData(
      { scope: value, other: value, nested: { scope: value }, list: [value] },
      dlpSecretMask,
      keep,
    );
    expect(got.data).toEqual({
      scope: value,
      other: 'tokens:••••••',
      nested: { scope: 'tokens:••••••' },
      list: ['tokens:••••••'],
    });
    expect(got.count).toBe(3);
  });

  it('a journal written before the fix: the masked row is inert, one correct extension is read back', async () => {
    const old = await journalWith(['tokens:••••••'], { keyFields: {} });
    expect(old.task.state.budgets['tokens:••••••']).toBeDefined();
    old.task.close();
    // Прежний журнал: строка с область-пустышкой, предел берётся из сценария или выученного.
    const again = await resume(old.dir, old.taskId, deps({ mask: dlpSecretMask }));
    if (!again.ok) throw new Error(again.reason);
    const task: LiveTask = again.task;
    expect(tokenLimit(task.state, def, ID, undefined)).toBe(100);
    expect(tokenLimit(task.state, { ...def, budget: {} }, ID, 77)).toBe(77);
    task.append({
      kind: 'budget.state',
      actor: 'core',
      stepId: ID,
      data: { scope: tokenScope(ID), spent: 110, limit: 200 },
    });
    expect(tokenLimit(task.state, def, ID, undefined)).toBe(200);
    task.close();
  });
});
