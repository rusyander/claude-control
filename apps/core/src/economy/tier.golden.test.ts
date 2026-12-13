import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GOLDEN_CASES } from './__fixtures__/golden/corpus.ts';
import {
  captureCase,
  firstOfEachSignature,
  GOLDEN_FILE,
  GOLDEN_MANIFEST,
  readJsonl,
  replayDiff,
  sha256Of,
  signatureOf,
  type BaselineRecord,
  type GoldenManifest,
  type GoldenRecord,
} from './__fixtures__/golden/golden.ts';

/**
 * P198 (этап 18): при выключенном делегировании и наборе одного провайдера выход суда `tier`
 * байт в байт тот, что был до этапа. Оракул из двух половин:
 * - корпус фикстур `__fixtures__/golden/` — 30 входов, выход заморожен на коде до этапа 18
 *   (`MANIFEST.json` называет коммит); эта половина есть всегда и краснеет на сдвиг тех путей суда,
 *   что в корпусе есть (окна `held` и ступени ниже по долгому окну в нём нет нарочно, см. шапку корпуса);
 * - входы живых прогонов этапа 13. Выжимка эталона лежит в репозитории
 *   (`__fixtures__/golden/s13-baseline.jsonl`: первая строка каждой сигнатуры решения, id и ключи
 *   проектов обезличены, `s13-baseline.MANIFEST.json` называет правило и хэш) — эта половина идёт
 *   всегда, в CI и в чистом клоне тоже (F-322). Полный эталон
 *   (`.agent/proof/s13/baseline/tier-inputs.scrubbed.jsonl`, вне git) идёт сверху, когда он есть:
 *   сначала сверка `tools/qa/proof-verify.mjs` (испорченный эталон сравнивать нельзя), потом каждая
 *   строка. Каталог полного эталона меняет `AGENTDECK_GOLDEN_BASELINE`.
 */

const HERE = fileURLToPath(new URL('.', import.meta.url));
const GOLDEN_DIR = join(HERE, '__fixtures__', 'golden');
const REPO = join(HERE, '..', '..', '..', '..');
const BASELINE_DIR =
  process.env.AGENTDECK_GOLDEN_BASELINE ?? join(REPO, '.agent', 'proof', 's13', 'baseline');
const BASELINE_FILE = join(BASELINE_DIR, 'tier-inputs.scrubbed.jsonl');
const TRIMMED_FILE = join(GOLDEN_DIR, 's13-baseline.jsonl');
const TRIMMED_MANIFEST = join(GOLDEN_DIR, 's13-baseline.MANIFEST.json');

/** Расхождения повтора: каждая строка, чей выход суда сейчас не тот, что заморожен. */
const driftOf = (records: readonly BaselineRecord[]): string[] =>
  records.flatMap((record, i) => {
    const diff = replayDiff(record);
    return diff
      ? [
          `#${i} ${record.libraryId ?? '?'} ${record.site}\n  frozen ${diff.frozen}\n  now    ${diff.now}`,
        ]
      : [];
  });

describe('stage 18 golden: tier decisions identical with delegation off (P198)', () => {
  it('P198 the fixture corpus is the frozen one: every case frozen once, file hash = manifest', () => {
    const text = readFileSync(join(GOLDEN_DIR, GOLDEN_FILE), 'utf8');
    const manifest = JSON.parse(
      readFileSync(join(GOLDEN_DIR, GOLDEN_MANIFEST), 'utf8'),
    ) as GoldenManifest;
    expect(sha256Of(text.replaceAll('\r\n', '\n'))).toBe(manifest.sha256);
    const names = readJsonl<GoldenRecord>(join(GOLDEN_DIR, GOLDEN_FILE)).map((r) => r.name);
    expect(names).toEqual(GOLDEN_CASES.map((c) => c.name));
    expect(manifest.cases).toBe(names.length);
  });

  it('P198 the corpus inputs are the frozen ones: each case captures the very input the frozen row holds', () => {
    // Правка входа в `corpus.ts` без перезаморозки иначе осталась бы незамеченной (F-321): повтор
    // идёт по замороженному входу, а сверялись только имена.
    const frozen = readJsonl<GoldenRecord>(join(GOLDEN_DIR, GOLDEN_FILE));
    const moved = GOLDEN_CASES.flatMap((c, i) =>
      JSON.stringify(captureCase(c).input) === JSON.stringify(frozen[i]?.input) ? [] : [c.name],
    );
    expect(moved).toEqual([]);
  });

  it('P198 every frozen fixture decision replays byte-identical', () => {
    const drift = readJsonl<GoldenRecord>(join(GOLDEN_DIR, GOLDEN_FILE)).flatMap((record) => {
      const diff = replayDiff(record);
      return diff ? [`${record.name}\n  frozen ${diff.frozen}\n  now    ${diff.now}`] : [];
    });
    expect(drift).toEqual([]);
  });

  it('P198 the committed s13 baseline extract replays byte-identical (runs in every checkout)', () => {
    const text = readFileSync(TRIMMED_FILE, 'utf8');
    const manifest = JSON.parse(readFileSync(TRIMMED_MANIFEST, 'utf8')) as {
      cases: number;
      sha256: string;
    };
    // Правка выжимки руками — красный, а не тихо новая правда.
    expect(sha256Of(text.replaceAll('\r\n', '\n'))).toBe(manifest.sha256);
    const records = readJsonl<BaselineRecord>(TRIMMED_FILE);
    expect(records).toHaveLength(manifest.cases);
    expect(driftOf(records)).toEqual([]);
  });

  it('P198 the s13 extract is what its manifest says: every row a distinct signature of the named rule, source named (F-167, F-308, F-321)', () => {
    const manifest = JSON.parse(readFileSync(TRIMMED_MANIFEST, 'utf8')) as {
      source: string;
      sourceSha256: string;
      of: number;
      cases: number;
      pick: string;
    };
    const records = readJsonl<BaselineRecord>(TRIMMED_FILE);
    // Выжимка — «первая строка каждой подписи»: повтор подписи в ней значил бы, что это не выборка по правилу.
    expect(firstOfEachSignature(records)).toHaveLength(records.length);
    expect(manifest.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.of).toBeGreaterThan(manifest.cases);
    // Текст правила называет сведение окон — иначе по нему выжимку не собрать (602 группы вместо 57).
    expect(manifest.pick).toContain('every run of digits replaced by #');
    expect(manifest.pick).toContain('signatureOf');
  });

  const sourceIt = existsSync(BASELINE_FILE) ? it : it.skip;
  sourceIt(
    'P198 the s13 extract is exactly the first row of each signature of the full baseline, which hashes to the manifest source (F-167, F-321)',
    () => {
      const manifest = JSON.parse(readFileSync(TRIMMED_MANIFEST, 'utf8')) as {
        sourceSha256: string;
        of: number;
      };
      const raw = readFileSync(BASELINE_FILE, 'utf8');
      expect(sha256Of(raw.replaceAll('\r\n', '\n'))).toBe(manifest.sourceSha256);
      const full = readJsonl<BaselineRecord>(BASELINE_FILE);
      expect(full).toHaveLength(manifest.of);
      const picked = firstOfEachSignature(full);
      expect(picked.map(signatureOf)).toEqual(
        readJsonl<BaselineRecord>(TRIMMED_FILE).map(signatureOf),
      );
    },
  );

  const baselineIt = existsSync(BASELINE_FILE) ? it : it.skip;
  baselineIt(
    existsSync(BASELINE_FILE)
      ? `P198 every s13 baseline tier input replays byte-identical (${BASELINE_DIR})`
      : `P198 full s13 baseline: ${BASELINE_FILE} absent — the committed extract above stands for it`,
    () => {
      // Испорченный эталон — сравнивать не с чем: сверка называет каждое расхождение.
      const verify = spawnSync(
        process.execPath,
        [join(REPO, 'tools', 'qa', 'proof-verify.mjs'), '--dir', BASELINE_DIR],
        { encoding: 'utf8' },
      );
      expect(verify.status, `${verify.stdout}${verify.stderr}`).toBe(0);
      const records = readJsonl<BaselineRecord>(BASELINE_FILE);
      expect(records.length).toBeGreaterThan(0);
      expect(driftOf(records)).toEqual([]);
    },
    120_000,
  );
});
