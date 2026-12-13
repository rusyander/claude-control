import { describe, expect, it } from 'vitest';
import { cleanGlob, cleanGlobs } from './clean-glob.ts';

/** Единственная копия чистки масок плана для суда владения: звенья `..` и точки в буквальной голове. */
describe('cleanGlob', () => {
  it('drops dot segments in the literal head and keeps the wildcard tail as written', () => {
    expect(cleanGlob('packages/api/../cli/x.ts')).toBe('packages/cli/x.ts');
    expect(cleanGlob('./src/**/*.ts')).toBe('src/**/*.ts');
    expect(cleanGlob('packages/api/.*')).toBe('packages/api/.*');
  });

  it('a mask that leaves the repository root names nothing', () => {
    expect(cleanGlob('../x.ts')).toBeUndefined();
    expect(cleanGlob('a/../../x.ts')).toBeUndefined();
  });

  it('a `..` after a wildcard names nothing: the prefix before the wildcard is not claimed (F-240)', () => {
    expect(cleanGlob('src/*/../../lib/x.ts')).toBeUndefined();
    expect(cleanGlob('src/**/../x.ts')).toBeUndefined();
    expect(cleanGlobs(['src/*/../../lib/x.ts', 'lib/**'])).toEqual(['lib/**']);
  });

  it('a name that only contains dots is not a `..` segment', () => {
    expect(cleanGlob('src/*/a..b.ts')).toBe('src/*/a..b.ts');
  });
});
