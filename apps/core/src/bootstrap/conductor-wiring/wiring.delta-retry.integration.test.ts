import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckRecord, CheckRequest } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { gateBaseOf } from '../../conductor/copy/index.ts';
import { finalGate } from '../../conductor/outcomes/index.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import {
  addUnit,
  commitIn,
  dropStands,
  journalLines,
  placed,
  stand,
  gate,
  VITEST,
  type Stand,
} from './__fixtures__/split-stand.ts';

/**
 * F10 на настоящем пути итогового шлюза (dry4 rr-s-01): репозиторий со старыми красными — тест,
 * красный всегда, и describe, чей хук падает (его тесты пропущены, имя — только у describe), — и с
 * тестом, красным при первом прогоне где угодно (флаки). Задача меняет свой код, все её тесты
 * зелёные. Финал красен старыми и флаки, база — только старыми: раньше дефект «на базе не красный»
 * (итог раннера 2 против 3 имён — повтора не было вовсе). Теперь: прогон единицы без немедленного
 * повтора → база → повтор по имени ровно флаки → готово, единица устарела на базе, в карантине
 * только флаки, старые красные не повторялись ни разу. Стенд — `__fixtures__/split-stand.ts`
 * (настоящие git, профиль, копия, вход проверок, хранилище, vitest этого репозитория).
 *
 * @covers conductor/outcomes/final-gate.ts
 * @covers verifier/compose/compose.ts
 * @covers verifier/red/classify.ts
 * @covers verifier/run/failing.ts
 */

const markers: string[] = [];
afterAll(async () => {
  await dropStands();
  for (const m of markers.splice(0)) rmSync(m, { force: true });
}, 240_000);

const RUN = [process.execPath, VITEST ?? 'vitest', 'run'];
const FLAGS = ['--globals', '--root', '.', '--reporter=verbose'];
const CHECKS = {
  v: 1,
  checks: [
    {
      id: 'tests',
      class: 'test-runner',
      argv: [...RUN, '{files}', ...FLAGS],
      requiredAt: ['publish', 'deliver'],
      filter: { kind: 'vitest', argv: [...RUN, '{files}', ...FLAGS, '-t', '{tests}'] },
    },
  ],
};

/** Метка флаки — вне копий: первый прогон теста где угодно (копия, база, повтор) красный, дальше зелёный. */
function legacyRepo(marker: string): Record<string, string> {
  return {
    '.agentdeck/checks.json': `${JSON.stringify(CHECKS)}\n`,
    'src/add.mjs': 'export const add = (a, b) => a + b;\n',
    'test/add.test.mjs':
      "import { add } from '../src/add.mjs';\ndescribe('add', () => { it('sums', () => { expect(add(1, 2)).toBe(3); }); });\n",
    'test/legacy.test.mjs':
      "describe('legacy', () => { it('stays red', () => { throw new Error('legacy red'); }); });\n",
    'test/hooked.test.mjs':
      "describe('hooked', () => {\n  beforeAll(() => { throw new Error('hook red'); });\n  it('never runs', () => {});\n});\n",
    'test/flaky.test.mjs': [
      "import { existsSync, writeFileSync } from 'node:fs';",
      "describe('flaky', () => {",
      "  it('first run anywhere', () => {",
      `    if (!existsSync(${JSON.stringify(marker)})) { writeFileSync(${JSON.stringify(marker)}, ''); throw new Error('first run'); }`,
      '  });',
      '});',
      '',
    ].join('\n'),
  };
}

const MUL = 'export const mul = (a, b) => a * b;\n';
const MUL_TEST =
  "import { mul } from '../src/mul.mjs';\ndescribe('mul', () => { it('multiplies', () => { expect(mul(2, 3)).toBe(6); }); });\n";

function finalReq(s: Stand, copyDir: string): CheckRequest {
  return {
    road: 'conductor',
    origin: 'core',
    taskId: s.task.taskId,
    stepId: null,
    project: 'r1',
    copyDir,
    class: 'deliver',
    phase: 'final',
    checkId: 'tests',
    unit: '.',
    changedUnits: [],
    exec: 'core',
  };
}

describe('F10 final gate: legacy reds stay stale, only the delta is retried (real path, rr-s-01)', () => {
  it('a flaky red absent on the base is retried alone after the base: ready, quarantined alone, legacy reds never retried', async () => {
    expect(VITEST).toBeDefined();
    // Путь метки абсолютный: прогон в любой копии (единица, база, повтор) видит одну и ту же метку.
    const marker = join(tmpdir(), `agentdeck-f10-flaky-${newId()}`);
    markers.push(marker);
    const fixed = await stand(legacyRepo(marker));
    const unit = addUnit(fixed.task, 'mul', ['src/**', 'test/**'], [], newId());
    const dir = await placed(fixed, unit);
    commitIn(dir, 'src/mul.mjs', MUL);
    commitIn(dir, 'test/mul.test.mjs', MUL_TEST);

    const out = await gate(fixed, unit, dir);
    expect(out.verdict).toEqual({ ok: true });

    const parts = await fixed.verifier.queue.parts();
    if (!('value' in parts)) throw new Error('check service parts unreadable');
    const deps = parts.value.deps;
    const req = finalReq(fixed, dir);
    const q = deps.quarantine?.(req);
    expect(q && 'value' in q ? q.value.map((e) => e.test) : q).toEqual([
      'flaky > first run anywhere',
    ]);

    // Повторы — только флаки: ни старый красный, ни describe с упавшим хуком не гонялись снова.
    const store = deps.store(req);
    if (!('value' in store)) throw new Error('store unreadable');
    const retryKeys = journalLines(fixed, 'check.requested')
      .filter((l) => l.data.grade === 'retry')
      .map((l) => l.data.key as string);
    expect(retryKeys.length).toBeGreaterThan(0);
    const retries: CheckRecord[] = [];
    for (const k of new Set(retryKeys)) {
      const got = store.value.scan(k);
      if ('value' in got) retries.push(...got.value.records.filter((r) => r.grade === 'retry'));
    }
    expect(retries.map((r) => r.argv.join(' '))).toEqual([expect.stringMatching(/flaky/)]);
    expect(retries.map((r) => r.argv.join(' ')).join('\n')).not.toMatch(/legacy|hooked/);
    expect(retries[0]?.passing?.map((t) => t.name)).toEqual(['flaky > first run anywhere']);

    // F11 (1): база пишет итог раннера, и следующий вызов шлюза берёт её запись, а не гонит базу
    // снова (rr-s-01 и rr-l-01: каждый ключ базы — по три прогона).
    const again = await finalGate(
      {
        taskId: fixed.task.taskId,
        unitId: unit,
        stepId: null,
        project: 'r1',
        copyDir: dir,
        sourceRepo: fixed.repo,
        baseRef: gateBaseOf(fixed.task, unit) ?? fixed.head,
      },
      { service: parts.value.service, checks: deps, pollMs: 50, waitMs: 120_000 },
    );
    if (!('value' in again)) throw new Error(`final gate: ${JSON.stringify(again)}`);
    expect(again.value.decision.kind).toBe('ready');
    const baseRuns = again.value.ran.filter((r) => r.grade === 'base');
    expect(baseRuns).toEqual([
      expect.objectContaining({ outcome: expect.stringMatching(/^reused /) }),
    ]);
    const baseId = baseRuns[0]?.outcome.replace(/^reused /, '') ?? '';
    const baseRec = store.value.record(baseId);
    expect('value' in baseRec ? baseRec.value.failedCount : baseRec).toBe(2);
  }, 240_000);
});
