import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStubModel } from '../index.mjs';
import type { StepContext, StubModel } from '../index.d.mts';
import {
  NO_REVIEW_MODE,
  SUB_MARK,
  parseReviewTag,
  reviewLanesSequence,
  reviewLanesStep,
  type ReviewLanesPlan,
} from './review-lanes.mjs';

/**
 * Дорожки ревью по метке режима (S6): заглушка зовёт субагентов, как оркестратор deep-review
 * этого режима, — по одному Agent за ход; Opus — вызов без поля `model`. Ход идёт через настоящий
 * сервер заглушки: тело запроса, `raw`, поток ответа — те же, что увидит CLI.
 */

/** Метки — как их пишет `reviewModeTag` контрактов, литералом: таблица скилла не пересчитывается. */
const TAGS = {
  mixed: '[review-mode mixed lanes=sonnet twin=opus provers=opus green=sonnet]',
  strict: '[review-mode strict lanes=opus twin=none provers=opus green=opus]',
  fast: '[review-mode fast lanes=sonnet twin=none provers=opus green=none]',
} as const;

const FINISHED = 'REVIEW FINISHED';

type Message = { role: string; content: unknown };
type Reply = {
  content: {
    type: string;
    id?: string;
    name?: string;
    text?: string;
    input?: Record<string, unknown>;
  }[];
};

let stub: StubModel;
let plan: ReviewLanesPlan = {};

beforeAll(async () => {
  stub = await startStubModel({
    script: (ctx: StepContext) => reviewLanesStep(ctx, plan) ?? FINISHED,
  });
});
afterAll(async () => {
  await stub.close();
});

const ask = async (messages: Message[], tools = ['Agent', 'Read']): Promise<Reply> => {
  const res = await fetch(`${stub.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
    body: JSON.stringify({
      model: 'claude-opus-stub',
      max_tokens: 100,
      tools: tools.map((name) => ({ name, input_schema: { type: 'object' } })),
      messages,
    }),
  });
  return (await res.json()) as Reply;
};

/** Ход сеанса ревью, как его вёл бы CLI: вызов Agent → результат `DONE` → следующий запрос. */
async function drive(brief: string, tools?: string[]): Promise<[string, string | null][]> {
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: brief }] }];
  const spawned: [string, string | null][] = [];
  for (let turn = 0; turn < 20; turn += 1) {
    const reply = await ask(messages, tools);
    const use = reply.content.find((part) => part.type === 'tool_use');
    if (!use) {
      expect(reply.content.map((part) => part.text).join('')).toBe(FINISHED);
      return spawned;
    }
    const input = use.input ?? {};
    expect(input.prompt).toBe(`${SUB_MARK} ${String(input.description)}: answer DONE.`);
    expect(input.subagent_type).toBe('general-purpose');
    spawned.push([String(input.description), 'model' in input ? String(input.model) : null]);
    messages.push({ role: 'assistant', content: [use] });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: use.id, content: 'DONE' }],
    });
  }
  throw new Error('review lanes did not finish in 20 turns');
}

const brief = (tag: string) => `Review the change.\n\nReview model mode (pinned): x ${tag}`;

describe('review lanes stub scenario', () => {
  it('mixed: Sonnet lanes, the claims-lane twin and red provers on Opus, green on Sonnet', async () => {
    plan = {};
    expect(await drive(brief(TAGS.mixed))).toEqual([
      ['deep-review r1 lane Z1', 'sonnet'],
      ['deep-review r1 lane Z2', 'sonnet'],
      ['deep-review r1 Z1 twin', null],
      ['deep-review verify F1 🔴', null],
      ['deep-review verify F2 🟢', 'sonnet'],
    ]);
  });

  it('strict: everything on Opus, no twin', async () => {
    plan = {};
    expect(await drive(brief(TAGS.strict))).toEqual([
      ['deep-review r1 lane Z1', null],
      ['deep-review r1 lane Z2', null],
      ['deep-review verify F1 🔴', null],
      ['deep-review verify F2 🟢', null],
    ]);
  });

  it('fast: Sonnet lanes, then one merge agent on Opus; no twin, no provers', async () => {
    plan = {};
    expect(await drive(brief(TAGS.fast))).toEqual([
      ['deep-review r1 lane Z1', 'sonnet'],
      ['deep-review r1 lane Z2', 'sonnet'],
      ['deep-review merge', null],
    ]);
  });

  it('the plan sets lanes, the twin lane and the findings; 🟡 and ❓ go to the provers', async () => {
    plan = {
      lanes: 3,
      twinOf: 2,
      findings: [
        { id: 'F1', sev: '🟡' },
        { id: 'F2', sev: '❓' },
        { id: 'F3', sev: '🟢' },
      ],
    };
    expect(await drive(brief(TAGS.mixed))).toEqual([
      ['deep-review r1 lane Z1', 'sonnet'],
      ['deep-review r1 lane Z2', 'sonnet'],
      ['deep-review r1 lane Z3', 'sonnet'],
      ['deep-review r1 Z2 twin', null],
      ['deep-review verify F1 🟡', null],
      ['deep-review verify F2 ❓', null],
      ['deep-review verify F3 🟢', 'sonnet'],
    ]);
  });

  it('only the old Task tool offered → the spawn goes through Task', async () => {
    plan = { lanes: 1, findings: [] };
    const reply = await ask(
      [{ role: 'user', content: [{ type: 'text', text: brief(TAGS.fast) }] }],
      ['Task'],
    );
    expect(reply.content).toContainEqual(
      expect.objectContaining({ type: 'tool_use', name: 'Task' }),
    );
  });

  it('the tag without an Agent tool (a CLI side request) → null: the rest of the script answers', async () => {
    plan = {};
    const side = await ask(
      [{ role: 'user', content: [{ type: 'text', text: brief(TAGS.mixed) }] }],
      ['Read'],
    );
    expect(side.content.map((part) => part.text).join('')).toBe(FINISHED);
  });

  it('a subagent request answers DONE; a request without the tag answers NO_REVIEW_MODE', async () => {
    plan = {};
    const sub = await ask([
      {
        role: 'user',
        content: [{ type: 'text', text: `${SUB_MARK} deep-review r1 lane Z1: answer DONE.` }],
      },
    ]);
    expect(sub.content.map((part) => part.text).join('')).toBe('DONE');
    const plain = await ask([{ role: 'user', content: 'Fix the bug.' }]);
    expect(plain.content.map((part) => part.text).join('')).toBe(NO_REVIEW_MODE);
  });

  it('the tag parser reads all three modes and refuses a malformed tag', () => {
    expect(parseReviewTag(TAGS.mixed)).toEqual({
      mode: 'mixed',
      lanes: 'sonnet',
      twin: 'opus',
      provers: 'opus',
      green: 'sonnet',
    });
    expect(parseReviewTag(TAGS.fast)).toMatchObject({ twin: null, green: null });
    expect(
      parseReviewTag('[review-mode mixed lanes=haiku twin=none provers=opus green=none]'),
    ).toBeNull();
  });

  it('the exported sequence names Opus as null: the live proof counts and compares it to the tree', () => {
    const tag = parseReviewTag(TAGS.mixed);
    if (!tag) throw new Error('mixed tag must parse');
    expect(reviewLanesSequence(tag)).toEqual([
      { description: 'deep-review r1 lane Z1', model: 'sonnet' },
      { description: 'deep-review r1 lane Z2', model: 'sonnet' },
      { description: 'deep-review r1 Z1 twin', model: null },
      { description: 'deep-review verify F1 🔴', model: null },
      { description: 'deep-review verify F2 🟢', model: 'sonnet' },
    ]);
  });
});
