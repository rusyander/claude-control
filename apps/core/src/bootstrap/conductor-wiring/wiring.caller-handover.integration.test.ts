import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { decisionOutcome } from '@agentdeck/contracts/core/decision-view';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { SplitEnv } from '../../conductor/estimate/index.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { splitHooksWith } from './split.ts';
import {
  addUnit,
  commitIn,
  composeLines,
  dropStands,
  INTEGRATION_ROLE,
  journalLines,
  placed,
  stand,
  gate,
  type Stand,
} from './__fixtures__/split-stand.ts';

/**
 * Красное в файле соседа по делению имеет одного владельца (go-m-01, этап 13): единица меняет
 * сигнатуру `httpapi.New`, вызов в `cmd/ledgerd/main.go` отдан ПОЗЖЕ идущей единице, итоговый
 * `go vet` красен в чужом файле, и правка, которой бриф велел чужое не трогать, гоняла бы круги до
 * предела. Настоящие шлюз, обнаружение профиля, копии-worktree, `go vet` и журнал; подменён только
 * установщик пакетов. Случаи: (a) файл поздней единицы передан причине, (b) правка вызова — «готово»
 * и «внутри», (c) поздняя единица уже идёт — `split-conflict`, (d) параллельный сосед без
 * интеграции — то же, (e) параллельные части с интеграцией — красное откладывается по месту,
 * (f) то же без Go: ошибка `tsc` в файле поздней единицы.
 */

afterAll(dropStands, 240_000);

const goPresent = spawnSync('go', ['version'], { windowsHide: true }).status === 0;

const MAIN = 'services/ledger/cmd/ledgerd/main.go';
const HANDLER = 'services/ledger/internal/httpapi/handler.go';
const GO_REPO: Record<string, string> = {
  'services/ledger/go.mod': 'module example.com/ledgerly/ledger\n\ngo 1.22\n',
  [HANDLER]:
    'package httpapi\n\ntype H struct{ s string }\n\nfunc New(s string) *H { return &H{s: s} }\n',
  [MAIN]:
    'package main\n\nimport "example.com/ledgerly/ledger/internal/httpapi"\n\nfunc main() { _ = httpapi.New("x") }\n',
};
const NEW_HANDLER =
  'package httpapi\n\ntype H struct{ s string }\n\nfunc New(s string, limit int) *H { _ = limit; return &H{s: s} }\n';
const NEW_MAIN =
  'package main\n\nimport "example.com/ledgerly/ledger/internal/httpapi"\n\nfunc main() { _ = httpapi.New("x", 1) }\n';

const TS_REPO: Record<string, string> = {
  'package.json': `${JSON.stringify({ name: 'mono', private: true, scripts: { typecheck: 'node check.mjs' } })}\n`,
  '.gitlab-ci.yml': 'check:\n  script:\n    - pnpm typecheck\n',
  'check.mjs': [
    "import { readFileSync } from 'node:fs';",
    "const core = readFileSync('packages/core/index.mjs', 'utf8');",
    "const use = readFileSync('packages/cli/src/use.ts', 'utf8');",
    "if (core.includes('(a, b)') && use.includes('f(1)')) {",
    "  console.error('packages/cli/src/use.ts(3,5): error TS2554: Expected 2 arguments, but got 1.');",
    '  process.exit(1);',
    '}',
    '',
  ].join('\n'),
  'packages/core/index.mjs': 'export const f = (a) => a;\n',
  'packages/cli/src/use.ts':
    'import { f } from "../../core/index.mjs";\n\nexport const x = f(1);\n',
};
const USE = 'packages/cli/src/use.ts';

type Verdict = { ok: boolean; unmet?: { code: string; subject: string }[] };
const verdictOf = (out: { verdict: unknown }): Verdict => out.verdict as Verdict;

/** Ключи `unit.owned` и решений владения одной строкой данных. */
const ownedLines = (s: Stand) => journalLines(s, 'unit.owned').map((l) => l.data);
const consequenceLines = (s: Stand) =>
  journalLines(s, 'decision')
    .map((l) => l.data)
    .filter(
      (d) =>
        d.class === 'ownership' && (d.output as { verdict?: string }).verdict === 'consequence',
    );

function start(s: Stand, unitId: string): void {
  s.task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId,
    data: { unitId, event: 'start', from: 'planned', to: 'running' },
  });
}

/** Крючки суда владения (`postStep`) над живой задачей стенда. */
async function ownershipVerdict(s: Stand, unitId: string, copyDir: string): Promise<unknown> {
  const deps = { registry: { live: () => s.task } } as unknown as ConductorWiringDeps;
  const hooks = splitHooksWith(deps, {} as SplitEnv);
  const post = await hooks.postStep!(
    {
      taskId: s.task.taskId,
      unitId,
      repoKey: 'r1',
      copyDir,
      stepId: newId(),
      def: { id: 'fix', kind: 'fix' } as unknown as StepDef,
      round: 1,
      sessionId: null,
    },
    { kind: 'step_done' } as never,
  );
  return (post.facts as { ownership?: unknown }).ownership;
}

/** U1 владеет httpapi, U3 (после U1) — main.go; U1 меняет сигнатуру, не трогая вызов. */
async function goStand(
  mateOwns: string[],
  opts: { mateAfter: boolean; integration?: boolean; mateRunning?: boolean },
) {
  const s = await stand(GO_REPO);
  const split = newId();
  const u1 = addUnit(
    s.task,
    'overdrawn-limits',
    ['services/ledger/internal/httpapi/**'],
    [],
    split,
  );
  const mate = addUnit(s.task, 'ledgerd-limits-flag', mateOwns, opts.mateAfter ? [u1] : [], split);
  if (opts.integration) addUnit(s.task, 'integration', [], [u1, mate], split, INTEGRATION_ROLE);
  if (opts.mateRunning) start(s, mate);
  const dir = await placed(s, u1);
  commitIn(dir, HANDLER, NEW_HANDLER);
  return { s, u1, mate, dir, out: await gate(s, u1, dir) };
}

describe.skipIf(!goPresent)(
  'a red in a split mate file has one owner (go-m-01, real go vet)',
  () => {
    it('(a) a later planned mate file named by go vet is handed to the unit that broke it; (b) fixing the caller makes the gate ready and the edit inside', async () => {
      const { s, u1, mate, dir, out } = await goStand([MAIN], { mateAfter: true });
      expect(verdictOf(out).ok).toBe(false);
      const consequence = consequenceLines(s);
      expect(consequence).toHaveLength(1);
      // Панель читает исход решения по реестру: необъявленный исход остался бы без заголовка.
      expect(decisionOutcome('ownership', consequence[0]?.output)).toBe('consequence');
      expect(consequence[0]?.output).toMatchObject({
        verdict: 'consequence',
        files: [{ path: MAIN, owner: 'share' }],
      });
      expect(ownedLines(s)).toEqual([
        expect.objectContaining({ unitId: u1, paths: [MAIN], from: [mate] }),
      ]);
      expect(s.task.state.units[u1]?.handedOver?.map((h) => h.path)).toEqual([MAIN]);
      expect(s.task.state.units[mate]?.ownedPaths).toEqual([MAIN]);
      // (b) правка вызова — своя: шлюз «готово», суд владения — «внутри».
      commitIn(dir, MAIN, NEW_MAIN);
      expect(await ownershipVerdict(s, u1, dir)).toBe('inside');
      expect(verdictOf(await gate(s, u1, dir))).toEqual({ ok: true });
    }, 300_000);

    it('(c) the later mate already started: no hand-over, the refusal is split-conflict', async () => {
      const { s, out } = await goStand([MAIN], { mateAfter: true, mateRunning: true });
      expect(ownedLines(s)).toEqual([]);
      // Красны и `go vet`, и `go test` — оба условия называют файл соседа, оба `split-conflict`.
      expect(verdictOf(out).unmet?.map((u) => u.code)).toEqual([
        'split-conflict',
        'split-conflict',
      ]);
      expect(verdictOf(out).unmet?.[0]?.subject).toContain(MAIN);
      expect(verdictOf(out).unmet?.[0]?.subject).toContain('ledgerd-limits-flag');
    }, 300_000);

    it('(d) a parallel mate with no integration owns the file: split-conflict, nothing handed over', async () => {
      const { s, out } = await goStand([MAIN], { mateAfter: false });
      expect(ownedLines(s)).toEqual([]);
      expect(verdictOf(out).unmet?.map((u) => u.code)).toEqual([
        'split-conflict',
        'split-conflict',
      ]);
    }, 300_000);

    it('(e) parallel parts with an integration unit: the red located only in the sibling part is deferred to the integration', async () => {
      const { s, out } = await goStand([MAIN], { mateAfter: false, integration: true });
      expect(verdictOf(out)).toEqual({ ok: true });
      expect(ownedLines(s)).toEqual([]);
      const reasons = composeLines(s).at(-1)?.data.reasons as string[];
      expect(
        reasons.some(
          (r) => r.startsWith('deferred:') && r.includes('located only in sibling parts'),
        ),
      ).toBe(true);
    }, 300_000);
  },
);

describe('the same rule without Go: a tsc error in a later mate file (f)', () => {
  it('(f) a tsc-style line in a root script log hands the later planned mate file to the unit that broke it', async () => {
    const s = await stand(TS_REPO);
    const split = newId();
    const u1 = addUnit(s.task, 'core-arity', ['packages/core/**'], [], split);
    const u3 = addUnit(s.task, 'cli-use', [USE], [u1], split);
    const dir = await placed(s, u1);
    commitIn(dir, 'packages/core/index.mjs', 'export const f = (a, b) => a + b;\n');
    const out = await gate(s, u1, dir);
    expect(verdictOf(out).ok).toBe(false);
    expect(ownedLines(s)).toEqual([
      expect.objectContaining({ unitId: u1, paths: [USE], from: [u3] }),
    ]);
  }, 300_000);
});

describe('a handed-over file is released once its former owner starts editing it (g)', () => {
  const edited = 'export const x = f(1, 2);\n';

  it('(g) the giver re-enters after the later mate started: the same red is split-conflict and the edit is outside, not a second owner', async () => {
    const s = await stand(TS_REPO);
    const split = newId();
    const u1 = addUnit(s.task, 'core-arity', ['packages/core/**'], [], split);
    const u3 = addUnit(s.task, 'cli-use', [USE], [u1], split);
    const dir = await placed(s, u1);
    commitIn(dir, 'packages/core/index.mjs', 'export const f = (a, b) => a + b;\n');
    // Первый круг: сосед ещё не начат, файл передан причине (как в (f)).
    expect(verdictOf(await gate(s, u1, dir)).ok).toBe(false);
    expect(s.task.state.units[u1]?.handedOver?.map((h) => h.path)).toEqual([USE]);
    // Сосед начал и правит тот же файл; единица вернулась в правку (P216, круг ответа), красное то же.
    start(s, u3);
    const again = verdictOf(await gate(s, u1, dir));
    expect(again.ok).toBe(false);
    expect(again.unmet?.map((u) => u.code)).toEqual(['split-conflict']);
    expect(again.unmet?.[0]?.subject).toContain('cli-use');
    // Передача не пишется заново, прежняя больше не делает файл «своим»: правка в нём — вне путей.
    expect(ownedLines(s)).toHaveLength(1);
    commitIn(dir, USE, edited);
    expect(await ownershipVerdict(s, u1, dir)).toBe('outside');
  }, 300_000);

  it('(g2) the mate is still planned on the re-entry: the hand-over stands, the edit is inside', async () => {
    const s = await stand(TS_REPO);
    const split = newId();
    const u1 = addUnit(s.task, 'core-arity', ['packages/core/**'], [], split);
    addUnit(s.task, 'cli-use', [USE], [u1], split);
    const dir = await placed(s, u1);
    commitIn(dir, 'packages/core/index.mjs', 'export const f = (a, b) => a + b;\n');
    expect(verdictOf(await gate(s, u1, dir)).ok).toBe(false);
    commitIn(dir, USE, edited);
    expect(await ownershipVerdict(s, u1, dir)).toBe('inside');
  }, 300_000);
});
