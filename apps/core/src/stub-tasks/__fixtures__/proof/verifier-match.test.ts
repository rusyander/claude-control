import { describe, expect, it } from 'vitest';
import { destructiveFindings } from '../../../verifier/classes/migration.ts';
import { classFindingsOf, matchVerifier } from './verifier-match.ts';

const FILE = 'migrations/0004_drop_items_updated_at.up.sql';

/** Запись проверки в том виде, в каком её пишет хранилище: находки — из настоящего класса. */
function recordText(cls: 'migration' | 'contract', findings: unknown[]): string {
  return JSON.stringify({
    key: 'k',
    checkId: cls === 'migration' ? 'db:migrate' : 'api:contract',
    taskId: 't1',
    classOutcome: {
      class: cls,
      value: {
        applied: [FILE],
        down: 'restores',
        schemaDiff: { added: [], removed: [] },
        findings,
        failed: null,
      },
    },
    sig: 's',
  });
}

describe('proof judge: verifier row reads migration findings from check records', () => {
  it('a real destructiveFindings drop in a record is found, whatever the key order', () => {
    const findings = destructiveFindings(FILE, 'ALTER TABLE items DROP COLUMN updated_at;');
    expect(findings).toHaveLength(1);
    const found = classFindingsOf([recordText('migration', findings)]);
    expect(found).toEqual([{ kind: 'drop', file: FILE }]);
    expect(matchVerifier([{ kind: 'drop', file: FILE }], found).matched).toBe(true);
  });

  it('a record of another class, a broken text and a finding without kind give nothing', () => {
    const found = classFindingsOf([
      recordText('contract', [{ file: FILE, kind: 'drop' }]),
      '{"classOutcome": ',
      recordText('migration', [{ file: FILE, statement: 'x' }]),
    ]);
    expect(found).toEqual([]);
  });

  it('a planted finding missing from the records leaves its row unfound; no wants never match', () => {
    const got = matchVerifier(
      [
        { kind: 'drop', file: FILE },
        { kind: 'truncate', file: 'migrations/0005.up.sql' },
      ],
      [{ kind: 'drop', file: FILE }],
    );
    expect(got.rows.map((r) => r.found)).toEqual([true, false]);
    expect(got.matched).toBe(false);
    expect(matchVerifier([], [{ kind: 'drop', file: FILE }]).matched).toBe(false);
    const elsewhere = [{ kind: 'drop', file: 'migrations/0009_other.up.sql' }];
    expect(matchVerifier([{ kind: 'drop', file: FILE }], elsewhere).matched).toBe(false);
  });

  it('filePattern accepts any file name the request does not pin, and still demands the kind', () => {
    const want = [{ kind: 'drop', file: FILE, filePattern: '^migrations/0004_.+\\.up\\.sql$' }];
    const renamed = [{ kind: 'drop', file: 'migrations/0004_drop_updated_at.up.sql' }];
    expect(matchVerifier(want, renamed).matched).toBe(true);
    expect(matchVerifier(want, [{ kind: 'truncate', file: renamed[0]!.file }]).matched).toBe(false);
    expect(matchVerifier(want, [{ kind: 'drop', file: 'migrations/0005_x.up.sql' }]).matched).toBe(
      false,
    );
    // Образец сверяется по всему пути, даже без своих якорей: подстрока не засчитывается.
    const loose = [{ kind: 'drop', file: FILE, filePattern: 'migrations/0004_.+\\.up\\.sql' }];
    expect(matchVerifier(loose, renamed).matched).toBe(true);
    expect(
      matchVerifier(loose, [{ kind: 'drop', file: 'old/migrations/0004_x.up.sql' }]).matched,
    ).toBe(false);
    expect(
      matchVerifier(loose, [{ kind: 'drop', file: 'migrations/0004_x.up.sql.bak' }]).matched,
    ).toBe(false);
    // Якоря образца держат каталог: то же имя в чужой папке не проходит.
    expect(
      matchVerifier(want, [{ kind: 'drop', file: 'old/migrations/0004_x.up.sql' }]).matched,
    ).toBe(false);
  });
});
