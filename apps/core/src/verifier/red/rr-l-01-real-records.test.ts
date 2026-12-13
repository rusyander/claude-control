import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { parsePassing } from '../run/failing.ts';
import { classifyRed } from './classify.ts';

/**
 * F11: настоящие записи сухого прогона rr-l-01 (проверка `ci:e192c730`, поля, что читает класс;
 * имя пользователя в путях заменено). Итог просил повтор дельты каждый круг и упёрся в предел
 * («record-missing … (retry) — still missing records after 5 rounds»), хотя повторы по пакетам
 * прошли: повтор называет файл от каталога пакета (`src/…`), финал — от корня репо
 * (`apps/server/src/…`), и строгая сверка файла не узнавала ни доказанный переход, ни уже
 * сделанный повтор. Повторы web к тому же записали `passing` пустым — метка проекта vitest
 * (`✓  shared  src/…`) не разбиралась.
 *
 * @covers verifier/red/classify.ts
 * @covers verifier/run/failing.ts
 */

type Rec = CheckRecord;

const RECORDS: Rec[] = (
  JSON.parse(
    gunzipSync(
      readFileSync(new URL('./__fixtures__/rr-l-01/records.json.gz', import.meta.url)),
    ).toString('utf8'),
  ) as Partial<Rec>[]
).map((r) => ({ failing: [], passing: [], ...r }) as Rec);

const WEB_RETRY_LOG = gunzipSync(
  readFileSync(new URL('../run/__fixtures__/rr-l-01/web-retry.log.gz', import.meta.url)),
).toString('utf8');

/** `4ce36e1a.3` — запись по началу ключа и номеру. */
function rec(ref: string): Rec {
  const [head = '', n = ''] = ref.split('.');
  const found = RECORDS.find((r) => r.id.startsWith(head) && r.id.endsWith(`.${n}`));
  if (!found) throw new Error(`нет записи ${ref}`);
  return found;
}

/** Повторы ключа финала с номером записи не больше `upto` — так, как они лежали к этому кругу. */
function retriesOf(final: Rec, upto: number): Rec[] {
  return RECORDS.filter(
    (r) => r.key === final.key && r.grade === 'retry' && Number(r.id.split('.').pop()) <= upto,
  );
}

function classify(finalRef: string, baseRef: string, runs: Rec[]) {
  return classifyRed({
    final: rec(finalRef),
    base: rec(baseRef),
    inChangedClosure: false,
    changed: [],
    quarantined: [],
    scenarioRequired: false,
    retry: { runs },
  });
}

const WEB_FILE = 'src/pages/Chat/lib/uploads.single-source.test.ts';

describe('F11 rr-l-01 real records: split per-package retries answer the delta', () => {
  it('the web retry log (vitest project label `shared`) names its passing test', () => {
    expect(parsePassing('vitest', WEB_RETRY_LOG)).toEqual([
      {
        file: WEB_FILE,
        name: 'вложения чата: один источник списка расширений > в разметке нет второго списка расширений, написанного строкой',
      },
    ]);
  });

  it('4ce36e1a: before any retry the delta with base goes to a retry by name', () => {
    const out = classify('4ce36e1a.0', '1664560527.1', []);
    expect(out.kind).toBe('retry');
    expect(out.kind === 'retry' ? out.tests.map((t) => t.file) : []).toContain(
      'apps/server/src/lib/throwaway-stand-settle.process.test.ts',
    );
  });

  it('4ce36e1a: after the 16 real retries (package-relative files) the retry is never asked again; fs-repair still red on retry and not red on base → defect', () => {
    const final = rec('4ce36e1a.0');
    const out = classify('4ce36e1a.0', '1664560527.1', retriesOf(final, 16));
    expect(out).toMatchObject({ kind: 'class', red: 'defect' });
    expect(out.kind === 'class' ? out.why : '').toMatch(/нестабильны по прогонам того же ключа/);
  });

  it('4ce36e1a: the web retries with the passing name their log really carries prove the web red', () => {
    const final = rec('4ce36e1a.0');
    const passing = parsePassing('vitest', WEB_RETRY_LOG);
    const runs = retriesOf(final, 16).map((r) =>
      r.verdict.kind === 'pass' && r.argv.includes('--filter=@agentdeck/web')
        ? { ...r, passing }
        : r,
    );
    const out = classify('4ce36e1a.0', '1664560527.1', runs);
    expect(out).toMatchObject({ kind: 'class', red: 'defect' });
    expect(out.kind === 'class' ? out.why : '').toContain('вложения чата: один источник');
  });

  it('58de5886: before the retry → retry; after the real server retries (all green) → the rest is red on base too → stale, never a second retry', () => {
    const final = rec('58de5886.0');
    expect(classify('58de5886.0', '6e1f3d8594.0', retriesOf(final, 1)).kind).toBe('retry');
    const out = classify('58de5886.0', '6e1f3d8594.0', retriesOf(final, 5));
    expect(out).toMatchObject({ kind: 'class', red: 'stale' });
    expect(out.kind === 'class' ? out.why : '').toMatch(/нестабильны.*\+3/);
  });
});
