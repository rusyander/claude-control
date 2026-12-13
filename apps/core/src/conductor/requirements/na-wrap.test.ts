import { describe, expect, it } from 'vitest';
import { unwrapNa, wrapNa } from './na-wrap.ts';

describe('n/a wrapper of the requirements judge', () => {
  it('unwrapNa gives back what wrapNa put in, multi-line and bracketed reasons included', () => {
    for (const reason of ['not mine', 'a (b) c', 'line 1\nline 2', '', ') confirmed by review x y'])
      expect(unwrapNa(wrapNa(reason, 'step-1'))).toBe(reason);
  });

  it('text without the wrapper, with a blank step id, or with a tail after the step is not unwrapped', () => {
    expect(unwrapNa('not mine')).toBeNull();
    expect(unwrapNa('n/a (x)')).toBeNull();
    expect(unwrapNa('n/a (x) confirmed by review ')).toBeNull();
    expect(unwrapNa('n/a (x) confirmed by review s1 extra')).toBeNull();
    expect(unwrapNa('n/a (x) confirmed by review s1\n')).toBeNull();
    expect(unwrapNa('n/a (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBeNull();
    expect(unwrapNa('covered (x) confirmed by review s1')).toBeNull();
    expect(unwrapNa(') confirmed by review s1')).toBeNull();
  });
});
