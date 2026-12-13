import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { afterAll, describe, expect, it } from 'vitest';
import { LEAD_WORKER_LINE } from '../bootstrap/session-road/lead-worker.ts';
import { HAPPY_PATH } from './__fixtures__/library/happy-path.ts';
import { SUBAGENT_TOOLS } from './__fixtures__/e2e/lead-worker-script.ts';
import {
  commitsIn,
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
 * W2-12b живьём: задача под ведением (`task.created.lead`) на НАСТОЯЩЕМ `claude`, ядро отдельным
 * процессом, модель — маршрут-заглушка ядра со следом запросов. Сеансу единицы инструмент
 * подагента не предлагается вовсе (`--disallowedTools`, P141): ни в одном запросе CLI к модели
 * нет `Agent`/`Task`, системный промпт говорит, что сеанс работает один, вызова подагента нет — и
 * шаг идёт до конца: запись, коммит, `step_done` приняты (шаг в `checking`). Та же задача без
 * ведения инструмент получает, модель зовёт субагента, кода `lead-worker` нет. Отказ судьи
 * `lead-worker` (страховка для CLI, который снять инструмент не умеет) — `layer-facts.test.ts`.
 * Нет `claude` в PATH — пропуск.
 */

const present = hasCli(claudeRunFacts.binary.command);
const stands: Stand[] = [];
afterAll(async () => {
  for (const s of stands) await sweepStand(s);
}, 120_000);

const LEAD_SCRIPT = fileURLToPath(
  new URL('./__fixtures__/e2e/lead-worker-script.ts', import.meta.url),
);

/** Маршрут-заглушка стенда — сценарий исполнителя: сначала субагент, потом ходы задачи. */
function withSubagentFirst(s: Stand): void {
  const file = join(s.home, 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8')) as {
    routes: { stub: { script: { module: string; export: string } }[] };
  };
  for (const route of config.routes.stub) {
    route.script.module = LEAD_SCRIPT;
    route.script.export = 'leadWorkerScriptFor';
  }
  writeFileSync(file, JSON.stringify(config));
}

interface PermitOut {
  allow: boolean;
  code?: string;
  action?: string;
  road?: string;
}

/**
 * Запросы главного цикла CLI к модели (с объявленным `Read`): служебные запросы без инструментов
 * мимо. Строка следа заглушки — `kind:'model'`, тело запроса в `body`.
 */
function loopRequests(s: Stand): { tools: string[]; raw: string }[] {
  return jsonLines(s.trace)
    .filter((r) => r.kind === 'model')
    .map((r) => {
      const body = (r.body ?? {}) as { tools?: { name?: string }[] };
      return {
        tools: (body.tools ?? []).map((t) => String(t.name)),
        raw: JSON.stringify(body),
      };
    })
    .filter((r) => r.tools.includes('Read'));
}

async function run(lead: boolean) {
  const s = makeStand(HAPPY_PATH, `lead-worker-${lead ? 'on' : 'off'}-`);
  stands.push(s);
  withSubagentFirst(s);
  const r = await runCore(s, {
    ...configFor(s, 'claude', 'claimed', { waitMs: 150_000 }),
    ...(lead ? { lead: { profile: 'balanced' as const } } : {}),
  });
  expect(r.code, r.stderr.slice(-3000)).toBe(0);
  expect(r.result, JSON.stringify(r.notes)).toBeDefined();
  const lines = journalOf(s, r.result!.taskId);
  const permits = lines
    .filter((l) => l.kind === 'decision' && (l.data as { class: string }).class === 'permit')
    .map((l) => (l.data as unknown as { output: PermitOut }).output);
  const tail = lines
    .slice(-40)
    .map((l) => `${l.kind} ${JSON.stringify((l.data as { output?: unknown }).output ?? '')}`);
  return { s, result: r.result!, permits, lines, tail: tail.join('\n'), requests: loopRequests(s) };
}

describe.skipIf(!present)('W2-12b lead worker on the real claude CLI (live)', () => {
  it('a lead-routed unit session is never offered the subagent tool: no request carries Agent or Task, the brief says it works alone, no subagent is asked and the step goes on to step_done', async () => {
    const r = await run(true);
    expect(r.lines.find((l) => l.kind === 'task.created')?.data).toMatchObject({
      lead: { profile: 'balanced' },
    });
    expect(r.requests.length, r.tail).toBeGreaterThan(0);
    for (const req of r.requests) {
      for (const name of SUBAGENT_TOOLS) expect(req.tools, name).not.toContain(name);
      expect(req.raw).toContain(LEAD_WORKER_LINE);
    }
    // Инструмента нет — нет и вызова: ни одного решения права о подагенте.
    expect(
      r.permits.filter((p) => p.action === 'subagent'),
      r.tail,
    ).toEqual([]);
    // Шаг дошёл до конца: запись и коммит прошли, заявка принята.
    expect(r.result.outcome, r.tail).toBe('claimed');
    expect(r.result.stepState).toBe('checking');
    const e2e = HAPPY_PATH.e2e!;
    const repo = commitsIn(
      r.result.copy,
      HAPPY_PATH.input.repo.baseBranch,
      Object.keys(e2e.committed),
    );
    expect(repo.files).toEqual(e2e.committed);
    expect(r.permits.some((p) => p.allow)).toBe(true);
  }, 300_000);

  it('the same task without lead: the subagent tool is offered, the subagent ask gets no lead-worker refusal and no works-alone line', async () => {
    const r = await run(false);
    expect(r.requests.length, r.tail).toBeGreaterThan(0);
    expect(r.requests.some((req) => req.tools.some((t) => SUBAGENT_TOOLS.includes(t)))).toBe(true);
    expect(r.requests.every((req) => !req.raw.includes(LEAD_WORKER_LINE))).toBe(true);
    const sub = r.permits.filter((p) => p.action === 'subagent');
    expect(sub.length, r.tail).toBeGreaterThan(0);
    expect(sub.every((p) => p.code !== 'lead-worker')).toBe(true);
    expect(r.result.outcome, r.tail).toBe('claimed');
  }, 300_000);
});
