import { describe, expect, it } from 'vitest';
import {
  decideOwnership,
  delegatedScopeRefusal,
  namesOnlySiblingPaths,
  ownedBySibling,
  ownershipBrief,
  pathsNamedIn,
} from './ownership.ts';
import { partUnitsOf } from './part-units.ts';

/** Владение единицы (06:64, 02:74): вне своих путей — `outside` с файлами и строка брифа. */
describe('ownership', () => {
  it('a unit editing outside its owned paths is named file by file; rooted paths never match deeper dirs', () => {
    const rows: { owned: string[]; changed: string[]; outside: string[]; fold?: boolean }[] = [
      { owned: ['src/api'], changed: ['src/api/a.ts', 'src/api/x/b.ts'], outside: [] },
      { owned: ['src/api'], changed: ['src/api/a.ts', 'src/web/b.ts'], outside: ['src/web/b.ts'] },
      { owned: ['src'], changed: ['pkg/src/a.ts'], outside: ['pkg/src/a.ts'] },
      { owned: ['**/*.md'], changed: ['docs/a.md', 'a.ts'], outside: ['a.ts'] },
      { owned: ['Src'], changed: ['src\\a.ts'], outside: [], fold: true },
      { owned: ['Src'], changed: ['src/a.ts'], outside: ['src/a.ts'] },
      { owned: ['**'], changed: ['any/where.ts'], outside: [] },
    ];
    for (const r of rows) {
      const d = decideOwnership(r.owned, r.changed, r.fold ?? false);
      expect({ ...r, got: d.outside, verdict: d.verdict }).toEqual({
        ...r,
        got: r.outside,
        verdict: r.outside.length > 0 ? 'outside' : 'inside',
      });
    }
  });

  it('brief names owned paths and the files edited outside them, capped', () => {
    expect(ownershipBrief(['src'], [])).toBe('Owned paths of this unit: src.');
    const many = Array.from({ length: 25 }, (_, i) => `f${i}.ts`);
    const text = ownershipBrief(['src'], many);
    expect(text).toContain('Edited outside owned paths: f0.ts');
    expect(text).toContain('(+5 more)');
    expect(text).not.toContain('f24.ts');
  });

  it('brief names sibling units with role, order and capped paths; the integration unit by its job', () => {
    const many = Array.from({ length: 22 }, (_, i) => `db/m${i}.sql`);
    const text = ownershipBrief(
      ['api'],
      [],
      [
        { name: 'db', role: 'implement', ownedPaths: many, order: 'before', integration: false },
        { name: 'docs', ownedPaths: [], order: 'parallel', integration: false },
        { name: 'join', role: 'integrate', ownedPaths: [], order: 'after', integration: true },
      ],
    );
    expect(text.split('\n')).toEqual([
      'Owned paths of this unit: api.',
      'Other units of this split:',
      `- db (role implement, runs before this unit): owns ${many.slice(0, 20).join(', ')} (+2 more).`,
      '- docs (role unspecified, runs in parallel with this unit): owns (no paths named).',
      '- join (role integrate, runs after this unit): merges every unit and checks the whole change.',
      "Work owned by those units is not this unit's: never a blocking finding here, never a new requirement of this unit; the integration unit checks the whole.",
    ]);
  });

  it('a room budget cuts sibling lists step by step with the cut named; own paths and outside files never shrink', () => {
    const paths = (u: number, n: number): string[] =>
      Array.from({ length: n }, (_, i) => `pkg/u${u}/src/file-${i}.ts`);
    const sibs = Array.from({ length: 6 }, (_, u) => ({
      name: `U${u + 2}`,
      role: 'implement',
      ownedPaths: paths(u + 2, 10),
      order: 'parallel' as const,
      integration: false,
    }));
    const join = {
      name: 'J',
      role: 'integrate',
      ownedPaths: [],
      order: 'after' as const,
      integration: true,
    };
    const own = paths(1, 4);
    const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
    const full = ownershipBrief(own, ['x.ts'], [...sibs, join]);
    expect(full).not.toContain('cut for room');
    // Без предела и с пределом не меньше полного текста — дословно прежний раздел.
    expect(ownershipBrief(own, ['x.ts'], [...sibs, join], bytes(full))).toBe(full);
    // Пороги измерены на этом наборе (полный текст 2178 байт): каждый шаг лестницы виден своей формой.
    const rows: { room: number; want: RegExp }[] = [
      {
        room: bytes(full) - 1,
        want: /owns (pkg\/u2\/src\/file-\d\.ts, ){7}pkg\/u2\/src\/file-7\.ts \(\+2 more\)/,
      },
      {
        room: 1600,
        want: /owns (pkg\/u2\/src\/file-\d\.ts, ){2}pkg\/u2\/src\/file-2\.ts \(\+7 more\)/,
      },
      { room: 1200, want: /owns pkg\/u2\/src\/file-0\.ts \(\+9 more\)/ },
      { room: 1000, want: /- U2 \(.*\): owns 10 path\(s\), not listed for room\./ },
      {
        room: 700,
        want: /- U2 \(.*not listed for room\.\n- \(\+6 more units of this split, not listed for room\)/,
      },
      { room: 600, want: /split:\n- \(\+7 more units of this split, not listed for room\)/ },
    ];
    for (const r of rows) {
      const text = ownershipBrief(own, ['x.ts'], [...sibs, join], r.room);
      expect({ room: r.room, fits: bytes(text) <= r.room, shape: r.want.test(text) }).toEqual({
        room: r.room,
        fits: true,
        shape: true,
      });
      expect(text).toContain(`Owned paths of this unit: ${own.join(', ')}.`);
      expect(text).toContain('Edited outside owned paths: x.ts.');
      expect(text).toContain('Lists of other units are cut for room');
    }
    // Свои пути сами не влезают — раздел не режет их: сборка брифа откажет честно.
    const tiny = ownershipBrief(own, [], sibs, 50);
    expect(tiny).toContain(`Owned paths of this unit: ${own.join(', ')}.`);
    expect(bytes(tiny)).toBeGreaterThan(50);
  });

  it('a file is a sibling one only inside a sibling path and outside own paths (rooted, case by flag)', () => {
    const own = ['internal/items/**', 'shared.go'];
    const sib = [['schema/openapi.yaml'], ['migrations/0004_*.sql', 'shared.go']];
    const rows: [string, boolean, boolean?][] = [
      ['schema/openapi.yaml', true],
      ['./schema\\openapi.yaml', true],
      ['migrations/0004_x.up.sql', true],
      ['pkg/schema/openapi.yaml', false],
      ['internal/items/item.go', false],
      ['shared.go', false],
      ['README.md', false],
      ['', false],
      ['Schema/OpenAPI.yaml', false],
      ['Schema/OpenAPI.yaml', true, true],
    ];
    for (const [file, want, fold] of rows)
      expect({ file, got: ownedBySibling(file, own, sib, fold ?? false) }).toEqual({
        file,
        got: want,
      });
  });

  it('masks with `.`/`..` links are cleaned the same way as for partUnitsOf: every judge agrees on whose a file is', () => {
    const own = ['packages/core-lib/**'];
    const rows: [string, string[]][] = [
      ['packages/cli/x.ts', ['packages/api/../cli/**']],
      ['packages/cli/x.ts', ['packages/./cli/**']],
      ['packages/cli/main.ts', ['packages/api/../cli/main.ts']],
      ['packages/cli/x.ts', ['./packages/cli/**']],
    ];
    for (const [file, mask] of rows) {
      expect({ file, mask, got: ownedBySibling(file, own, [mask]) }).toEqual({
        file,
        mask,
        got: true,
      });
      // Тот же суд для единиц реестра: маска-сосед называет ту же единицу `cli`.
      expect(
        partUnitsOf({ cli: { paths: ['packages/cli'] } }, own, [mask], false).siblings,
      ).toEqual(['cli']);
    }
    // Свои маски чистятся так же: файл под `a/../b/**` свой, а не чужой соседу.
    expect(ownedBySibling('b/x.ts', ['a/../b/**'], [['b/**']])).toBe(false);
    expect(decideOwnership(['a/../b/**'], ['b/x.ts']).verdict).toBe('inside');
    expect(namesOnlySiblingPaths('See packages/cli/x.ts', own, [['packages/api/../cli/**']])).toBe(
      true,
    );
    // Маска, выходящая за корень, никого не называет: файл ничей.
    expect(ownedBySibling('x.ts', own, [['../x.ts']])).toBe(false);
  });

  it('paths named in a text: slash or extension, trimmed, line refs dropped, URLs and prose skipped', () => {
    expect(
      pathsNamedIn(
        'Fix (internal/items/sqlstore.go:19,23,64); see `schema/openapi.yaml`, README:22, items.updated_at, v1.2, sqlstore_test.go:15. https://x.example/a C:/w/a.ts …\nmigrations/0004_up.sql.',
      ),
    ).toEqual([
      'internal/items/sqlstore.go',
      'schema/openapi.yaml',
      'sqlstore_test.go',
      'C:/w/a.ts',
      'migrations/0004_up.sql',
    ]);
  });

  it('a text names only sibling work when a sibling path is named and no own path is', () => {
    const own = ['internal/items/**'];
    const sib = [['schema/openapi.yaml']];
    expect(namesOnlySiblingPaths('Update schema/openapi.yaml: drop it.', own, sib)).toBe(true);
    expect(
      namesOnlySiblingPaths('Sync internal/items/a.go with schema/openapi.yaml', own, sib),
    ).toBe(false);
    expect(namesOnlySiblingPaths('Add migration 0004.', own, sib)).toBe(false);
    expect(namesOnlySiblingPaths('Edit docs/readme.md.', own, sib)).toBe(false);
  });
});

/** Ступень L2 делегата (F-329): отказ только у делегата и только за пределами своих путей. */
describe('delegatedScopeRefusal', () => {
  const outside = (files: string[]) => ({
    verdict: 'outside' as const,
    outside: files,
    reasons: [],
  });
  const inside = { verdict: 'inside' as const, outside: [], reasons: [] };

  it('a piece that is not delegated is never refused: the old rule, a signal without refusal', () => {
    expect(delegatedScopeRefusal(false, outside(['a.ts']))).toBeNull();
  });

  it('a delegated piece inside its paths passes', () => {
    expect(delegatedScopeRefusal(true, inside)).toBeNull();
  });

  it('a delegated piece outside its paths is refused with the code and the files', () => {
    expect(delegatedScopeRefusal(true, outside(['a.ts', 'b/c.ts']))).toEqual({
      code: 'delegated-scope',
      reason: 'delegated piece edited outside its paths (L2): a.ts, b/c.ts',
    });
  });

  it('the reason names at most twenty files', () => {
    const files = Array.from({ length: 25 }, (_, i) => `f${i}.ts`);
    const got = delegatedScopeRefusal(true, outside(files));
    expect(got?.reason.endsWith('f19.ts')).toBe(true);
    expect(got?.reason).not.toContain('f20.ts');
  });
});
