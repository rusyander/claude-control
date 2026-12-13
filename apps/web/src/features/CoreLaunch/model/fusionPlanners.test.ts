import { describe, expect, it } from 'vitest';
import { FUSION_SLOTS_MAX, type Fusion } from '@agentdeck/contracts/core/fusion';
import { droppedPlanners, PLANNER_ROWS, withPlanner } from './fusionPlanners';

/**
 * Галочка планировщика (этап 18, P229) без разметки: новый идёт в конец, снятый уходит, а
 * четвёртый в полный список не встаёт — схема ядра больше трёх слотов не примет. Экран при полном
 * списке галочку закрывает, но функция держит предел сама: её зовут и с уже полным черновиком.
 */

const [claudeOwn, qwenOwn, qwenLogin] = PLANNER_ROWS;
const fusion = (planners: Fusion['planners']): Fusion => ({ enabled: true, planners });

describe('withPlanner: planner ticks keep the slot order and the three-slot cap', () => {
  it('a tick appends the row as a planner without a model; an untick removes it', () => {
    const one = withPlanner({}, fusion([{ adapter: 'codex' }]), qwenOwn!, true);
    expect(one.fusion?.planners).toEqual([
      { adapter: 'codex' },
      { adapter: 'qwen', route: 'local:own' },
    ]);
    const back = withPlanner({}, fusion(one.fusion!.planners), qwenOwn!, false);
    expect(back.fusion?.planners).toEqual([{ adapter: 'codex' }]);
  });

  it('a full list takes no fourth planner; the list stays as it was', () => {
    const full = fusion([{ adapter: 'codex' }, { adapter: 'gemini' }, qwenLoginPlanner()]);
    expect(full.planners).toHaveLength(FUSION_SLOTS_MAX);
    const out = withPlanner({}, full, claudeOwn!, true);
    expect(out.fusion?.planners).toEqual(full.planners);
  });

  it('re-ticking a row already in a full list keeps three and its slot (the planner is not moved)', () => {
    const full = fusion([qwenLoginPlanner(), { adapter: 'codex' }, { adapter: 'gemini' }]);
    const out = withPlanner({}, full, qwenLogin!, true);
    expect(out.fusion?.planners).toEqual(full.planners);
  });

  it('a planner with a model written by hand is not the row: ticks add beside it, an untick leaves it', () => {
    const byHand = { adapter: 'qwen', model: 'qwen3-coder' };
    const added = withPlanner({}, fusion([byHand]), qwenLogin!, true);
    expect(added.fusion?.planners).toEqual([byHand, { adapter: 'qwen' }]);
    const gone = withPlanner({}, added.fusion!, qwenLogin!, false);
    expect(gone.fusion?.planners).toEqual([byHand]);
  });

  it('a hand-written cli-login route is the same row as no route at all', () => {
    const written = fusion([{ adapter: 'qwen', route: 'cli-login:qwen' }]);
    expect(withPlanner({}, written, qwenLogin!, true).fusion?.planners).toEqual(written.planners);
    expect(withPlanner({}, written, qwenLogin!, false).fusion?.planners).toEqual([]);
  });
});

describe('droppedPlanners: planners the core pool will not take (F-113)', () => {
  const presence = {
    installed: ['claude', 'qwen'],
    routes: ['cli-login:claude', 'cli-login:qwen', 'local:own', 'gateway:corp'],
  };
  it('names a paid route and a foreign login; own login, own model and an unjudged route stay silent', () => {
    const list = fusion([
      { adapter: 'claude', route: 'gateway:corp' },
      { adapter: 'claude', route: 'cli-login:qwen' },
      { adapter: 'qwen', route: 'local:own' },
      { adapter: 'qwen' },
    ]);
    expect(droppedPlanners(list, presence).map((d) => [d.planner.route, d.fault])).toEqual([
      ['gateway:corp', 'paid-route'],
      ['cli-login:qwen', 'foreign-login'],
    ]);
    // Список маршрутов не пришёл — ничего не утверждается.
    expect(droppedPlanners(list, { ...presence, routes: null })).toEqual([]);
    expect(droppedPlanners(list, { ...presence, routes: undefined })).toEqual([]);
  });
});

function qwenLoginPlanner() {
  return { adapter: qwenLogin!.adapter };
}
