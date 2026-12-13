import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addUnit,
  commitIn,
  dropStands,
  gate,
  placed,
  stand,
  VITEST,
  type Stand,
} from '../../bootstrap/conductor-wiring/__fixtures__/split-stand.ts';
import { gateBaseOf } from '../copy/index.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { finalGate } from './index.ts';

/**
 * `CheckRecord.namedPresent` на настоящем пути итогового шлюза: красный прогон, чей вывод называет
 * игнорируемый файл, что лежит в копии к концу прогона, оставляет это имя в записи — и в записи базы
 * (`final-gate.ts`), и в записи повтора на базе (`base-retry.ts`). Без него свежесть
 * `verifier/key/named.ts` не отличит «файл был и пропал» от «файла не было» (rr-l-01). Стенд —
 * `split-stand.ts`: настоящие git, профиль, копии, вход проверок, хранилище и vitest репозитория;
 * строителя записи не подменяет никто.
 *
 * @covers conductor/outcomes/final-gate.ts
 * @covers conductor/outcomes/final-gate-base.ts
 * @covers conductor/outcomes/base-retry.ts
 */

const counters: string[] = [];
afterAll(async () => {
  await dropStands();
  for (const m of counters.splice(0)) rmSync(m, { force: true });
}, 240_000);

// Под `.gitignore` стенда (`makeRepo`: `.env.local`, `secrets.txt`, `node_modules/`) — свой не кладётся,
// он снял бы `node_modules/` и копия с установкой стала бы грязной.
const NAMED = '.env.local';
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
const HEAD = "import { existsSync, readFileSync, writeFileSync } from 'node:fs';";
// Файл кладёт сам прогон в свой рабочий каталог (корень копии) и называет его в тексте ошибки. Имя
// собрано в прогоне: литерал в исходнике попал бы во фрагмент кода вывода и там, где файла нет.
const LEAVE_NAMED = `const f = ['.env', 'local'].join('.'); writeFileSync(f, 'x'); throw new Error('cannot use ' + f);`;
const ON_FINAL =
  "if (existsSync(new URL('../src/mul.mjs', import.meta.url))) throw new Error('red on the final tree');";

type Mode = 'base-names-file' | 'retry-names-file';

function legacy(mode: Mode): string {
  // Файл кладёт только прогон на базе: на финальном дереве (там есть `src/mul.mjs`) тот же тест
  // красный без него — иначе запись финала сама бы «устаревала» от файла, что лёг после её начала.
  const body =
    mode === 'base-names-file'
      ? `if (!existsSync(new URL('../src/mul.mjs', import.meta.url))) { ${LEAVE_NAMED} } throw new Error('legacy red');`
      : "throw new Error('legacy red');";
  return `${HEAD}\ndescribe('legacy', () => { it('stays red', () => { ${body} }); });\n`;
}

/** Красный на финальном дереве всегда; на базе — зелёный в первый прогон, красный в повторе. */
function wobbly(counter: string): string {
  return [
    HEAD,
    "describe('wobbly', () => {",
    "  it('two real publishes under the default timeout', () => {",
    `    ${ON_FINAL}`,
    `    const n = existsSync(${JSON.stringify(counter)}) ? Number(readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0;`,
    `    writeFileSync(${JSON.stringify(counter)}, String(n + 1));`,
    `    if (n >= 1) { ${LEAVE_NAMED} }`,
    '  });',
    '});',
    '',
  ].join('\n');
}

const MUL = 'export const mul = (a, b) => a * b;\n';
const MUL_TEST =
  "import { mul } from '../src/mul.mjs';\ndescribe('mul', () => { it('multiplies', () => { expect(mul(2, 3)).toBe(6); }); });\n";

async function scenario(mode: Mode): Promise<{ base: CheckRecord; retries: CheckRecord[] }> {
  expect(VITEST).toBeDefined();
  const counter = join(tmpdir(), `agentdeck-named-present-${newId()}`);
  counters.push(counter);
  const fixed: Stand = await stand({
    '.agentdeck/checks.json': `${JSON.stringify(CHECKS)}\n`,
    'src/add.mjs': 'export const add = (a, b) => a + b;\n',
    'test/add.test.mjs':
      "import { add } from '../src/add.mjs';\ndescribe('add', () => { it('sums', () => { expect(add(1, 2)).toBe(3); }); });\n",
    'test/legacy.test.mjs': legacy(mode),
    ...(mode === 'retry-names-file' ? { 'test/wobbly.test.mjs': wobbly(counter) } : {}),
  });
  const unit = addUnit(fixed.task, 'mul', ['src/**', 'test/**'], [], newId());
  const dir = await placed(fixed, unit);
  commitIn(dir, 'src/mul.mjs', MUL);
  commitIn(dir, 'test/mul.test.mjs', MUL_TEST);
  await gate(fixed, unit, dir);

  const parts = await fixed.verifier.queue.parts();
  if (!('value' in parts)) throw new Error('check service parts unreadable');
  const deps = parts.value.deps;
  // Второй вызов на том же дереве переигрывает записи и называет запись базы (`reused <id>`).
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
  const baseId = again.value.ran.find((r) => r.outcome.startsWith('reused '))?.outcome.slice(7);
  const base = baseId
    ? store.value.record(baseId)
    : {
        unknown: `no reused base: ${JSON.stringify(again.value.ran)} ${JSON.stringify(again.value.decision)}`,
      };
  if (!('value' in base)) throw new Error(`base record: ${JSON.stringify(base)}`);
  const scan = store.value.scan(base.value.key);
  const retries: CheckRecord[] =
    'value' in scan ? scan.value.records.filter((r) => r.grade === 'retry') : [];
  return { base: base.value, retries };
}

describe('namedPresent reaches the records the final gate writes (real stand, rr-l-01 residual)', () => {
  it('a red base run whose output names an ignored file present in the base tree: the base record carries it', async () => {
    const { base } = await scenario('base-names-file');
    expect(base.grade).toBe('base');
    expect(base.verdict.kind).toBe('fail');
    // Все названные выводом пути, что лежат в копии (и отслеживаемые файлы теста), — свежесть сама
    // берёт из них игнорируемые.
    expect(base.namedPresent).toContain(NAMED);
  }, 240_000);

  it('a red base retry whose output names an ignored file present in the base tree: the retry record carries it', async () => {
    const { base, retries } = await scenario('retry-names-file');
    // Первый прогон базы зелёный по wobbly и не называет файла; красный, называющий его, — повтор.
    expect(base.namedPresent ?? []).not.toContain(NAMED);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.verdict.kind).toBe('fail');
    expect(retries[0]?.namedPresent).toContain(NAMED);
  }, 240_000);
});
