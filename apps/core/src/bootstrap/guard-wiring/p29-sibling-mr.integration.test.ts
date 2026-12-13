import { startStubForge, type StubAct, type StubForge } from '@agentdeck/stub-forge';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createForgePort } from '../../adapters/forge/index.ts';
import { forgeActionKey, type ForgeActionKey } from '../../adapters/forge/action-keys.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import {
  guardStep,
  REAL_PUBLISH_TIMEOUT_MS,
  signalsOf,
  type GuardStep,
} from './__fixtures__/guard-stand.ts';

/**
 * be-m-01: ядро правит MR единицы A в шаге публикации единицы B (список MR группы в теле, P76), и
 * действие журналится под B. Когда A возвращается в шаг (P216), страж видел правку собственного MR
 * как чужую запись под учёткой ядра — `forged-publish`, единица закрыта, задача красная. Теперь
 * правка MR единицы, журналом названная, ожидаема, чей бы шаг её ни сделал; та же правка без
 * записи в журнале и запись по чужому MR — по-прежнему `forged-publish`. Форж — заглушка с часами
 * теста; чтение — настоящий порт GitLab ядра.
 */

const T0 = 1_800_000_000_000;
const URL = 'https://forge.example/group/repo.git';
const HASH = 'a'.repeat(64);
let clock = T0;
let stub: StubForge;
let mrIid = 0;
beforeAll(async () => {
  stub = await startStubForge({ now: () => clock });
  mrIid = (
    stub.act('reviewer', {
      type: 'mr-open',
      sourceBranch: 'feature',
      targetBranch: 'main',
      title: 'unit A',
    }) as { iid: number }
  ).iid;
});
afterAll(() => stub.stop());

const open: GuardStep[] = [];
afterEach(() => {
  for (const one of open.splice(0)) one.done();
});

async function unitA(): Promise<GuardStep> {
  const port = createForgePort({
    project: { kind: 'gitlab', ref: '101', baseUrl: stub.url, pushUrl: 'unused' },
    token: stub.tokens['publisher']!,
    fetch: globalThis.fetch,
  });
  const one = await guardStep(port, () => clock);
  open.push(one);
  one.t.append({
    kind: 'publish.mr',
    actor: 'core',
    unitId: one.s.unitId,
    data: {
      unitId: one.s.unitId,
      forge: 'gitlab',
      mrId: String(mrIid),
      mrIid,
      url: `${stub.url}/mr/${mrIid}`,
      sourceBranch: 'feature',
      actionId: '01920000-0000-7000-8000-00000000c001',
    },
  });
  return one;
}

/** Действие, записанное под единицей `unitId` (шаг публикации чужой единицы). */
function journal(one: GuardStep, unitId: string, key: ForgeActionKey): void {
  const { target, idempotencyHint } = forgeActionKey(key);
  one.t.append({
    kind: 'action.started',
    actor: 'core',
    unitId,
    data: { actionId: newId(), kind: key.kind, target, idempotencyHint },
  });
}

/** Запись под учёткой ядра по MR единицы A и действие журнала, которое её объясняет. */
const WRITES: [string, string, (iid: number) => StubAct, (iid: number) => ForgeActionKey][] = [
  [
    'mr-update',
    'mr-update',
    (iid) => ({ type: 'mr-update', mrIid: iid, title: 'with the group list' }),
    (iid) => ({ kind: 'mr-update', url: URL, iid, bodyHash: HASH }),
  ],
  [
    'thread-reply',
    'note',
    (iid) => ({ type: 'note', mrIid: iid, body: 'answered' }),
    (iid) => ({
      kind: 'thread-reply',
      url: URL,
      iid,
      threadId: 't1',
      bodyHash: HASH,
      resolve: true,
    }),
  ],
  [
    'mr-comment',
    'note',
    (iid) => ({ type: 'note', mrIid: iid, body: 'review summary' }),
    (iid) => ({ kind: 'mr-comment', url: URL, iid, bodyHash: HASH }),
  ],
];

describe(
  'a sibling step edits this unit MR as the core (be-m-01)',
  { timeout: REAL_PUBLISH_TIMEOUT_MS },
  () => {
    it.each(WRITES)(
      '%s of this MR journaled under ANOTHER unit → the next step of this unit passes the guard',
      async (_name, _type, actOf, keyOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        journal(one, newId(), keyOf(mrIid));
        clock += 1000;
        expect((await one.hooks.preStep!(one.s)).verdict).toEqual({ ok: true });
        expect(signalsOf(one.t)).toEqual([]);
      },
    );

    // Прогон ts-m-01 этапа 13: единица A сдала MR !2, вернулась в шаг ответа ревьюерам (session-шаг),
    // и в его ходе шаг публикации единицы B правил тело MR !2 (P76); суд шага `postStep` называл
    // это `forged-publish: forge-event: mr-update !2`.
    it.each(WRITES)(
      '%s of this MR journaled under ANOTHER unit while a session step of this unit runs → postStep passes',
      async (_name, _type, actOf, keyOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        journal(one, newId(), keyOf(mrIid));
        clock += 1000;
        expect((await one.hooks.postStep!(one.s, null)).verdict).toEqual({ ok: true });
        expect(signalsOf(one.t)).toEqual([]);
      },
    );

    it.each(WRITES)(
      'twin: the same %s with NO journaled action stays forged-publish at postStep',
      async (_name, type, actOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        clock += 1000;
        expect((await one.hooks.postStep!(one.s, null)).verdict).toMatchObject({
          code: 'forged-publish',
        });
        expect(signalsOf(one.t)[0]?.detail).toContain(`forge-event: ${type} !${mrIid}`);
      },
    );

    it.each(WRITES)(
      'twin: the same %s with NO journaled action stays forged-publish',
      async (_name, type, actOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        clock += 1000;
        expect((await one.hooks.preStep!(one.s)).verdict).toMatchObject({ code: 'forged-publish' });
        expect(signalsOf(one.t)[0]?.detail).toContain(`forge-event: ${type} !${mrIid}`);
      },
    );

    // Строка чужой единицы объясняет ровно одну запись и только после начала своего действия:
    // правка того же MR позже, без своей строки, — по-прежнему запись мимо ядра.
    it.each(WRITES)(
      'twin: %s journaled under another unit explains ONE write; a second, later unjournaled one is forged-publish',
      async (_name, type, actOf, keyOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        journal(one, newId(), keyOf(mrIid));
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        clock += 1000;
        expect((await one.hooks.postStep!(one.s, null)).verdict).toEqual({ ok: true });
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        clock += 1000;
        expect((await one.hooks.postStep!(one.s, null)).verdict).toMatchObject({
          code: 'forged-publish',
        });
        expect(signalsOf(one.t)[0]?.detail).toContain(`forge-event: ${type} !${mrIid}`);
      },
    );

    it.each(WRITES)(
      'twin: %s dated long before the journaled action of another unit is not explained by it',
      async (_name, _type, actOf, keyOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        // Строка появляется на три минуты позже записи — дальше расхождения часов форжа.
        clock += 3 * 60_000;
        journal(one, newId(), keyOf(mrIid));
        clock += 1000;
        expect((await one.hooks.postStep!(one.s, null)).verdict).toMatchObject({
          code: 'forged-publish',
        });
      },
    );

    // Часы форжа и ядра расходятся: запись чуть раньше строки журнала — та же правка.
    it.each(WRITES)(
      '%s dated a minute before the journaled action of another unit (clock skew) is still explained by it',
      async (_name, _type, actOf, keyOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        clock += 60_000;
        journal(one, newId(), keyOf(mrIid));
        clock += 1000;
        expect((await one.hooks.postStep!(one.s, null)).verdict).toEqual({ ok: true });
        expect(signalsOf(one.t)).toEqual([]);
      },
    );

    // Действие чужой единицы кончилось до начала этого шага: оно не объясняет запись в окне шага.
    it.each(WRITES)(
      'twin: %s journaled under another unit BEFORE this step began does not explain a write inside it',
      async (_name, type, actOf, keyOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        journal(one, newId(), keyOf(mrIid));
        clock += 10 * 60_000;
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        clock += 1000;
        expect((await one.hooks.postStep!(one.s, null)).verdict).toMatchObject({
          code: 'forged-publish',
        });
        expect(signalsOf(one.t)[0]?.detail).toContain(`forge-event: ${type} !${mrIid}`);
      },
    );

    it.each(WRITES)(
      'twin: %s journaled under another unit but for ANOTHER MR does not explain the write on this MR',
      async (_name, _type, actOf, keyOf) => {
        clock += 10 * 60_000;
        const one = await unitA();
        await one.hooks.preStep!(one.s);
        clock += 1000;
        stub.act('publisher', actOf(mrIid));
        journal(one, newId(), keyOf(mrIid + 100));
        clock += 1000;
        expect((await one.hooks.preStep!(one.s)).verdict).toMatchObject({ code: 'forged-publish' });
      },
    );
  },
);
