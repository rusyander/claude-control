import { afterEach, describe, expect, it } from 'vitest';
import { SOLO_UNIT } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { resolveAllowedRoutes } from '../../policy/resolve/resolve.ts';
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
import type { CommandEnv, SetRoutePorts } from './commands.types.ts';
import { decideSetRoute } from './set-route.ts';

/**
 * P118, уровень 2: расширить разрешённый набор может только живая команда человека `set-route`;
 * слои 3–5 тем же набором троек расширить не могут (`policy/resolve`). Обязательный контур не
 * обходится и командой. Прошедший суд набор ложится строкой `routes.set`, и свёртка читает его
 * поверх набора `task.created`.
 */

const open: LiveTask[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
});

const KINDS: Record<string, 'cli-login' | 'api-key' | 'local' | 'gateway'> = {
  [LOGIN.route.id]: 'cli-login',
  [API_KEY.route.id]: 'api-key',
  [QWEN.route.id]: 'local',
  'gateway:corp': 'gateway',
};
const ports = (over: Partial<SetRoutePorts> = {}): SetRoutePorts => ({
  routeOf: (id) => (KINDS[id] ? { kind: KINDS[id] } : undefined),
  ...over,
});
const env = (p?: SetRoutePorts): CommandEnv => ({ ...commandEnv(), routes: () => p });
const GW = {
  adapter: 'claude',
  route: { kind: 'gateway' as const, id: 'gateway:corp' },
  modelPattern: '*',
};

describe('set-route (P118 level 2)', () => {
  it('widening by the command is accepted and NAMED; the same widening by a level-4 layer is rejected', () => {
    const decision = decideSetRoute([LOGIN], [LOGIN, QWEN], ports());
    expect(decision).toMatchObject({ ok: true, widened: [QWEN], narrowed: [] });
    const layer = resolveAllowedRoutes({
      launch: [LOGIN],
      cliLoginOf: () => undefined,
      narrowings: [{ level: 4, source: 'project', routes: [LOGIN, QWEN] }],
    });
    expect(layer.kind === 'set' && layer.allowedRoutes).toEqual([LOGIN]);
    expect(layer.rejected.map((e) => e.level)).toEqual([4]);
  });

  it('stage 18: a role added to a known triple is a widening, by the role rule of the tier judge', () => {
    const mech = { ...QWEN, roles: ['mechanical' as const] };
    const both = { ...QWEN, roles: ['mechanical' as const, 'implement' as const] };
    // Голая чужая тройка при D=claude — только второе ревью: роль механики сверх неё — шире.
    expect(decideSetRoute([LOGIN, QWEN], [LOGIN, mech], ports(), 'claude')).toMatchObject({
      ok: true,
      widened: [mech],
    });
    expect(decideSetRoute([LOGIN, mech], [LOGIN, both], ports(), 'claude')).toMatchObject({
      ok: true,
      widened: [both],
    });
    // Та же роль или уже — не шире; без D роли не судятся (все тройки — все роли).
    expect(decideSetRoute([LOGIN, both], [LOGIN, mech], ports(), 'claude')).toMatchObject({
      ok: true,
      widened: [],
      // F-226: роль implement ушла — тройка осталась на месте, но набор сужен, и это названо.
      narrowed: [both],
    });
    // Роли не изменились — не сужено; без D роли не судятся.
    expect(decideSetRoute([LOGIN, mech], [LOGIN, mech], ports(), 'claude')).toMatchObject({
      narrowed: [],
    });
    expect(decideSetRoute([LOGIN, both], [LOGIN, mech], ports())).toMatchObject({ narrowed: [] });
    expect(decideSetRoute([LOGIN, QWEN], [LOGIN, mech], ports())).toMatchObject({
      ok: true,
      widened: [],
    });
  });

  it('F-149 a default provider named for a unit counts: the bare triple of that CLI widens there', () => {
    const codexCross = {
      adapter: 'codex',
      route: QWEN.route,
      modelPattern: '*',
      roles: ['cross-review' as const],
    };
    const codexBare = { adapter: 'codex', route: QWEN.route, modelPattern: '*' };
    const current = [LOGIN, codexCross];
    const wanted = [LOGIN, codexBare];
    expect(decideSetRoute(current, wanted, ports(), 'claude')).toMatchObject({ widened: [] });
    expect(decideSetRoute(current, wanted, ports(), ['claude', 'codex'])).toMatchObject({
      widened: [codexBare],
    });
  });

  it('F-149 applier: a unit-level set-cli default override is part of the widening judge', async () => {
    const codexCross = {
      adapter: 'codex',
      route: QWEN.route,
      modelPattern: '*',
      roles: ['cross-review' as const],
    };
    const codexBare = { adapter: 'codex', route: QWEN.route, modelPattern: '*' };
    const { task: t } = await homeTask({
      allowedRoutes: [LOGIN, codexCross],
      defaultAdapter: 'claude',
    });
    open.push(t);
    t.append({
      kind: 'override.set',
      actor: 'core',
      data: {
        cmdId: newId(),
        scope: 'unit',
        scopeId: newId(),
        field: 'defaultAdapter',
        value: 'codex',
        timing: 'now',
      } as never,
    });
    const got = await processCommand(
      t,
      envelope(t, 'set-route', {
        scope: 'task',
        scopeId: t.taskId,
        allowedRoutes: [LOGIN, codexBare],
      }),
      HUMAN_PROOF,
      env(ports()),
    );
    expect(got).toMatchObject({
      status: 'applied',
      outcome: { widened: expect.stringContaining('codex') },
    });
  });

  it('F-157 a set without a triple of the default provider is refused, as set-cli refuses a default outside the set', async () => {
    const refused = decideSetRoute([LOGIN, QWEN], [QWEN], ports(), 'claude');
    expect(refused).toMatchObject({
      ok: false,
      code: 'outside-allowed-set',
      reasons: [expect.stringContaining('default provider claude has no triple in the new set')],
    });
    // Названный единице или шагу D держится тем же правилом.
    expect(decideSetRoute([LOGIN, QWEN], [LOGIN], ports(), ['claude', 'qwen'])).toMatchObject({
      ok: false,
      code: 'outside-allowed-set',
      reasons: [expect.stringContaining('default provider qwen')],
    });
    // Набор с тройкой D (любой) проходит; задача до этапа 18 (D не назван) судится как раньше.
    expect(decideSetRoute([LOGIN, QWEN], [LOGIN], ports(), 'claude')).toMatchObject({ ok: true });
    expect(decideSetRoute([LOGIN, QWEN], [QWEN], ports())).toMatchObject({ ok: true });

    const { task: t } = await homeTask({ allowedRoutes: [LOGIN, QWEN], defaultAdapter: 'claude' });
    open.push(t);
    const got = await processCommand(
      t,
      envelope(t, 'set-route', { scope: 'task', scopeId: t.taskId, allowedRoutes: [QWEN] }),
      HUMAN_PROOF,
      env(ports()),
    );
    expect(got).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
    expect(allowedRoutesOf(t.state)).toEqual([LOGIN, QWEN]);
  });

  it('F-110 a triple with an empty roles list is refused (it grants nothing); the roles the judge derives are the absent field; a narrowed role list is named', () => {
    expect(decideSetRoute([LOGIN, QWEN], [{ ...LOGIN, roles: [] }, QWEN], ports())).toMatchObject({
      ok: false,
      code: 'outside-allowed-set',
      reasons: [expect.stringContaining('an empty roles list grants nothing')],
    });
    // Тройка делегата с одной ролью вместо двух: набор сужен, и ответ называет тройку (не «ничего»).
    const both = { ...QWEN, roles: ['mechanical' as const, 'implement' as const] };
    const mech = { ...QWEN, roles: ['mechanical' as const] };
    const narrowed = decideSetRoute([LOGIN, both], [LOGIN, mech], ports(), 'claude');
    expect(narrowed).toMatchObject({ ok: true, narrowed: [both] });
  });

  it('F-115 a set where the default provider keeps only triples with roles is refused: no lead step would have a route; the reason names the role', async () => {
    const crossOnly = { ...LOGIN, roles: ['cross-review' as const] };
    const allRoles = {
      ...LOGIN,
      roles: [
        'plan' as const,
        'implement' as const,
        'mechanical' as const,
        'cross-review' as const,
      ],
    };
    for (const only of [crossOnly, allRoles]) {
      const refused = decideSetRoute([LOGIN, QWEN], [only, QWEN], ports(), 'claude');
      expect(refused).toMatchObject({
        ok: false,
        code: 'outside-allowed-set',
        reasons: [expect.stringContaining('default provider claude keeps no lead triple')],
      });
    }
    // Тройка D без `roles` рядом с тройкой с ролями — шаг ведущего есть кому вести.
    expect(decideSetRoute([LOGIN], [crossOnly, LOGIN], ports(), 'claude')).toMatchObject({
      ok: true,
    });
    // Через команду: набор не меняется.
    const { task: t } = await homeTask({ allowedRoutes: [LOGIN, QWEN], defaultAdapter: 'claude' });
    open.push(t);
    const got = await processCommand(
      t,
      envelope(t, 'set-route', {
        scope: 'task',
        scopeId: t.taskId,
        allowedRoutes: [crossOnly, QWEN],
      }),
      HUMAN_PROOF,
      env(ports()),
    );
    expect(got).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
    expect(allowedRoutesOf(t.state)).toEqual([LOGIN, QWEN]);
  });

  it('F-64 only the effective default of a unit counts: a replaced or removed one does not forbid a legal narrowing', async () => {
    const setUnitDefault = (t: LiveTask, unitId: string, value: string | null): void => {
      t.append({
        kind: 'override.set',
        actor: 'core',
        data: {
          cmdId: newId(),
          scope: 'unit',
          scopeId: unitId,
          field: 'defaultAdapter',
          value,
          timing: 'now',
        } as never,
      });
    };
    const narrow = (t: LiveTask) =>
      processCommand(
        t,
        envelope(t, 'set-route', { scope: 'task', scopeId: t.taskId, allowedRoutes: [LOGIN] }),
        HUMAN_PROOF,
        env(ports()),
      );
    const fresh = async (): Promise<LiveTask> => {
      const { task: t } = await homeTask({
        allowedRoutes: [LOGIN, QWEN],
        defaultAdapter: 'claude',
      });
      open.push(t);
      return t;
    };
    // Замещён: qwen, затем claude на той же единице.
    const superseded = await fresh();
    const unit = newId();
    setUnitDefault(superseded, unit, 'qwen');
    setUnitDefault(superseded, unit, 'claude');
    expect(await narrow(superseded)).toMatchObject({ status: 'applied' });
    // Снят: qwen, затем `null`.
    const cleared = await fresh();
    setUnitDefault(cleared, unit, 'qwen');
    setUnitDefault(cleared, unit, null);
    expect(await narrow(cleared)).toMatchObject({ status: 'applied' });
    // Контроль: действующий D единицы — qwen: набор без него по-прежнему отказан.
    const live = await fresh();
    setUnitDefault(live, unit, 'claude');
    setUnitDefault(live, unit, 'qwen');
    expect(await narrow(live)).toMatchObject({ status: 'rejected', code: 'outside-allowed-set' });
  });

  it('F-64 a finished unit does not hold its default provider', async () => {
    const { task: t } = await homeTask({ allowedRoutes: [LOGIN, QWEN], defaultAdapter: 'claude' });
    open.push(t);
    const unitId = newId();
    t.append({
      kind: 'unit.created',
      actor: 'core',
      unitId,
      data: { unitId, repoKey: 'r1', branch: 'agentdeck/x', ownedPaths: [], ...SOLO_UNIT },
    });
    t.append({
      kind: 'override.set',
      actor: 'core',
      data: {
        cmdId: newId(),
        scope: 'unit',
        scopeId: unitId,
        field: 'defaultAdapter',
        value: 'qwen',
        timing: 'now',
      } as never,
    });
    const narrow = () =>
      processCommand(
        t,
        envelope(t, 'set-route', { scope: 'task', scopeId: t.taskId, allowedRoutes: [LOGIN] }),
        HUMAN_PROOF,
        env(ports()),
      );
    const before = await narrow();
    // Единица закрыта: её D суду шага больше не нужен.
    t.append({
      kind: 'unit.transition',
      actor: 'core',
      unitId,
      data: { unitId, event: 'close', from: 'planned', to: 'closed' },
    });
    const after = await narrow();
    expect(before).toMatchObject({ status: 'rejected' });
    expect(after).toMatchObject({ status: 'applied' });
  });

  it('narrowing is named too; an unregistered or mis-kinded route → unknown-route with every reason', () => {
    expect(decideSetRoute([LOGIN, API_KEY], [API_KEY], ports())).toMatchObject({
      ok: true,
      widened: [],
      narrowed: [LOGIN],
    });
    const bad = decideSetRoute(
      [LOGIN],
      [
        { ...LOGIN, route: { kind: 'cli-login', id: 'ghost' } },
        { ...QWEN, route: { kind: 'api-key', id: QWEN.route.id } },
      ],
      ports(),
    );
    expect(bad).toMatchObject({ ok: false, code: 'unknown-route' });
    expect(bad.ok === false && bad.reasons).toHaveLength(2);
  });

  it('required contour: only its gateway passes; gateway down → route_unavailable', () => {
    const required = ports({ contour: { contourId: 'corp', mode: 'required', gateway: 'up' } });
    expect(decideSetRoute([GW], [GW, API_KEY], required)).toMatchObject({
      ok: false,
      code: 'outside-allowed-set',
      reasons: [expect.stringContaining('contour corp is required')],
    });
    expect(decideSetRoute([LOGIN], [GW], required)).toMatchObject({ ok: true, widened: [GW] });
    expect(
      decideSetRoute(
        [GW],
        [GW],
        ports({ contour: { contourId: 'corp', mode: 'required', gateway: 'down' } }),
      ),
    ).toMatchObject({ ok: false, code: 'route_unavailable' });
    expect(
      decideSetRoute(
        [LOGIN],
        [API_KEY],
        ports({ contour: { contourId: 'corp', mode: 'best-effort', gateway: 'down' } }),
      ),
    ).toMatchObject({ ok: true });
  });

  it('applier: judged valid → routes.set line with the widening named; the fold reads it over task.created', async () => {
    const { task: t } = await homeTask({ allowedRoutes: [LOGIN] });
    open.push(t);
    const send = (allowedRoutes: unknown[]) =>
      processCommand(
        t,
        envelope(t, 'set-route', { scope: 'task', scopeId: t.taskId, allowedRoutes }),
        HUMAN_PROOF,
        env(ports()),
      );
    const got = await send([LOGIN, QWEN]);
    expect(got).toMatchObject({
      status: 'applied',
      outcome: { widened: 'qwen/local-own/qwen3-coder', narrowed: 'none' },
    });
    const line = readJournalLines(t.dir, t.taskId).lines.find((l) => l.kind === 'routes.set');
    expect(line?.data).toMatchObject({ allowedRoutes: [LOGIN, QWEN], widened: [QWEN] });
    expect(allowedRoutesOf(t.state)).toEqual([LOGIN, QWEN]);
    expect(t.state.created?.allowedRoutes).toEqual([LOGIN]);
    // Второй суд идёт против набора команды, а не `task.created`: QWEN уже разрешён — не расширение.
    expect(await send([QWEN])).toMatchObject({
      status: 'applied',
      outcome: { widened: 'none', narrowed: expect.stringContaining(LOGIN.route.id) },
    });
    expect(allowedRoutesOf(t.state)).toEqual([QWEN]);
  });

  it('applier refusals: unwired registry, unit scope, refused set, ended task', async () => {
    const { task: t } = await homeTask({ allowedRoutes: [LOGIN] });
    open.push(t);
    const send = (fields: Record<string, unknown>, e: CommandEnv) =>
      processCommand(t, envelope(t, 'set-route', fields), HUMAN_PROOF, e);
    const task = { scope: 'task', scopeId: t.taskId };
    expect(await send({ ...task, allowedRoutes: [QWEN] }, env(undefined))).toMatchObject({
      code: 'routes-unwired',
    });
    expect(
      await send({ scope: 'unit', scopeId: t.taskId, allowedRoutes: [QWEN] }, env(ports())),
    ).toMatchObject({ code: 'unknown-scope' });
    expect(
      await send(
        { ...task, allowedRoutes: [API_KEY] },
        env(ports({ contour: { contourId: 'corp', mode: 'required', gateway: 'up' } })),
      ),
    ).toMatchObject({ code: 'outside-allowed-set' });
    t.append({ kind: 'task.ended', actor: 'core', data: { outcome: 'cancelled' } });
    expect(await send({ ...task, allowedRoutes: [QWEN] }, env(ports()))).toMatchObject({
      status: 'rejected',
    });
  });
});
