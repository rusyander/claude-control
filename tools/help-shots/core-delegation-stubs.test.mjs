/**
 * Подмены кадров справки о делегировании (`core-delegation-stubs.mjs`) против настоящего ядра: причина
 * разжалования кадра 16 и решения суда по кускам кадра 17 — те строки, что дают `delegateDemotionOf` и
 * `decideDelegation` на тех же фактах, а не выдуманный формат; форма строк маршрутов — по контракту
 * (`RouteCaps`: у входа CLI нет диалектов и привязка `cli-login`, у каждой строки есть images/streaming/
 * limitsToTell). Ядро грузится из исходников strip-types, как контракты.
 *
 *   node --test tools/help-shots/core-delegation-stubs.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decideDelegation } from '../../apps/core/src/economy/delegate/delegate.ts';
import { delegateDemotionOf } from '../../apps/core/src/economy/learned/demotion.ts';
import { PROMOTION_DEFAULT } from '../../packages/contracts/src/core/lead.ts';
import {
  PIECES,
  ROUTES,
  configWithMechanicalGrant,
  configWithOwnModels,
  withDefaultAdapter,
} from './core-delegation-stubs.mjs';

const PROJECT = 'repo';
const ADAPTER = 'claude';
const OWN = 'local:own';
const OWN_ROUTE = ROUTES.routes.find((r) => r.id === OWN);

/** Таблица обучения из колец заглушки: пробы руки `delegated` по ключу (проект, роль, маршрут, модель). */
function tableOfRings(model) {
  const firstPass = {};
  const firstPassKeys = {};
  for (const ring of ROUTES.rings.rings) {
    if (ring.samples === 0 || ring.project !== PROJECT) continue;
    const key = {
      project: ring.project,
      stepKind: 'work',
      adapter: ADAPTER,
      route: OWN,
      model: ring.role === 'implement' ? model : 'qwen-small',
      role: ring.role,
    };
    const id = `${key.project}|${key.role}|${key.route}|${key.model}`;
    firstPassKeys[id] = key;
    firstPass[id] = Array.from({ length: ring.samples }, (_, n) => ({
      sampleId: `s${n}`,
      at: n,
      passed: n < ring.passed,
      rung: key.model,
      class: 'S',
      arm: 'delegated',
      capability: ring.capability,
    }));
  }
  return { firstPass, firstPassKeys };
}

const ownModel = (id) => OWN_ROUTE.models.find((m) => m.id === id);

describe('help-shots delegation stubs match the real core', () => {
  it('the demotion reason of the routes frame is the line delegateDemotionOf writes', () => {
    const demotedModels = OWN_ROUTE.models.filter((m) => m.capability.demoted);
    assert.equal(demotedModels.length, 1);
    const model = demotedModels[0];
    const verdict = delegateDemotionOf(
      tableOfRings(model.id),
      { project: PROJECT, role: 'implement', adapter: ADAPTER, route: OWN, model: model.id },
      PROMOTION_DEFAULT,
    );
    assert.equal(verdict.demoted, true);
    // Разжалование в кадре — объект ядра {why, basis, project, role} (contracts `routes.ts`): охват —
    // пара ключа обучения, по которому суд разжаловал (F-174), а не голая строка.
    assert.deepEqual(model.capability.demoted, [
      { why: verdict.why, basis: verdict.basis, project: PROJECT, role: 'implement' },
    ]);
  });

  it('the routes reply names the default provider the way the core does (F-377)', () => {
    assert.equal(ROUTES.defaultAdapter, ADAPTER);
    const real = { routes: [], rings: undefined };
    assert.deepEqual(withDefaultAdapter(real), { ...real, defaultAdapter: ADAPTER });
  });

  /** Факты кусков кадра 17: что ядро знало бы о каждом куске (роль, договор, покрытие, путь). */
  const FACTS = {
    'unit-1': { role: 'mechanical', checkCovered: true, coverageWhy: 'covered' },
    'unit-2': { role: 'implement', checkCovered: true, coverageWhy: 'covered' },
    'unit-3': {
      role: 'implement',
      checkCovered: false,
      coverageWhy: 'contract check tests does not reach src/scheduler',
    },
  };
  const table = tableOfRings('qwen-large');

  for (const piece of PIECES) {
    const facts = FACTS[piece.name.split(':')[0]];
    it(`piece ${piece.name}: verdict, difficulty, floor and reasons are the court's own`, () => {
      assert.ok(facts, 'facts for the piece');
      const delegates = OWN_ROUTE.models
        .filter((m) => {
          const verdict = delegateDemotionOf(
            table,
            { project: PROJECT, role: facts.role, adapter: ADAPTER, route: OWN, model: m.id },
            PROMOTION_DEFAULT,
          );
          return !verdict.demoted;
        })
        .map((m) => ({ label: `${ADAPTER}/${OWN}/*=${m.id}`, capability: m.capability.class }));
      const decision = decideDelegation({
        enabled: true,
        implement: true,
        forcedOff: null,
        role: facts.role,
        stepKind: 'work',
        contractComplete: true,
        ownedPaths: ['src/piece'],
        taskClass: 'S',
        risk: { tier: 'R1', unknown: false, reasons: [] },
        checkCovered: facts.checkCovered,
        coverageWhy: facts.coverageWhy,
        midChecks: 'unit-tests',
        priorFailure: null,
        delegatedBefore: false,
        humanPin: null,
        delegates,
        top: 'strong',
        expectedSaving: piece.expectedSaving === null ? null : piece.expectedSaving,
      });
      assert.deepEqual(
        {
          verdict: piece.verdict,
          difficulty: piece.difficulty,
          floor: piece.floor,
          reasons: piece.reasons,
        },
        {
          verdict: decision.verdict,
          difficulty: decision.difficulty,
          floor: decision.floor,
          reasons: decision.reasons,
        },
      );
    });
  }

  it('routes rows carry the full RouteCaps and a cli-login binding without dialects', () => {
    for (const row of ROUTES.routes) {
      for (const field of ['images', 'streaming', 'limitsToTell']) {
        assert.equal(typeof row.caps[field], 'boolean', `${row.id}.caps.${field}`);
      }
      if (row.kind === 'cli-login') {
        assert.match(row.id, /^cli-login:[a-z-]+$/);
        assert.deepEqual(row.caps.dialects, []);
        assert.deepEqual(row.caps.binding, { via: 'cli-login', adapter: row.id.split(':')[1] });
      }
    }
  });

  it('every model with a class written by the person is offered to the config picker', () => {
    const view = configWithOwnModels({ doc: { routes: {} } });
    const ids = view.doc.routes.localOwn.models.map((m) => m.id);
    for (const m of OWN_ROUTE.models) assert.ok(ids.includes(m.id), m.id);
    for (const m of OWN_ROUTE.models) {
      if (m.capability.source !== 'you') continue;
      const written = view.doc.routes.localOwn.models.find((x) => x.id === m.id);
      assert.equal(written.capability, m.capability.class, m.id);
    }
    assert.equal(ownModel('qwen-large').capability.source, 'learned');
  });

  it('the grants frame config ticks mechanical on Claude own model and turns delegation on', () => {
    const view = configWithMechanicalGrant(configWithOwnModels({ doc: { routes: {} } }));
    const delegation = view.doc.lead.defaults.delegation;
    assert.equal(delegation.enabled, true);
    assert.deepEqual(delegation.allow, [
      { adapter: 'claude', route: 'local:own', roles: ['mechanical'] },
    ]);
  });
});
