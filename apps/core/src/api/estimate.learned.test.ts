import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import type { IntakeSource } from '@agentdeck/contracts/core/intake';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { estimateBody, gitRepo, testEnv } from '../conductor/split/__fixtures__/split-stand.ts';
import type { SplitEnv } from '../conductor/estimate/index.ts';
import { kindKeyOf } from '../economy/learned/derive.ts';
import { learnFrom } from '../economy/learned/index.ts';
import type { LearnedTable } from '../economy/learned/learned.types.ts';
import { CREATED } from '../journal/__fixtures__/journal-harness.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { startStand, TOKENS, type Stand } from './__fixtures__/api-harness.ts';

/**
 * Выученное в ответе оценки (этап 18, P229d, ревью F-26/F-134): цена планов-кандидатов в ответе
 * берётся из таблицы среды деления (`history`) — через настоящий `POST /v1/estimate` (повтор того же
 * `cmdId`): если подключение таблицы пропадёт, цена станет «не оценено» и этот тест покраснеет.
 * Задача без ведущего таблицу не читает: `history` перечитывает журналы всех задач.
 */

const D = {
  adapter: 'claude',
  route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
  modelPattern: '*',
};
const CODEX = {
  adapter: 'codex',
  route: { kind: 'cli-login' as const, id: 'cli-login:codex' },
  modelPattern: '*',
  roles: ['plan' as const],
};

const table = (p90Tokens: number): LearnedTable =>
  ({
    byKey: {},
    byKind: {
      [kindKeyOf({ project: 'r1', stepKind: 'plan' })]: {
        runs: 4,
        failures: 0,
        loweredFailures: 0,
        p90Tokens,
        p90Minutes: 6,
        medianTurns: 9,
      },
    },
  }) as unknown as LearnedTable;

let stand: Stand;
let reads = 0;
beforeAll(async () => {
  stand = await startStand();
  stand.setSplit({
    history: async () => {
      reads++;
      return table(30_000);
    },
  } as unknown as SplitEnv);
});
afterAll(async () => {
  await stand.close();
});

async function replay(cmdId: string): Promise<{ status: number; body: EstimateReply }> {
  const res = await fetch(`${stand.url}/v1/estimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKENS.core}` },
    body: JSON.stringify(estimateBody(['/tmp/r1'], {}, cmdId)),
  });
  return { status: res.status, body: (await res.json()) as EstimateReply };
}

describe('POST /v1/estimate: the learned table in the reply', () => {
  it('a lead task with fusion: the plan price comes from the table, in the replay of the same cmdId', async () => {
    const cmdId = newId();
    await stand.registry.create({
      ...CREATED,
      origin: { cmdId },
      defaultAdapter: 'claude',
      allowedRoutes: [D, CODEX],
      lead: { profile: 'balanced', fusion: true },
    } as typeof CREATED);
    const before = reads;
    const got = await replay(cmdId);
    expect(got.status).toBe(200);
    expect(got.body.lead?.fusion?.cost).toMatchObject({
      sessions: 1,
      tokens: 30_000,
      unpriced: [],
    });
    expect(reads).toBe(before + 1);
  });

  it('F-176: a lead task without plan fusion does not read the table either: only the fusion line prices from it', async () => {
    const cmdId = newId();
    await stand.registry.create({
      ...CREATED,
      origin: { cmdId },
      defaultAdapter: 'claude',
      allowedRoutes: [D],
      lead: { profile: 'balanced' },
    } as typeof CREATED);
    const before = reads;
    const got = await replay(cmdId);
    expect(got.status).toBe(200);
    expect(got.body.lead).toBeDefined();
    expect(got.body.lead?.fusion).toBeUndefined();
    expect(reads).toBe(before);
  });

  it('a task without the lead does not read the table', async () => {
    const cmdId = newId();
    await stand.registry.create({ ...CREATED, origin: { cmdId } });
    const before = reads;
    const got = await replay(cmdId);
    expect(got.status).toBe(200);
    expect(got.body.lead).toBeUndefined();
    expect(reads).toBe(before);
  });
});

describe('POST /v1/estimate: the table read on the first answer and for a group (F-177)', () => {
  let root: string;
  let own: Stand;
  /** Чтения таблицы: оценка задачи читает её сама (`estimateTask`), строка слияния — ещё раз. */
  let firstReads = 0;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'core-estimate-learned-'));
    own = await startStand();
    const env = testEnv(own.layout.scenarios);
    env.history = async () => {
      firstReads++;
      return { ...learnFrom([]), ...table(30_000) };
    };
    own.setSplit(env);
  });
  afterAll(async () => {
    await own.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const setFusion = (enabled: boolean) => {
    mkdirSync(dirname(own.layout.config), { recursive: true });
    writeFileSync(
      own.layout.config,
      // Выключено = настройки слияния нет совсем: записанное `enabled: false` тоже даёт строку слияния.
      JSON.stringify({
        lead: enabled
          ? { defaults: { fusion: { enabled: true, planners: [{ adapter: 'codex' }] } } }
          : {},
      }),
    );
  };
  const item = (key: string): IntakeSource => ({
    kind: 'group-item',
    key,
    title: `Ticket ${key}`,
    body: `Do ${key}.`,
    acceptance: [`${key} is done`],
    fetchedAt: 1,
    digest: 'a'.repeat(64),
  });
  async function post(body: unknown): Promise<{ status: number; body: EstimateReply }> {
    const { nonce, page } = await own.nonce();
    const res = await fetch(`${own.url}/v1/estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKENS.core}` },
      body: JSON.stringify({ ...(body as object), proof: { nonce, page } }),
    });
    return { status: res.status, body: (await res.json()) as EstimateReply };
  }

  /** Чтений таблицы за один запрос: свои чтения оценки задачи входят и в «с слиянием», и в «без». */
  async function readsOf(body: unknown): Promise<{ reads: number; reply: EstimateReply }> {
    const before = firstReads;
    const got = await post(body);
    expect(got.status).toBe(202);
    return { reads: firstReads - before, reply: got.body };
  }

  it('the first answer of a lead task reads the table one more time when plan fusion is on, not when it is off', async () => {
    const repo = gitRepo(root, 'first');
    setFusion(false);
    const off = await readsOf(estimateBody([repo], { scenario: { preset: 'lead' } }));
    expect(off.reply.lead).toBeDefined();
    expect(off.reply.lead?.fusion).toBeUndefined();
    setFusion(true);
    const on = await readsOf(estimateBody([repo], { scenario: { preset: 'lead' } }));
    expect(on.reply.lead?.fusion).toBeDefined();
    expect(on.reads).toBe(off.reads + 1);
  });

  it('a group: the reply of each task reads the table one more time when plan fusion is on, not when it is off', async () => {
    const repo = gitRepo(root, 'group');
    setFusion(false);
    const off = await readsOf(
      estimateBody([repo], { scenario: { preset: 'lead' }, sources: [item('PROJ-2')] }),
    );
    expect(off.reply.group?.taskIds).toHaveLength(1);
    setFusion(true);
    const on = await readsOf(
      estimateBody([repo], { scenario: { preset: 'lead' }, sources: [item('PROJ-1')] }),
    );
    expect(on.reply.group?.taskIds).toHaveLength(1);
    expect(on.reads).toBe(off.reads + 1);
  });
});
