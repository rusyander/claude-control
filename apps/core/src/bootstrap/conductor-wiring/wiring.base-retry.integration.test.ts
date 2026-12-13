import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckRecord, ComposeDecision } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { gateBaseOf } from '../../conductor/copy/index.ts';
import { finalGate } from '../../conductor/outcomes/index.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { fixtureEntry, fixtureRegistry } from '../../verifier/__fixtures__/registry.ts';
import { compose } from '../../verifier/compose/compose.ts';
import { red } from '../../verifier/red/__fixtures__/record.ts';
import { settleConsequences } from './caller-handover.ts';
import {
  addUnit,
  commitIn,
  dropStands,
  placed,
  stand,
  gate,
  VITEST,
  type Stand,
} from './__fixtures__/split-stand.ts';

/**
 * F12 на настоящем пути итогового шлюза (dry rr-s-01, mr-state): тест вне изменения красный на
 * финальном дереве при каждом прогоне, на базе первый прогон зелёный. Раньше: единица → база → повтор
 * финала (красный) → дефект «на базе не красный», хотя тест мог быть нестабилен на самой базе. Теперь
 * четвёртый круг — прогон ФАЙЛА этого теста на дереве базы целиком, без фильтра имён, запись разряда
 * `retry` под ключом базы. Тест в нём красный → готово (единица устарела: старый красный общий с
 * базой); иначе → отказ, и дефект назван строками ошибок без файлов старых красных. Тест, красный
 * только в одиночку (зависит от порядка), на прогоне файла зелёный — дефект, не «нестабилен».
 * Старый красный на базе не повторяется. Стенд — `__fixtures__/split-stand.ts` (настоящие git,
 * профиль, копия, вход проверок, хранилище, vitest этого репозитория). Там же: шесть кругов шлюза по
 * умолчанию и суд передачи над сужёнными файлами дефекта.
 *
 * @covers conductor/outcomes/final-gate.ts
 * @covers conductor/outcomes/base-retry.ts
 * @covers verifier/compose/compose.ts
 * @covers verifier/red/classify.ts
 * @covers bootstrap/conductor-wiring/caller-handover.ts
 */

const counters: string[] = [];
afterAll(async () => {
  await dropStands();
  for (const m of counters.splice(0)) rmSync(m, { force: true });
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
const WOBBLY = 'wobbly > two real publishes under the default timeout';
const ON_FINAL =
  "if (existsSync(new URL('../src/mul.mjs', import.meta.url))) throw new Error('red on the final tree');";

type Mode = 'base-red' | 'base-green' | 'order';

/**
 * На финальном дереве (есть `src/mul.mjs` задачи) тест красный всегда. На базе: `base-red` — по
 * счётчику вне копий первый прогон (запись базы) зелёный, следующий (повтор базы) красный;
 * `base-green` — зелёный всегда; `order` — зелёный в своём файле, красный в одиночку (ждёт
 * состояния, что оставляет предыдущий `it`).
 */
function wobbly(counter: string, mode: Mode): string {
  const head = "import { existsSync, readFileSync, writeFileSync } from 'node:fs';";
  if (mode === 'order')
    return [
      head,
      'let ready = false;',
      "describe('wobbly', () => {",
      "  it('sets up', () => { ready = true; });",
      "  it('two real publishes under the default timeout', () => {",
      `    ${ON_FINAL}`,
      "    if (!ready) throw new Error('red alone: the setup it did not run');",
      '  });',
      '});',
      '',
    ].join('\n');
  return [
    head,
    "describe('wobbly', () => {",
    "  it('two real publishes under the default timeout', () => {",
    `    ${ON_FINAL}`,
    `    const n = existsSync(${JSON.stringify(counter)}) ? Number(readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0;`,
    `    writeFileSync(${JSON.stringify(counter)}, String(n + 1));`,
    `    if (${mode === 'base-red'} && n >= 1) throw new Error('red on the base retry');`,
    '  });',
    '});',
    '',
  ].join('\n');
}

function repo(counter: string, mode: Mode): Record<string, string> {
  return {
    '.agentdeck/checks.json': `${JSON.stringify(CHECKS)}\n`,
    'src/add.mjs': 'export const add = (a, b) => a + b;\n',
    'test/add.test.mjs':
      "import { add } from '../src/add.mjs';\ndescribe('add', () => { it('sums', () => { expect(add(1, 2)).toBe(3); }); });\n",
    'test/legacy.test.mjs':
      "describe('legacy', () => { it('stays red', () => { throw new Error('legacy red'); }); });\n",
    'test/wobbly.test.mjs': wobbly(counter, mode),
  };
}

const MUL = 'export const mul = (a, b) => a * b;\n';
const MUL_TEST =
  "import { mul } from '../src/mul.mjs';\ndescribe('mul', () => { it('multiplies', () => { expect(mul(2, 3)).toBe(6); }); });\n";

async function scenario(mode: Mode) {
  expect(VITEST).toBeDefined();
  const counter = join(tmpdir(), `agentdeck-f12-base-${newId()}`);
  counters.push(counter);
  const fixed: Stand = await stand(repo(counter, mode));
  const unit = addUnit(fixed.task, 'mul', ['src/**', 'test/**'], [], newId());
  const dir = await placed(fixed, unit);
  commitIn(dir, 'src/mul.mjs', MUL);
  commitIn(dir, 'test/mul.test.mjs', MUL_TEST);
  const out = await gate(fixed, unit, dir);

  const parts = await fixed.verifier.queue.parts();
  if (!('value' in parts)) throw new Error('check service parts unreadable');
  const deps = parts.value.deps;
  // Второй вызов шлюза на том же дереве переигрывает записи: база взята, ничего не гоняется.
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
  expect(again.value.ran.map((r) => `${r.grade} ${r.outcome.split(' ')[0]}`)).toEqual([
    'base reused',
  ]);
  const store = deps.store({
    road: 'conductor',
    origin: 'core',
    taskId: fixed.task.taskId,
    stepId: null,
    project: 'r1',
    copyDir: dir,
    class: 'deliver',
    phase: 'final',
    checkId: 'tests',
    unit: '.',
    changedUnits: [],
    exec: 'core',
  });
  if (!('value' in store)) throw new Error('store unreadable');
  const baseId = again.value.ran[0]?.outcome.replace(/^reused /, '') ?? '';
  const baseRec = store.value.record(baseId);
  if (!('value' in baseRec)) throw new Error(`base record: ${JSON.stringify(baseRec)}`);
  const scan = store.value.scan(baseRec.value.key);
  const onBase: CheckRecord[] =
    'value' in scan ? scan.value.records.filter((r) => r.grade === 'retry') : [];
  return { out, again: again.value, baseRec: baseRec.value, onBase };
}

describe('F12 final gate: a delta red twice on the final is run by its file on the base tree (real path, rr-s-01)', () => {
  it('the base file run names it red: unstable on the base, ready; the record sits under the base key, the file runs whole with no name filter, the legacy red never runs there', async () => {
    const { out, again, baseRec, onBase } = await scenario('base-red');
    expect(out.verdict).toEqual({ ok: true });
    expect(again.decision).toMatchObject({ kind: 'ready', stale: ['tests:.'] });
    expect(baseRec.failing.map((t) => t.name)).toEqual(['legacy > stays red']);
    expect(onBase).toHaveLength(1);
    const [rec] = onBase;
    expect(rec?.key).toBe(baseRec.key);
    expect(rec?.startedAt).toBeGreaterThan(baseRec.startedAt);
    expect(rec?.failing.map((t) => t.name)).toEqual([WOBBLY]);
    expect(rec?.argv).toContain('test/wobbly.test.mjs');
    expect(rec?.argv).not.toContain('-t');
    expect(rec?.argv.join(' ')).not.toMatch(/legacy/);
  }, 240_000);

  it('the base file run is green: a defect brought by the task, refused once; the files drop the legacy red file', async () => {
    const { out, again, onBase } = await scenario('base-green');
    expect(out.verdict).not.toEqual({ ok: true });
    expect(onBase.map((r) => r.passing?.map((t) => t.name))).toEqual([[WOBBLY]]);
    expect(again.decision.kind).toBe('refuse');
    if (again.decision.kind !== 'refuse') return;
    const red = again.decision.unmet.filter((u) => u.code === 'red-unchanged');
    expect(red).toHaveLength(1);
    expect(red[0]?.files).toContain('test/wobbly.test.mjs');
    expect(red[0]?.files).not.toContain('test/legacy.test.mjs');
    expect(red[0]?.subject).toMatch(/зелёный на файле теста/);
  }, 240_000);

  it('scenario C: a test red alone and green in its whole file on the base (order-dependent), red on the final, is a defect — not «unstable on the base»', async () => {
    const { out, again, onBase } = await scenario('order');
    expect(out.verdict).not.toEqual({ ok: true });
    expect(onBase).toHaveLength(1);
    expect(onBase[0]?.verdict).toEqual({ kind: 'pass' });
    expect(onBase[0]?.passing?.map((t) => t.name)).toEqual(['wobbly > sets up', WOBBLY]);
    expect(again.decision.kind).toBe('refuse');
    if (again.decision.kind !== 'refuse') return;
    expect(again.decision.unmet.map((u) => u.code)).toEqual(['red-unchanged']);
  }, 240_000);
});

describe('final gate rounds and the handover of narrowed defect files (real stand)', () => {
  it('the gate allows six rounds by default (unit → base → retry → base retry → verdict, one spare)', async () => {
    const s = await stand(repo(join(tmpdir(), `agentdeck-f12-rounds-${newId()}`), 'base-green'));
    const unit = addUnit(s.task, 'mul', ['src/**', 'test/**'], [], newId());
    const dir = await placed(s, unit);
    commitIn(dir, 'src/mul.mjs', MUL);
    const parts = await s.verifier.queue.parts();
    if (!('value' in parts)) throw new Error('check service parts unreadable');
    const asked: string[] = [];
    const got = await finalGate(
      {
        taskId: s.task.taskId,
        unitId: unit,
        stepId: null,
        project: 'r1',
        copyDir: dir,
        sourceRepo: s.repo,
        baseRef: gateBaseOf(s.task, unit) ?? s.head,
      },
      {
        // Прогон не даёт записи никогда: compose просит единицу каждый круг, пока круги не кончатся.
        service: {
          requestCheck: async (req) => {
            asked.push(req.checkId ?? '');
            return {
              kind: 'refuse',
              unmet: [{ code: 'record-missing', subject: req.unit, next: 'no record' }],
              next: 'no record',
            } as unknown as Awaited<ReturnType<typeof parts.value.service.requestCheck>>;
          },
        },
        checks: parts.value.deps,
        pollMs: 50,
        waitMs: 120_000,
      },
    );
    if (!('value' in got)) throw new Error(`final gate: ${JSON.stringify(got)}`);
    expect(got.value.rounds).toBe(6);
    expect(asked).toHaveLength(6);
  }, 240_000);

  it('a part whose own source frame breaks a parallel mate test stays a plain fix step (red-unchanged), never split-conflict', async () => {
    const s = await stand(repo(join(tmpdir(), `agentdeck-f12-own-${newId()}`), 'base-green'));
    const split = newId();
    const own = addUnit(s.task, 'own-part', ['packages/own/**'], [], split);
    addUnit(s.task, 'mate-part', ['packages/mate/**'], [], split);
    const W = 'ci:whole';
    const OWN = 'packages/own/a.ts';
    const mateX = { file: 'packages/mate/x.test.ts', name: 'mate > x' };
    const old = { file: 'packages/mate/old.test.ts', name: 'mate > old' };
    const k = 'w'.repeat(64);
    const bk = 'b'.repeat(64);
    const finalRec = red([old, mateX], {
      key: k,
      checkId: W,
      unit: '.',
      startedAt: 20,
      located: [OWN, mateX.file, old.file],
    });
    const baseRec = red([old], { key: bk, checkId: W, unit: '.', grade: 'base', startedAt: 30 });
    const decision: ComposeDecision = compose({
      repo: 'r1',
      tree: 't'.repeat(64),
      base: 'base',
      registry: fixtureRegistry({
        units: {},
        checks: [fixtureEntry({ id: W, unit: 'project', cwd: '', filter: undefined })],
      }),
      changed: [OWN],
      records: { [k]: [finalRec], [bk]: [baseRec] },
      quarantine: [],
      coverage: 'warn',
      compositionId: newId(),
      keys: [{ checkId: W, unit: '.', key: { value: k }, baseKey: { value: bk } }],
      covered: { value: [OWN] },
      scenarioRequired: [],
      since: 10_000,
      part: {
        own: [],
        siblings: [],
        masks: { own: ['packages/own/**'], siblings: [['packages/mate/**']], foldCase: false },
      },
    });
    if (decision.kind !== 'refuse') throw new Error(`compose: ${JSON.stringify(decision)}`);
    expect(decision.unmet[0]?.files).toEqual([mateX.file, OWN]);
    const unmet = settleConsequences(s.task, own, decision);
    expect(unmet.map((u) => u.code)).toEqual(['red-unchanged']);
  }, 240_000);
});
