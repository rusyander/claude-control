import { describe, expect, it } from 'vitest';

import { NODE_FLOOR, nodeVersionVerdict } from './node-floor.mjs';

/**
 * Нижняя граница Node для `pnpm run doctor`. Сервер стартует с 22.6 (`--experimental-strip-types`),
 * но тесты гоняет vitest 5, а ему нужен `^22.12 || ^24 || >=26`: на 22.6–22.11 панель поднимется,
 * а `pnpm test` и предкоммитная проверка — нет. Нечётные 23 и 25 vitest не поддерживает, но панель
 * на них работает — предупреждение, а не отказ.
 */
const statusOf = (versions: string[]) =>
  versions.map((v) => ({ v, status: nodeVersionVerdict(v).status }));
const all = (versions: string[], status: string) => versions.map((v) => ({ v, status }));

describe('nodeVersionVerdict', () => {
  it('the floor is 22.12', () => {
    expect(NODE_FLOOR).toBe('22.12');
  });

  it('below 22.12 is blocking, including the 22.6–22.11 range the server alone would accept', () => {
    const versions = [
      '18.20.4',
      '20.19.0',
      '21.7.3',
      '22.0.0',
      '22.5.1',
      '22.6.0',
      '22.11.0',
      'v22.11.9',
    ];
    expect(statusOf(versions)).toEqual(all(versions, 'fail'));
  });

  it('22.12+, 24 and 26+ pass', () => {
    const versions = ['22.12.0', '22.23.2', 'v22.12.0', '24.0.0', '24.14.1', '26.0.0', '27.1.0'];
    expect(statusOf(versions)).toEqual(all(versions, 'ok'));
  });

  it('odd 23 and 25 warn without blocking: the test toolchain does not support them', () => {
    const versions = ['23.0.0', '23.11.1', '25.0.0', '25.2.1'];
    expect(statusOf(versions)).toEqual(all(versions, 'warn'));
    expect(nodeVersionVerdict('23.11.1').detail).toMatch(/vitest/);
  });

  it('a blocking verdict names what breaks: below 22.6 the server, 22.6–22.11 only the tests', () => {
    expect(nodeVersionVerdict('22.5.1').detail).toMatch(/сервер не стартует/);
    expect(nodeVersionVerdict('22.11.0').detail).not.toMatch(/сервер не стартует/);
    expect(nodeVersionVerdict('22.11.0').detail).toMatch(/тесты/);
  });

  it('an unparseable version is blocking, not silently fine', () => {
    expect(nodeVersionVerdict('garbage').status).toBe('fail');
  });
});
