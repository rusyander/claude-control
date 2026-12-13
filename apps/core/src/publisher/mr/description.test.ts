import { describe, expect, it } from 'vitest';
import { sieveText, type TextSieveContext } from '../text/index.ts';
import { buildMrDescription } from './description.ts';

/**
 * Описание MR (05 §Push and MR, §Readiness): разрушающая миграция, которую просит задача, не
 * держит публикацию — её называет описание, и человек видит её до слияния. Раздел проходит сито
 * исходящего текста: пути от корня репозитория, без путей машины и слов процесса.
 */

const ctx: TextSieveContext = {
  config: { companyNames: [], requireSignOff: false },
  convention: null,
  localRoots: ['/var/tmp/adk-copy-1'],
};

const base = {
  title: 'Drop items.updated_at',
  summary: '',
  requirements: [{ text: 'the column is dropped by migration 0004', verdict: 'met', checks: [] }],
  linked: [],
  testing: [],
};

describe('publisher mr description', () => {
  it('a destructive migration is disclosed in its own section, every file named, sieve-clean', () => {
    const d = buildMrDescription({
      ...base,
      destructive: [
        'migrations/0004_drop_items_updated_at.up.sql',
        'db/migrations/0003_drop_legacy.sql',
      ],
    });
    expect(d.body).toContain(
      [
        '## Destructive changes',
        'These files drop or rewrite existing data; review them before merging:',
        '- `db/migrations/0003_drop_legacy.sql`',
        '- `migrations/0004_drop_items_updated_at.up.sql`',
      ].join('\n'),
    );
    expect(sieveText('mr-body', d.body, ctx).kind).toBe('pass');
  });

  it('no destructive file — no section', () => {
    expect(buildMrDescription({ ...base, destructive: [] }).body).not.toContain('Destructive');
    expect(buildMrDescription(base).body).not.toContain('Destructive');
  });
});
