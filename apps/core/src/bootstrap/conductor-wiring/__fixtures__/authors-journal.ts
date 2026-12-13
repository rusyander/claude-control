import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { AdapterEvent, PermissionAsk, RawToolCall } from '../../../adapters/index.ts';
import { mapClaudePermission } from '../../../adapters/claude/permission.ts';
import { seedSession } from '../../../conductor/model-tools/__fixtures__/seed.ts';
import { bindingOf } from '../../../conductor/model-tools/binding.ts';
import type { SessionBinding } from '../../../conductor/model-tools/model-tools.types.ts';
import { createTaskRegistry } from '../../../conductor/tasks.ts';
import { CREATED, deps, tempDir } from '../../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { createToolEventTap } from '../../observer-wiring/tool-events.ts';
import { authorWindowOf, type AuthorWindow } from '../hand-off-authors.ts';

/**
 * Журнал задачи с шагом родителя и попыткой делегата одной единицы; вызовы сессий идут через
 * НАСТОЯЩИЙ кран `tool.event` (`observer-wiring/tool-events.ts`) с сопоставлением права того CLI,
 * который делает вызов, — так же, как ядро пишет их из потока сессии.
 */

type PermissionMapper = (raw: RawToolCall) => PermissionAsk;

export interface AuthorsJournal {
  task: LiveTask;
  cwd: string;
  parent: SessionBinding;
  /** Открыть попытку делегата (строка `step.started` — начало окна) с сопоставлением её CLI. */
  startDelegate(map?: PermissionMapper): SessionBinding;
  /** Вызов сессии до конца: `tool.requested` → `tool.result`. */
  call(b: SessionBinding, name: string, input: unknown, isError?: boolean): void;
  /** Только начало вызова (вызов идёт или потерян). */
  start(b: SessionBinding, name: string, input: unknown): void;
  /** Отказ CLI (`ask` с `denied`). */
  deny(b: SessionBinding, name: string, input: unknown): void;
  lines(): JournalLine[];
  window(): AuthorWindow;
  abs(rel: string): string;
}

export async function authorsJournal(
  parentMap: PermissionMapper = mapClaudePermission,
): Promise<AuthorsJournal> {
  const registry = createTaskRegistry(tempDir('authors-'), deps());
  const task = await registry.create(CREATED);
  const cwd = tempDir('authors-copy-');
  const maps = new Map<string, PermissionMapper>();
  const bind = (sessionId: string): SessionBinding => {
    const got = bindingOf(task, sessionId);
    if (!('binding' in got)) throw new Error(got.reason);
    return got.binding;
  };
  const seeded = seedSession(task, { stepKind: 'work' });
  maps.set(seeded.sessionId, parentMap);
  const parent = bind(seeded.sessionId);
  let delegate: SessionBinding | null = null;
  let clock = 1_000;
  const tap = createToolEventTap({
    sessionOf: (_t, b) => ({ mapPermission: maps.get(b.sessionId) ?? mapClaudePermission, cwd }),
    now: () => (clock += 10),
  });
  let n = 0;
  const emit = (b: SessionBinding, event: AdapterEvent) =>
    tap.onEvent(task, b, event, { inHistory: false });
  const requested = (b: SessionBinding, name: string, input: unknown): string => {
    const id = `call-${(n += 1)}`;
    emit(b, { type: 'tool.requested', toolUseId: id, name, input, cliInitiated: false });
    return id;
  };
  return {
    task,
    cwd,
    parent,
    startDelegate(map = mapClaudePermission) {
      const s = seedSession(task, { stepKind: 'work', unitId: parent.unitId });
      maps.set(s.sessionId, map);
      delegate = bind(s.sessionId);
      return delegate;
    },
    call(b, name, input, isError = false) {
      const id = requested(b, name, input);
      emit(b, { type: 'tool.result', toolUseId: id, isError, cliInitiated: false });
    },
    start(b, name, input) {
      requested(b, name, input);
    },
    deny(b, name, input) {
      const id = requested(b, name, input);
      const ask = (maps.get(b.sessionId) ?? mapClaudePermission)({
        tool: name,
        input: input as Record<string, unknown>,
      });
      emit(b, { type: 'ask', toolUseId: id, ask, denied: true });
    },
    lines: () => readJournalLines(task.dir, task.taskId).lines,
    window() {
      if (!delegate) throw new Error('no delegate attempt');
      const w = authorWindowOf(task.state, parent.stepId, delegate.stepId);
      if (!w) throw new Error('attempt not in the fold');
      return w;
    },
    abs: (rel) => join(cwd, rel),
  };
}
