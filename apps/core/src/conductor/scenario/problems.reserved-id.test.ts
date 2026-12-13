import { describe, expect, it } from 'vitest';
import { isReservedStepId, reservedStepIdProblem } from '@agentdeck/contracts/core/scenario';
import { isFusionDefId } from '../fusion/derive.ts';
import { isHandOffDefId } from '../next/hand-off.ts';
import { reservedIdProblems } from './problems.ts';

/**
 * Правило «id шага зарезервирован ядром» живёт в контрактах (`isReservedStepId`) — его читают и
 * ядро, и редактор панели. Ядро выдаёт такие id своими разборами (`isHandOffDefId`,
 * `isFusionDefId`); сетка ниже держит правило контрактов равным им: разошлись — красный тест, а не
 * шаг, который редактор пропустил, а ядро отказало ответом 422.
 */
const GRID = [
  'hand-off-0',
  'hand-off-1',
  'hand-off-9',
  'hand-off-10',
  'hand-off-99999',
  'hand-off-100000',
  'hand-off-01',
  'hand-off-1x',
  'hand-off-x1',
  'hand-off--1',
  'hand-off-1.5',
  'hand-off-',
  'hand-off',
  'hand-off-notes',
  'Hand-Off-1',
  'HAND-OFF-1',
  'hand-off-１',
  'xhand-off-1',
  'hand-off-1 ',
  'hand-off-1\n',
  'plan-fusion-0',
  'plan-fusion-1',
  'plan-fusion-5',
  'plan-fusion-9',
  'plan-fusion-10',
  'plan-fusion-01',
  'plan-fusion-1x',
  'plan-fusion-',
  'plan-fusion',
  'Plan-Fusion-1',
  'PLAN-FUSION-1',
  'plan-fusion-１',
  'plan-fusion-1\n',
  '',
  ' ',
  'work',
  'plan',
];

describe('isReservedStepId: правило контрактов равно разборам ядра', () => {
  it.each(GRID)('%j: контракты и разборы ядра согласны', (id) => {
    expect(isReservedStepId(id)).toBe(isHandOffDefId(id) || isFusionDefId(id));
  });

  it('сетка содержит и занятые, и свободные id — равенство не пустое', () => {
    const reserved = GRID.filter(isReservedStepId);
    expect(reserved).toEqual([
      'hand-off-1',
      'hand-off-9',
      'hand-off-10',
      'hand-off-99999',
      'plan-fusion-1',
      'plan-fusion-5',
      'plan-fusion-9',
    ]);
  });

  it('причина отказа ядра — та же строка, что у редактора, с id шага', () => {
    const scenario = { steps: [{ id: 'hand-off-3' }, { id: 'work' }] };
    expect(reservedIdProblems(scenario as never)).toEqual([reservedStepIdProblem('hand-off-3')]);
    expect(reservedStepIdProblem('hand-off-3')).toContain('hand-off-3: step id is reserved');
  });
});
