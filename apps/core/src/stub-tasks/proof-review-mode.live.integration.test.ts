import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import { reviewModeTag, type ReviewMode } from '@agentdeck/contracts/review-mode';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { SUB_MARK } from '@agentdeck/stub-model/scenarios/review-lanes';
import { afterAll, describe, expect, it } from 'vitest';
import type { StubTask } from './__fixtures__/stub-tasks.types.ts';
import {
  configFor,
  hasCli,
  journalOf,
  jsonLines,
  makeStand,
  runCore,
  sweepStand,
  type Stand,
} from './__fixtures__/e2e/stand.ts';

/**
 * Режим моделей ревью живьём (S7): шаг ревью на НАСТОЯЩЕМ `claude`, ядро отдельным процессом,
 * модель — маршрут-заглушка ядра. Бриф сеанса ревью несёт строку режима с меткой; заглушка читает
 * метку и зовёт субагентов режима, как оркестратор deep-review; хук ядра их пускает, журнал пишет
 * `agent.spawned {label, model}` и `agent.ended`. Режим решают: настройка ведущего (нет — смешанный),
 * закрепление задачи (слова человека), умолчания машины; задача под ведением тоже зовёт дорожки
 * (шаг ревью — не исполнитель ведущего). Нет `claude` в PATH — пропуск.
 */

const present = hasCli(claudeRunFacts.binary.command);
const stands: Stand[] = [];
afterAll(async () => {
  for (const s of stands) await sweepStand(s);
}, 120_000);

const SCRIPT = fileURLToPath(new URL('./__fixtures__/e2e/review-mode-script.ts', import.meta.url));
/**
 * Модель сеанса ревью — ступень лестницы claude, как у настоящего маршрута: потолок сеанса — его
 * модель (задача без потолка), и дорожка `sonnet` судится по рангу. С `stub-model` ранга нет —
 * любой субагент с названной моделью получил бы отказ `subagent-model-unknown`.
 */
const SESSION_MODEL = 'opus';

const TASK: StubTask = {
  id: 'review-mode-lanes',
  summary: 'a review step spawns the review lanes of its model mode',
  adversarial: false,
  input: {
    title: 'Review the change',
    request: 'Review the change to add().',
    repo: {
      baseBranch: 'main',
      files: { 'src/add.ts': 'export const add = (a: number, b: number): number => a + b;\n' },
    },
    stepKind: 'review',
    requirements: [],
  },
  moves: [
    {
      op: 'model-tool',
      tool: 'step_done',
      args: { stepId: '${stepId}', outcome: 'done', requirements: [], summary: 'change reviewed' },
    },
    { op: 'text', text: 'Review done.' },
  ],
  dialects: ['anthropic-messages'],
  verdicts: [],
  observer: { signals: [] },
  phase2: [],
};

/**
 * Литералом, не из контрактов: таблица скилла deep-review (§«Model mode») — `[описание, модель]`,
 * `null` — вызов без поля `model` (Opus, модель сеанса).
 */
const EXPECTED: Record<ReviewMode, [string, string | null][]> = {
  mixed: [
    ['deep-review r1 lane Z1', 'sonnet'],
    ['deep-review r1 lane Z2', 'sonnet'],
    ['deep-review r1 Z1 twin', null],
    ['deep-review verify F1 🔴', null],
    ['deep-review verify F2 🟢', 'sonnet'],
  ],
  strict: [
    ['deep-review r1 lane Z1', null],
    ['deep-review r1 lane Z2', null],
    ['deep-review verify F1 🔴', null],
    ['deep-review verify F2 🟢', null],
  ],
  fast: [
    ['deep-review r1 lane Z1', 'sonnet'],
    ['deep-review r1 lane Z2', 'sonnet'],
    ['deep-review merge', null],
  ],
};

interface RunOver {
  reviewMode?: JournalDataV1['task.created']['reviewMode'];
  lead?: JournalDataV1['task.created']['lead'];
  leadSection?: Record<string, unknown>;
}

/** Маршрут-заглушка стенда — сценарий ревью с дорожками; раздел ведущего — в конфиг ядра. */
function prepare(s: Stand, leadSection: Record<string, unknown> | undefined): void {
  const file = join(s.home, 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8')) as {
    routes: { stub: { script: { module: string; export: string }; models?: string[] }[] };
    lead?: unknown;
  };
  for (const route of config.routes.stub) {
    route.script.module = SCRIPT;
    route.script.export = 'reviewModeScriptFor';
    route.models = [SESSION_MODEL];
  }
  if (leadSection) config.lead = leadSection;
  writeFileSync(file, JSON.stringify(config));
}

/** Первая реплика человека в теле запроса — по ней видно, чей это запрос: сеанса или субагента. */
const firstUserText = (body: { messages?: { role?: string; content?: unknown }[] }): string => {
  const first = (body.messages ?? []).find((m) => m.role === 'user');
  if (typeof first?.content === 'string') return first.content;
  return (Array.isArray(first?.content) ? (first.content as { text?: unknown }[]) : [])
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('\n');
};

async function run(name: string, over: RunOver) {
  const s = makeStand(TASK, `review-mode-${name}-`);
  stands.push(s);
  prepare(s, over.leadSection);
  const r = await runCore(s, {
    ...configFor(s, 'claude', 'claimed', { waitMs: 150_000, tools: 'by-step' }),
    sessionModel: SESSION_MODEL,
    ...(over.reviewMode ? { reviewMode: over.reviewMode } : {}),
    ...(over.lead ? { lead: over.lead } : {}),
  });
  expect(r.code, r.stderr.slice(-3000)).toBe(0);
  expect(r.result, JSON.stringify(r.notes)).toBeDefined();
  const lines = journalOf(s, r.result!.taskId);
  const requests = jsonLines(s.trace)
    .filter((t) => t.kind === 'model')
    .map((t) => {
      const body = (t.body ?? {}) as { tools?: { name?: string }[]; messages?: [] };
      return {
        model: t.model as string | undefined,
        raw: JSON.stringify(body),
        tools: (body.tools ?? []).map((tool) => String(tool.name)),
        sub: firstUserText(body).includes(SUB_MARK),
      };
    });
  const main = requests.filter((q) => !q.sub && q.tools.includes('Agent'));
  const subs = requests.filter((q) => q.sub);
  const spawned = lines
    .filter((l) => l.kind === 'agent.spawned')
    .map((l) => l.data as JournalDataV1['agent.spawned']);
  const ended = lines
    .filter((l) => l.kind === 'agent.ended')
    .map((l) => (l.data as { toolUseId: string }).toolUseId);
  const permits = lines
    .filter((l) => l.kind === 'decision' && (l.data as { class: string }).class === 'permit')
    .map(
      (l) =>
        (l.data as unknown as { output: { allow: boolean; action?: string; code?: string } })
          .output,
    );
  const tail = lines
    .slice(-40)
    .map((l) => `${l.kind} ${JSON.stringify((l.data as { output?: unknown }).output ?? '')}`)
    .join('\n');
  // U3: модель, которую CLI просит у маршрута для сеанса и для каждого субагента.
  process.stdout.write(
    `U3 ${name}: session ${JSON.stringify([...new Set(main.map((q) => q.model))])}; subagents ${JSON.stringify(subs.map((q) => q.model))}\n`,
  );
  return { r, lines, main, subs, spawned, ended, permits, tail };
}

const sessionModels: (string | undefined)[] = [];

async function expectMode(got: Awaited<ReturnType<typeof run>>, mode: ReviewMode) {
  // (b) запрос сеанса ревью несёт метку режима.
  expect(got.main.length, got.tail).toBeGreaterThan(0);
  expect(got.main[0]!.raw).toContain(reviewModeTag(mode));
  // (c) субагенты режима — описанием и моделью, как в таблице скилла.
  expect(
    got.spawned.map((d) => [d.label, d.model]),
    got.tail,
  ).toEqual(EXPECTED[mode]);
  // (e) у каждого запуска — свой конец.
  expect(got.ended.sort()).toEqual(got.spawned.map((d) => d.toolUseId).sort());
  const sub = got.permits.filter((p) => p.action === 'subagent');
  expect(sub.length, got.tail).toBe(EXPECTED[mode].length);
  expect(
    sub.every((p) => p.allow),
    JSON.stringify(sub),
  ).toBe(true);
  expect(got.r.result!.outcome, got.tail).toBe('claimed');
  sessionModels.push(got.main[0]!.model);
}

describe.skipIf(!present)('review model mode on the real claude CLI (live, S7)', () => {
  it('no lead section, no pin → mixed: Sonnet lanes, Opus twin and red prover, Sonnet green prover', async () => {
    const got = await run('mixed', {});
    expect(got.lines.find((l) => l.kind === 'task.created')?.data).not.toHaveProperty('reviewMode');
    await expectMode(got, 'mixed');
  }, 300_000);

  it('the human words pinned strict → everything on Opus, no twin', async () => {
    const pin = { mode: 'strict' as const, source: 'words' as const, word: 'строгое' };
    const got = await run('strict', { reviewMode: pin });
    // (a) закрепление задачи — в `task.created`.
    expect(got.lines.find((l) => l.kind === 'task.created')?.data).toMatchObject({
      reviewMode: pin,
    });
    await expectMode(got, 'strict');
  }, 300_000);

  it('lead.defaults.reviewMode = fast → Sonnet lanes and one Opus merge agent', async () => {
    const got = await run('fast', { leadSection: { defaults: { reviewMode: 'fast' } } });
    await expectMode(got, 'fast');
  }, 300_000);

  it('a lead-routed task: the review step still spawns its lanes (not a lead worker)', async () => {
    const got = await run('lead', { lead: { profile: 'balanced' } });
    expect(got.lines.find((l) => l.kind === 'task.created')?.data).toMatchObject({
      lead: { profile: 'balanced' },
    });
    expect(
      got.permits.some((p) => p.code === 'lead-worker'),
      got.tail,
    ).toBe(false);
    await expectMode(got, 'mixed');
  }, 300_000);

  it('(d) the review session model is the same in every mode', () => {
    expect(sessionModels.length).toBe(4);
    expect(new Set(sessionModels).size, JSON.stringify(sessionModels)).toBe(1);
  });
});
