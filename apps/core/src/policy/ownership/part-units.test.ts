import { describe, expect, it } from 'vitest';
import { ownedBySibling } from './ownership.ts';
import { partUnitsOf } from './part-units.ts';

/**
 * Маски части деления → единицы реестра (s13, ts-l-01): своя — целиком под своими масками,
 * соседская — целиком у соседей и не пересекает свои; маска по расширению или по части каталога
 * не даёт ни той, ни другой (шлюз судит как раньше).
 */

const UNITS = {
  'core-lib': { paths: ['packages/core-lib'] },
  api: { paths: ['packages/api'] },
  cli: { paths: ['packages/cli'] },
  web: { paths: ['packages/web'] },
  empty: { paths: [] },
};
const SIBS = [['packages/api/**'], ['packages/cli/**'], ['packages/web/**']];

describe('partUnitsOf: split ownership to registry units (s13 ts-l-01)', () => {
  it('ts-l-01 shape: core-lib part owns core-lib, the three siblings own api/cli/web', () => {
    expect(partUnitsOf(UNITS, ['packages/core-lib/**', 'CONTRIBUTING.md'], SIBS, false)).toEqual({
      own: ['core-lib'],
      siblings: ['api', 'cli', 'web'],
    });
  });

  it('the planner unit owning all four packages has every unit as its own and no siblings', () => {
    const all = ['packages/core-lib/**', 'packages/api/**', 'packages/cli/**', 'packages/web/**'];
    expect(partUnitsOf(UNITS, all, [], false)).toEqual({
      own: ['api', 'cli', 'core-lib', 'web'],
      siblings: [],
    });
  });

  it('an extension glob in own covers no unit and blocks every sibling (conservative)', () => {
    expect(partUnitsOf(UNITS, ['**/*.ts'], SIBS, false)).toEqual({ own: [], siblings: [] });
  });

  it('a partial sibling glob leaves that unit in neither set', () => {
    const r = partUnitsOf(
      UNITS,
      ['packages/core-lib/**'],
      [['packages/api/src/**'], ['packages/cli/**']],
      false,
    );
    expect(r).toEqual({ own: ['core-lib'], siblings: ['cli'] });
    // `dir/*` берёт и содержимое совпавшего каталога — тот же суд, что у владения
    // (`ownedBySibling`), так что каталог покрыт; маска по расширению — нет.
    const shallow = partUnitsOf(UNITS, ['packages/core-lib/*'], [['packages/api/*']], false);
    expect(shallow).toEqual({ own: ['core-lib'], siblings: ['api'] });
    expect(
      ownedBySibling('packages/api/src/deep/x.ts', ['packages/core-lib/*'], [['packages/api/*']]),
    ).toBe(true);
    const ext = partUnitsOf(UNITS, ['packages/core-lib/*.ts'], [['packages/api/*.ts']], false);
    expect(ext).toEqual({ own: [], siblings: [] });
  });

  it('an own glob reaching into a sibling directory keeps that unit out of siblings', () => {
    const r = partUnitsOf(UNITS, ['packages/core-lib/**', 'packages/api/README.md'], SIBS, false);
    expect(r).toEqual({ own: ['core-lib'], siblings: ['cli', 'web'] });
  });

  it('a literal directory path (no wildcard) covers the directory like dir/**', () => {
    expect(partUnitsOf(UNITS, ['packages/core-lib'], [['packages/api']], false)).toEqual({
      own: ['core-lib'],
      siblings: ['api'],
    });
  });

  it('D9: a plan naming literal files owns the units it names; siblings naming files are siblings', () => {
    // Живой план (ребёнок 01a2025e): части назвали файлы, `verify` назвал файлы всех пакетов.
    const own = ['packages/core-lib/src/money.ts', 'packages/core-lib/test/money.test.ts'];
    const verify = [
      'packages/core-lib/src/money.ts',
      'packages/api/src/routes.ts',
      'packages/cli/src/main.ts',
    ];
    expect(partUnitsOf(UNITS, own, [['packages/api/src/routes.ts'], verify], false)).toEqual({
      own: ['core-lib'],
      siblings: ['api', 'cli'],
    });
    // Глазами `verify`: каждый названный пакет — свой, соседи его целиком не держат.
    expect(partUnitsOf(UNITS, verify, [own, ['packages/api/src/routes.ts']], false)).toEqual({
      own: ['api', 'cli', 'core-lib'],
      siblings: [],
    });
  });

  it('D9: a literal file in a unit the siblings cover whole stays out of own and siblings', () => {
    const r = partUnitsOf(UNITS, ['packages/core-lib/a.ts', 'packages/api/README.md'], SIBS, false);
    expect(r).toEqual({ own: ['core-lib'], siblings: ['cli', 'web'] });
  });

  it('D9: a literal at the root names no root unit; a wildcard partial mask still names none', () => {
    const units = { root: { paths: [''] }, 'core-lib': { paths: ['packages/core-lib'] } };
    expect(partUnitsOf(units, ['CONTRIBUTING.md'], [['packages/core-lib/x.ts']], false)).toEqual({
      own: [],
      siblings: ['core-lib'],
    });
    expect(partUnitsOf(units, ['packages/core-lib/src/*.ts'], [], false)).toEqual({
      own: [],
      siblings: [],
    });
  });

  it('D9: literal naming follows the case flag', () => {
    expect(partUnitsOf(UNITS, ['Packages/Core-Lib/a.ts'], [], true).own).toEqual(['core-lib']);
    expect(partUnitsOf(UNITS, ['Packages/Core-Lib/a.ts'], [], false).own).toEqual([]);
  });

  it('F-21: a literal path with ".." counts for the package it resolves to, not the one it passes through', () => {
    const libFile = ['packages/core-lib/a.ts'];
    expect(partUnitsOf(UNITS, libFile, [['packages/api/../cli/x.ts']], false)).toEqual({
      own: ['core-lib'],
      siblings: ['cli'],
    });
    expect(partUnitsOf(UNITS, ['packages/api/../core-lib/a.ts'], [], false)).toEqual({
      own: ['core-lib'],
      siblings: [],
    });
    expect(partUnitsOf(UNITS, libFile, [['./packages/cli/x.ts']], false).siblings).toEqual(['cli']);
    expect(partUnitsOf(UNITS, libFile, [['packages/api/../cli/**']], false).siblings).toEqual([
      'cli',
    ]);
  });

  it('F-21: a path that leaves the repository root names no unit, for own or sibling', () => {
    expect(partUnitsOf(UNITS, ['../packages/core-lib/a.ts'], [], false)).toEqual({
      own: [],
      siblings: [],
    });
    expect(
      partUnitsOf(UNITS, ['packages/core-lib/a.ts'], [['packages/../../cli/x.ts']], false),
    ).toEqual({ own: ['core-lib'], siblings: [] });
    expect(partUnitsOf({ out: { paths: ['../elsewhere'] } }, ['**'], [], false)).toEqual({
      own: [],
      siblings: [],
    });
  });

  it('F-21: a dot-file mask in a directory owns only what it matches — not the directory, not the parent', () => {
    // `posix.normalize('packages/api/.')` = `packages/api`, `'…/api/..'` = `packages`: до правки маска
    // `packages/api/.*` делала `api` своей единицей, а `packages/api/..*` — все единицы под `packages`.
    const own = ['packages/core-lib/**'];
    expect(partUnitsOf(UNITS, [...own, 'packages/api/.*'], [], false)).toEqual({
      own: ['core-lib'],
      siblings: [],
    });
    expect(partUnitsOf(UNITS, [...own, 'packages/api/..*'], [], false)).toEqual({
      own: ['core-lib'],
      siblings: [],
    });
    // Контроль: целый каталог по-прежнему своя единица.
    expect(partUnitsOf(UNITS, [...own, 'packages/api/**'], [], false).own).toEqual([
      'api',
      'core-lib',
    ]);
  });

  it('F-22: a dot-file mask at the root or in src owns no unit and hands a neighbour no foreign one', () => {
    const units = {
      root: { paths: [''] },
      src: { paths: ['src'] },
      src2: { paths: ['src2'] },
      docs: { paths: ['docs'] },
      ...UNITS,
    };
    expect(partUnitsOf(units, ['.*'], [], false)).toEqual({ own: [], siblings: [] });
    expect(partUnitsOf(units, ['src/.*'], [], false)).toEqual({ own: [], siblings: [] });
    // Соседская маска на точечные файлы каталога не делает каталог соседским.
    expect(partUnitsOf(units, ['docs/**'], [['packages/api/.*'], ['.*']], false)).toEqual({
      own: ['docs'],
      siblings: [],
    });
  });

  it('F-71: the registry path "." is the root directory, the same unit as the empty path', () => {
    const asDot = { root: { paths: ['.'] }, 'core-lib': { paths: ['packages/core-lib'] } };
    const asEmpty = { root: { paths: [''] }, 'core-lib': { paths: ['packages/core-lib'] } };
    for (const own of [['**'], ['packages/core-lib/**'], ['CONTRIBUTING.md'], ['.*']]) {
      expect(partUnitsOf(asDot, own, [['docs/**']], false)).toEqual(
        partUnitsOf(asEmpty, own, [['docs/**']], false),
      );
    }
    // Корень покрыт только маской на весь репозиторий.
    expect(partUnitsOf(asDot, ['**'], [], false).own).toEqual(['core-lib', 'root']);
    expect(partUnitsOf(asDot, ['packages/core-lib/**'], [], false).own).toEqual(['core-lib']);
  });

  it('case folding follows the flag', () => {
    const own = ['Packages/Core-Lib/**'];
    expect(partUnitsOf(UNITS, own, [['Packages/API/**']], true)).toEqual({
      own: ['core-lib'],
      siblings: ['api'],
    });
    expect(partUnitsOf(UNITS, own, [['Packages/API/**']], false)).toEqual({
      own: [],
      siblings: [],
    });
  });
});
