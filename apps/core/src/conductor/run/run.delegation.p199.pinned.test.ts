import { afterEach, describe, expect, it } from 'vitest';
import { DELEGATE_MODEL, delegateRows, tierRows } from './__fixtures__/delegation-stand.ts';
import {
  DELEGATE_WIRE_MODEL,
  QWEN_MECHANICAL_PINNED,
  Q_ROUTE_ID,
  launchSet,
  leadOn,
  runLane,
  type LaneRun,
} from './__fixtures__/delegation-lanes.ts';

/**
 * P199, запись делегата с закреплённой моделью на входе CLI (`{adapter:'qwen', model:'qwen-coder',
 * roles:['mechanical']}`): человек разрешил механику именно на этой модели. Вход Qwen (`*`, только
 * второе ревью) шаблоном её покрывает, но роли механики не держит — запись входит в набор своей
 * тройкой, а не теряется молча (`resolveAllowedRoutes`). Склеить её роль во вход `*` нельзя: это
 * выдало бы механику на любой модели Qwen. Дальше настоящий цикл дирижёра: кусок уходит делегату на
 * закреплённой модели, ни одного запроса к модели CLI по умолчанию.
 */

let run: LaneRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const DELEGATION = { enabled: true, allow: [QWEN_MECHANICAL_PINNED] };

describe('stage 18 P199: a model-pinned delegate grant on a CLI login is not lost silently', () => {
  it('the set carries the pinned triple with the mechanical role; the login stays cross-review only', () => {
    const resolution = launchSet(DELEGATION);
    expect(resolution.kind).toBe('set');
    if (resolution.kind !== 'set') return;
    const qwen = resolution.allowedRoutes
      .filter((r) => r.adapter === 'qwen' && r.route.id === Q_ROUTE_ID)
      .map((r) => [r.modelPattern, r.roles]);
    expect(qwen).toEqual([
      ['*', ['cross-review']],
      [DELEGATE_MODEL, ['mechanical']],
    ]);
    expect(resolution.applied).toContainEqual({
      level: 2,
      path: `routes.qwen/${Q_ROUTE_ID}/${DELEGATE_MODEL}`,
      reason: 'level 2 grant: mechanical',
    });
    expect(resolution.rejected).toEqual([]);
  });

  it('the conductor hands the piece to the delegate on the pinned model, never the CLI default', async () => {
    const resolution = launchSet(DELEGATION);
    if (resolution.kind !== 'set') throw new Error('refused');
    run = await runLane({ routes: resolution.allowedRoutes, lead: leadOn() });
    expect(run.stand.task.state.task).toBe('done');
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
    expect(tierRows(run)[0]?.out).toMatchObject({
      adapter: 'qwen',
      route: Q_ROUTE_ID,
      model: DELEGATE_MODEL,
      delegated: true,
    });
    const asked = (m: string) => run!.stub.stub.requests.filter((q) => q.model === m).length;
    expect(asked(DELEGATE_MODEL)).toBe(1);
    expect(asked(DELEGATE_WIRE_MODEL)).toBe(0);
  });
});
