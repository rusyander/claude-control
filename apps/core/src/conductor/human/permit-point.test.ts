import type { CommandEnvelope } from '@agentdeck/contracts/core/commands';
import { describe, expect, it } from 'vitest';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import type { CommandProof } from '../../policy/authority/authority.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { SDK_PERMIT_CODEC } from '../../adapters/sdk-stream/permit-codec.ts';
import { answerHookCall } from '../../api/session-hook.ts';
import { dlpSecretMask } from '../../bootstrap/secret-mask.ts';
import {
  CREATED,
  deps as journalDeps,
  openFresh,
  tempDir,
} from '../../journal/__fixtures__/journal-harness.ts';
import { sha256OfText } from '../../journal/line.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { createPendingPermits } from '../../policy/permit/pending.ts';
import type { PermitContext } from '../../policy/permit/permit.types.ts';
import { seedSession } from '../model-tools/__fixtures__/seed.ts';
import { bindingOf } from '../model-tools/binding.ts';
import type { PermitCallDeps } from '../model-tools/model-tools.types.ts';
import { answerPermitCall } from '../model-tools/permit-call.ts';
import { readHumanLedger } from './ledger.ts';
import { raiseHumanPoint } from './raise.ts';

/**
 * P130 (06 §Session permissions, G15): отказ права с пунктом человека (3 — источник адреса
 * сервиса, 5 — правка под `grantRequired`) поднимает этот пункт — `human.asked`, шаг ждёт — один
 * раз на ждущий запрос; повтор того же вызова и повтор ответа права нового вопроса не дают. Грант
 * человека открывает правку посреди шага, обеими дорогами.
 */

function context(copyRoot: string): PermitContext {
  return {
    copyRoot,
    ownedPaths: ['**'],
    deny: { paths: [], commands: [], mcpTools: [], tools: [] },
    platformPaths: [tempDir('home-')],
    endpointSources: [`${copyRoot}/.env.prod`],
    grantRequired: [{ globs: ['migrations/**'], ops: ['edit'] }],
    grants: [],
  };
}

/**
 * Журнал с маской секретов загрузки (`dlpSecretMask`), как у живого ядра: ключ вопроса проходит
 * через неё при записи, а сравнивается с вычисленным заново. Без маски тест не видел, что 32 hex
 * ключа ложились «••••••» и повтор вызова поднимал новый вопрос (живая проверка защиты, 20.11).
 */
async function setup() {
  const { task } = await openFresh(undefined, journalDeps({ mask: dlpSecretMask }));
  const seeded = seedSession(task, { stepKind: 'work' });
  const bound = bindingOf(task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  const gate = createPendingPermits({ selfToolNames: ['mcp__agentdeck-permit__approve'] });
  const deps: PermitCallDeps = {
    gate,
    codec: SDK_PERMIT_CODEC,
    mapPermission: mapClaudePermission,
    context: context(tempDir('copy-')),
    settleMs: 80,
  };
  const pending = (toolUseId: string, name: string) =>
    gate.observe(seeded.sessionId, { type: 'tool.requested', toolUseId, name, input: {} } as never);
  return { task, b: bound.binding, deps, pending, ...seeded };
}

function asks(task: LiveTask) {
  return readJournalLines(task.dir, task.taskId)
    .lines.filter((l) => l.kind === 'human.asked')
    .map((l) => l.data as { point: number; source: string; dedupe: string | null });
}

const edit = (file: string) => ({ tool: 'Edit', input: { file_path: file } });

describe('P130 permit deny with a human point', () => {
  it('P130 hook road: a grant-required edit raises item 5 once and the step waits; the same call again raises none', async () => {
    const s = await setup();
    const first = answerHookCall(s.task, s.b, edit('migrations/1.sql'), s.deps);
    expect(first.allow).toBe(false);
    expect(asks(s.task)).toMatchObject([{ point: 5, source: 'permit' }]);
    expect(s.task.state.steps[s.stepId]?.state).toBe('waiting-human');
    answerHookCall(s.task, s.b, edit('migrations/1.sql'), s.deps);
    answerHookCall(s.task, s.b, edit('./migrations/1.sql'), s.deps);
    expect(asks(s.task)).toHaveLength(1);
    // Другая цель под тем же замком — другой ждущий запрос, свой вопрос.
    answerHookCall(s.task, s.b, edit('migrations/2.sql'), s.deps);
    expect(asks(s.task)).toHaveLength(2);
    s.task.close();
  });

  it('P130 permit road: the deny raises item 5; a replayed permit answer is forged and raises none', async () => {
    const s = await setup();
    s.pending('toolu_g', 'Edit');
    const raw = {
      tool_name: 'Edit',
      input: { file_path: 'migrations/1.sql' },
      tool_use_id: 'toolu_g',
    };
    const first = await answerPermitCall(s.task, s.b, raw, s.deps);
    expect(first).toMatchObject({ kind: 'decided', allow: false });
    const replay = await answerPermitCall(s.task, s.b, raw, s.deps);
    expect(replay.kind).toBe('forged');
    expect(asks(s.task)).toMatchObject([{ point: 5, source: 'permit' }]);
    s.task.close();
  });

  it('P130 an endpoint-source read raises item 3; a deny without a point raises nothing', async () => {
    const s = await setup();
    const read = answerHookCall(
      s.task,
      s.b,
      { tool: 'Read', input: { file_path: '.env.prod' } },
      s.deps,
    );
    expect(read.allow).toBe(false);
    expect(asks(s.task)).toMatchObject([{ point: 3, source: 'permit' }]);
    const outside = answerHookCall(s.task, s.b, edit('../outside.ts'), s.deps);
    expect(outside.allow).toBe(false);
    expect(asks(s.task)).toHaveLength(1);
    s.task.close();
  });

  it('a grant given mid-step opens the edit on both roads, only for the project of the unit', async () => {
    const s = await setup();
    const give = (project: string) =>
      s.task.append({
        kind: 'grant.given',
        actor: 'core',
        data: { cmdId: newId(), project, globs: ['migrations/**'], ops: ['edit'] },
      });
    give('other-repo');
    expect(answerHookCall(s.task, s.b, edit('migrations/1.sql'), s.deps).allow).toBe(false);
    give('r1');
    expect(answerHookCall(s.task, s.b, edit('migrations/1.sql'), s.deps).allow).toBe(true);
    s.pending('toolu_ok', 'Edit');
    const viaPermit = await answerPermitCall(
      s.task,
      s.b,
      { tool_name: 'Edit', input: { file_path: 'migrations/3.sql' }, tool_use_id: 'toolu_ok' },
      s.deps,
    );
    expect(viaPermit).toMatchObject({ kind: 'decided', allow: true });
    s.task.close();
  });
});

/**
 * Повтор модели после ответа человека (этап 10, G5): тот же ключ `dedupe` — тот же вопрос. Ждущий
 * вопрос переиспользуется (ни строки, ни нового уведомления — пересылка панели шлёт по строке
 * `human.asked`), отвеченный решает повтор записанным ответом: «отказать» — отказ без вопроса,
 * «разрешить»/«грант» — этот же вызов этого же шага проходит. Раньше каждый повтор после ответа
 * поднимал НОВЫЙ `human.asked` с тем же ключом, и человека спрашивали снова.
 */
describe('a model retry after the human answered reuses the ask by its dedupe key', () => {
  const proof = async (): Promise<CommandProof> => ({
    token: 'core',
    nonce: 'valid',
    peer: 'clear',
    signature: 'absent',
  });

  async function answer(s: Awaited<ReturnType<typeof setup>>, askId: string, text: string) {
    const out = await processCommand(
      s.task,
      {
        cmdId: newId(),
        kind: 'answer',
        target: { taskId: s.task.taskId },
        fields: { askId, answer: text },
        proof: {},
      } as CommandEnvelope,
      proof,
      commandEnv(),
    );
    expect(out).toMatchObject({ status: 'applied' });
  }

  async function asked(file = 'migrations/1.sql') {
    const s = await setup();
    s.task.append({ kind: 'task.created', actor: 'core', data: CREATED });
    expect(answerHookCall(s.task, s.b, edit(file), s.deps).allow).toBe(false);
    const askId = readJournalLines(s.task.dir, s.task.taskId).lines.find(
      (l) => l.kind === 'human.asked',
    )?.data as { askId: string } | undefined;
    if (!askId) throw new Error('no ask raised');
    return { s, askId: askId.askId };
  }

  it('a pending ask: the retry on both roads writes no new human.asked', async () => {
    const { s } = await asked();
    expect(answerHookCall(s.task, s.b, edit('migrations/1.sql'), s.deps).allow).toBe(false);
    s.pending('toolu_r1', 'Edit');
    const viaPermit = await answerPermitCall(
      s.task,
      s.b,
      { tool_name: 'Edit', input: { file_path: 'migrations/1.sql' }, tool_use_id: 'toolu_r1' },
      s.deps,
    );
    expect(viaPermit).toMatchObject({ kind: 'decided', allow: false });
    expect(asks(s.task)).toHaveLength(1);
    s.task.close();
  });

  it('answered «refuse»: the retry is refused with the stored answer, nobody is asked again', async () => {
    const { s, askId } = await asked();
    await answer(s, askId, 'refuse');
    const hook = answerHookCall(s.task, s.b, edit('migrations/1.sql'), s.deps);
    expect(hook.allow).toBe(false);
    expect(asks(s.task)).toHaveLength(1);
    expect(hook.reason).toContain(askId);
    s.pending('toolu_r2', 'Edit');
    const viaPermit = await answerPermitCall(
      s.task,
      s.b,
      { tool_name: 'Edit', input: { file_path: './migrations/1.sql' }, tool_use_id: 'toolu_r2' },
      s.deps,
    );
    expect(viaPermit).toMatchObject({ kind: 'decided', allow: false });
    expect(asks(s.task)).toHaveLength(1);
    // Шаг не встаёт ждать второй раз: ответ уже есть.
    expect(s.task.state.steps[s.stepId]?.state).toBe('running');
    s.task.close();
  });

  it('answered «grant»: the same call of the same step passes; another target still asks', async () => {
    const { s, askId } = await asked();
    await answer(s, askId, 'grant');
    const hook = answerHookCall(s.task, s.b, edit('migrations/1.sql'), s.deps);
    expect(asks(s.task)).toHaveLength(1);
    expect(hook).toMatchObject({ allow: true });
    expect(hook.reason).toContain(askId);
    expect(asks(s.task)).toHaveLength(1);
    expect(answerHookCall(s.task, s.b, edit('migrations/2.sql'), s.deps).allow).toBe(false);
    expect(asks(s.task)).toHaveLength(2);
    s.task.close();
  });

  /**
   * Защита бэкенда проекта (`guard-hold.ts`): узнанная команда держится пунктом 3, ключ — хеш
   * всего вызова с папкой. «Разрешить» — ОДИН запуск: следующий вызов этого id проходит на обеих
   * дорогах (хук, затем сервер права — один вызов Claude), следующий такой же вызов — новый вопрос.
   */
  function guardSetup(s: Awaited<ReturnType<typeof setup>>) {
    s.task.append({ kind: 'task.created', actor: 'core', data: CREATED });
    return {
      ...s.deps,
      context: { ...s.deps.context, backendGuard: () => ({ prodMarkers: ['db.prod.internal'] }) },
    };
  }
  const bash = (text: string, toolUseId: string, cwd = 'C:/infra/staging') => ({
    tool: 'Bash',
    input: { command: text },
    toolUseId,
    cwd,
  });
  const lastAskId = (s: Awaited<ReturnType<typeof setup>>) =>
    (
      readJournalLines(s.task.dir, s.task.taskId)
        .lines.filter((l) => l.kind === 'human.asked')
        .at(-1)?.data as { askId: string }
    ).askId;

  it('a guarded exec on the hook road is held as point 3 with the guard; «allow» opens ONE run on both roads; the next identical call and a different command each raise a NEW ask', async () => {
    const s = await setup();
    const deps = guardSetup(s);
    const command = 'psql -h db.prod.internal -c "select 1"';
    const held = answerHookCall(s.task, s.b, bash(command, 'toolu_1'), deps);
    expect(held.allow).toBe(false);
    expect(held.reason).toMatch(/^project backend guard: prod-target — db\.prod\.internal/);
    const lines = readJournalLines(s.task.dir, s.task.taskId).lines;
    const decision = lines.find(
      (l) => l.kind === 'decision' && (l.data as { class: string }).class === 'permit',
    );
    expect((decision?.data as { output: unknown }).output).toMatchObject({
      code: 'backend-guard',
      humanPoint: 3,
      road: 'hook',
      guard: {
        rule: 'prod-target',
        match: 'db.prod.internal',
        hits: [{ rule: 'prod-target', match: 'db.prod.internal' }],
        call: command,
        cwd: 'C:/infra/staging',
      },
    });
    expect(asks(s.task)).toMatchObject([{ point: 3, source: 'permit' }]);
    expect(asks(s.task)[0]?.dedupe).toMatch(/:3:exec:guard:[0-9a-f]{64}$/);
    // Модель повторяет вызов, пока человек не ответил: вопрос тот же, второго нет.
    expect(answerHookCall(s.task, s.b, bash(command, 'toolu_1b'), deps).allow).toBe(false);
    expect(asks(s.task)).toHaveLength(1);
    expect(s.task.state.steps[s.stepId]?.state).toBe('waiting-human');
    const askId = lastAskId(s);
    await answer(s, askId, 'allow');

    // Один запуск: хук пропускает вызов toolu_2, сервер права — ТОТ ЖЕ вызов toolu_2.
    const again = answerHookCall(s.task, s.b, bash(command, 'toolu_2'), deps);
    expect(again).toMatchObject({ allow: true });
    expect(again.reason).toContain(askId);
    s.pending('toolu_2', 'Bash');
    const viaPermit = await answerPermitCall(
      s.task,
      s.b,
      { tool_name: 'Bash', input: { command }, tool_use_id: 'toolu_2' },
      deps,
    );
    expect(viaPermit).toMatchObject({ kind: 'decided', allow: true });
    expect(asks(s.task)).toHaveLength(1);

    // Следующий такой же вызов — разрешение израсходовано: новый вопрос.
    expect(answerHookCall(s.task, s.b, bash(command, 'toolu_3'), deps).allow).toBe(false);
    expect(asks(s.task)).toHaveLength(2);
    expect(asks(s.task)[1]?.dedupe).toBe(asks(s.task)[0]?.dedupe);
    // Ответ на новый вопрос — снова один запуск.
    await answer(s, lastAskId(s), 'allow');
    expect(answerHookCall(s.task, s.b, bash(command, 'toolu_4'), deps).allow).toBe(true);
    expect(answerHookCall(s.task, s.b, bash(command, 'toolu_5'), deps).allow).toBe(false);
    expect(asks(s.task)).toHaveLength(3);

    const other = answerHookCall(
      s.task,
      s.b,
      bash('psql -h db.prod.internal -c "drop table users"', 'toolu_6'),
      deps,
    );
    expect(other.allow).toBe(false);
    expect(asks(s.task)).toHaveLength(4);
    expect(asks(s.task)[3]?.dedupe).not.toBe(asks(s.task)[0]?.dedupe);
    s.task.close();
  });

  /**
   * N1 (повторная проверка ревью): израсходованный id вызова открывал ЛЮБОЙ узнанный вызов шага.
   * CLI, который нумерует вызовы заново после возобновления, или заглушка дали бы тот же id другой
   * команде — она держится и задаёт новый вопрос; тот же вызов с тем же id проходит, и без папки
   * на сервере права тоже.
   */
  it('N1: a spent call id opens only the call that spent it — a reused id with another guarded call is held with a new ask', async () => {
    const s = await setup();
    const deps = guardSetup(s);
    const destroy = 'terraform destroy -auto-approve';
    expect(answerHookCall(s.task, s.b, bash(destroy, 'toolu_A'), deps).allow).toBe(false);
    await answer(s, lastAskId(s), 'allow');
    expect(answerHookCall(s.task, s.b, bash(destroy, 'toolu_X'), deps).allow).toBe(true);
    // Тот же вызов с тем же id: повтор хука и сервер права (папки не знает) — пропускают.
    expect(answerHookCall(s.task, s.b, bash(destroy, 'toolu_X'), deps).allow).toBe(true);
    s.pending('toolu_X', 'Bash');
    const viaPermit = await answerPermitCall(
      s.task,
      s.b,
      { tool_name: 'Bash', input: { command: destroy }, tool_use_id: 'toolu_X' },
      deps,
    );
    expect(viaPermit).toMatchObject({ kind: 'decided', allow: true });
    expect(asks(s.task)).toHaveLength(1);
    // Другой вызов под израсходованным id — держится, новый вопрос.
    const reused = answerHookCall(
      s.task,
      s.b,
      bash('psql -h db.prod.internal -c "drop table users"', 'toolu_X'),
      deps,
    );
    expect(reused.allow).toBe(false);
    expect(reused.reason).toMatch(/^project backend guard: prod-target/);
    expect(asks(s.task)).toHaveLength(2);
    s.task.close();
  });

  it('Y2: an allow given in one folder does not open the same command in another folder (cd between calls)', async () => {
    const s = await setup();
    const deps = guardSetup(s);
    const command = 'psql -h db.prod.internal -c "select 1"';
    expect(
      answerHookCall(s.task, s.b, bash(command, 'toolu_1', 'C:/infra/staging'), deps).allow,
    ).toBe(false);
    await answer(s, lastAskId(s), 'allow');
    const moved = answerHookCall(s.task, s.b, bash(command, 'toolu_2', 'C:/infra/eu-prod'), deps);
    expect(moved.allow).toBe(false);
    expect(asks(s.task)).toHaveLength(2);
    // Разрешение для staging не израсходовано вызовом в другой папке.
    expect(
      answerHookCall(s.task, s.b, bash(command, 'toolu_3', 'C:/infra/staging'), deps).allow,
    ).toBe(true);
    s.task.close();
  });

  it('Y2: the spent run survives a re-read of the journal (restart): the next identical call asks again', async () => {
    const s = await setup();
    const deps = guardSetup(s);
    const command = 'psql -h db.prod.internal -c "select 1"';
    answerHookCall(s.task, s.b, bash(command, 'toolu_1'), deps);
    const askId = lastAskId(s);
    await answer(s, askId, 'allow');
    expect(answerHookCall(s.task, s.b, bash(command, 'toolu_2'), deps).allow).toBe(true);
    // Свёртка журнала заново (как после перезапуска ядра): вопрос помечен израсходованным.
    const ledger = readHumanLedger(s.task);
    expect(ledger.asks[askId]?.spentBy).toBe('toolu_2');
    expect(answerHookCall(s.task, s.b, bash(command, 'toolu_3'), deps).allow).toBe(false);
    s.task.close();
  });

  it('Y2: an old journal whose guard ask carries a 32-hex, masked or text-only key is ignored: the call is asked again, never auto-allowed', async () => {
    const s = await setup();
    const deps = guardSetup(s);
    const command = 'psql -h db.prod.internal -c "select 1"';
    const old = [
      `permit:${s.stepId}:3:exec:guard:${'a1'.repeat(16)}`,
      `permit:${s.stepId}:3:exec:guard:••••••`,
      `permit:${s.stepId}:3:exec:guard:${sha256OfText(command)}`,
    ];
    for (const dedupe of old) {
      raiseHumanPoint(s.task, {
        source: 'permit',
        stepId: s.stepId,
        sessionId: s.sessionId,
        action: { kind: 'db-write', target: 'psql' },
        point: 3,
        dedupe,
        question: 'Backend guard (prod-target): psql',
        options: ['allow', 'refuse'],
        recommendation: 'refuse',
        blocking: true,
      });
      await answer(s, lastAskId(s), 'allow');
    }
    expect(asks(s.task)).toHaveLength(3);
    expect(answerHookCall(s.task, s.b, bash(command, 'toolu_1'), deps).allow).toBe(false);
    expect(asks(s.task)).toHaveLength(4);
    s.task.close();
  });

  it('Y3: the question names every hit, the folder, one run, and carries the whole command uncut', async () => {
    const s = await setup();
    const deps = guardSetup(s);
    const command =
      'psql -h db.prod.internal -c "select count(*) from orders"' +
      ' '.repeat(300) +
      '; psql -h db.prod.internal -c "drop table orders"';
    answerHookCall(s.task, s.b, bash(command, 'toolu_1'), deps);
    const asked = readJournalLines(s.task.dir, s.task.taskId).lines.find(
      (l) => l.kind === 'human.asked',
    )?.data as { question: string };
    expect(asked.question).toContain('prod-target: db.prod.internal');
    expect(asked.question).toMatch(/sql-drop: drop table/i);
    expect(asked.question).toContain(
      'Allow ONE run of exactly this call? Bash in C:/infra/staging:',
    );
    expect(asked.question).toContain(command);
    s.task.close();
  });

  it('one run on the permit road alone (Codex/Gemini: no hook): the allowed call passes, the next identical call asks again', async () => {
    const s = await setup();
    const deps = guardSetup(s);
    const command = 'psql -h db.prod.internal -c "select 1"';
    const viaPermit = async (id: string) => {
      s.pending(id, 'Bash');
      return answerPermitCall(
        s.task,
        s.b,
        { tool_name: 'Bash', input: { command, cwd: '/srv/app' }, tool_use_id: id },
        deps,
      );
    };
    expect(await viaPermit('call_1')).toMatchObject({ kind: 'decided', allow: false });
    const askId = lastAskId(s);
    await answer(s, askId, 'allow');
    expect(await viaPermit('call_2')).toMatchObject({ kind: 'decided', allow: true });
    expect(readHumanLedger(s.task).asks[askId]?.spentBy).toBe('call_2');
    expect(await viaPermit('call_3')).toMatchObject({ kind: 'decided', allow: false });
    expect(asks(s.task)).toHaveLength(2);
    s.task.close();
  });

  it('answered «allow» on item 3: the endpoint-source read passes on retry, no new ask', async () => {
    const s = await setup();
    s.task.append({ kind: 'task.created', actor: 'core', data: CREATED });
    const read = { tool: 'Read', input: { file_path: '.env.prod' } };
    expect(answerHookCall(s.task, s.b, read, s.deps).allow).toBe(false);
    const askId = (
      readJournalLines(s.task.dir, s.task.taskId).lines.find((l) => l.kind === 'human.asked')
        ?.data as { askId: string }
    ).askId;
    await answer(s, askId, 'allow');
    expect(answerHookCall(s.task, s.b, read, s.deps).allow).toBe(true);
    expect(asks(s.task)).toHaveLength(1);
    s.task.close();
  });
});
