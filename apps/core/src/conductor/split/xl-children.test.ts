import { describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import { mayBeXlParent } from './xl-children.ts';

/**
 * Кто может быть родителем детей XL: ведущая XL-задача с запущенным делением и без единиц деления.
 * XL с параллельными частями идёт единицами одной задачи (s13 ts-l-01) — порт её не читает.
 */

function task(over: {
  cls?: string;
  parentTaskId?: string;
  lead?: boolean;
  units?: Record<string, { splitId: string | null }>;
  splitState?: string;
}): LiveTask {
  return {
    state: {
      created: {
        ...(over.lead === false ? {} : { lead: { profile: 'p' } }),
        ...(over.parentTaskId ? { parentTaskId: over.parentTaskId } : {}),
      },
      lead: { taskClass: { class: over.cls ?? 'XL' } },
      splits: { s1: { state: over.splitState ?? 'accepted' } },
      units: over.units ?? { u0: { splitId: null } },
    },
  } as unknown as LiveTask;
}

describe('mayBeXlParent', () => {
  it('an XL lead task with a launched split and only unit 0 → may be a parent', () => {
    expect(mayBeXlParent(task({}))).toBe(true);
  });

  it('an XL task that made units of the split (in-task XL, parallel parts) → never a parent', () => {
    const units = { u0: { splitId: null }, u1: { splitId: 's1' }, u2: { splitId: 's1' } };
    expect(mayBeXlParent(task({ units }))).toBe(false);
  });

  it('not XL, a child, not a lead task, or a split not launched yet → not a parent', () => {
    expect(mayBeXlParent(task({ cls: 'L' }))).toBe(false);
    expect(mayBeXlParent(task({ parentTaskId: 'p' }))).toBe(false);
    expect(mayBeXlParent(task({ lead: false }))).toBe(false);
    expect(mayBeXlParent(task({ splitState: 'proposed' }))).toBe(false);
    expect(mayBeXlParent(task({ splitState: 'refused' }))).toBe(false);
  });
});
