import { SECRET_MASK } from '@agentdeck/dlp/secret-mask';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DELEGATE_MODEL,
  delegateRows,
  tierRows,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';
import {
  DELEGATE_WIRE_MODEL,
  D_ROUTE_ID,
  Q_ROUTE_ID,
  QWEN_MECHANICAL,
  launchSet,
  launchTriples,
  leadOn,
  runLane,
  type LaneRun,
} from './__fixtures__/delegation-lanes.ts';

/**
 * P199 (этап 18, §3.4/§3.11): маршрут вне разрешённого набора не получает ни байта задачи; набор
 * собирает настоящий суд уровней (`resolveAllowedRoutes` через `launchRouteResolution`), решает
 * настоящая пара судов `delegate` + `tier` на настоящем цикле дирижёра, байты видит заглушка модели
 * на границе HTTP. Файлы проекта (уровень 4) набор только сужают. Бриф делегата идёт через ту же
 * маску выхода, что и бриф D (`maskSink` в `buildBrief`).
 */

let run: LaneRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

/** Запросы заглушки к модели делегата и к D, по именам моделей. */
function bytesTo(r: DelegationRun, model: string): string[] {
  return r.stub.stub.requests.filter((q) => q.model === model).map((q) => q.raw);
}
const REPO_FILE = 'r1: .agentdeck/project.json';
const D_ONLY = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: D_ROUTE_ID },
  modelPattern: '*',
};
const TASK_TEXT = 'Implement a in src/a.ts';

describe('stage 18 P199: the allowed set decides who receives task bytes', () => {
  it('control: a delegate granted at level 2 receives the task, D receives only the review', async () => {
    run = await runLane({
      routes: launchTriples({ enabled: true, allow: [QWEN_MECHANICAL] }),
      lead: leadOn(),
      briefTask: TASK_TEXT,
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
    expect(tierRows(run)[0]?.out).toMatchObject({ adapter: 'qwen', route: Q_ROUTE_ID });
    expect(bytesTo(run, DELEGATE_WIRE_MODEL)).toHaveLength(1);
    expect(bytesTo(run, DELEGATE_WIRE_MODEL)[0]).toContain(TASK_TEXT);
  });

  it('no allowlist row: the second CLI is in the set as a second reviewer only, its model gets no byte', async () => {
    const routes = launchTriples({ enabled: true, allow: [] });
    // Контроль набора: вход Qwen есть, но с одной ролью — второе ревью.
    expect(routes.find((r) => r.adapter === 'qwen')?.roles).toEqual(['cross-review']);
    run = await runLane({ routes, lead: leadOn(), briefTask: TASK_TEXT });
    expect(run.stand.task.state.task).toBe('done');
    expect(delegateRows(run)[0]?.verdict).toBe('keep');
    expect(delegateRows(run)[0]?.reasons).toContain(
      'single-provider: no allowlisted delegate grants this role',
    );
    expect(tierRows(run).every((t) => t.out.adapter === 'claude' && !t.out.delegated)).toBe(true);
    expect(bytesTo(run, DELEGATE_WIRE_MODEL)).toEqual([]);
    expect(bytesTo(run, 'opus').length).toBeGreaterThan(0);
  });

  it('a delegate written while delegation is off is not in the set: the grant is not read', async () => {
    const routes = launchTriples({ enabled: false, allow: [QWEN_MECHANICAL] });
    expect(routes.find((r) => r.adapter === 'qwen')?.roles).toEqual(['cross-review']);
    run = await runLane({ routes, lead: leadOn({ enabled: false }), briefTask: TASK_TEXT });
    expect(bytesTo(run, DELEGATE_WIRE_MODEL)).toEqual([]);
  });

  it('the repo file (level 4) narrows the delegate away: no byte reaches it, the set names the narrowing', async () => {
    const delegation = { enabled: true, allow: [QWEN_MECHANICAL] };
    const resolution = launchSet(delegation, [
      { level: 4, source: REPO_FILE, routes: [D_ONLY as never] },
    ]);
    expect(resolution.kind).toBe('set');
    if (resolution.kind !== 'set') return;
    expect(resolution.allowedRoutes.map((r) => r.adapter)).toEqual(['claude']);
    expect(resolution.applied).toContainEqual(
      expect.objectContaining({ level: 4, reason: expect.stringContaining('narrowed away') }),
    );
    run = await runLane({
      routes: resolution.allowedRoutes,
      lead: leadOn(),
      briefTask: TASK_TEXT,
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(bytesTo(run, DELEGATE_WIRE_MODEL)).toEqual([]);
    expect(delegateRows(run)[0]?.verdict).toBe('keep');
  });

  it('the repo file cannot widen: a route outside the set and a role beyond the grant are rejected and named', () => {
    const resolution = launchSet({ enabled: false, allow: [] }, [
      {
        level: 4,
        source: REPO_FILE,
        routes: [
          D_ONLY as never,
          // Qwen уже в наборе только как второе ревью — «механика» шире его ролей.
          {
            adapter: 'qwen',
            route: { kind: 'cli-login', id: Q_ROUTE_ID },
            modelPattern: '*',
            roles: ['cross-review', 'mechanical'],
          } as never,
          // Codex в наборе нет вовсе — это расширение набора.
          {
            adapter: 'codex',
            route: { kind: 'cli-login', id: 'cli-login:codex' },
            modelPattern: '*',
          } as never,
        ],
      },
    ]);
    expect(resolution.kind).toBe('set');
    if (resolution.kind !== 'set') return;
    expect(resolution.allowedRoutes.find((r) => r.adapter === 'qwen')?.roles).toEqual([
      'cross-review',
    ]);
    expect(resolution.allowedRoutes.some((r) => r.adapter === 'codex')).toBe(false);
    expect(resolution.rejected.map((e) => e.reason)).toEqual(
      expect.arrayContaining([
        `${REPO_FILE}: adds role mechanical beyond cross-review (only level 2 widens)`,
        `${REPO_FILE}: adds a route outside the allowed set (only level 2 widens)`,
      ]),
    );
  });

  it('a level-2 grant is still narrowed by the repo file down to second review only', () => {
    const resolution = launchSet({ enabled: true, allow: [QWEN_MECHANICAL] }, [
      {
        level: 4,
        source: REPO_FILE,
        routes: [
          D_ONLY as never,
          {
            adapter: 'qwen',
            route: { kind: 'cli-login', id: Q_ROUTE_ID },
            modelPattern: DELEGATE_MODEL,
            roles: ['cross-review'],
          } as never,
        ],
      },
    ]);
    expect(resolution.kind).toBe('set');
    if (resolution.kind !== 'set') return;
    expect(resolution.allowedRoutes.find((r) => r.adapter === 'qwen')?.roles).toEqual([
      'cross-review',
    ]);
  });
});

describe('stage 18 P199: the brief of a delegate goes through the same output mask as the brief of D', () => {
  // Форма токена собрана по частям, как в DLP-тестах: целый литерал ловят сканеры секретов (F-275).
  const SHAPED = ['ghp', '_', '0123456789abcdefghijklmnopqrstuvwxyzAB'].join('');
  const PINNED = 'pin-secret-value-4711';

  it('shaped and pinned secrets of the task text never reach the delegate model, the mask stands in their place', async () => {
    run = await runLane({
      routes: launchTriples({ enabled: true, allow: [QWEN_MECHANICAL] }),
      lead: leadOn(),
      briefTask: `${TASK_TEXT}; token ${SHAPED}; key ${PINNED}`,
      known: [PINNED],
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(tierRows(run)[0]?.out).toMatchObject({ adapter: 'qwen', delegated: true });
    const [sent] = bytesTo(run, DELEGATE_WIRE_MODEL);
    expect(sent).toBeDefined();
    expect(sent).toContain(TASK_TEXT);
    expect(sent).toContain(SECRET_MASK);
    expect(sent).not.toContain(SHAPED);
    expect(sent).not.toContain(PINNED);
    // Контроль: бриф D (ревью) идёт через ту же маску.
    for (const body of bytesTo(run, 'opus')) {
      expect(body).not.toContain(SHAPED);
      expect(body).not.toContain(PINNED);
    }
  });
});
