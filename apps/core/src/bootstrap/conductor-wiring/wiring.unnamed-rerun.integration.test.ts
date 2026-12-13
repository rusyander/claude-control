import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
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
  type Stand,
} from './__fixtures__/split-stand.ts';

/**
 * Перепрогон неразобранного красного вне изменения при зелёной базе на настоящем пути итогового шлюза
 * (real6 e192c730, review 🟡2): CI зовёт `pnpm --filter api test` — частичную команду пакетов
 * (`selects`), задача правит соседний пакет web, красный api вне замыкания и без имён тестов. Раньше:
 * единица → база (зелёная) → дефект «на базе не красный», хотя красное — сбой окружения (счётчик вне
 * копий имитирует его: первый прогон api красный, база зелёная). Теперь после базы — один перепрогон
 * того же дерева (круг запроса `retry` без имён; запись ляжет разрядом `unit` под тем же ключом):
 * зелёный → красное нестабильно (готово), красный снова → дефект, третьего прогона нет. Стенд —
 * `__fixtures__/split-stand.ts` (настоящие git, профиль из `.gitlab-ci.yml`, копия, pnpm, хранилище).
 *
 * @covers conductor/outcomes/final-gate.ts
 * @covers verifier/compose/compose.ts
 * @covers verifier/red/rerun.ts
 * @covers verifier/decide/decide.ts
 */

const counters: string[] = [];
afterAll(async () => {
  await dropStands();
  for (const c of counters.splice(0)) rmSync(c, { force: true });
}, 240_000);

const pkg = (o: object): string => `${JSON.stringify(o, null, 2)}\n`;
const manifest = (name: string) =>
  // Раннер узнаётся по слову в теле скрипта (`js.ts` runnerOf); сам скрипт — обычный node, vitest не нужен.
  pkg({ name, version: '1.0.0', scripts: { test: 'node check.mjs vitest' } });

/** `api`: красный на первом прогоне (финал), зелёный на втором (база); `again` — как ведёт себя третий и дальше. */
function repo(counter: string, again: 'green' | 'red'): Record<string, string> {
  const redOn = again === 'red' ? 'n === 0 || n >= 2' : 'n === 0';
  return {
    'package.json': pkg({ name: 'mono', private: true }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    '.gitlab-ci.yml': 'check:\n  script:\n    - pnpm --filter api test\n',
    'packages/api/package.json': manifest('api'),
    'packages/api/check.mjs': [
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      `const counter = ${JSON.stringify(counter)};`,
      "const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;",
      'writeFileSync(counter, String(n + 1));',
      `if (${redOn}) {`,
      "  console.error('ENOENT: no such file or directory, open coverage/.tmp/coverage-1.json');",
      '  process.exit(1);',
      '}',
      '',
    ].join('\n'),
    'packages/web/package.json': manifest('web'),
    'packages/web/check.mjs': 'process.exit(0);\n',
    'packages/web/index.mjs': 'export const WEB = 1;\n',
  };
}

async function scenario(again: 'green' | 'red') {
  const counter = join(tmpdir(), `agentdeck-unnamed-rerun-${newId()}`);
  counters.push(counter);
  const fixed: Stand = await stand(repo(counter, again));
  const unit = addUnit(fixed.task, 'web-minor', ['packages/web/**'], [], newId());
  const dir = await placed(fixed, unit);
  commitIn(dir, 'packages/web/index.mjs', 'export const WEB = 2;\n');
  const parts = await fixed.verifier.queue.parts();
  if (!('value' in parts)) throw new Error('check service parts unreadable');
  const deps = parts.value.deps;
  const asked = {
    taskId: fixed.task.taskId,
    unitId: unit,
    stepId: null,
    project: 'r1',
    copyDir: dir,
    sourceRepo: fixed.repo,
    baseRef: gateBaseOf(fixed.task, unit) ?? fixed.head,
  };
  const wiring = { service: parts.value.service, checks: deps, pollMs: 50, waitMs: 120_000 };
  const got = await finalGate(asked, wiring);
  if (!('value' in got)) throw new Error(`final gate: ${JSON.stringify(got)}`);
  // Второй вызов на том же дереве ничего не гоняет: каждый круг уже решён записями.
  const replay = await finalGate(asked, wiring);
  if (!('value' in replay)) throw new Error(`final gate replay: ${JSON.stringify(replay)}`);
  const checkId = got.value.ran[0]?.checkId ?? '';
  // Ключ финального дерева — из строки запроса первого прогона (разряд unit) в журнале.
  const requested = journalLines(fixed, 'check.requested').map(
    (l) =>
      l.data as {
        key: string | null;
        grade: string;
      },
  );
  const finalKey = requested.find((r) => r.grade === 'unit')?.key ?? '';
  const store = deps.store({
    road: 'conductor',
    origin: 'core',
    taskId: fixed.task.taskId,
    stepId: null,
    project: 'r1',
    copyDir: dir,
    class: 'deliver',
    phase: 'final',
    checkId,
    unit: '.',
    changedUnits: [],
    exec: 'core',
  });
  if (!('value' in store)) throw new Error('store unreadable');
  const scan = store.value.scan(finalKey);
  const all: CheckRecord[] = 'value' in scan ? scan.value.records : [];
  return { got: got.value, replay: replay.value, checkId, records: all, requested };
}

/** Что шлюз прогнал и что попало в журнал — в сообщение утверждения: красный называет причину сам. */
const seen = (
  got: { ran: readonly { grade: string; outcome: string }[] },
  requested: readonly unknown[],
): string =>
  JSON.stringify({ ran: got.ran.map((r) => `${r.grade}: ${r.outcome}`), requested }, null, 1);

describe('final gate: an unnamed red outside the change with a green base is rerun once (real path, real6 e192c730)', () => {
  it('(a) the rerun is green: not a defect — ready, flaky; the gate ran unit → base → ONE rerun and nothing more', async () => {
    const { got, replay, checkId, records, requested } = await scenario('green');
    expect(checkId).toMatch(/^ci:/);
    // Запросов проверки в журнале за оба вызова шлюза два: финал и перепрогон финала под тем же ключом
    // (прогон базы идёт мимо запроса, в `ran` он есть).
    expect(
      requested.map((r) => r.grade),
      seen(got, requested),
    ).toEqual(['unit', 'unit']);
    expect(requested[1]?.key).toBe(requested[0]?.key);
    expect(got.ran.map((r) => r.grade)).toEqual(['unit', 'base', 'retry']);
    expect(got.decision).toMatchObject({ kind: 'ready', flaky: [`${checkId}:.`] });
    // Перепрогон — запись того же ключа после красной: красная, затем зелёная.
    const unitRuns = records
      .filter((r) => r.grade === 'unit')
      .sort((a, b) => a.startedAt - b.startedAt);
    expect(unitRuns.map((r) => r.verdict.kind)).toEqual(['fail', 'pass']);
    expect(unitRuns[0]?.failing).toEqual([]);
    expect(unitRuns[1]?.argv).toEqual(unitRuns[0]?.argv);
    // Повторный вызов только переиспользует запись базы: ничего не гоняется.
    expect(replay.ran.map((r) => `${r.grade} ${r.outcome.split(' ')[0]}`)).toEqual(['base reused']);
    expect(replay.decision).toMatchObject({ kind: 'ready', flaky: [`${checkId}:.`] });
  }, 240_000);

  it('(b) the rerun is red again: a defect (red-unchanged), and no third run of the final tree', async () => {
    const { got, replay, records, requested } = await scenario('red');
    expect(
      requested.map((r) => r.grade),
      seen(got, requested),
    ).toEqual(['unit', 'unit']);
    expect(requested[1]?.key).toBe(requested[0]?.key);
    expect(got.ran.map((r) => r.grade)).toEqual(['unit', 'base', 'retry']);
    expect(got.decision.kind).toBe('refuse');
    if (got.decision.kind !== 'refuse') return;
    expect(got.decision.unmet.map((u) => u.code)).toEqual(['red-unchanged']);
    const unitRuns = records.filter((r) => r.grade === 'unit');
    expect(unitRuns.map((r) => r.verdict.kind)).toEqual(['fail', 'fail']);
    // Повторный вызов только переиспользует запись базы: ничего не гоняется.
    expect(replay.ran.map((r) => `${r.grade} ${r.outcome.split(' ')[0]}`)).toEqual(['base reused']);
    expect(replay.decision.kind).toBe('refuse');
  }, 240_000);
});
