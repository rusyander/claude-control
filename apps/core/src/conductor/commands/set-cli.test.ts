import { afterEach, describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from './__fixtures__/command-env.ts';
import {
  API_KEY,
  envelope,
  homeTask,
  HUMAN_PROOF,
  LOGIN,
  QWEN,
} from '../scenario/__fixtures__/scenario-harness.ts';

/**
 * W3-17a: `set-cli` судит переходник судом совместимости РАНЬШЕ набора. Без контура набор задачи —
 * маршруты входа CLI, и у aider/continue (`gateless.ts`, `cliLogin: false`) их нет: прежде команда
 * отказывала «вне набора», и человек не видел, что CLI без судьи ядра. Реестр переходников — тот
 * же, что даёт загрузка (`boot-api.ts` → `adapterOf`), возможности — настоящие.
 */

const open: LiveTask[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
});

const registry = createAdapterRegistry();
const env = () => ({ ...commandEnv(), adapterOf: (id: string) => registry.get(id) });

async function task() {
  const got = await homeTask({ allowedRoutes: [API_KEY, LOGIN, QWEN], modelCeiling: null });
  open.push(got.task);
  return got.task;
}

const setCli = (t: LiveTask, adapter: string) =>
  processCommand(
    t,
    envelope(t, 'set-cli', { scope: 'task', scopeId: t.taskId, adapter, timing: 'now' }),
    HUMAN_PROOF,
    env(),
  );

describe('set-cli: compat court before the allowed set (W3-17a)', () => {
  it.each(['aider', 'continue'])(
    '%s outside the set → refused no_core_hook (court code), no override line',
    async (cli) => {
      const t = await task();
      const got = await setCli(t, cli);
      expect(got).toMatchObject({ status: 'rejected', code: 'no_core_hook' });
      if (got.status === 'rejected')
        expect(got.reason).toBe(
          `compat refused: no_core_hook — ${cli} has neither a pre-tool hook nor a deny overlay`,
        );
      expect(t.state.overrides).toEqual([]);
      const lines = readJournalLines(t.dir, t.taskId).lines;
      expect(lines.filter((l) => l.kind === 'command.rejected').map((l) => l.data)).toEqual([
        expect.objectContaining({ code: 'no_core_hook' }),
      ]);
    },
  );

  it('codex passes the court (pre-tool hook) but sits outside the set → still outside-allowed-set', async () => {
    const t = await task();
    expect(registry.get('codex')?.caps.preToolHooks).toBe(true);
    const got = await setCli(t, 'codex');
    expect(got).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
    expect(t.state.overrides).toEqual([]);
  });

  it('qwen passes the court and is in the set → applied', async () => {
    const t = await task();
    const got = await setCli(t, 'qwen');
    expect(got).toMatchObject({ status: 'applied', outcome: { adapter: 'qwen' } });
  });

  it('no adapter port (tests, older wiring) → only the set judges, as before', async () => {
    const t = await task();
    const got = await processCommand(
      t,
      envelope(t, 'set-cli', { scope: 'task', scopeId: t.taskId, adapter: 'aider', timing: 'now' }),
      HUMAN_PROOF,
      commandEnv(),
    );
    expect(got).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
  });
});

describe('stage 18: set-cli mode (G8) — pin or default provider', () => {
  const setMode = (t: LiveTask, adapter: string, mode: 'pin' | 'default') =>
    processCommand(
      t,
      envelope(t, 'set-cli', { scope: 'task', scopeId: t.taskId, adapter, timing: 'now', mode }),
      HUMAN_PROOF,
      env(),
    );
  const fields = (t: LiveTask) => t.state.overrides.map((o) => [o.field, o.value]);

  it('mode default writes a defaultAdapter row, not an adapter pin', async () => {
    const t = await task();
    const got = await setMode(t, 'qwen', 'default');
    expect(got).toMatchObject({ status: 'applied' });
    expect(fields(t)).toEqual([['defaultAdapter', 'qwen']]);
  });

  it('mode pin (and no mode) writes the adapter pin as before', async () => {
    const t = await task();
    expect(await setMode(t, 'qwen', 'pin')).toMatchObject({ status: 'applied' });
    expect(fields(t)).toEqual([['adapter', 'qwen']]);
  });

  it('mode default for a CLI outside the allowed set is refused by name, no override line', async () => {
    const t = await task();
    const got = await setMode(t, 'codex', 'default');
    expect(got).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
    if (got.status === 'rejected')
      expect(got.reason).toBe(
        'adapter codex is not in the allowed set: it cannot be the default provider',
      );
    expect(t.state.overrides).toEqual([]);
  });

  it('F-115 mode default for a CLI whose only triples name roles is refused: no triple could lead a step', async () => {
    const got = await homeTask({
      allowedRoutes: [LOGIN, { ...QWEN, roles: ['mechanical' as const] }],
      modelCeiling: null,
    });
    open.push(got.task);
    const refused = await setMode(got.task, 'qwen', 'default');
    expect(refused).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
    if (refused.status === 'rejected')
      expect(refused.reason).toContain('every triple of it names roles');
    expect(got.task.state.overrides).toEqual([]);
    // Тройка без `roles` у того же CLI — D можно.
    const ok = await homeTask({
      allowedRoutes: [LOGIN, { ...QWEN, roles: ['mechanical' as const] }, QWEN],
      modelCeiling: null,
    });
    open.push(ok.task);
    expect(await setMode(ok.task, 'qwen', 'default')).toMatchObject({ status: 'applied' });
  });
});

describe('F-35: set-cli default under a required contour judges the set by the new D', () => {
  const CLAUDE = {
    adapter: 'claude',
    route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
    modelPattern: '*',
  };
  const QWEN_LOGIN = {
    adapter: 'qwen',
    route: { kind: 'cli-login' as const, id: 'cli-login:qwen' },
    modelPattern: '*',
  };
  const QWEN_DELEGATE = {
    adapter: 'qwen',
    route: { kind: 'local' as const, id: 'local:own' },
    modelPattern: '*',
    roles: ['mechanical' as const],
  };
  const contour = { mode: 'required', gateway: 'up', contourId: 'c1' } as unknown as ContourPolicy;
  const run = async (withContour: boolean) => {
    const got = await homeTask({
      allowedRoutes: [CLAUDE, QWEN_LOGIN, QWEN_DELEGATE],
      defaultAdapter: 'claude',
      modelCeiling: null,
    });
    open.push(got.task);
    const result = await processCommand(
      got.task,
      envelope(got.task, 'set-cli', {
        scope: 'task',
        scopeId: got.task.taskId,
        adapter: 'qwen',
        timing: 'now',
        mode: 'default',
      }),
      HUMAN_PROOF,
      {
        ...env(),
        routes: () => ({ routeOf: () => undefined, ...(withContour ? { contour } : {}) }),
      },
    );
    return { result, task: got.task };
  };

  it.each([false, true])(
    'contour=%s: the default provider moves to qwen, the row is written',
    async (c) => {
      const { result, task: t } = await run(c);
      expect(result).toMatchObject({ status: 'applied' });
      expect(t.state.overrides.map((o) => [o.field, o.value])).toEqual([
        ['defaultAdapter', 'qwen'],
      ]);
    },
  );
});

describe('F-65: set-cli default after plan fusion candidates ran', () => {
  const D_LOGIN = {
    adapter: 'claude',
    route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
    modelPattern: '*',
  };
  const planner = (adapter: string) => ({
    adapter,
    route: { kind: 'cli-login' as const, id: `cli-login:${adapter}` },
    modelPattern: '*',
    roles: ['plan' as const],
  });
  const fusionTask = async (candidateRan: boolean) => {
    const got = await homeTask({
      // Вход codex с моделью `gpt-lead` без ролей — ведущий; его же тройка `*` с ролью `plan` — кандидат.
      allowedRoutes: [
        D_LOGIN,
        {
          ...D_LOGIN,
          adapter: 'codex',
          route: { kind: 'cli-login', id: 'cli-login:codex' },
          modelPattern: 'gpt-lead',
        },
        planner('codex'),
        planner('qwen'),
      ],
      defaultAdapter: 'claude',
      modelCeiling: null,
      lead: { profile: 'balanced', fusion: true },
    });
    open.push(got.task);
    if (candidateRan)
      (got.task.state.steps as Record<string, unknown>)['s1'] = {
        stepDefId: 'plan-fusion-1',
        state: 'done',
        unitId: 'u0',
        stepKind: 'plan',
      };
    return got.task;
  };
  const setDefault = (t: LiveTask, adapter: string, scope: 'task' | 'unit' = 'task') =>
    processCommand(
      t,
      envelope(t, 'set-cli', {
        scope,
        scopeId: scope === 'task' ? t.taskId : 'u0',
        adapter,
        timing: 'now',
        mode: 'default',
      }),
      HUMAN_PROOF,
      env(),
    );

  it('a candidate ran and the new D would drop a planner from the slots → refused by name, no row', async () => {
    const t = await fusionTask(true);
    const got = await setDefault(t, 'codex');
    expect(got).toMatchObject({ status: 'rejected', code: 'state-conflict' });
    if (got.status === 'rejected') expect(got.reason).toMatch(/slots C1–C3/);
    expect(t.state.overrides).toEqual([]);
  });

  it('no candidate ran yet → the default provider moves, as before', async () => {
    const t = await fusionTask(false);
    const got = await setDefault(t, 'codex');
    expect(got, JSON.stringify(got)).toMatchObject({ status: 'applied' });
  });

  it('a candidate ran but the new D leaves the slots as they are → applied', async () => {
    const t = await fusionTask(true);
    expect(await setDefault(t, 'claude')).toMatchObject({ status: 'applied' });
  });
});
