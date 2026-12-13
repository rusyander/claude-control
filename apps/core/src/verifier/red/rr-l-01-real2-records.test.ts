import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { selectionArgs } from '../run/argv.ts';
import { fixtureRecord, red } from './__fixtures__/record.ts';
import { classifyRed } from './classify.ts';
import { sameTest } from './test-path.ts';

/**
 * Настоящие записи второго сухого прогона rr-l-01 (единица economy, проверка `ci:e192c730`; поля, что
 * читает класс; имена пользователя в путях заменены). Итог трижды отказал «красный внесён задачей»
 * на 48 тестах сервера, что от ядра не зависят, и крутил один повтор набора по кругу.
 *   D2 — кусок повтора `9ca00c44….1` умер без вердикта (команда не влезла), куски .2/.3 ответили за
 *        свои тесты; остальные 48 больше не просились на повтор и уходили в «дефект».
 *   D3 — красный назван по describe (упал набор), повтор по имени прогнал набор, его дети прошли, но
 *        прошедшие дети красный набора не доказывали — тот же повтор просился каждый круг.
 *
 * @covers verifier/red/classify.ts
 */

type Rec = CheckRecord;

const RECORDS: Rec[] = (
  JSON.parse(
    gunzipSync(
      readFileSync(new URL('./__fixtures__/real2-economy.json.gz', import.meta.url)),
    ).toString('utf8'),
  ) as Partial<Rec>[]
).map((r) => ({ failing: [], passing: [], ...r }) as Rec);

/** `9ca00c44.1` — запись по началу ключа и номеру. */
function rec(ref: string): Rec {
  const [head = '', n = ''] = ref.split('.');
  const found = RECORDS.find((r) => r.id.startsWith(head) && r.id.endsWith(`.${n}`));
  if (!found) throw new Error(`нет записи ${ref}`);
  return found;
}

const ECONOMY = ['apps/core/src/economy/tier.ts', 'apps/core/src/economy/window/window.ts'];
const retriesOf = (final: Rec, ids: string[]): Rec[] =>
  RECORDS.filter((r) => r.key === final.key && r.grade === 'retry' && ids.includes(r.id));
const named = (r: Rec): Rec['failing'] => [...r.failing, ...(r.passing ?? [])];

describe('D2 rr-l-01 real2: the delta tests no retry saw are retried, one round per test', () => {
  const final = rec('9ca00c44.0');
  const base = rec('876fba0b8a.0');
  const baseRetry = { runs: RECORDS.filter((r) => r.key === base.key && r.grade === 'retry') };
  const ask = (retries: Rec[]) =>
    classifyRed({
      final,
      base,
      inChangedClosure: true,
      changed: ECONOMY,
      quarantined: [],
      scenarioRequired: false,
      retry: { runs: retries },
      baseRetry,
    });
  const all = retriesOf(
    final,
    ['.1', '.2', '.3'].map((n) => rec(`9ca00c44${n}`).id),
  );

  it('the premise: .1 died with no verdict and named nothing, .2/.3 answered for their own tests', () => {
    expect(rec('9ca00c44.1').verdict.kind).toBe('no-verdict');
    expect(named(rec('9ca00c44.1'))).toEqual([]);
    expect(named(rec('9ca00c44.2')).length).toBeGreaterThan(0);
    expect(named(rec('9ca00c44.3')).length).toBeGreaterThan(0);
  });

  it('after .1-.3 the retry names exactly the tests no retry named, never the seen ones', () => {
    const out = ask(all);
    expect(out.kind).toBe('retry');
    if (out.kind !== 'retry') return;
    const seen = all.flatMap(named);
    expect(out.tests.length).toBeGreaterThan(0);
    for (const t of out.tests) expect(seen.some((s) => sameTest(s, t))).toBe(false);
    // Ни один из названных повторами (красных на повторе .2/.3) не просится второй раз.
    for (const s of all.flatMap((r) => r.failing)) {
      expect(out.tests.some((t) => sameTest(s, t))).toBe(false);
    }
    expect(out.tests.map((t) => t.file)).toContain(
      'apps/server/src/lib/throwaway-stand-settle.process.test.ts',
    );
  });

  it('the retry that gives every remaining test an answer ends the asking: a class, not a second retry', () => {
    const out = ask(all);
    if (out.kind !== 'retry') throw new Error('premise: retry expected');
    // Повтор названных: все они зелёные (по имени прошли) — круг этих тестов закрыт.
    const answer = fixtureRecord({
      key: final.key,
      checkId: final.checkId,
      grade: 'retry',
      startedAt: Math.max(...all.map((r) => r.startedAt)) + 1,
      verdict: { kind: 'pass' },
      failing: [],
      passing: out.tests,
    });
    const next = ask([...all, answer]);
    expect(next.kind).not.toBe('retry');
  });

  it('after .1-.3 no unseen test is lost: every test .1 selected and no retry named is asked again', () => {
    const out = ask(all);
    if (out.kind !== 'retry') throw new Error('premise: retry expected');
    const seen = all.flatMap(named);
    const unseen = final.failing.filter((t) => !seen.some((s) => sameTest(s, t)));
    expect(out.tests).toHaveLength(unseen.length);
    expect(out.tests.length).toBeGreaterThanOrEqual(48);
  });

  it('every retry dies with no verdict: the asking stays the whole delta, as before any retry', () => {
    const first = ask([rec('9ca00c44.1')]);
    const none = ask([]);
    expect(first.kind).toBe('retry');
    expect(none.kind).toBe('retry');
    if (first.kind !== 'retry' || none.kind !== 'retry') return;
    // Мёртвый повтор ничего не назвал — просимое то же, что до него (ничего не потеряно и не прибавлено).
    expect(first.tests).toEqual(none.tests);
  });

  it('a delta test no retry selected (it cannot be retried) goes to the class, not to a retry every round', () => {
    // Без мёртвого куска .1 тесты, что он выбирал, не выбрал ни один повтор — как тест вне пакетов
    // шаблона или длиннее строки: повторять его нечем, итог не крутит пустые круги до отказа.
    const out = ask(
      retriesOf(
        final,
        ['.2', '.3'].map((n) => rec(`9ca00c44${n}`).id),
      ),
    );
    expect(out.kind).not.toBe('retry');
  });
});

describe('D3 rr-l-01 real2: a suite-level red is proven by its passing children', () => {
  const suite = {
    name: 'окно сайта: прокси над запуском панели (P173)',
    file: 'apps/server/src/routes/site-preview/site-preview-routes.integration.test.ts',
  };
  // Красные финала `fab7986b48.0` (97), которых касаются повторы .1 и .2: тест, названный прошедшим
  // повтором .1, и сам describe. Остальных докажут другие повторы настоящего прогона — здесь они
  // не нужны, судится только описание набора.
  const whole = rec('fab7986b48.0');
  const proven = rec('fab7986b48.1').passing ?? [];
  const keep = whole.failing.filter(
    (t) => t.name === suite.name || proven.some((p) => sameTest(p, t)),
  );
  const final: Rec = { ...whole, failing: keep, failedCount: keep.length };
  const ask = (retries: Rec[], runs?: Rec[]) =>
    classifyRed({
      final,
      base: null,
      inChangedClosure: true,
      // Все файлы красных финала — внутри изменения: база не нужна, дельта — каждый красный.
      changed: [...new Set(final.failing.flatMap((t) => (t.file ? [t.file] : [])))],
      quarantined: [],
      scenarioRequired: false,
      retry: { runs: retries },
      ...(runs ? { sameKeyRuns: runs } : {}),
    });
  const retries = (...ids: string[]): Rec[] => ids.map(rec);

  it('the premise: the final names the describe, the retry .2 passes its five children and not the describe itself', () => {
    expect(final.failing.some((t) => t.name === suite.name && t.file === suite.file)).toBe(true);
    expect(rec('fab7986b48.2').passing?.length).toBe(5);
    expect(rec('fab7986b48.2').passing?.every((p) => p.name.startsWith(`${suite.name} > `))).toBe(
      true,
    );
  });

  it('before any retry: the describe goes to a retry by name', () => {
    const out = ask([]);
    expect(out.kind).toBe('retry');
    expect(out.kind === 'retry' ? out.tests.map((t) => t.name) : []).toContain(suite.name);
  });

  it('after the real retries .1 and .2 the final is flaky: the describe is proven, no same retry again', () => {
    const out = ask(retries('fab7986b48.1', 'fab7986b48.2'));
    expect(out).toMatchObject({ kind: 'class', red: 'flaky' });
  });

  /** Повтор, что выбрал `names` командой (`-t` — как его строит ядро) в файле набора. */
  const retryOf = (names: string[], over: Partial<Rec>): Rec =>
    fixtureRecord({
      key: final.key,
      checkId: final.checkId,
      grade: 'retry',
      startedAt: final.startedAt + 1,
      argv: [
        'vitest',
        'run',
        'src/routes/site-preview/site-preview-routes.integration.test.ts',
        '-t',
        ...(selectionArgs('vitest', names) ?? []),
      ],
      ...over,
    });
  const child = (name: string) => ({ name: `${suite.name} > ${name}`, file: suite.file });
  /** Финал, где красен только сам набор: повторы `.1`/`.2` его уже доказывают, здесь судится один повтор. */
  const askSuite = (retries: Rec[]) =>
    classifyRed({
      final: { ...final, failing: [suite], failedCount: 1 },
      base: null,
      inChangedClosure: true,
      changed: [suite.file],
      quarantined: [],
      scenarioRequired: false,
      retry: { runs: retries },
    });

  it('a retry that selected the describe and passed its children proves it (the control for the cases below)', () => {
    const green = retryOf([suite.name], {
      verdict: { kind: 'pass' },
      passing: [child('выбор: чужой')],
    });
    expect(askSuite([green])).toMatchObject({ kind: 'class', red: 'flaky' });
  });

  it('a retry whose child is red does not prove the describe', () => {
    const red = retryOf([suite.name], {
      verdict: { kind: 'fail', reason: 'red' },
      failing: [child('открывает прокси')],
      failedCount: 1,
      passing: [child('выбор: чужой')],
    });
    expect(askSuite([red])).toMatchObject({ kind: 'class', red: 'defect' });
  });

  it('a red retry whose runner counts a failure the parse did not name does not prove the describe', () => {
    const unnamed = retryOf([suite.name], {
      verdict: { kind: 'fail', reason: 'red' },
      failing: [],
      failedCount: 1,
      passing: [child('выбор: чужой')],
    });
    expect(askSuite([unnamed])).toMatchObject({ kind: 'class', red: 'defect' });
  });

  it('a retry that names a different describe sharing only a prefix text proves nothing', () => {
    // Регулярка без якорей выбирает и `…(P173)2`, проход его теста describe не доказывает.
    const other = retryOf([suite.name], {
      verdict: { kind: 'pass' },
      failing: [],
      passing: [{ name: `${suite.name}2 > что-то`, file: suite.file }],
    });
    const out = ask([other]);
    expect(out.kind).toBe('retry');
  });

  it('a leaf red beside a same-named describe is not proven by a retry that ran only the describe child', () => {
    const leaf = { name: 'a > b', file: suite.file };
    const nested = { name: 'a > b > c', file: suite.file };
    const both: Rec = { ...final, failing: [leaf, nested], failedCount: 2 };
    const only = retryOf([nested.name], { verdict: { kind: 'pass' }, passing: [nested] });
    const run = (retries: Rec[]) =>
      classifyRed({
        final: both,
        base: null,
        inChangedClosure: true,
        changed: [suite.file],
        quarantined: [],
        scenarioRequired: false,
        retry: { runs: retries },
      });
    // Лист `a > b` повтором не гонялся: он снова в повторе, не «доказан флаки».
    expect(run([only])).toMatchObject({ kind: 'retry', tests: [leaf] });
    // Повтор, что выбрал сам `a > b` и назвал его прошедшим, доказывает лист.
    const leafGreen = retryOf([leaf.name], { verdict: { kind: 'pass' }, passing: [leaf, nested] });
    expect(run([only, leafGreen])).toMatchObject({ kind: 'class', red: 'flaky' });
  });

  it('same-key runs: a complete run lacking the describe but with a red child does not prove it', () => {
    const only = { ...final, failing: [{ name: suite.name, file: suite.file }], failedCount: 1 };
    const same = { key: final.key, grade: final.grade, checkId: final.checkId };
    const withChild = red([{ name: `${suite.name} > открывает прокси`, file: suite.file }], same);
    const clean = red([{ name: 'другой тест', file: 'apps/server/src/other.test.ts' }], same);
    const run = (runs: Rec[]) =>
      classifyRed({
        final: only,
        base: null,
        inChangedClosure: true,
        changed: [suite.file],
        quarantined: [],
        scenarioRequired: false,
        sameKeyRuns: runs,
      });
    expect(run([withChild])).toMatchObject({ kind: 'class', red: 'defect' });
    // Прогон без describe и без его детей в красных: набор в нём прошёл.
    expect(run([clean])).toMatchObject({ kind: 'class', red: 'flaky' });
  });
});
