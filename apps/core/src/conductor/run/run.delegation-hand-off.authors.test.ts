import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { ModelToolReply } from '@agentdeck/contracts/core/model-tools';
import type { PermissionAsk, RawToolCall } from '../../adapters/index.ts';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import { mapQwenPermission } from '../../adapters/qwen/permission.ts';
import { createToolEventTap } from '../../bootstrap/observer-wiring/tool-events.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { bindingOf } from '../model-tools/binding.ts';
import { handleModelTool } from '../model-tools/model-tools.ts';
import type { ModelToolDeps, SessionBinding } from '../model-tools/model-tools.types.ts';
import type { Stand } from './__fixtures__/run-harness.ts';
import {
  PIECE,
  runDelegation,
  STAND_REGISTRY,
  tierRows,
  type DelegateCli,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';

/**
 * Правка родителя во время передачи куска делегату (этап 18, P228, FIX3) на настоящем цикле
 * дирижёра: шаг-родитель держит копию, дочерний шаг передачи отдан делегату; пока он идёт, родитель
 * правит файл единицы вне путей передачи. Вызовы сессий журналятся НАСТОЯЩИМ краном `tool.event`
 * (`observer-wiring/tool-events.ts`) через сопоставление права CLI сессии — так же, как ядро пишет их
 * из потока сессии; подменён только разбор вывода CLI (его покрывают тесты переходников). Суд L2 и
 * выброс черновика — настоящие крючки проводки.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const PARENT_FILE = 'src/b.ts';
const PARENT_BODY = 'export const b = 1;\n';
const PARENT_LATE = 'export const b = 2;\n';
const CHILD_BODY = 'export const a = 3;\n';

const DEPS = {
  records: () => ({ unknown: 'no records on the stand' }),
  checkRegistry: () => ({ value: STAND_REGISTRY }),
  humanPolicy: () => ({}) as never,
} as unknown as ModelToolDeps;

type Map = (raw: RawToolCall) => PermissionAsk;

function liveStep(task: LiveTask, defId: string): SessionBinding | null {
  for (const [sessionId, sess] of Object.entries(task.state.sessions)) {
    const rec = task.state.steps[sess.stepId];
    if (!rec || rec.stepDefId !== defId || rec.round !== 0 || rec.state !== 'running') continue;
    if (sess.state === 'ended' || sess.state === 'lost') continue;
    const got = bindingOf(task, sessionId);
    if ('binding' in got) return got.binding;
  }
  return null;
}

async function bindingWhenLive(s: Stand, defId: string): Promise<SessionBinding> {
  await s.until((t) => liveStep(t, defId) !== null, 10_000);
  return liveStep(s.task, defId)!;
}

const tool = (s: Stand, b: SessionBinding, name: string, input: unknown) =>
  handleModelTool(s.task, b, name, input, DEPS) as ModelToolReply | Promise<ModelToolReply>;

const settled = (t: LiveTask): boolean =>
  Object.values(t.state.handOffs ?? {}).some((h) => h.settled !== null);

/** Сессии стенда, которые зовут инструменты: вызов идёт через кран `tool.event` с картой их CLI. */
interface Sessions {
  repo: string;
  parent: SessionBinding;
  child: SessionBinding;
  call(b: SessionBinding, name: string, input: unknown): void;
}

function sessionsOf(
  s: Stand,
  parent: SessionBinding,
  child: SessionBinding,
  childMap: Map,
): Sessions {
  const repo = s.task.state.created!.repos[0]!.path;
  const tap = createToolEventTap({
    sessionOf: (_t, b) => ({
      mapPermission: b.stepId === parent.stepId ? mapClaudePermission : childMap,
      cwd: repo,
    }),
    now: () => Date.now(),
  });
  let n = 0;
  return {
    repo,
    parent,
    child,
    call(b, name, input) {
      const toolUseId = `fix3-${(n += 1)}`;
      const meta = { inHistory: false };
      tap.onEvent(
        s.task,
        b,
        { type: 'tool.requested', toolUseId, name, input, cliInitiated: false },
        meta,
      );
      tap.onEvent(
        s.task,
        b,
        { type: 'tool.result', toolUseId, isError: false, cliInitiated: false },
        meta,
      );
    },
  };
}

interface Seen {
  view: unknown;
}

/**
 * Родитель передаёт кусок `src/a.ts`; пока делегат держит дочерний шаг (его правка куска уже на
 * диске), идёт сценарий `play` — вызовы и запись файлов обеих сессий; затем делегат и родитель
 * говорят «готово», исход читается `core_state` родителя.
 */
async function handOffWith(
  play: (x: Sessions) => void,
  opts: { delegateCli?: DelegateCli; childMap?: Map } = {},
): Promise<{ run: DelegationRun; seen: Seen }> {
  const seen: Seen = { view: null };
  const r = await runDelegation({
    unitRole: 'implement',
    unitPaths: [PIECE, PARENT_FILE],
    untilMs: 30_000,
    timeoutMs: 10_000,
    ...(opts.delegateCli ? { delegateCli: opts.delegateCli } : {}),
    model: { 'work:0': 'hold', 'hand-off-1:0': 'hold' },
    edits: { 'work:0': { [PARENT_FILE]: PARENT_BODY }, 'hand-off-1:0': { [PIECE]: CHILD_BODY } },
    drive: async (s) => {
      const parent = await bindingWhenLive(s, 'work');
      const opened = await tool(s, parent, 'hand_off', {
        what: 'set a to 3',
        paths: [PIECE],
        check: 'unit-tests',
      });
      if (!opened.ok) throw new Error(`hand_off refused: ${opened.code}`);
      const child = await bindingWhenLive(s, 'hand-off-1');
      const x = sessionsOf(s, parent, child, opts.childMap ?? mapClaudePermission);
      await s.until(() => readFileSync(join(x.repo, PIECE), 'utf8') === CHILD_BODY, 10_000);
      play(x);
      s.port.act(child.stepId, 'claim');
      await s.until(settled, 20_000);
      const state = await tool(s, parent, 'core_state', {});
      seen.view = state.ok ? (state.result as { handOffs?: unknown }).handOffs : state;
      s.port.act(parent.stepId, 'claim');
    },
  });
  return { run: r, seen };
}

/** Правка файла копии сессией: файл записан, вызов `Edit` с его путём прошёл через кран. */
function editAs(x: Sessions, b: SessionBinding, rel: string, body: string): void {
  writeFileSync(join(x.repo, rel), body);
  x.call(b, 'Edit', { file_path: join(x.repo, rel), old_string: 'x', new_string: 'y' });
}

const rows = (r: DelegationRun): string[] =>
  tierRows(r).map((t) => `${t.stepDefId}:${t.round}:${t.out.delegated ?? false}`);

const REDONE = ['work:0:false', 'hand-off-1:0:true', 'hand-off-1:1:false', 'review:0:false'];

/** Причины решения владения дочернего шага передачи (первая попытка). */
function ownershipOf(r: DelegationRun): { reasons: string[]; output: Record<string, unknown> } {
  const steps = r.stand.task.state.steps;
  const child = Object.keys(steps).find(
    (id) => steps[id]!.stepDefId === 'hand-off-1' && steps[id]!.round === 0,
  );
  const line = r
    .lines()
    .filter((l): l is JournalLine<'decision'> => l.kind === 'decision')
    .find((l) => l.data.class === 'ownership' && l.stepId === child)!;
  return { reasons: line.data.reasons, output: line.data.output as Record<string, unknown> };
}

describe('stage 18 FIX3: a parent edit during a delegated hand-off (P228)', () => {
  it('the parent edits its unit file while the delegate runs: not counted against the delegate, kept', async () => {
    const got = await handOffWith((x) => {
      x.call(x.child, 'Edit', { file_path: join(x.repo, PIECE), old_string: 'x', new_string: 'y' });
      editAs(x, x.parent, PARENT_FILE, PARENT_LATE);
    });
    run = got.run;
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual(['work:0:false', 'hand-off-1:0:true', 'review:0:false']);
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_LATE);
    expect(got.seen.view).toMatchObject([{ state: 'done', parentEditsReverted: [] }]);
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe(CHILD_BODY);
    const own = ownershipOf(run);
    expect(own.output).toMatchObject({ verdict: 'inside', outside: [], parentKept: [PARENT_FILE] });
    expect(own.reasons).toContain(
      `${PARENT_FILE}: written by the parent session during the hand-off — not the delegate's`,
    );
  }, 90_000);

  it('both edit the same file: the delegate is refused, the file goes back to the start, the parent is told', async () => {
    const got = await handOffWith((x) => {
      editAs(x, x.child, PIECE, CHILD_BODY);
      editAs(x, x.child, PARENT_FILE, 'export const b = 9;\n');
      editAs(x, x.parent, PARENT_FILE, PARENT_LATE);
    });
    run = got.run;
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual(REDONE);
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_BODY);
    // Родитель узнаёт об откате своей правки из `core_state`, который читает после исхода передачи.
    expect(got.seen.view).toMatchObject([{ state: 'done', parentEditsReverted: [PARENT_FILE] }]);
    expect(ownershipOf(run).reasons).toContain(
      `${PARENT_FILE}: written by the parent and by the delegate — rolled back with the draft, the parent edit is lost`,
    );
  }, 90_000);

  it('the delegate ran a shell command: the parent file has no provable author — refused, as before', async () => {
    const got = await handOffWith((x) => {
      editAs(x, x.child, PIECE, CHILD_BODY);
      x.call(x.child, 'Bash', { command: 'pnpm vitest run' });
      editAs(x, x.parent, PARENT_FILE, PARENT_LATE);
    });
    run = got.run;
    expect(rows(run)).toEqual(REDONE);
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_BODY);
    // Автор не доказан, но родитель файл правил: откат его правки назван родителю.
    expect(got.seen.view).toMatchObject([{ state: 'done', parentEditsReverted: [PARENT_FILE] }]);
    expect(ownershipOf(run).reasons).toContain(
      `${PARENT_FILE}: the parent wrote it, but the delegate made 1 call(s) with no known write target (Bash): author unknown`,
    );
  }, 90_000);

  it('the parent wrote the file through the shell: no known target — refused, as before', async () => {
    ({ run } = await handOffWith((x) => {
      editAs(x, x.child, PIECE, CHILD_BODY);
      writeFileSync(join(x.repo, PARENT_FILE), PARENT_LATE);
      x.call(x.parent, 'Bash', { command: `node gen.mjs ${PARENT_FILE}` });
    }));
    expect(rows(run)).toEqual(REDONE);
    expect(ownershipOf(run).reasons).toContain(
      `${PARENT_FILE}: no session wrote it with a known target (shell or untargeted tool): author unknown`,
    );
  }, 90_000);

  // Codex и ACP-переходники на своей модели стенда делегатом не идут (`compat` отказывает,
  // `run.delegation-clis.test.ts` S3): их сопоставление права проверяет `hand-off-authors.adapters.test.ts`.
  it('qwen delegate: its own edit attributes through the qwen mapper; an edit without a path leaves the parent file unknown', async () => {
    const qwen = {
      delegateCli: 'qwen' as const,
      childMap: (raw: RawToolCall) => mapQwenPermission(raw),
    };
    const kept = await handOffWith((x) => {
      x.call(x.child, 'edit', { file_path: join(x.repo, PIECE) });
      editAs(x, x.parent, PARENT_FILE, PARENT_LATE);
    }, qwen);
    run = kept.run;
    expect(rows(run)).toEqual(['work:0:false', 'hand-off-1:0:true', 'review:0:false']);
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_LATE);
    await run.stub.close();
    ({ run } = await handOffWith((x) => {
      x.call(x.child, 'edit', {});
      editAs(x, x.parent, PARENT_FILE, PARENT_LATE);
    }, qwen));
    expect(rows(run)).toEqual(REDONE);
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_BODY);
    expect(ownershipOf(run).reasons.some((r) => r.endsWith('(edit): author unknown'))).toBe(true);
  }, 150_000);
});
