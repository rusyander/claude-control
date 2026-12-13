import { describe, expect, it } from 'vitest';
import { capabilityFactsOf, tierLadderOf } from './ladder.ts';
import { CLI_RUN_FACTS, cliRunFacts } from './registry.ts';
import type { CliRunFacts } from './types.ts';

const facts = (id: string): CliRunFacts => {
  const got = cliRunFacts(id);
  if (!got) throw new Error(`no facts for ${id}`);
  return got;
};

/** Шаблоны семейства по звену имени (F-419, F-420): имя целиком, в начале, в конце и в середине — не подстрока. */
const family = (name: string, capability: 'light' | 'standard' | 'strong' | 'frontier') => [
  { pattern: name, capability },
  { pattern: `${name}-*`, capability },
  { pattern: `*-${name}`, capability },
  { pattern: `*-${name}-*`, capability },
];

describe('лестница уровня ядра из фактов CLI', () => {
  it('Claude: алиасы --model от haiku до fable с приставками полных имён, усилие low..max', () => {
    expect(tierLadderOf(facts('claude'))).toEqual({
      models: ['haiku', 'sonnet', 'opus', 'fable'],
      aliases: [['claude-haiku'], ['claude-sonnet'], ['claude-opus'], ['claude-fable']],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      autoCeiling: 'opus',
      planFloor: { standard: 'opus', strongest: 'fable', effort: 'xhigh' },
    });
  });

  it('потолок автоматики — только ступень своей лестницы: чужое имя не ограничивает молча', () => {
    const claude = facts('claude');
    expect(tierLadderOf({ ...claude, autoCeiling: 'gpt-6.1-sol' })).not.toHaveProperty(
      'autoCeiling',
    );
    const { autoCeiling: _gone, ...bare } = claude;
    expect(tierLadderOf(bare)).not.toHaveProperty('autoCeiling');
  });

  it('Codex: только усилие — семейства каталога (`modelLadder`) не имена для --model', () => {
    expect(tierLadderOf(facts('codex'))).toEqual({
      models: [],
      aliases: [],
      efforts: ['low', 'medium', 'high'],
      planFloor: { standard: null, strongest: null, effort: 'high' },
    });
  });

  it('CLI без ступеней и без глубины лестницы не имеет (Qwen назван отдельно)', () => {
    expect(tierLadderOf(facts('qwen'))).toBeUndefined();
    const without = CLI_RUN_FACTS.filter((f) => tierLadderOf(f) === undefined).map((f) => f.id);
    expect(without).toEqual([
      'gemini',
      'qwen',
      'continue',
      'goose',
      'kimi',
      'cursor',
      'opencode',
      'aider',
    ]);
  });

  it('ступени модели объявляет только Claude', () => {
    expect(CLI_RUN_FACTS.filter((f) => f.modelRungs).map((f) => f.id)).toEqual(['claude']);
  });
});

describe('факты способности CLI (этап 18, §3.2)', () => {
  it('Claude: класс каждой ступени с её именами, класс по умолчанию strong', () => {
    const facts = capabilityFactsOf(cliRunFacts('claude')!)!;
    expect(facts.rungs.map((r) => [r.model, r.capability])).toEqual([
      ['haiku', 'standard'],
      ['sonnet', 'strong'],
      ['opus', 'frontier'],
      ['fable', 'frontier'],
    ]);
    expect(facts.rungs.map((r) => r.ids)).toEqual([
      ['claude-haiku'],
      ['claude-sonnet'],
      ['claude-opus'],
      ['claude-fable'],
    ]);
    expect(facts.defaultCapability).toBe('strong');
  });

  it('Qwen: ступеней нет, только класс по умолчанию standard', () => {
    expect(capabilityFactsOf(cliRunFacts('qwen')!)).toEqual({
      rungs: [],
      defaultCapability: 'standard',
    });
  });

  it('ступени без класса по умолчанию: имя вне ступеней остаётся без класса, а не получает чужой', () => {
    const { defaultCapability: _drop, ...noDefault } = cliRunFacts('claude')!;
    const facts = capabilityFactsOf(noDefault as CliRunFacts)!;
    expect(facts.rungs).toHaveLength(4);
    expect('defaultCapability' in facts).toBe(false);
  });

  it('CLI без ступеней и без класса по умолчанию фактов не имеет — для суда всё unknown', () => {
    expect(capabilityFactsOf(cliRunFacts('aider')!)).toBeUndefined();
  });

  it('Codex, Gemini, Kimi, Goose, OpenCode: ступеней нет, один априорный класс модели по умолчанию', () => {
    const classes = Object.fromEntries(
      ['codex', 'gemini', 'kimi', 'goose', 'opencode'].map((id) => [
        id,
        capabilityFactsOf(cliRunFacts(id)!),
      ]),
    );
    // Ступеней нет намеренно: семейства каталога (`modelLadder`) не имена для `--model`, а у
    // Goose/OpenCode модель человека — любого вендора. Класс — приор, человек правит его настройкой.
    expect(classes).toEqual({
      codex: {
        rungs: [],
        defaultCapability: 'strong',
        names: [
          ...family('luna', 'light'),
          ...family('terra', 'standard'),
          ...family('sol', 'strong'),
          ...family('astra', 'frontier'),
        ],
      },
      gemini: {
        rungs: [],
        defaultCapability: 'strong',
        names: [
          ...family('flash-lite', 'light'),
          ...family('flash', 'standard'),
          ...family('pro', 'strong'),
        ],
      },
      kimi: { rungs: [], defaultCapability: 'strong' },
      goose: { rungs: [], defaultCapability: 'standard' },
      opencode: { rungs: [], defaultCapability: 'standard' },
    });
  });

  it('P230: класс объявляет каждый собранный CLI, и только он (Aider, Continue, Cursor — без хука ядра)', () => {
    const declared = CLI_RUN_FACTS.filter((f) => capabilityFactsOf(f) !== undefined).map(
      (f) => f.id,
    );
    expect(declared.sort()).toEqual([
      'claude',
      'codex',
      'gemini',
      'goose',
      'kimi',
      'opencode',
      'qwen',
    ]);
  });
});
