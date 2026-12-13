import { describe, expect, it } from 'vitest';

import { pnpmPinOf, pnpmSwitchVerdict } from './pnpm-switch.mjs';

/**
 * `pnpm run doctor`: может ли глобальный pnpm переключиться на прибитый в `packageManager`. На
 * pnpm 12 переключаются только 10.34.5+ и 11.10.0+ — старый ставит версию 12 без исполняемого файла
 * и падает на каждом вызове; ядро зовёт `pnpm` из PATH, так что это отказ, а не совет.
 */
const statusOf = (versions: (string | undefined)[], pin: string) =>
  versions.map((v) => ({ v, status: pnpmSwitchVerdict(v, pin).status }));
const all = (versions: (string | undefined)[], status: string) =>
  versions.map((v) => ({ v, status }));

describe('pnpmSwitchVerdict', () => {
  it('a global pnpm that cannot switch to a pinned 12 is blocking and names the fix', () => {
    const versions = ['9.15.4', '10.0.0', '10.20.0', '10.34.4', '11.0.0', '11.9.9'];
    expect(statusOf(versions, '12.21.0')).toEqual(all(versions, 'fail'));
    const verdict = pnpmSwitchVerdict('10.20.0', '12.21.0');
    expect(verdict.title).toBe('pnpm 10.20.0 не переключается на прибитый pnpm 12.21.0');
    expect(verdict.detail).toMatch(/npm i -g pnpm@12\.21\.0/);
  });

  it('another major that can switch warns: it works, every call pays the hand-off', () => {
    const versions = ['10.34.5', '10.34.9', '11.10.0', '11.28.12', '13.0.0'];
    expect(statusOf(versions, '12.21.0')).toEqual(all(versions, 'warn'));
  });

  it('the pinned version, or the same major, passes', () => {
    const versions = ['12.21.0', 'v12.21.0', '12.20.1', '12.22.0'];
    expect(statusOf(versions, '12.21.0')).toEqual(all(versions, 'ok'));
  });

  it('below a pin older than 12 nothing blocks: the switch floor concerns 12 only', () => {
    expect(pnpmSwitchVerdict('10.20.0', '10.28.0').status).toBe('ok');
    expect(pnpmSwitchVerdict('9.15.4', '10.28.0').status).toBe('warn');
  });

  it('no pnpm in PATH is blocking, not silently fine', () => {
    expect(pnpmSwitchVerdict(undefined, '12.21.0').status).toBe('fail');
    expect(pnpmSwitchVerdict('garbage', '12.21.0').title).toBe('pnpm не найден в PATH');
  });
});

describe('pnpmPinOf', () => {
  it('reads the pnpm pin, with or without a hash; another manager is no pin', () => {
    expect(pnpmPinOf('pnpm@12.21.0')).toBe('12.21.0');
    expect(pnpmPinOf('pnpm@12.21.0+sha512.abc')).toBe('12.21.0');
    expect(pnpmPinOf('yarn@4.5.0')).toBeUndefined();
    expect(pnpmPinOf(undefined)).toBeUndefined();
  });
});
