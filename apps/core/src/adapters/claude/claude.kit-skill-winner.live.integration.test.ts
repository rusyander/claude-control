import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KIT_SKILL_PREFIX, kitSkillId, type KitWinner } from '@agentdeck/contracts/kit';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { startStubModel, type StubModel } from '@agentdeck/stub-model';
import { scenarioSections } from '../../bootstrap/conductor-wiring/scenario.ts';
import { presetStep } from '../../conductor/scenario/index.ts';
import type { StepCtx } from '../../conductor/run/run.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { hasCli } from '../../stub-tasks/__fixtures__/e2e/stand.ts';
import {
  EventTap,
  hookCommand,
  liveRoot,
  livePin,
  liveSpec,
  type LiveRoot,
} from '../conformance/__fixtures__/live.ts';
import { CLAUDE_CHANNELS, createClaudeAdapter } from './claude.ts';

/**
 * Явный победитель одноимённого скилла (этап 15.3.2): шаг сценария «внутри скилла» зовёт скилл
 * набора панели или свой у человека по ОДНОМУ правилу `kitSkillId` (контракт набора; то же правило
 * пишет строку выбора сеансу чата, `apps/server/src/domains/kit/winner-line.ts`), и название в
 * брифе шага — настоящий скилл сеанса, а не ссылка в пустоту. Дорога целиком, кроме модели:
 * - дом конфига человека — одноразовый (`HOME` пина), набор панели — плагин `agentdeck-kit`
 *   (`session.layer.carry.plugins`, как несёт панель), навыки — одноимённые файлы с разными описаниями;
 * - имя скилла считает `kitSkillId` по тому, что лежит в доме (`skills/<имя>/SKILL.md`) и по выбору;
 * - бриф шага собирает настоящая сборка сценария (`scenarioSections`: подшаг «внутри скилла»);
 * - сеанс — настоящий `claude` над заглушкой модели (`packages/stub-model`); что увидела модель —
 *   в телах запросов заглушки: строка брифа и перечень навыков сеанса.
 *
 * Три раскладки: дом без навыков (только набор) → `agentdeck-kit:<имя>`; набор поверх слоя
 * человека без выбора → его скилл; набор поверх слоя с выбором «набор» → скилл набора.
 * Нет `claude` в PATH (контейнер Linux) — пропуск с причиной.
 */

const present = hasCli(claudeRunFacts.binary.command);
const roots: LiveRoot[] = [];
const stubs: StubModel[] = [];
afterAll(async () => {
  for (const stub of stubs) await stub.close();
  for (const root of roots) rmSync(root.root, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

const NAME = 'ticket-delivery-2';
const MARK = { kit: 'KIT-SIDE-MARK-A4', user: 'USER-SIDE-MARK-A4' } as const;

const skillText = (mark: string): string =>
  `---\nname: ${NAME}\ndescription: ${mark} delivery conveyor\n---\n\nprobe\n`;

function write(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

interface Layout {
  live: LiveRoot;
  /** Каталог плагина набора панели. */
  kit: string;
  /** Скилл с тем же именем лежит в слое человека. */
  userHasTwin: boolean;
}

/** Одноразовый дом: набор — плагином `agentdeck-kit`, слой человека — по желанию. */
function layout(prefix: string, userTwin: boolean): Layout {
  const live = liveRoot(prefix);
  roots.push(live);
  const kit = join(live.root, 'kit', 'agentdeck-kit');
  write(join(kit, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'agentdeck-kit' }));
  write(join(kit, 'skills', NAME, 'SKILL.md'), skillText(MARK.kit));
  if (userTwin) write(join(live.home, '.claude', 'skills', NAME, 'SKILL.md'), skillText(MARK.user));
  return {
    live,
    kit,
    userHasTwin: existsSync(join(live.home, '.claude', 'skills', NAME, 'SKILL.md')),
  };
}

const STATE = { created: { title: 'Доставка' }, scenario: null } as unknown as TaskFoldState;

/** Бриф шага «внутри скилла» так, как его собирает ядро: чьим именем шаг зовёт скилл. */
function stepBrief(skillId: string): string {
  const def: StepDef = {
    ...presetStep('profile', 'work', 'Быстрый путь', []),
    within: { skillId, index: -1, after: '' },
  };
  const ctx: StepCtx = {
    taskId: 't1',
    unitId: 'u1',
    repoKey: 'r1',
    copyDir: null,
    stepId: 's1',
    def,
    round: 0,
    sessionId: null,
  };
  return scenarioSections(STATE, ctx)
    .map((section) => section.text)
    .join('\n');
}

/** Один ход сеанса `claude` с брифом шага; ответ — всё, что заглушка получила от CLI. */
async function runStep(l: Layout, brief: string): Promise<string> {
  const stub = await startStubModel({ script: () => 'WINNER_OK' });
  stubs.push(stub);
  const adapter = createClaudeAdapter();
  const base = liveSpec(l.live);
  const spec = liveSpec(l.live, {
    trust: { sourceRepo: l.live.cwd, panelMark: true },
    endpoint: {
      channel: CLAUDE_CHANNELS[0]!,
      endpoint: {
        baseUrl: stub.baseUrl,
        dialect: 'anthropic-messages',
        model: 'stub-model',
        key: 'WINNER-ROUTE-TOKEN',
      },
    },
    coreHook: hookCommand('core', l.live.logs.core),
    env: { pin: livePin(l.live) },
    layer: { ...base.layer, carry: { plugins: [l.kit], settingSources: ['user', 'local'] } },
  });
  const launched = await adapter.launch(spec);
  if (!launched.ok) throw new Error(launched.reason);
  const tap = new EventTap(adapter, launched.handle);
  try {
    await adapter.send(launched.handle, brief, 'cmd-winner-1');
    await tap.until((e) => e.type === 'turn.ended', 120_000);
  } finally {
    await adapter.stop(launched.handle, 'soft');
  }
  if (process.env.A4_DUMP) writeFileSync(process.env.A4_DUMP, stub.bodies.join('\n=====\n'));
  return stub.bodies.join('\n');
}

/**
 * Перечень навыков сеанса: строка `- <имя>` (после неё — описание или конец строки) — то, под каким
 * именем скилл вызывается. Тело запроса — JSON, перевод строки в нём записан как \n.
 */
const listed = (body: string, id: string): boolean =>
  new RegExp(`(?:\\\\n|\\n)- ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\\\n|\\n|:)`).test(
    body,
  );

describe.skipIf(!present)('kit skill winner on the real claude CLI over the stub model', () => {
  const cases: {
    title: string;
    userTwin: boolean;
    winner: KitWinner | undefined;
    id: string;
    other: { id: string };
  }[] = [
    {
      title: 'only the kit in the home: the step names the kit skill, and it is the kit one',
      userTwin: false,
      winner: undefined,
      id: `${KIT_SKILL_PREFIX}${NAME}`,
      other: { id: NAME },
    },
    {
      title: 'kit over a user layer, no choice: the step names the user skill',
      userTwin: true,
      winner: undefined,
      id: NAME,
      other: { id: `${KIT_SKILL_PREFIX}${NAME}` },
    },
    {
      title: 'kit over a user layer, winner = user: the step names the user skill',
      userTwin: true,
      winner: 'user',
      id: NAME,
      other: { id: `${KIT_SKILL_PREFIX}${NAME}` },
    },
    {
      title: 'kit over a user layer, winner = kit: the step names the kit skill, not the user one',
      userTwin: true,
      winner: 'kit',
      id: `${KIT_SKILL_PREFIX}${NAME}`,
      other: { id: NAME },
    },
  ];

  it.each(cases)(
    '$title',
    async ({ userTwin, winner, id, other }) => {
      const l = layout('kit-winner-', userTwin);
      expect(kitSkillId(NAME, l.userHasTwin, winner)).toBe(id);
      const brief = stepBrief(id);
      expect(brief).toContain(`of skill ${id}`);
      const body = await runStep(l, brief);
      // Бриф дошёл до модели с названным именем…
      expect(body).toContain(`of skill ${id}`);
      // …и это имя в перечне навыков сеанса — скилл нужной стороны; чужой стороны под тем же
      // именем в перечне нет (у набора имя с префиксом, у человека — без).
      expect(listed(body, id), id).toBe(true);
      expect(listed(body, other.id), other.id).toBe(userTwin);
    },
    240_000,
  );

  it('control: the pre-winner rule (a user twin always wins) would send winner = kit to the user skill', async () => {
    const l = layout('kit-winner-ctl-', true);
    const legacyId = l.userHasTwin ? NAME : `${KIT_SKILL_PREFIX}${NAME}`;
    expect(legacyId).not.toBe(kitSkillId(NAME, l.userHasTwin, 'kit'));
    const body = await runStep(l, stepBrief(legacyId));
    // Прежнее правило звало бы скилл человека, а человек выбрал набор.
    expect(legacyId).toBe(NAME);
    expect(listed(body, legacyId)).toBe(true);
    expect(listed(body, `${KIT_SKILL_PREFIX}${NAME}`)).toBe(true);
  }, 240_000);
});
