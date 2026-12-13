import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { stand } from '../../conductor/run/__fixtures__/run-harness.ts';
import { replayTierInput } from '../../economy/tier-capture.ts';
import type { CapturedTierInput } from '../../economy/tier-capture.types.ts';
import { decideTier } from '../../economy/tier.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createSessionTokens } from '../../policy/session-tokens/session-tokens.ts';
import { bootEconomy } from './boot-economy.ts';
import { createContextWiring } from './context.ts';
import { TIER_INPUTS_FILE } from './tier-capture-sink.ts';

/**
 * Снятие входов суда `tier` в сборке ядра (этап 13, P205/P206): настройка `proof.captureTierInputs`
 * читается при запуске, и только она заводит приёмник. Выключено — файла нет, журнал задачи тот же
 * байт в байт, что при включённом: снятие ничего не пишет в журнал. Включено — каждая строка файла,
 * прочитанная с диска, повторяется настоящим `decideTier` в то же решение.
 *
 * Одна и та же задача идёт дважды: id — счётчик с нуля на каждый прогон, часы стенда — поддельные,
 * так что разница двух журналов может прийти только от снятия.
 */

const ids = vi.hoisted(() => {
  let n = 0;
  return {
    reset: () => {
      n = 0;
    },
    next: () => `01920000-0000-7000-8000-${(++n).toString(16).padStart(12, '0')}`,
  };
});

vi.mock('../../lib/ids/uuidv7.ts', async (original) => {
  const real = await original<typeof import('../../lib/ids/uuidv7.ts')>();
  return { ...real, newId: ids.next };
});

const FEATURE = { id: 'feature', version: 1 };

interface Run {
  journal: string;
  inputsFile: string;
  captured: boolean;
}

async function runFeature(capture: boolean | 'absent'): Promise<Run> {
  ids.reset();
  // Не `tempDir`: его имя — из того же счётчика id, и второй прогон попал бы в дом первого.
  const layout = layoutOf(join(mkdtempSync(join(tmpdir(), 'tier-capture-')), 'home'));
  mkdirSync(layout.root, { recursive: true });
  if (capture !== 'absent')
    writeFileSync(layout.config, JSON.stringify({ proof: { captureTierInputs: capture } }));
  const economy = bootEconomy({
    tasksDir: layout.tasks,
    windows: new WindowBook(),
    context: createContextWiring({ homeRoot: layout.root }),
    adapters: createAdapterRegistry(),
    sessionTokens: createSessionTokens('k'.repeat(64)),
    pin: () => ({}),
    now: () => 1_000_000,
    home: layout.root,
  });
  const s = await stand(FEATURE, { tasksDir: layout.tasks, economy: economy.run });
  try {
    await s.run.idle();
    const raw = readFileSync(join(s.dir, 'journal.jsonl'), 'utf8');
    // Корень временного дома у двух прогонов разный по построению — он один и заменён меткой.
    const journal = raw
      .split(layout.root)
      .join('<root>')
      .split(layout.root.replaceAll('\\', '\\\\'))
      .join('<root>');
    return {
      journal,
      inputsFile: join(layout.logs, TIER_INPUTS_FILE),
      captured: economy.tierCapture !== undefined,
    };
  } finally {
    await s.stop();
  }
}

interface Line {
  site: string;
  input: CapturedTierInput;
  decision: unknown;
}

const linesOf = (file: string): Line[] =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Line);

describe('stage 13 tier capture in the core assembly (P205/P206)', () => {
  it('off (false or no section): no sink, no file; the journal is byte-identical to the capturing run', async () => {
    const on = await runFeature(true);
    const off = await runFeature(false);
    const absent = await runFeature('absent');
    expect(on.captured).toBe(true);
    expect(existsSync(on.inputsFile)).toBe(true);
    for (const run of [off, absent]) {
      expect(run.captured).toBe(false);
      expect(existsSync(run.inputsFile)).toBe(false);
      expect(run.journal).toBe(on.journal);
    }
    expect(on.journal).toContain('"class":"tier"');
  });

  it('on: every line of the file, read from disk, replays through decideTier into the same decision', async () => {
    const on = await runFeature(true);
    const lines = linesOf(on.inputsFile);
    // FEATURE: intake, plan, work, review — у каждого шага модели перепроверка и суд старта.
    expect(lines.map((l) => l.site)).toEqual(
      ['intake', 'plan', 'work', 'review'].flatMap(() => ['step-recheck', 'step']),
    );
    for (const line of lines)
      expect(decideTier(replayTierInput(line.input))).toEqual(line.decision);
  });
});
