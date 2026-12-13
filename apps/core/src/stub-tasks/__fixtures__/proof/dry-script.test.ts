import { describe, expect, it } from 'vitest';
import { scenarioSections } from '../../../bootstrap/conductor-wiring/scenario.ts';
import { assistantTurns } from '../script.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stepDoneSchemaFor } from '@agentdeck/contracts/core/model-tools';
import { fusionPart } from '../../../context/brief/fusion.ts';
import {
  candidateIssuesOf,
  judgeIssuesOf,
  planHashOf,
  type FusionCandidates,
} from '../../../conductor/fusion/index.ts';
import {
  candidateUnits,
  dryMoves,
  dryTest,
  LATE_ASK_ACTION,
  LATE_ASK_MARKER,
  LATE_ASK_QUESTION,
  movesFor,
  pickRef,
  proofDryScript,
  stepDefOf,
  stepSlice,
  withFusionVerdict,
  withLateAsk,
} from './dry-script.ts';
import type { DryRef } from './dry-script.types.ts';

const say = (role: string, content: string) => ({ role, content });
// Строка шага — из того же кода ядра, что пишет бриф: формат угадывали руками, и сухой прогон 3
// показал, что номера шага в строке нет (заглушка сдала шаг работы пустым).
const line = (title: string, kind: string, def: string, round: number) => {
  const state = { created: { title: 'T' }, scenario: { ref: { id: 'lead', version: 2 } } };
  const knowledge = { text: '', skills: [], rules: [], hooks: [], scripts: [] };
  const s = { def: { title, kind, id: def, knowledge, gate: [] }, round };
  const sections = scenarioSections(
    state as unknown as Parameters<typeof scenarioSections>[0],
    s as unknown as Parameters<typeof scenarioSections>[1],
  );
  return sections.map((x) => `## ${x.id}\n${x.text}`).join('\n\n');
};

describe('proof dry script: step slice', () => {
  it('a continued reviewer session counts turns from THIS step’s brief, not the whole dialog', () => {
    const body = {
      messages: [
        say('user', line('Работа', 'work', 'work', 0)),
        say('assistant', 'step_done work'),
        say('user', 'tool result'),
        say('assistant', 'Step finished.'),
        say('user', line('Ревью', 'review', 'review', 1)),
      ],
    };
    const own = stepSlice(body);
    expect(own.kind).toBe('review');
    expect(assistantTurns('anthropic-messages', own.body)).toBe(0);
    expect(assistantTurns('anthropic-messages', body)).toBe(2);
  });

  it('a fresh session keeps the dialog as is; no step line → unknown kind', () => {
    const body = {
      messages: [say('user', line('Работа', 'work', 'work', 0)), say('assistant', 'w')],
    };
    expect(stepSlice(body)).toEqual({ body, kind: 'work' });
    expect(stepSlice({ messages: [say('user', 'hello')] }).kind).toBe('unknown');
  });

  it('openai-responses input is sliced the same way', () => {
    const body = {
      input: [
        { role: 'user', content: line('Исправления', 'fix', 'fix', 1) },
        { type: 'message', role: 'assistant', content: 'done' },
        { role: 'user', content: line('Ревью', 'review', 'review', 2) },
      ],
    };
    const own = stepSlice(body);
    expect(own.kind).toBe('review');
    expect(assistantTurns('openai-responses', own.body)).toBe(0);
  });
});

describe('proof dry script: own test for the changed code', () => {
  const file = (path: string, text: string | null = 'export const x = 1;\n') => ({
    path,
    text,
    existed: true,
  });

  it('TS package sources → one vitest file in <pkg>/test importing each changed module', () => {
    const test = dryTest([
      file('packages/core-lib/src/currency.ts'),
      file('packages/core-lib/src/money.ts'),
      file('packages/core-lib/src/old.ts', null),
    ]);
    expect(test?.path).toBe('packages/core-lib/test/proof-dry.test.ts');
    expect(test?.text).toContain("import * as m0 from '../src/currency.ts';");
    expect(test?.text).toContain("import * as m1 from '../src/money.ts';");
    expect(test?.text).not.toContain('old.ts');
  });

  it('an exportless entry module (CLI main) stays out of the test; only exporting modules are checked', () => {
    const entry = "import { helpText } from './help.ts';\nfunction main() {}\nmain();\n";
    const test = dryTest([
      file('packages/cli/src/help.ts', 'export function helpText() {}\n'),
      file('packages/cli/src/index.ts', entry),
      file('packages/cli/src/messages.ts', 'const a = 1;\nexport { a };\n'),
    ]);
    expect(test?.path).toBe('packages/cli/test/proof-dry.test.ts');
    expect(test?.text).toContain("from '../src/help.ts';");
    expect(test?.text).toContain("from '../src/messages.ts';");
    expect(test?.text).not.toContain('index.ts');
    expect(dryTest([file('packages/cli/src/index.ts', entry)])).toBeNull();
  });

  it('Go source → proof_dry_test.go beside the first changed non-test .go file, same package', () => {
    const go = 'package httpapi\n\nimport "net/http"\n';
    const test = dryTest([
      file('services/ledger/README.md', 'docs'),
      file('services/ledger/internal/httpapi/handler_test.go', 'package httpapi_test\n'),
      file('services/ledger/internal/httpapi/old.go', null),
      file('services/ledger/internal/httpapi/handler.go', go),
      file('services/ledger/internal/ledger/limits.go', 'package ledger\n'),
    ]);
    expect(test?.path).toBe('services/ledger/internal/httpapi/proof_dry_test.go');
    expect(test?.text.split('\n')[0]).toBe('package httpapi');
    expect(test?.text).toContain('import "testing"');
    expect(test?.text).toMatch(/^func Test\w+\(t \*testing\.T\) \{\}$/m);
    expect(dryTest([file('main.go', 'package main\n')])?.path).toBe('proof_dry_test.go');
  });

  it('a TS package source wins over Go; a .go file without a package clause → no test', () => {
    expect(
      dryTest([file('svc/a.go', 'package a\n'), file('packages/core-lib/src/x.ts')])?.path,
    ).toBe('packages/core-lib/test/proof-dry.test.ts');
    expect(dryTest([file('svc/a.go', '// package a\nfunc x() {}\n')])).toBeNull();
  });

  it('no TS package source → no test; the work step then commits the reference files only', () => {
    expect(dryTest([file('svc/main.go')])).toBeNull();
    const ref: DryRef = {
      taskId: 't',
      title: 'T',
      prompt: 'p',
      class: 'S',
      files: [file('packages/core-lib/src/currency.ts')],
    };
    const writes = movesFor('work', '', ref).filter((m) => m.op === 'write');
    expect(writes.map((m) => (m as { path: string }).path)).toEqual([
      '${copy}/packages/core-lib/src/currency.ts',
      '${copy}/packages/core-lib/test/proof-dry.test.ts',
    ]);
  });
});

describe('proof dry script: group road picks the reference of its own ticket', () => {
  // Раздел «## task» — из того же кода ядра, что пишет бриф (название задачи = заголовок пункта).
  const brief = (title: string) => {
    const state = { created: { title }, scenario: { ref: { id: 'lead', version: 2 } } };
    const knowledge = { text: '', skills: [], rules: [], hooks: [], scripts: [] };
    const s = { def: { title: 'Работа', kind: 'work', id: 'work', knowledge, gate: [] }, round: 0 };
    const sections = scenarioSections(
      state as unknown as Parameters<typeof scenarioSections>[0],
      s as unknown as Parameters<typeof scenarioSections>[1],
    );
    return JSON.stringify({
      messages: [say('user', sections.map((x) => `## ${x.id}\n${x.text}`).join('\n\n'))],
    });
  };
  const one = (ticket: string, path: string): DryRef => ({
    taskId: ticket.toLowerCase(),
    title: ticket,
    prompt: 'p',
    class: 'S',
    files: [{ path, text: 'x', existed: true }],
    ticket,
  });
  const a = one('PROJ-141', 'packages/core-lib/src/a.ts');
  const b = one('PROJ-142', 'packages/core-lib/src/b.ts');
  const c = one('PROJ-143', 'services/ledger/c.go');
  const judged: DryRef = { ...c, group: [a, b, c] };

  it('the task title in the brief names the ticket → that ticket’s reference, not the judged one', () => {
    expect(pickRef(judged, brief('PROJ-142: Выписка по счёту')).taskId).toBe('proj-142');
    expect(pickRef(judged, brief('PROJ-141: Архивация счёта')).taskId).toBe('proj-141');
    expect(pickRef(judged, brief('PROJ-143: Лимит овердрафта')).taskId).toBe('proj-143');
  });

  it('a ticket key outside the task title does not count; no match, no section or no group → the ref itself', () => {
    const body = JSON.parse(brief('Без ключа')) as { messages: { content: string }[] };
    body.messages[0]!.content += '\n\nsee PROJ-141';
    expect(pickRef(judged, JSON.stringify(body)).taskId).toBe('proj-143');
    expect(pickRef(judged, JSON.stringify({ messages: [say('user', 'PROJ-141')] }))).toBe(judged);
    const solo = one('PROJ-141', 'x.ts');
    expect(pickRef(solo, brief('PROJ-142: other'))).toBe(solo);
  });

  it('the work step of a sibling task writes its own ticket’s files (dryMoves, the script’s path)', () => {
    const body = JSON.parse(brief('PROJ-142: Выписка по счёту')) as Record<string, unknown>;
    const { moves } = dryMoves(body, judged);
    const writes = moves.filter((m) => m.op === 'write').map((m) => (m as { path: string }).path);
    expect(writes[0]).toBe('${copy}/packages/core-lib/src/b.ts');
    expect(writes).not.toContain('${copy}/services/ledger/c.go');
    const continued = {
      messages: [
        say('user', line('Работа', 'work', 'work', 0)),
        say('assistant', 'done'),
        say('user', line('Ревью', 'review', 'review', 1)),
      ],
    };
    expect(dryMoves(continued, judged).slice).toEqual({ messages: [continued.messages[2]] });
  });

  it('review findings of the ref go into step_done of the review step; none → no findings', () => {
    const findings = [
      {
        file: 'packages/core-lib/src/validation.ts',
        line: 11,
        severity: 'blocking' as const,
        text: 'limit in minor units',
      },
    ];
    const review = movesFor('review', '', { ...a, findings });
    expect(review[0]).toMatchObject({ op: 'model-tool', args: { findings } });
    const plain = movesFor('review', '', a);
    expect(plain[0]).toMatchObject({ op: 'model-tool', args: { findings: [] } });
  });
});

describe('proof dry script: P9 interventions (late ask by the hand-back note, pace and hold)', () => {
  const ref: DryRef = {
    taskId: 'ts-s-01',
    title: 'T',
    prompt: 'p',
    class: 'S',
    files: [{ path: 'src/a.ts', text: 'x', existed: true }],
  };
  const work = movesFor('work', '', ref);

  it('the note marker puts ONE non-blocking ask_human right before step_done; the moves before keep their turn numbers', () => {
    const got = withLateAsk(work, `note: ${LATE_ASK_MARKER} keep the edit`);
    expect(got).toHaveLength(work.length + 1);
    expect(got.slice(0, -2)).toEqual(work.slice(0, -1));
    expect(got.at(-2)).toEqual({
      op: 'model-tool',
      tool: 'ask_human',
      args: {
        question: LATE_ASK_QUESTION,
        options: ['yes', 'no'],
        recommendation: 'yes',
        blocking: false,
        action: LATE_ASK_ACTION,
      },
    });
    expect(got.at(-1)).toEqual(work.at(-1));
  });

  it('no marker, or a last move that is not step_done → the moves as they are', () => {
    expect(withLateAsk(work, 'plain brief')).toBe(work);
    const shellLast = work.slice(0, -1);
    expect(withLateAsk(shellLast, LATE_ASK_MARKER)).toBe(shellLast);
  });

  it('dryMoves sees the marker in a message delivered into THIS step’s slice, not in an older step', () => {
    const delivered = {
      messages: [
        say('user', line('Работа', 'work', 'work', 0)),
        say('assistant', 'reading'),
        say('user', `The human handed it back with a note:\n${LATE_ASK_MARKER} ask once`),
      ],
    };
    const asks = (body: Record<string, unknown>) =>
      dryMoves(body, ref).moves.filter((m) => m.op === 'model-tool' && m.tool === 'ask_human');
    expect(asks(delivered)).toHaveLength(1);
    const older = {
      messages: [...delivered.messages, say('user', line('Ревью', 'review', 'review', 1))],
    };
    expect(asks(older)).toHaveLength(0);
  });

  it('a side request is answered at once even while the hold file exists (only the step loop is held)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dry-hold-'));
    try {
      const holdFile = join(dir, 'hold');
      writeFileSync(holdFile, '');
      const script = proofDryScript({ refFile: join(dir, 'absent.json'), paceMs: 50, holdFile });
      const ctx = { info: { tools: [] }, request: { body: {} }, dialect: 'anthropic-messages' };
      const started = Date.now();
      const got = await script(ctx as unknown as Parameters<typeof script>[0]);
      expect(got).toMatchObject({ text: expect.any(String) });
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Слияние планов в сухом прогоне (этап 18, P229): план-кандидат сдаёт куски по договору кандидата,
 * судья, в чьём брифе есть сданные кандидаты, — вердикт по договору судьи. Бриф — из кода ядра
 * (строка шага `scenarioSections`, часть `fusionPart`), суд вызова — `candidateIssuesOf` /
 * `judgeIssuesOf` и схема `step_done` контрактов: без этого кандидат сухого прогона получал отказ
 * `fusion invalid-field`, и `fusion.judged` в сухом прогоне не появлялся (WP13 12.12).
 */
describe('proof dry script: fusion candidates and the judge (P229)', () => {
  const ref: DryRef = {
    taskId: 'ts-l-01',
    title: 'rename',
    prompt: 'rename the currency helper',
    class: 'L',
    files: [
      { path: 'packages/core-lib/src/currency.ts', text: 'export const c = 1;\n', existed: true },
      { path: 'packages/api/src/routes.ts', text: 'export const r = 1;\n', existed: true },
      { path: 'packages/core-lib/src/old.ts', text: null, existed: true },
      { path: 'README.md', text: '# r\n', existed: true },
    ],
  };
  const doneArgs = (moves: ReturnType<typeof movesFor>) => {
    const last = moves.at(-1);
    if (last?.op !== 'model-tool' || last.tool !== 'step_done') throw new Error('no step_done');
    return last.args;
  };
  const asCall = (args: Record<string, unknown>) =>
    stepDoneSchemaFor('plan').parse({ ...args, stepId: STEP_ID });
  const STEP_ID = '01920000-0000-7000-8000-0000000000e1';
  const candidates = (labels: string[]) =>
    ({
      proposed: labels.map((label, i) => ({
        label,
        slot: i + 1,
        stepId: STEP_ID,
        adapter: 'claude',
        route: { kind: 'local', id: 'local:own' },
        model: 'qwen3.8:27b',
        planHash: planHashOf(candidateUnits(ref)),
        units: candidateUnits(ref),
      })),
      failed: [],
      pending: [],
    }) as unknown as FusionCandidates;
  const judgeBrief = (labels: string[]) =>
    `${line('План', 'plan', 'plan', 0)}\n\n## fusion\n${
      fusionPart({
        candidates: labels.map((label) => ({
          label,
          adapter: 'claude',
          routeId: 'local:own',
          model: 'qwen3.8:27b',
          units: candidateUnits(ref).map((u) => ({ name: u.name, ownedPaths: u.ownedPaths })),
        })),
        failed: [{ label: 'C3', reason: 'failed: no-route: window refused' }],
      })?.text
    }`;

  it('a candidate plan step hands in units only, one per owner directory, valid for the candidate contract', () => {
    const body = { messages: [say('user', line('Candidate plan 1', 'plan', 'plan-fusion-1', 0))] };
    const { moves } = dryMoves(body, ref);
    expect(moves).toHaveLength(1);
    const args = doneArgs(moves);
    expect(args.units).toEqual([
      {
        name: 'dry-packages-core-lib',
        ownedPaths: ['packages/core-lib/src/currency.ts', 'packages/core-lib/src/old.ts'],
      },
      { name: 'dry-packages-api', ownedPaths: ['packages/api/src/routes.ts'] },
      { name: 'dry-root', ownedPaths: ['README.md'] },
    ]);
    const call = asCall(args);
    expect(candidateIssuesOf(call)).toEqual([]);
    expect('fusion' in call).toBe(false);
  });

  it('the judge with candidates in its brief and no units names own; with units, merge of every proposed label', () => {
    const body = { messages: [say('user', judgeBrief(['C1', 'C2']))] };
    const plain = doneArgs(dryMoves(body, ref).moves);
    expect(plain.fusion).toEqual({
      verdict: 'own',
      reasons: ['dry judge: the plan stays one piece'],
    });
    expect(judgeIssuesOf(asCall(plain), candidates(['C1', 'C2']))).toEqual([]);
    const stepText = JSON.stringify(body);
    const withUnits = withFusionVerdict(
      [
        {
          op: 'model-tool',
          tool: 'step_done',
          args: {
            stepId: '${stepId}',
            outcome: 'done',
            requirements: [],
            summary: 's',
            units: candidateUnits(ref),
          },
        },
      ],
      'plan',
      stepText,
    );
    const merged = doneArgs(withUnits);
    expect(merged.fusion).toMatchObject({ verdict: 'merge', from: ['C1', 'C2'] });
    expect(judgeIssuesOf(asCall(merged), candidates(['C1', 'C2']))).toEqual([]);
  });

  it('no candidate in the brief, a candidate step or a non-plan step: no verdict is added', () => {
    const noFusion = { messages: [say('user', line('План', 'plan', 'plan', 0))] };
    expect(doneArgs(dryMoves(noFusion, ref).moves).fusion).toBeUndefined();
    const review = {
      messages: [say('user', `${line('Ревью', 'review', 'review', 0)}\n${judgeBrief(['C1'])}`)],
    };
    expect(
      doneArgs(withFusionVerdict(movesFor('review', '', ref), 'review', JSON.stringify(review)))
        .fusion,
    ).toBeUndefined();
    const cand = `${judgeBrief(['C1'])}\n\n${line('Candidate plan 2', 'plan', 'plan-fusion-2', 0)}`;
    const body = { messages: [say('user', cand)] };
    expect(doneArgs(dryMoves(body, ref).moves).fusion).toBeUndefined();
    expect(stepDefOf(JSON.stringify(body))).toBe('plan-fusion-2');
  });

  const refOf = (paths: string[]): DryRef => ({
    ...ref,
    files: paths.map((path) => ({ path, text: 'x', existed: false })),
  });

  it('F-338 more than twenty owner directories: twenty units, each with its own files', () => {
    const units = candidateUnits(refOf(Array.from({ length: 25 }, (_, i) => `dir${i}/f.ts`)));
    expect(units).toHaveLength(20);
    expect(units[19]).toEqual({ name: 'dry-dir19', ownedPaths: ['dir19/f.ts'] });
  });

  it('F-338 a reference without files: one unit over the whole tree, valid for the candidate contract', () => {
    const units = candidateUnits(refOf([]));
    expect(units).toEqual([{ name: 'dry-all', ownedPaths: ['.'] }]);
    expect(
      candidateIssuesOf(asCall({ outcome: 'done', requirements: [], summary: 's', units })),
    ).toEqual([]);
  });

  it('F-338 four or more candidate labels: the judge merges from the first three only', () => {
    const body = { messages: [say('user', judgeBrief(['C1', 'C2', 'C3', 'C4']))] };
    const withUnits = withFusionVerdict(
      [
        {
          op: 'model-tool',
          tool: 'step_done',
          args: {
            stepId: '${stepId}',
            outcome: 'done',
            requirements: [],
            summary: 's',
            units: candidateUnits(ref),
          },
        },
      ],
      'plan',
      JSON.stringify(body),
    );
    const merged = doneArgs(withUnits);
    expect(merged.fusion).toMatchObject({
      verdict: 'merge',
      from: ['C1', 'C2', 'C3'],
    });
    // F-332: сухой вердикт доходит до проверки судьи — три названных кандидата из четырёх сданных.
    expect(judgeIssuesOf(asCall(merged), candidates(['C1', 'C2', 'C3', 'C4']))).toEqual([]);
  });

  it('F-331 a unit names at most 200 files: 200 stay whole, the 201st is dropped, the schema limit holds', () => {
    const files = (n: number) => Array.from({ length: n }, (_, i) => `pkg/f${i}.ts`);
    const at200 = candidateUnits(refOf(files(200)));
    expect(at200).toHaveLength(1);
    expect(at200[0]!.ownedPaths).toHaveLength(200);
    expect(at200[0]!.ownedPaths.at(-1)).toBe('pkg/f199.ts');
    const at201 = candidateUnits(refOf(files(201)));
    expect(at201[0]!.ownedPaths).toHaveLength(200);
    expect(at201[0]!.ownedPaths).not.toContain('pkg/f200.ts');
    expect(
      candidateIssuesOf(asCall({ outcome: 'done', requirements: [], summary: 's', units: at201 })),
    ).toEqual([]);
  });

  it('F-333 a unit name stays within the 200 characters of the schema, a non-Latin directory still gets a readable name', () => {
    const long = 'd'.repeat(240);
    const units = candidateUnits(
      refOf([`${long}/a.ts`, 'каталог/b.ts', 'другой/c.ts', '.github/d.ts']),
    );
    for (const u of units) expect(u.name.length, u.name).toBeLessThanOrEqual(200);
    expect(units.map((u) => u.name)).toEqual([
      `dry-${'d'.repeat(150)}`,
      'dry-dir',
      'dry-dir-2',
      'dry-github',
    ]);
    expect(
      candidateIssuesOf(asCall({ outcome: 'done', requirements: [], summary: 's', units })),
    ).toEqual([]);
    // Двадцать длинных каталогов с общим началом: номер повтора тоже умещается в предел.
    const same = candidateUnits(
      refOf(Array.from({ length: 20 }, (_, i) => `${'e'.repeat(240)}${i}/f.ts`)),
    );
    expect(new Set(same.map((u) => u.name)).size).toBe(20);
    for (const u of same) expect(u.name.length, u.name).toBeLessThanOrEqual(200);
  });

  it('F-339 two owner directories that spell one unit name get distinct names', () => {
    const units = candidateUnits(refOf(['root/x.ts', 'README.md', 'a/b/c.ts', 'a-b/c.ts']));
    const names = units.map((u) => u.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(['dry-root', 'dry-root-2', 'dry-a', 'dry-a-b']);
  });
});
