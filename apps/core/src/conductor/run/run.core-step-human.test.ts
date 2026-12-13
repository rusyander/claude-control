import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { humanHooks } from '../../bootstrap/conductor-wiring/human.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { GateUnmet } from '../next/next.types.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';
import type { ConductorHooks, CoreWrite, HookVerdict, UnitCtx } from './run.types.ts';

/**
 * Ручные правки человека во время шага ядра (ревью real6 🟡1): финальная проверка собирает все
 * проверки минутами, публикация ждёт форж. Правка или коммит человека в это окно доходит до брифа
 * следующего шага; свои записи ядра (композиция коммитов, синхронизация с базой, слияние
 * интеграции на `postStep`) — нет. Путь настоящий: исполнитель → `core-step` → диспетчер крючков →
 * крючки зоны E над настоящим git-репозиторием и настоящим `git status`; подделаны сессия модели
 * и крючки состава/публикации (их запись в копию — настоящий git через `ownWrite`).
 */

const FEATURE = { id: 'feature', version: 1 };
const LINT: GateUnmet = { code: 'red-unchanged', subject: 'js:lint:. (defect)' };
const REFUSED: HookVerdict = {
  ok: false,
  stop: 'step',
  code: 'compose-refused',
  reason: 'red-unchanged js:lint:. — шаг исправления',
  unmet: [LINT],
};

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adk-core-human-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'core@example.com');
  git(dir, 'config', 'user.name', 'core');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Своя запись ядра через шов исполнителя; шва нет (код до правки) — запись как есть. */
const ownOf = (u: UnitCtx): CoreWrite =>
  (u as { ownWrite?: CoreWrite }).ownWrite ?? (<T>(write: () => Promise<T>) => write());

/** Композиция финальной проверки как у публикатора: несохранённое — коммитом, затем новое сообщение. */
const compose = (dir: string) => async (): Promise<void> => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'unit work');
  git(dir, 'commit', '-q', '--amend', '--allow-empty', '-m', 'feat: composed');
};

/** Зона F (состав) и P (композиция) одной финальной проверки: `edit` — что человек делает за время сбора. */
function gateHooks(
  dir: string,
  rounds: { edit?: () => void; composeOwn?: boolean; verdict: HookVerdict }[],
): ConductorHooks[] {
  let call = 0;
  let current = rounds[0]!;
  const f: ConductorHooks = {
    async onFinalGate() {
      current = rounds[call] ?? { verdict: { ok: true } };
      call += 1;
      current.edit?.();
      return { verdict: current.verdict, compositionId: current.verdict.ok ? `c${call}` : null };
    },
  };
  const p: ConductorHooks = {
    async onFinalGate(u, prior) {
      if (!prior?.verdict.ok || !current.composeOwn) return prior!;
      await ownOf(u)(compose(dir));
      return prior;
    },
  };
  return [f, p];
}

async function standWith(
  dir: string,
  extra: ConductorHooks[],
  script: Parameters<typeof stand>[1] = {},
) {
  const held: { task?: LiveTask } = {};
  const human = humanHooks({ registry: { live: () => held.task }, note: () => {} } as never, {});
  const s = await stand(FEATURE, { ...script, copyDirOf: () => dir }, [...extra, human]);
  held.task = s.task;
  return s;
}

/** Строки `copy.changed-externally`: шаг (вид:круг) и названные пути. */
function edits(s: Stand): { step: string; files: string[] }[] {
  return readJournalLines(s.task.dir, s.task.taskId)
    .lines.filter((l) => l.kind === 'copy.changed-externally')
    .map((l) => {
      const rec = l.stepId ? s.task.state.steps[l.stepId] : undefined;
      return {
        step: rec ? `${rec.stepDefId}:${rec.round}` : '-',
        files: (l.data as JournalLine<'copy.changed-externally'>['data']).files,
      };
    });
}

// Каждый шаг читает `git status` настоящего репозитория: на Windows прогон — секунды.
describe(
  'human edits during a core step reach the next step (real6 🟡1)',
  { timeout: 120_000 },
  () => {
    it('a working-tree edit made during the final gate is named in the fix step that follows the red gate', async () => {
      const dir = repo();
      const s = await standWith(
        dir,
        gateHooks(dir, [
          { edit: () => writeFileSync(join(dir, 'human.txt'), 'h\n'), verdict: REFUSED },
        ]),
      );
      await s.run.idle();
      expect(edits(s)).toEqual([{ step: 'fix:1', files: ['human.txt'] }]);
      await s.stop();
    });

    it('a commit made by the human during the final gate is named as «HEAD moved» in the fix step', async () => {
      const dir = repo();
      const s = await standWith(
        dir,
        gateHooks(dir, [
          {
            edit: () => {
              writeFileSync(join(dir, 'a.txt'), 'human\n');
              git(dir, 'commit', '-q', '-am', 'human fix');
            },
            verdict: REFUSED,
          },
        ]),
      );
      await s.run.idle();
      expect(edits(s)).toEqual([{ step: 'fix:1', files: ['HEAD'] }]);
      await s.stop();
    });

    it("the core's own composition during the gate is not named, the human's edit in the same gate is — without «HEAD moved»", async () => {
      const dir = repo();
      const s = await standWith(
        dir,
        gateHooks(dir, [
          {
            edit: () => writeFileSync(join(dir, 'human.txt'), 'h\n'),
            composeOwn: true,
            verdict: { ok: true },
          },
          { composeOwn: true, verdict: { ok: true } },
        ]),
        { publish: { 'publish:0': { kind: 'refused', next: 'fix-step', unmet: ['R7'] } } },
      );
      await s.run.idle();
      expect(edits(s)).toEqual([{ step: 'fix:1', files: ['human.txt'] }]);
      await s.stop();
    });

    it("the core's own re-message alone during the gate is never named (rr-l-01 #4953)", async () => {
      const dir = repo();
      const s = await standWith(
        dir,
        gateHooks(dir, [
          { composeOwn: true, verdict: { ok: true } },
          { composeOwn: true, verdict: { ok: true } },
        ]),
        { publish: { 'publish:0': { kind: 'refused', next: 'fix-step', unmet: ['R7'] } } },
      );
      await s.run.idle();
      expect(edits(s)).toEqual([]);
      expect(s.task.state.ended).toBe('done');
      await s.stop();
    });

    it('an edit during the publish forge wait is named, the publish branch sync through ownWrite is not', async () => {
      const dir = repo();
      let round = 0;
      const publisher: ConductorHooks = {
        async onPublish(s) {
          if (round++ > 0) return null;
          writeFileSync(join(dir, 'pub.txt'), 'p\n');
          // Синхронизация ветки с базой — своя запись ядра: HEAD новый.
          await ownOf(s)(async () => {
            git(dir, 'commit', '-q', '--allow-empty', '-m', 'base moved');
          });
          return { kind: 'refused', next: 'fix-step', unmet: ['R7'] };
        },
      };
      const s = await standWith(dir, [publisher], { publish: { 'publish:0': null } });
      await s.run.idle();
      expect(edits(s)).toEqual([{ step: 'fix:1', files: ['pub.txt'] }]);
      await s.stop();
    });

    it('an edit made between the last model step and the final gate is named, not swallowed by the gate postStep', async () => {
      const dir = repo();
      // После снимка `postStep` ревью (крючок позже зоны E): человек правит, пока ядро идёт к проверке.
      const between: ConductorHooks = {
        async postStep(c) {
          if (c.def.kind === 'review' && c.round === 0)
            writeFileSync(join(dir, 'between.txt'), 'b\n');
          return { verdict: { ok: true }, facts: {} };
        },
      };
      const held: { task?: LiveTask } = {};
      const human = humanHooks(
        { registry: { live: () => held.task }, note: () => {} } as never,
        {},
      );
      const s = await stand(FEATURE, { copyDirOf: () => dir }, [
        ...gateHooks(dir, [{ verdict: REFUSED }]),
        human,
        between,
      ]);
      held.task = s.task;
      await s.run.idle();
      expect(edits(s).flatMap((e) => e.files)).toEqual(['between.txt']);
      await s.stop();
    });

    it("a write by a zone's postStep of the core step (integration remerge) is the core's own, never named", async () => {
      const dir = repo();
      const remerge: ConductorHooks = {
        async postStep(c) {
          if (c.def.kind === 'final-gate' && c.round === 0) {
            writeFileSync(join(dir, 'a.txt'), 'merged\n');
            git(dir, 'commit', '-q', '-am', 'merge heads');
          }
          return { verdict: { ok: true }, facts: {} };
        },
      };
      const s = await standWith(dir, [remerge, ...gateHooks(dir, [{ verdict: REFUSED }])]);
      await s.run.idle();
      expect(edits(s)).toEqual([]);
      await s.stop();
    });
  },
);
