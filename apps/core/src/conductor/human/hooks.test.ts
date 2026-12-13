import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FinalReport } from '@agentdeck/contracts/core/report';
import { describe, expect, it } from 'vitest';
import { humanHooks } from '../../bootstrap/conductor-wiring/human.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { readChangedBetween } from '../../platform/git/history.ts';
import type { statusSnapshot, StatusSnapshot } from '../../platform/git/status.ts';
import { SEED_HUMAN_POLICY } from '../model-tools/__fixtures__/seed.ts';
import type { StepCtx } from '../run/run.types.ts';
import { readHumanLedger } from './ledger.ts';
import { raiseHumanPoint } from './raise.ts';

/**
 * Крючки зоны E на конце задачи (P96, F10): сначала уход за вопросами (вопрос без шага снят) и
 * уборка с чтением назад, потом отчёт — остатки отчёта говорят о том, что осталось ПОСЛЕ уборки.
 * Повтор крючка (крах после отчёта) второго отчёта не пишет.
 */

describe('human hooks at task end', () => {
  it('P96 task end withdraws step-less asks, releases own resources, then writes the report once', async () => {
    const { task, taskId } = await openFresh();
    const dir = mkdtempSync(join(tmpdir(), 'adk-end-'));
    const rid = newId();
    task.append({
      kind: 'resource.created',
      actor: 'core',
      data: { rid, kind: 'tmpdir', owner: 'core', release: 'task-end', ref: dir },
    });
    const asked = raiseHumanPoint(
      task,
      {
        source: 'launch',
        stepId: null,
        sessionId: null,
        action: null,
        point: 10,
        dedupe: null,
        question: 'launch?',
        options: ['yes'],
        recommendation: 'yes',
        blocking: true,
      },
      { policy: SEED_HUMAN_POLICY },
    );
    if (asked.kind !== 'asked') throw new Error(asked.kind);
    const hooks = humanHooks({ registry: { live: () => task }, note: () => {} } as never);
    await hooks.onTaskEnd!(taskId, 'ended');
    await hooks.onTaskEnd!(taskId, 'ended');
    expect(existsSync(dir)).toBe(false);
    expect(readHumanLedger(task).asks[asked.askId]?.state).toBe('withdrawn');
    const lines = readJournalLines(task.dir, task.taskId).lines;
    const reports = lines.filter((l) => l.kind === 'report.final');
    expect(reports).toHaveLength(1);
    const sha = (reports[0]?.data as { report: { sha256: string } }).report.sha256;
    const body = JSON.parse(
      readFileSync(join(task.dir, 'artifacts', `${sha}.json`), 'utf8'),
    ) as FinalReport;
    expect(body.residuals).toEqual([]);
    task.close();
  });
});

/**
 * Композиция коммитов финальной проверки двигает HEAD копии уже ПОСЛЕ снимка `postStep` (rr-l-01
 * #4953): своя запись ядра идёт в скобке `beforeCoreWrite`/`afterCoreWrite` — сдвиг самой записи
 * становится основой, всё, что сдвинулось до неё (правка человека за сбор проверок, real6 🟡1), копится
 * и названо следующей сверкой («HEAD moved … do not revert» только о чужом).
 */
describe('external edits after a core step (rr-l-01 #4953)', () => {
  type Copy = {
    head: string;
    entries?: StatusSnapshot['entries'];
    unread?: boolean;
    /** Пути, различающиеся между головой до записи и после; `'unread'` — история не прочитана. */
    committed?: string[] | 'unread';
  };
  const stepOf = (copyDir: string, taskId: string): StepCtx =>
    ({ taskId, unitId: newId(), repoKey: 'r1', copyDir, stepId: newId(), round: 0 }) as StepCtx;
  const entry = (stamp: string) => ({ xy: '??', mtimeMs: 1, size: 1, stamp });

  async function open(copy: Copy) {
    const { task, taskId } = await openFresh();
    const status = (async () =>
      copy.unread
        ? { unknown: 'index.lock' }
        : {
            value: { head: copy.head, entries: copy.entries ?? {} },
          }) as unknown as typeof statusSnapshot;
    const changedBetween = (async () =>
      copy.committed === 'unread'
        ? { unknown: 'bad object' }
        : { value: copy.committed ?? [] }) as unknown as typeof readChangedBetween;
    const hooks = humanHooks({ registry: { live: () => task }, note: () => {} } as never, {
      status,
      changedBetween,
    });
    const files = () =>
      readJournalLines(task.dir, task.taskId)
        .lines.filter((l) => l.kind === 'copy.changed-externally')
        .map((l) => (l.data as { files: string[] }).files);
    return { task, hooks, s: stepOf('copy', taskId), files };
  }

  it("HEAD moved by the core's compose between postStep and the next model step is not reported", async () => {
    const copy: Copy = { head: 'aaaa' };
    const { task, hooks, s, files } = await open(copy);
    await hooks.postStep!(s, null);
    // Композиция финальной проверки переписала сообщения коммитов: HEAD другой, правок человека нет.
    await hooks.beforeCoreWrite!(s);
    copy.head = 'bbbb';
    await hooks.afterCoreWrite!(s);
    const got = await hooks.preStep!(s);
    expect(got.sections).toEqual([]);
    expect(files()).toEqual([]);
    task.close();
  });

  it('a HEAD move made by the human after the core step is still reported', async () => {
    const copy: Copy = { head: 'aaaa' };
    const { task, hooks, s, files } = await open(copy);
    await hooks.postStep!(s, null);
    await hooks.beforeCoreWrite!(s);
    await hooks.afterCoreWrite!(s);
    copy.head = 'cccc';
    const got = await hooks.preStep!(s);
    expect(got.sections.map((x) => x.id)).toEqual(['external-edits']);
    expect(got.sections[0]?.text).toContain('HEAD moved');
    expect(files()).toEqual([['HEAD']]);
    task.close();
  });

  it('a human commit and edit made before the own write are named, the own write after them is not', async () => {
    const copy: Copy = { head: 'aaaa' };
    const { task, hooks, s, files } = await open(copy);
    await hooks.postStep!(s, null);
    // Сбор проверок идёт минутами: человек коммитит и правит файл.
    copy.head = 'h111';
    copy.entries = { 'src/x.ts': entry('sha256:human') };
    await hooks.beforeCoreWrite!(s);
    // Композиция: несохранённое ушло в коммит, сообщение переписано.
    copy.head = 'c222';
    copy.entries = {};
    await hooks.afterCoreWrite!(s);
    const got = await hooks.preStep!(s);
    expect(got.sections[0]?.text).toContain('- HEAD moved\n- src/x.ts');
    expect(files()).toEqual([['HEAD', 'src/x.ts']]);
    // Названное не повторяется следующей сверкой.
    expect((await hooks.preStep!(s)).sections).toEqual([]);
    task.close();
  });

  it('a nested own write is part of the outer one: nothing it moved is named', async () => {
    const copy: Copy = { head: 'aaaa' };
    const { task, hooks, s, files } = await open(copy);
    await hooks.postStep!(s, null);
    await hooks.beforeCoreWrite!(s);
    copy.head = 'bbbb';
    await hooks.beforeCoreWrite!(s);
    copy.head = 'cccc';
    await hooks.afterCoreWrite!(s);
    copy.head = 'dddd';
    await hooks.afterCoreWrite!(s);
    expect((await hooks.preStep!(s)).sections).toEqual([]);
    expect(files()).toEqual([]);
    task.close();
  });

  it('status unread before the own write: the write is named rather than absorbed', async () => {
    const copy: Copy = { head: 'aaaa' };
    const { task, hooks, s, files } = await open(copy);
    await hooks.postStep!(s, null);
    copy.unread = true;
    await hooks.beforeCoreWrite!(s);
    copy.unread = false;
    copy.head = 'bbbb';
    await hooks.afterCoreWrite!(s);
    expect((await hooks.preStep!(s)).sections[0]?.text).toContain('HEAD moved');
    expect(files()).toEqual([['HEAD']]);
    task.close();
  });

  it('edits carried over an own write survive an unread step reconcile and are named by the next one', async () => {
    const copy: Copy = { head: 'aaaa' };
    const { task, hooks, s, files } = await open(copy);
    await hooks.postStep!(s, null);
    copy.entries = { 'b.txt': entry('sha256:human') };
    await hooks.beforeCoreWrite!(s);
    copy.entries = {};
    copy.head = 'bbbb';
    await hooks.afterCoreWrite!(s);
    copy.unread = true;
    expect((await hooks.preStep!(s)).sections[0]?.text).toContain('Could not read the copy status');
    copy.unread = false;
    expect((await hooks.preStep!(s)).sections[0]?.text).toContain('- b.txt');
    expect(files()).toEqual([['b.txt']]);
    task.close();
  });

  describe('a human edit made DURING a commit-dirty own write (real6 🔵1)', () => {
    const COMMIT = 'commit-dirty' as const;

    it('a path the composition commit added that was clean before it is named, the promised dirty path is not', async () => {
      const copy: Copy = { head: 'aaaa' };
      const { task, hooks, s, files } = await open(copy);
      // Сессия оставила `own.txt` несохранённым: он уже в снимке конца шага.
      copy.entries = { 'own.txt': entry('sha256:own') };
      await hooks.postStep!(s, null);
      await hooks.beforeCoreWrite!(s, COMMIT);
      // Хук проекта на коммит идёт минуты: человек правит `late.txt`, `git add -A` берёт и его.
      copy.head = 'bbbb';
      copy.entries = {};
      copy.committed = ['own.txt', 'late.txt'];
      await hooks.afterCoreWrite!(s, COMMIT);
      const got = await hooks.preStep!(s);
      expect(got.sections[0]?.text).toContain('- late.txt');
      expect(got.sections[0]?.text).not.toContain('own.txt');
      expect(got.sections[0]?.text).not.toContain('HEAD moved');
      expect(files()).toEqual([['late.txt']]);
      task.close();
    });

    it('an edit that landed after `git add -A` stays dirty and is named; the promised dirty path stays silent', async () => {
      const copy: Copy = { head: 'aaaa' };
      const { task, hooks, s, files } = await open(copy);
      // Сессия оставила `own.txt` несохранённым: он уже в снимке конца шага.
      copy.entries = { 'own.txt': entry('sha256:own') };
      await hooks.postStep!(s, null);
      await hooks.beforeCoreWrite!(s, COMMIT);
      copy.head = 'bbbb';
      copy.committed = ['own.txt'];
      copy.entries = { 'after-add.txt': entry('sha256:human') };
      await hooks.afterCoreWrite!(s, COMMIT);
      expect((await hooks.preStep!(s)).sections[0]?.text).toContain('- after-add.txt');
      expect(files()).toEqual([['after-add.txt']]);
      task.close();
    });

    it('a write that commits exactly what was dirty names nothing, the commit message rewrite included', async () => {
      const copy: Copy = { head: 'aaaa' };
      const { task, hooks, s, files } = await open(copy);
      // Сессия оставила `own.txt` несохранённым: он уже в снимке конца шага.
      copy.entries = { 'own.txt': entry('sha256:own') };
      await hooks.postStep!(s, null);
      await hooks.beforeCoreWrite!(s, COMMIT);
      copy.head = 'bbbb';
      copy.entries = {};
      copy.committed = ['own.txt'];
      await hooks.afterCoreWrite!(s, COMMIT);
      expect((await hooks.preStep!(s)).sections).toEqual([]);
      expect(files()).toEqual([]);
      task.close();
    });

    it('a write with no promise (rebase onto the base) names none of the paths it brought in', async () => {
      const copy: Copy = { head: 'aaaa' };
      const { task, hooks, s, files } = await open(copy);
      await hooks.postStep!(s, null);
      await hooks.beforeCoreWrite!(s);
      copy.head = 'bbbb';
      copy.committed = ['from-server.txt'];
      await hooks.afterCoreWrite!(s);
      expect((await hooks.preStep!(s)).sections).toEqual([]);
      expect(files()).toEqual([]);
      task.close();
    });

    it('a nested write with no promise inside a commit-dirty one drops the promise of the outer one', async () => {
      const copy: Copy = { head: 'aaaa' };
      const { task, hooks, s, files } = await open(copy);
      await hooks.postStep!(s, null);
      await hooks.beforeCoreWrite!(s, COMMIT);
      await hooks.beforeCoreWrite!(s);
      copy.head = 'bbbb';
      copy.committed = ['from-server.txt'];
      await hooks.afterCoreWrite!(s);
      await hooks.afterCoreWrite!(s, COMMIT);
      expect((await hooks.preStep!(s)).sections).toEqual([]);
      expect(files()).toEqual([]);
      task.close();
    });

    it('history unreadable after the write: HEAD is named rather than the edit lost', async () => {
      const copy: Copy = { head: 'aaaa' };
      const { task, hooks, s, files } = await open(copy);
      await hooks.postStep!(s, null);
      await hooks.beforeCoreWrite!(s, COMMIT);
      copy.head = 'bbbb';
      copy.committed = 'unread';
      await hooks.afterCoreWrite!(s, COMMIT);
      expect((await hooks.preStep!(s)).sections[0]?.text).toContain('HEAD moved');
      expect(files()).toEqual([['HEAD']]);
      task.close();
    });
  });
});
