import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ledgerPiecesOf, savingLedger } from '../../economy/delegate/index.ts';
import {
  DELEGATE_MODEL,
  PIECE,
  STAND_REGISTRY,
  delegateRows,
  leadOn,
  runDelegation,
  spentByRoute,
  tierRows,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';

/**
 * Делегирование механики своей модели (этап 18, пилот P1, S1–S8) на настоящем цикле дирижёра:
 * суды `delegate` и `tier`, порт экономики загрузки, суд владения L2 и сброс черновика —
 * настоящие; модель — заглушка `@agentdeck/stub-model` по HTTP (Anthropic messages), маршрут
 * `local:own` в наборе с ролью `mechanical`, провайдер по умолчанию — Claude через вход CLI.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const LOCAL_ID = 'local:own';
const D_ID = 'claude-login';
/** Метка маршрута D в строке `tier` (`routeLabel`: вид + id). */
const D_LABEL = 'cli-login:claude-login';
/** Метка делегата в причине суда `delegate` (набор: CLI/маршрут/шаблон, затем модель). */
const DELEGATE_LABEL = `claude/local:own/${DELEGATE_MODEL}=${DELEGATE_MODEL}`;

describe('stage 18 pilot: mechanical piece delegated to the own model (S1–S8)', () => {
  it('S1 a delegate that passes every rung is accepted; D spends only the review', async () => {
    run = await runDelegation();
    expect(run.stand.task.state.task).toBe('done');
    const [work, review] = tierRows(run);
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
    expect(work).toMatchObject({
      stepDefId: 'work',
      round: 0,
      out: { route: LOCAL_ID, model: DELEGATE_MODEL, delegated: true },
    });
    // L5: ревью на D, класс ревьюера сравнён с классом делегата.
    expect(review?.out).toMatchObject({ route: D_LABEL });
    expect(review?.reasons.join('\n')).toMatch(
      /reviewer of delegated work: capability frontier vs author standard/,
    );
    // Расход D — только ревью (2000 + 500 из сценария), работа — на своей модели.
    expect(spentByRoute(run)).toEqual({ [LOCAL_ID]: 500, [D_ID]: 2500 });
    // Правка делегата принята: черновик в копии остался.
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe('export const a = 2;\n');
  });

  it('S2 a red check on the delegate returns the piece to D top in a fresh session; never re-delegated; draft discarded', async () => {
    run = await runDelegation({ post: { 'work:0': 'red' } });
    expect(run.stand.task.state.task).toBe('done');
    const works = tierRows(run).filter((t) => t.stepDefId === 'work');
    expect(works.map((t) => [t.round, t.out.route, t.out.delegated ?? false])).toEqual([
      [0, LOCAL_ID, true],
      [1, D_LABEL, false],
    ]);
    expect(works[1]?.out).toMatchObject({ model: 'opus', cause: { why: 'delegated-failure' } });
    expect(delegateRows(run)[1]).toEqual({
      verdict: 'keep',
      reasons: ['unit already had a delegated-failure: it stays on the default provider'],
    });
    // Свежая сессия: повтор на D не продолжает разговор делегата.
    const conts = run.lines().flatMap((l) => {
      if (l.kind !== 'decision') return [];
      const d = l.data as { class?: string; reasons?: string[]; output?: { mode?: string } };
      return d.class === 'continuation' && d.reasons?.includes('no live session of step work')
        ? [d.output?.mode]
        : [];
    });
    expect(conts).toEqual(['fresh', 'fresh']);
    // Черновик делегата выброшен: копия вернулась к базе единицы до повтора.
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe('export const a = 1;\n');
  });

  it('S3 a delegate edit outside its piece is refused at L2 before any review', async () => {
    run = await runDelegation({
      edits: { 'work:0': { [PIECE]: 'export const a = 2;\n', 'src/other.ts': 'x\n' } },
    });
    const text = run
      .lines()
      .map((l) => JSON.stringify(l))
      .join('\n');
    expect(text).toContain('delegated piece edited outside its paths (L2): src/other.ts');
    const order = tierRows(run).map((t) => `${t.stepDefId}:${t.round}`);
    // Ревью не тратится на чужой объём: следующий шаг после отказа — повтор работы на D.
    expect(order).toEqual(['work:0', 'work:1', 'review:0']);
    expect(tierRows(run)[1]?.out.cause?.why).toBe('delegated-failure');
    // Чужой файл делегата ушёл вместе с черновиком.
    expect(existsSync(join(run.repo, 'src/other.ts'))).toBe(false);
  });

  it('S4 a stalled delegate gives no outcome and the piece escalates to D', async () => {
    run = await runDelegation({
      plan: { [DELEGATE_MODEL]: { 'work:0': 'stall' } },
      // Срок только у делегата: ход D под нагрузкой дольше 300 мс не должен обрываться (F-276).
      timeoutByModel: { [DELEGATE_MODEL]: 300 },
    });
    expect(run.stand.task.state.task).toBe('done');
    const works = tierRows(run).filter((t) => t.stepDefId === 'work');
    expect(works[0]?.out.delegated).toBe(true);
    expect(works[1]?.out).toMatchObject({ route: D_LABEL, cause: { why: 'delegated-failure' } });
    // Заглушка видела запрос делегата и оборванный клиентом поток.
    expect(run.stub.stub.requests.find((r) => r.model === DELEGATE_MODEL)?.aborted).toBe(true);
  });

  it('S5 a busy local slot skips the delegate: the top pick runs, no wait', async () => {
    run = await runDelegation({ slotHeld: (id) => id === LOCAL_ID });
    expect(run.stand.task.state.task).toBe('done');
    const [work] = tierRows(run);
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
    expect(work?.out).toMatchObject({ route: D_LABEL, delegated: false });
    expect(work?.reasons).toContain(
      `delegate claude/local:own/${DELEGATE_MODEL} skipped: local slot busy — the top pick runs, no wait`,
    );
    expect(spentByRoute(run)[LOCAL_ID]).toBeUndefined();
  });

  it.each([
    [
      'risk path',
      { unitPaths: ['db/migrations/001.sql'] },
      'risk R3 above R1: path db/migrations/001.sql is migration (schema migration: a wrong step damages stored data): R2 → R3',
    ],
    [
      'uncovered piece',
      { unitPaths: ['tools/x.ts'] },
      'piece is not covered by its contract check: contract check unit-tests does not reach tools/x.ts',
    ],
    [
      'max quality',
      { profile: 'max-quality' as const },
      'profile max-quality keeps delegation off: every piece runs on the default provider',
    ],
  ])('S6 %s keeps the piece on D with the named reason', async (_name, setup, reason) => {
    const path = 'unitPaths' in setup ? (setup.unitPaths[0] ?? PIECE) : PIECE;
    run = await runDelegation({ ...setup, edits: { 'work:0': { [path]: 'x\n' } } });
    const [first] = delegateRows(run);
    expect(first?.verdict).toBe('keep');
    expect(first?.reasons).toContain(reason);
    expect(tierRows(run)[0]?.out).toMatchObject({ route: D_LABEL, delegated: false });
    expect(spentByRoute(run)[LOCAL_ID]).toBeUndefined();
  });

  it('S7 the reviewer of a delegated piece below the delegate class is raised by class', async () => {
    run = await runDelegation({
      modelCeiling: 'sonnet',
      routeCapabilities: { [LOCAL_ID]: { [DELEGATE_MODEL]: 'frontier' } },
    });
    const review = tierRows(run).find((t) => t.stepDefId === 'review');
    expect(tierRows(run)[0]?.out.delegated).toBe(true);
    expect(review?.out).toMatchObject({ route: D_LABEL, model: 'opus' });
    expect(review?.reasons.join('\n')).toMatch(
      /reviewer of delegated work: capability strong vs author frontier .*; reviewer raised sonnet → opus/,
    );
  });

  it('S8 the saving ledger of a returned piece shows its negative sign', async () => {
    run = await runDelegation({ post: { 'work:0': 'red' } });
    const pieces = ledgerPiecesOf(
      run.lines(),
      () => 2_000,
      (route) => route.startsWith('local:'),
    );
    expect(pieces).toHaveLength(1);
    expect(pieces[0]).toMatchObject({ delegateCost: 0, redoCost: 2_500, returned: true });
    const ledger = savingLedger(pieces);
    expect(ledger.total).toBe(-500);
    expect(ledger.lines.at(-1)).toBe('delegation saving -500 budget tokens');
  });

  it('the switch off (no delegation section) never calls the judge and runs every step on D', async () => {
    run = await runDelegation({ lead: leadOn({ enabled: false }) });
    expect(delegateRows(run)).toEqual([]);
    expect(tierRows(run).every((t) => t.out.route === D_LABEL)).toBe(true);
  });
});

/**
 * Суд по КУСКУ (этап 18, WP3, A1, P221): класс задачи механику не держит, риск — `decideRisk`
 * куска, покрытие — проверка договора куска в плане и её замыкание в реестре копии.
 */
describe('stage 18 WP3: the delegation judge works per piece (P221)', () => {
  it('A1 the mechanical piece of an L task is delegated and passes the ladder', async () => {
    run = await runDelegation({ taskClass: 'L' });
    expect(delegateRows(run)[0]).toEqual({
      verdict: 'delegate',
      reasons: [`trivial piece, floor light: delegates meeting it ${DELEGATE_LABEL}`],
    });
    const works = tierRows(run).filter((t) => t.stepDefId === 'work');
    // Одна попытка работы — на делегате, без повтора на D: ступени приняли правку.
    expect(works.map((t) => [t.round, t.out.route, t.out.delegated ?? false])).toEqual([
      [0, LOCAL_ID, true],
    ]);
    expect(run.stand.task.state.task).toBe('done');
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe('export const a = 2;\n');
  });

  it('a covered piece is delegated even when the task-level classify says uncovered', async () => {
    run = await runDelegation({ checkCovered: false });
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
  });

  it('a piece whose contract check is missing from the registry stays on D, named', async () => {
    run = await runDelegation({ pieceCheck: 'gone' });
    expect(delegateRows(run)[0]?.reasons).toContain(
      'piece is not covered by its contract check: contract check gone is not in the check registry of r1',
    );
    expect(tierRows(run)[0]?.out).toMatchObject({ route: D_LABEL, delegated: false });
  });

  it('an unread registry leaves coverage unknown: the piece stays on D, named', async () => {
    run = await runDelegation({ registry: null });
    expect(delegateRows(run)[0]?.reasons).toContain(
      'check coverage of the piece is unknown: check registry of r1 unread: check registry not wired',
    );
  });

  it('a piece on a contracts path is R2 and stays on D with the rule named', async () => {
    const path = 'packages/contracts/src/x.ts';
    // Реестр покрывает и договоры: держит кусок только правило пути, не непокрытость.
    const registry = {
      ...STAND_REGISTRY,
      units: {
        ...STAND_REGISTRY.units,
        contracts: { paths: ['packages/contracts'], consumes: [] },
      },
    };
    run = await runDelegation({
      unitPaths: [path],
      registry,
      edits: { 'work:0': { [path]: 'x\n' } },
    });
    expect(delegateRows(run)[0]?.reasons.join('\n')).toMatch(
      /^risk R2 above R1: path packages\/contracts\/src\/x\.ts is public-contract/m,
    );
    expect(spentByRoute(run)[LOCAL_ID]).toBeUndefined();
  });

  it('an implement piece with delegation.implement off stays on D: flag off named', async () => {
    run = await runDelegation({
      unitRole: 'implement',
      delegateRoles: ['mechanical', 'implement'],
    });
    expect(delegateRows(run)[0]?.reasons).toContain(
      'implement pieces are not delegated: delegation.implement is off',
    );
    expect(tierRows(run)[0]?.out).toMatchObject({ route: D_LABEL, delegated: false });
  });

  it('an implement piece of an S task with the flag on is routine: delegated at the strong floor', async () => {
    run = await runDelegation({
      unitRole: 'implement',
      delegateRoles: ['mechanical', 'implement'],
      lead: leadOn({ implement: true }),
      routeCapabilities: { [LOCAL_ID]: { [DELEGATE_MODEL]: 'strong' } },
    });
    expect(delegateRows(run)[0]).toEqual({
      verdict: 'delegate',
      reasons: [`routine piece, floor strong: delegates meeting it ${DELEGATE_LABEL}`],
    });
    expect(tierRows(run)[0]?.out).toMatchObject({ route: LOCAL_ID, delegated: true });
    expect(run.stand.task.state.task).toBe('done');
  });
});
