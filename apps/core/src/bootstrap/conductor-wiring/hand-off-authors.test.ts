import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { currentOs } from '../../platform/os-kind.ts';
import { authorsJournal } from './__fixtures__/authors-journal.ts';
import {
  attributeOutside,
  attributionReasons,
  authorsOf,
  isCoreNonWritingTool,
  NO_RECORDED_CALL,
  previousAttemptOf,
} from './hand-off-authors.ts';

/**
 * Авторство правок шага передачи (P228, FIX3) по строкам `tool.event`, которые пишет настоящий кран
 * наблюдателя: файл вне путей передачи — родителя, только если родитель правил его с известной целью,
 * делегат его не правил и не делал вызовов с неизвестной целью записи. Иначе — за делегатом.
 */

const OS = currentOs();
const F = 'src/b.ts';
const G = 'tools/other.ts';

async function judged(play: (j: Awaited<ReturnType<typeof authorsJournal>>) => void) {
  const j = await authorsJournal();
  play(j);
  const authors = authorsOf(j.lines(), j.window());
  return { j, authors, a: attributeOutside([F, G], j.cwd, authors, OS) };
}

describe('stage 18 FIX3: write attribution of a delegated hand-off child (P228)', () => {
  it('a parent Edit made while the child runs is the parent’s; a delegate Edit is the delegate’s', async () => {
    const { authors, a } = await judged((j) => {
      const d = j.startDelegate();
      j.call(j.parent, 'Edit', { file_path: j.abs(F), old_string: 'a', new_string: 'b' });
      j.call(d, 'Write', { file_path: j.abs(G), content: 'x' });
    });
    expect(authors.blind).toEqual([]);
    expect(a.kept).toEqual([F]);
    expect(a.counted).toEqual([{ path: G, why: 'delegate' }]);
    expect(attributionReasons(a, authors)).toEqual([
      `${F}: written by the parent session during the hand-off — not the delegate's`,
    ]);
  });

  it('written by both: mixed, counted against the delegate, the reason says the parent edit is lost', async () => {
    const { authors, a } = await judged((j) => {
      const d = j.startDelegate();
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
      j.call(d, 'Edit', { file_path: j.abs(F) });
    });
    expect(a.kept).toEqual([]);
    expect(a.counted).toEqual([
      { path: F, why: 'mixed' },
      { path: G, why: 'unattributed' },
    ]);
    expect(attributionReasons(a, authors)[0]).toContain('the parent edit is lost');
  });

  it('a delegate shell call that may write makes the parent file unknown; a provable read does not', async () => {
    const blind = await judged((j) => {
      const d = j.startDelegate();
      j.call(d, 'Bash', { command: 'pnpm vitest run' });
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
    });
    expect(blind.authors.blind).toEqual(['Bash']);
    expect(blind.a.counted[0]).toEqual({ path: F, why: 'blind' });
    expect(attributionReasons(blind.a, blind.authors)[0]).toBe(
      `${F}: the parent wrote it, but the delegate made 1 call(s) with no known write target (Bash): author unknown`,
    );
    const read = await judged((j) => {
      const d = j.startDelegate();
      j.call(d, 'Bash', { command: 'cat src/a.ts' });
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
    });
    expect(read.authors.blind).toEqual([]);
    expect(read.a.kept).toEqual([F]);
  });

  it('the core tools (step_done, check, …) do not blind the delegate; browse, foreign MCP and a subagent do', async () => {
    const core = await judged((j) => {
      const d = j.startDelegate();
      j.call(d, 'mcp__agentdeck__check', { name: 'unit-tests' });
      j.call(d, 'mcp__agentdeck__core_state', {});
      j.start(d, 'mcp__agentdeck__step_done', {});
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
    });
    expect(core.authors.blind).toEqual([]);
    expect(core.a.kept).toEqual([F]);
    const other = await judged((j) => {
      const d = j.startDelegate();
      j.call(d, 'mcp__agentdeck__browse_open', { url: 'http://x' });
      j.call(d, 'mcp__fs__write', { path: 'x' });
      j.call(d, 'Task', { subagent_type: 'general-purpose', prompt: 'p' });
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
    });
    expect(other.authors.blind).toEqual(['mcp__agentdeck__browse_open', 'mcp__fs__write', 'Task']);
    expect(other.a.kept).toEqual([]);
  });

  it('a delegate call started and not ended blinds; no recorded delegate call at all blinds', async () => {
    const open = await judged((j) => {
      const d = j.startDelegate();
      j.start(d, 'Edit', { file_path: j.abs(G) });
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
    });
    expect(open.authors.blind).toEqual(['Edit']);
    const silent = await judged((j) => {
      j.startDelegate();
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
    });
    expect(silent.authors.blind).toEqual([NO_RECORDED_CALL]);
    expect(silent.a.counted[0]).toEqual({ path: F, why: 'blind' });
  });

  it('errors and denials: a failed parent edit proves nothing, a failed delegate edit counts, a denied call did not run', async () => {
    const { authors, a } = await judged((j) => {
      const d = j.startDelegate();
      j.call(j.parent, 'Edit', { file_path: j.abs(F) }, true);
      j.call(d, 'Edit', { file_path: j.abs(G) }, true);
      j.deny(d, 'Bash', { command: 'rm -rf src' });
    });
    expect(authors.parent.size).toBe(0);
    expect(authors.blind).toEqual([]);
    expect(a.counted).toEqual([
      { path: F, why: 'unattributed' },
      { path: G, why: 'delegate' },
    ]);
  });

  it('the window starts at the attempt start: a parent edit before it is not attribution', async () => {
    const { a } = await judged((j) => {
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
      const d = j.startDelegate();
      j.call(d, 'Read', { file_path: j.abs(F) });
    });
    expect(a.counted[0]).toEqual({ path: F, why: 'unattributed' });
  });

  it('a masked or out-of-line delegate row blinds (its target cannot be matched)', async () => {
    const j = await authorsJournal();
    const d = j.startDelegate();
    j.call(j.parent, 'Edit', { file_path: j.abs(F) });
    const w = j.window();
    const lines = j.lines();
    const row = (extra: Record<string, unknown>): JournalLine =>
      ({
        seq: w.fromSeq + 100,
        kind: 'tool.event',
        stepId: d.stepId,
        data: {
          sessionId: d.sessionId,
          toolUseId: 'm',
          tool: 'Edit',
          effectClass: 'edit',
          target: 'x',
        },
        ...extra,
      }) as unknown as JournalLine;
    expect(authorsOf([...lines, row({ masked: 1 })], w).blind).toEqual(['Edit']);
    expect(authorsOf([...lines, row({ data: null })], w).blind).toEqual(['<unreadable line>']);
  });

  it('core tool names are matched by server and tool, not by a tail alone', () => {
    expect(isCoreNonWritingTool('mcp__agentdeck__check')).toBe(true);
    expect(isCoreNonWritingTool('agentdeck_step_done')).toBe(true);
    expect(isCoreNonWritingTool('mcp__agentdeck__browse_open')).toBe(false);
    expect(isCoreNonWritingTool('mcp__evil__check')).toBe(false);
    expect(isCoreNonWritingTool('agentdeckcheck')).toBe(false);
    expect(isCoreNonWritingTool('check')).toBe(false);
  });

  it('a foreign server whose name only contains the core server is not the core (F-34)', () => {
    for (const name of [
      'mcp__agentdeck-fs__check',
      'mcp__myagentdeck__check',
      'mcp__evil__agentdeck__check',
      'mcp__evil__agentdeck_check',
      'mcp__agentdeck_evil__hand_off',
      'mcp__agentdeck-atlassian__check',
    ])
      expect(isCoreNonWritingTool(name), name).toBe(false);
    expect(isCoreNonWritingTool('mcp.agentdeck.hand_off')).toBe(true);
  });

  it('a delegate call to a foreign server named like the core blinds the parent file (F-35)', async () => {
    const { authors, a } = await judged((j) => {
      const d = j.startDelegate();
      j.call(j.parent, 'Edit', { file_path: j.abs(F) });
      j.call(d, 'mcp__agentdeck-fs__check', {});
    });
    expect(authors.blind).toEqual(['mcp__agentdeck-fs__check']);
    expect(a.kept).toEqual([]);
    expect(a.counted[0]).toEqual({ path: F, why: 'blind' });
  });

  it('macOS folds case like the ownership judge: a delegate writing Src/B.ts and a parent src/b.ts is mixed (F-36)', () => {
    const authors = {
      parent: new Set(['/copy/src/b.ts']),
      delegate: new Set(['/copy/Src/B.ts']),
      blind: [],
    };
    const a = attributeOutside(['src/b.ts'], '/copy', authors, 'darwin');
    expect(a.kept).toEqual([]);
    expect(a.counted).toEqual([{ path: 'src/b.ts', why: 'mixed' }]);
    const linux = attributeOutside(['src/b.ts'], '/copy', authors, 'linux');
    // Linux различает регистр: два разных файла, правка родителя остаётся родителю.
    expect(linux.kept).toEqual(['src/b.ts']);
  });

  it('Windows folds case too, on any host: a delegate writing Src/B.ts and a parent src/b.ts is mixed (F-219)', () => {
    const authors = {
      parent: new Set(['C:\\copy\\src\\b.ts']),
      delegate: new Set(['C:\\copy\\Src\\B.ts']),
      blind: [],
    };
    const win = attributeOutside(['src/b.ts'], 'C:\\copy', authors, 'win32');
    expect(win.kept).toEqual([]);
    expect(win.counted).toEqual([{ path: 'src/b.ts', why: 'mixed' }]);
    // Тот же случай по-POSIX-ски: регистр различается, файлы разные.
    const posix = {
      parent: new Set(['/copy/src/b.ts']),
      delegate: new Set(['/copy/Src/B.ts']),
      blind: [],
    };
    expect(attributeOutside(['src/b.ts'], '/copy', posix, 'linux').kept).toEqual(['src/b.ts']);
  });

  it('the delegated attempt of a redo is the previous round of the same hand-off def and unit', () => {
    const rec = (unitId: string, stepDefId: string, round: number) =>
      ({ unitId, stepDefId, round, startedSeq: 1 }) as never;
    const state = {
      steps: {
        parent: rec('u1', 'work', 0),
        other: rec('u2', 'hand-off', 0),
        attempt: rec('u1', 'hand-off', 0),
        redo: rec('u1', 'hand-off', 1),
      },
    };
    expect(previousAttemptOf(state, 'u1', 'hand-off', 1)).toBe('attempt');
    expect(previousAttemptOf(state, 'u1', 'hand-off', 0)).toBeNull();
    expect(previousAttemptOf(state, 'u3', 'hand-off', 1)).toBeNull();
  });
});
