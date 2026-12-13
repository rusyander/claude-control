import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Модель субагента по умолчанию — Sonnet. Страж набора (`spawn-cost-guard`) предсказывает модель
 * так, как это делает Claude Code (параметр `model` > модель из описания агента, если она не
 * `inherit` > `CLAUDE_CODE_SUBAGENT_MODEL` > модель сеанса), отказывает верхней модели без названной
 * причины и сам подставляет модель там, где её нет. Всё идёт через настоящий вход набора
 * (`lib/run.mjs pre`) с тем stdin, что даёт CLI, и настоящими файлами агентов набора.
 *
 * @covers assets/kit/agentdeck-kit/hooks/lib/spawn-cost-guard.mjs
 * @covers assets/kit/agentdeck-kit/hooks/lib/items.mjs
 * @covers assets/kit/agentdeck-kit/hooks/lib/run.mjs
 */

const KIT = builtinKitDir();
const RUN = join(KIT, 'hooks', 'lib', 'run.mjs');
const root = mkdtempSync(join(realpathSync(tmpdir()), 'kit-routing-'));

const OPUS = 'claude-opus-4-8';
const SONNET = 'claude-sonnet-5-5';
// The contract markers agent-prompt-guard demands of every subagent prompt.
const PROMPT =
  'Fix the parser in src/a.ts.\n\n[return-format] Final return: compressed English, <=10 lines.\n' +
  '[no-subagents] Do not spawn subagents.';
const TAG = '[opus: root-cause — the failing path is still unknown]';

/** Стенограмма сеанса: последняя строка ассистента называет его модель. */
function transcript(model: string) {
  const file = join(root, `t-${model.replace(/[^\w.-]/g, '_')}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: 'assistant', message: { model } })}\n`);
  return file;
}

type Out = {
  decision: 'allow' | 'ask' | 'deny';
  reason: string;
  updatedInput?: Record<string, unknown>;
};

function pre(
  toolInput: object,
  opts: {
    model?: string;
    env?: Record<string, string>;
    /** Variables taken out of the child's environment (an empty value still counts as «set»). */
    unset?: string[];
    tool?: string;
    extra?: object;
    /** Путь стенограммы вместо записанной по `model` (несуществующий — сеанс неизвестен). */
    transcript?: string;
    /** Подготовка каталога состояния до запуска (счётчики, метки). */
    seed?: (state: string) => void;
  } = {},
): Out {
  const state = mkdtempSync(join(root, 's-'));
  const env: Record<string, string | undefined> = {
    ...process.env,
    AGENTDECK_KIT_STATE: state,
    AGENTDECK_KIT_VARIANT: '',
    AGENTDECK_STEP_KIND: '',
    AGENTDECK_KIT_SPAWN_GUARD: '',
    CLAUDE_SPAWN_GUARD: '',
    ANTHROPIC_MODEL: '',
    CLAUDE_CODE_SUBAGENT_MODEL: '',
    CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: '',
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '',
    CLAUDE_CONFIG_DIR: state,
    AGENTDECK_KIT_MODEL_ROUTING: '',
    CLAUDE_MODEL_ROUTING: '',
    ...opts.env,
  };
  for (const key of opts.unset ?? []) delete env[key];
  opts.seed?.(state);
  const r = spawnSync(process.execPath, [RUN, 'pre'], {
    input: JSON.stringify({
      session_id: 'routing',
      hook_event_name: 'PreToolUse',
      cwd: state,
      transcript_path: opts.transcript ?? transcript(opts.model ?? OPUS),
      tool_name: opts.tool ?? 'Agent',
      tool_input: toolInput,
      ...opts.extra,
    }),
    encoding: 'utf8',
    env,
    timeout: 15_000,
  });
  expect(r.status).toBe(0);
  const out = r.stdout.trim();
  if (!out) return { decision: 'allow', reason: '' };
  const h = JSON.parse(out).hookSpecificOutput;
  return {
    decision: String(h.permissionDecision ?? 'allow') as Out['decision'],
    reason: String(h.permissionDecisionReason ?? ''),
    ...(h.updatedInput ? { updatedInput: h.updatedInput as Record<string, unknown> } : {}),
  };
}

const spawn = (extra: object) => ({ description: 'fix parser', prompt: PROMPT, ...extra });

describe('модель субагента: предсказание и отказ', () => {
  it('general-purpose без модели в сеансе Opus — отказ с путём к исправлению', () => {
    const out = pre(spawn({}));
    expect(out.decision).toBe('deny');
    expect(out.reason).toMatch(/^\[model-routing\] Top-tier spawn with no stated reason/);
    expect(out.reason).toContain(OPUS);
    expect(out.reason).toContain("model: 'sonnet'");
  });

  it('тот же вызов с CLAUDE_CODE_SUBAGENT_MODEL=sonnet — без вопроса', () => {
    expect(pre(spawn({}), { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' } }).decision).toBe(
      'allow',
    );
  });

  it('settings.json каталога Claude не читается: CLI кладёт в окружение процесса только загруженные источники', () => {
    const configDir = (model: string) => {
      const dir = mkdtempSync(join(root, 'cfg-'));
      const env = { env: { CLAUDE_CODE_SUBAGENT_MODEL: model } };
      writeFileSync(join(dir, 'settings.json'), JSON.stringify(env));
      writeFileSync(join(dir, 'settings.local.json'), JSON.stringify(env));
      return dir;
    };
    const own = (model: string) => ({
      env: { CLAUDE_CONFIG_DIR: configDir(model) },
      unset: ['CLAUDE_CODE_SUBAGENT_MODEL'],
    });
    // Файл говорит sonnet, а ключа в окружении нет: CLI запустит субагента на модели сеанса (Opus).
    expect(pre(spawn({}), own('sonnet')).decision).toBe('deny');
    // Файл говорит opus, а ключа нет: субагент пойдёт на Sonnet сеанса — вопроса нет.
    expect(pre(spawn({}), { ...own('opus'), model: SONNET }).decision).toBe('allow');
  });

  it('сеанс неизвестен (нет стенограммы, строка <synthetic>): берётся ANTHROPIC_MODEL, иначе opus', () => {
    const none = { transcript: join(root, 'absent.jsonl') };
    const out = pre(spawn({}), none);
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('(general-purpose: opus via session model)');
    expect(pre(spawn({}), { ...none, env: { ANTHROPIC_MODEL: SONNET } }).decision).toBe('allow');
    const synthetic = pre(spawn({}), { model: '<synthetic>', env: { ANTHROPIC_MODEL: SONNET } });
    expect(synthetic.decision).toBe('allow');
  });

  it('строка <synthetic> не модель сеанса: берётся последняя настоящая строка, без неё и без ANTHROPIC_MODEL — opus', () => {
    const file = join(root, 't-real-then-synthetic.jsonl');
    const row = (model: string) => JSON.stringify({ type: 'assistant', message: { model } });
    writeFileSync(file, `${row(OPUS)}\n${row('<synthetic>')}\n`);
    const out = pre(spawn({}), { transcript: file });
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain(`(general-purpose: ${OPUS} via session model)`);
    const only = pre(spawn({}), { model: '<synthetic>' });
    expect(only.decision).toBe('deny');
    expect(only.reason).toContain('(general-purpose: opus via session model)');
  });

  it('Fable — тоже верхний уровень: в сеансе Fable general-purpose без модели — отказ, model: fable без причины — отказ', () => {
    const fable = pre(spawn({}), { model: 'claude-fable-5-2' });
    expect(fable.decision).toBe('deny');
    expect(fable.reason).toContain('claude-fable-5-2');
    expect(pre(spawn({ model: 'fable' }), { model: SONNET }).decision).toBe('deny');
  });

  it('тот же вызов в сеансе Sonnet — без вопроса: дороже сеанса субагент не станет', () => {
    expect(pre(spawn({}), { model: SONNET }).decision).toBe('allow');
  });

  it('агенты набора на Sonnet по описанию: lane-high, lane-medium, mechanical-worker, readonly-researcher', () => {
    for (const type of ['lane-high', 'lane-medium', 'mechanical-worker', 'readonly-researcher']) {
      expect(pre(spawn({ subagent_type: type })).decision, type).toBe('allow');
      expect(pre(spawn({ subagent_type: `agentdeck-kit:${type}` })).decision, type).toBe('allow');
    }
  });

  it('model: opus без причины — отказ, с меткой причины — вопрос человеку', () => {
    expect(pre(spawn({ subagent_type: 'lane-high', model: 'opus' })).decision).toBe('deny');
    const tagged = pre(
      spawn({ subagent_type: 'lane-high', model: 'opus', prompt: `${PROMPT} ${TAG}` }),
    );
    expect(tagged.decision).toBe('ask');
    expect(tagged.reason).toContain('model param');
  });

  it('метка с короткой причиной не считается: нужно слово «зачем»', () => {
    expect(
      pre(spawn({ model: 'opus', prompt: `${PROMPT} [opus: root-cause — why]` })).decision,
    ).toBe('deny');
  });

  it('граница причины в метке: шесть знаков отказ, семь — вопрос (пробел после тире тоже входит в восемь)', () => {
    const tagged = (why: string) =>
      pre(spawn({ model: 'opus', prompt: `${PROMPT} [opus: root-cause — ${why}]` })).decision;
    expect(tagged('123456')).toBe('deny');
    expect(tagged('1234567')).toBe('ask');
  });

  it('форк с меткой причины — вопрос человеку, как обещает текст отказа', () => {
    const forked = pre(spawn({ subagent_type: 'fork', prompt: `${PROMPT} ${TAG}` }));
    expect(forked.decision).toBe('ask');
    expect(forked.reason).toContain('session model');
  });

  it('lane-xhigh и Plan несут причину сами — вопрос, не отказ', () => {
    expect(pre(spawn({ subagent_type: 'lane-xhigh' })).decision).toBe('ask');
    expect(pre(spawn({ subagent_type: 'agentdeck-kit:lane-xhigh' })).decision).toBe('ask');
    expect(pre(spawn({ subagent_type: 'Plan' })).decision).toBe('ask');
  });

  it('форк идёт на модель сеанса, параметр model он игнорирует — отказ даже с model: sonnet', () => {
    const out = pre(spawn({ subagent_type: 'fork', model: 'sonnet' }));
    expect(out.decision).toBe('deny');
    expect(out.reason).toMatch(/A fork always runs the session model/);
    expect(pre(spawn({ subagent_type: 'fork', model: 'sonnet' }), { model: SONNET }).decision).toBe(
      'allow',
    );
  });

  it('вызов не из Claude (Codex: turn_id) — прежний вопрос, предсказание модели не применяется', () => {
    const out = pre(spawn({}), { extra: { turn_id: 't1' } });
    expect(out.decision).toBe('deny'); // у Codex нет «ask»: вопрос превращён в отказ «спросите в чате»
    expect(out.reason).toMatch(/Needs the user's yes first/);
    expect(out.reason).not.toMatch(/model-routing/);
  });

  it('AGENTDECK_KIT_MODEL_ROUTING=0 возвращает прежнюю дверь: без модели — вопрос', () => {
    const out = pre(spawn({}), { env: { AGENTDECK_KIT_MODEL_ROUTING: '0' } });
    expect(out.decision).toBe('ask');
    expect(out.reason).toMatch(/inherits the session model/);
  });

  it('локальная модель — без вопроса и без отказа', () => {
    expect(pre(spawn({}), { env: { AGENTDECK_KIT_VARIANT: 'local' } }).decision).toBe('allow');
  });
});

describe('модель субагента: подстановка', () => {
  it('Explore без модели в сеансе Opus получает sonnet, вердикта нет', () => {
    const out = pre(spawn({ subagent_type: 'Explore' }));
    expect(out.decision).toBe('allow');
    expect(out.updatedInput).toEqual(spawn({ subagent_type: 'Explore', model: 'sonnet' }));
  });

  it('Explore в сеансе Sonnet или с названной моделью — вызов как есть', () => {
    expect(pre(spawn({ subagent_type: 'Explore' }), { model: SONNET })).toEqual({
      decision: 'allow',
      reason: '',
    });
    expect(pre(spawn({ subagent_type: 'Explore', model: 'haiku' })).updatedInput).toBeUndefined();
  });

  it('Explore с меткой причины остаётся на модели сеанса: вопрос человеку, подстановки нет', () => {
    const out = pre(spawn({ subagent_type: 'Explore', prompt: `${PROMPT} ${TAG}` }));
    expect(out.decision).toBe('ask');
    expect(out.updatedInput).toBeUndefined();
  });

  it('ревью-линия lane-high без модели в сеансе Opus получает opus (ревьюер не слабее автора)', () => {
    const out = pre(
      spawn({ subagent_type: 'agentdeck-kit:lane-high', description: 'deep-review r1 lane S1' }),
    );
    expect(out.decision).toBe('allow');
    expect(out.updatedInput?.model).toBe('opus');
  });

  it('ревью-линия в сеансе Sonnet: lane-high и так Sonnet — подстановки нет', () => {
    const out = pre(spawn({ subagent_type: 'lane-high', description: 'deep-review r1 lane S1' }), {
      model: SONNET,
    });
    expect(out).toEqual({ decision: 'allow', reason: '' });
  });

  const review = (extra: object = {}) =>
    spawn({ subagent_type: 'lane-high', description: 'deep-review r1 lane S1', ...extra });

  it('ревью-линия в сеансе с полным id и суффиксом [1m] получает псевдоним семейства', () => {
    expect(pre(review(), { model: `${OPUS}[1m]` }).updatedInput?.model).toBe('opus');
    expect(pre(review(), { model: OPUS }).updatedInput?.model).toBe('opus');
  });

  it('ревью-линия в сеансе на чужой модели не получает подстановки: идёт frontmatter Sonnet, и страж так и предсказывает', () => {
    for (const model of ['glm-4.6', 'qwen3-coder', 'gpt-5.1']) {
      expect(pre(review(), { model }), model).toEqual({ decision: 'allow', reason: '' });
    }
  });

  it('предсказание страж идёт той же веткой, что подстановка: чужая модель сеанса — Sonnet из описания', async () => {
    const guard = (await import(
      pathToFileURL(join(KIT, 'hooks', 'lib', 'spawn-cost-guard.mjs')).href
    )) as {
      predictModel: (arg: object, input: object) => { model: string; source: string };
    };
    const arg = review();
    const at = (model: string) => ({ cwd: root, transcript_path: transcript(model) });
    expect(guard.predictModel(arg, at('glm-4.6')).model).toBe('sonnet');
    expect(guard.predictModel(arg, at(OPUS)).source).toBe('review spawn, session model filled in');
  });

  it('сеанс неизвестен — ревью-линия остаётся без подстановки, а не получает opus', () => {
    const out = pre(review(), { transcript: join(root, 'absent.jsonl') });
    expect(out).toEqual({ decision: 'allow', reason: '' });
  });

  it('спрошенный вызов не теряет подстановку: 101-й ревью-спавн — вопрос с updatedInput', () => {
    const out = pre(review(), {
      seed: (state) => {
        mkdirSync(join(state, 'stamps'), { recursive: true });
        writeFileSync(join(state, 'stamps', 'review-spawns-routing.txt'), '100');
      },
    });
    expect(out.decision).toBe('ask');
    expect(out.updatedInput?.model).toBe('opus');
  });

  it('не-ревью lane-high без модели не трогают: он Sonnet по описанию', () => {
    expect(pre(spawn({ subagent_type: 'lane-high' })).updatedInput).toBeUndefined();
  });

  it('вне Claude подстановки нет: у других CLI нет updatedInput и свои имена моделей', () => {
    const out = pre(spawn({ subagent_type: 'Explore' }), { extra: { turn_id: 't1' } });
    expect(out.updatedInput).toBeUndefined();
  });
});

describe('модель субагента: CLAUDE_CODE_SUBAGENT_MODEL_FORCE и inherit', () => {
  const FORCE = { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' };

  it('FORCE и переменная opus в сеансе Sonnet: lane-high без модели идёт на Opus — отказ', () => {
    const out = pre(spawn({ subagent_type: 'lane-high' }), {
      model: SONNET,
      env: { ...FORCE, CLAUDE_CODE_SUBAGENT_MODEL: 'opus' },
    });
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('CLAUDE_CODE_SUBAGENT_MODEL (forced)');
  });

  it('FORCE=true, yes, on — то же, что 1: lane-high без модели идёт на Opus переменной — отказ', () => {
    for (const value of ['true', 'yes', 'on', 'TRUE']) {
      const out = pre(spawn({ subagent_type: 'lane-high' }), {
        model: SONNET,
        env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: value, CLAUDE_CODE_SUBAGENT_MODEL: 'opus' },
      });
      expect(out.decision, value).toBe('deny');
      expect(out.reason, value).toContain('CLAUDE_CODE_SUBAGENT_MODEL (forced)');
    }
  });

  it('FORCE и переменная sonnet: параметр model: opus CLI отбросит — вопроса нет', () => {
    const out = pre(spawn({ model: 'opus' }), {
      env: { ...FORCE, CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' },
    });
    expect(out.decision).toBe('allow');
  });

  it('FORCE без переменной: субагент на модели сеанса, подстановки Explore нет — отказ', () => {
    const out = pre(spawn({ subagent_type: 'Explore' }), { env: FORCE });
    expect(out.decision).toBe('deny');
    expect(out.updatedInput).toBeUndefined();
  });

  // Claude Code 2.1.322 (IJe): под FORCE строковое `inherit` определения отбрасывается, побеждает переменная.
  it('FORCE и переменная sonnet в сеансе Opus: Explore идёт на Sonnet — тишина', () => {
    const out = pre(spawn({ subagent_type: 'Explore' }), {
      env: { ...FORCE, CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' },
    });
    expect(out).toEqual({ decision: 'allow', reason: '' });
  });

  it('FORCE и переменная opus в сеансе Sonnet: Explore идёт на Opus — отказ, Plan — вопрос', () => {
    const env = { ...FORCE, CLAUDE_CODE_SUBAGENT_MODEL: 'opus' };
    const out = pre(spawn({ subagent_type: 'Explore' }), { model: SONNET, env });
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('CLAUDE_CODE_SUBAGENT_MODEL (forced)');
    const plan = pre(spawn({ subagent_type: 'Plan' }), { model: SONNET, env });
    expect(plan.decision).toBe('ask');
    expect(plan.reason).toContain('on opus');
  });

  it('FORCE: подстановки в ревью-линию нет, параметр CLI всё равно отбросил бы', () => {
    const out = pre(spawn({ subagent_type: 'lane-high', description: 'deep-review r1 lane S1' }), {
      env: { ...FORCE, CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' },
    });
    expect(out).toEqual({ decision: 'allow', reason: '' });
  });

  it('CLAUDE_CODE_SUBAGENT_MODEL=inherit — это модель сеанса: general-purpose в сеансе Opus — отказ', () => {
    const out = pre(spawn({}), { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'inherit' } });
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('via session model');
  });

  it('inherit и Workflow на один agent() без модели — вопрос с моделью сеанса', () => {
    const script = "export default async () => { await agent({ prompt: 'x' }) }";
    const out = pre(
      { script },
      { tool: 'Workflow', env: { CLAUDE_CODE_SUBAGENT_MODEL: 'inherit' } },
    );
    expect(out.decision).toBe('ask');
    expect(out.reason).toContain(`run on ${OPUS}`);
  });
});

describe('модель субагента: Workflow', () => {
  const script = "export default async () => { await agent({ prompt: 'x' }) }";

  it('agent() без модели в сеансе Opus — вопрос с названием модели', () => {
    const out = pre({ script }, { tool: 'Workflow' });
    expect(out.decision).toBe('ask');
    expect(out.reason).toContain(`run on ${OPUS}`);
  });

  it('с CLAUDE_CODE_SUBAGENT_MODEL=sonnet без явных моделей на верхней — тишина', () => {
    expect(
      pre({ script }, { tool: 'Workflow', env: { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' } }).decision,
    ).toBe('allow');
  });

  it('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL перекрывает каждый вызов', () => {
    const opus = pre(
      { script: script.replace("prompt: 'x'", "prompt: 'x', model: 'sonnet'") },
      { tool: 'Workflow', env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'opus' } },
    );
    expect(opus.decision).toBe('ask');
    expect(opus.reason).toContain('all 1 forced onto opus');
    expect(opus.reason).not.toContain('0 with no explicit model');
  });

  it('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL=sonnet снимает явный opus каждого вызова — тишина', () => {
    const out = pre(
      { script: script.replace("prompt: 'x'", "prompt: 'x', model: 'opus'") },
      { tool: 'Workflow', env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'sonnet' } },
    );
    expect(out).toEqual({ decision: 'allow', reason: '' });
  });
});

describe('модель субагента: описание агента вне набора', () => {
  /** Описание агента `name` с заголовком `head` в каталоге проекта (cwd) или пользователя (CLAUDE_CONFIG_DIR). */
  const agentFile = (state: string, where: 'project' | 'user', name: string, head: string) => {
    const dir = where === 'project' ? join(state, '.claude', 'agents') : join(state, 'agents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\n${head}---\n\nWorker.\n`);
  };

  it('описание в проекте важнее описания пользователя: проект sonnet, пользователь opus — тишина', () => {
    const out = pre(spawn({ subagent_type: 'proj-worker' }), {
      seed: (state) => {
        agentFile(state, 'project', 'proj-worker', 'model: sonnet\n');
        agentFile(state, 'user', 'proj-worker', 'model: opus\n');
      },
    });
    expect(out).toEqual({ decision: 'allow', reason: '' });
  });

  it('описание без строки model: решает CLAUDE_CODE_SUBAGENT_MODEL, без неё — модель сеанса', () => {
    const seed = (state: string) => agentFile(state, 'project', 'plain-worker', 'description: x\n');
    const env = { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' };
    expect(pre(spawn({ subagent_type: 'plain-worker' }), { seed, env }).decision).toBe('allow');
    const bare = pre(spawn({ subagent_type: 'plain-worker' }), { seed });
    expect(bare.decision).toBe('deny');
    expect(bare.reason).toContain('via session model');
  });

  it('описание с model: inherit идёт на модель сеанса, CLAUDE_CODE_SUBAGENT_MODEL его не меняет — отказ', () => {
    const out = pre(spawn({ subagent_type: 'inherit-worker' }), {
      seed: (state) => agentFile(state, 'project', 'inherit-worker', 'model: inherit\n'),
      env: { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' },
    });
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('inherit-worker inherits the session model');
  });
});

describe('модель субагента: файлы набора', () => {
  const frontmatterModel = (name: string) =>
    readFileSync(join(KIT, 'agents', `${name}.md`), 'utf8')
      .match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
      ?.match(/^model:\s*(\S+)/m)?.[1];

  // Тот же перечень, что личный слой сверяет в hooks-audit: откат к `inherit` молча вернул бы
  // исполнителей на модель сеанса.
  it('исполнители — sonnet по описанию, lane-xhigh наследует модель сеанса', () => {
    expect(
      Object.fromEntries(
        ['lane-high', 'lane-medium', 'mechanical-worker', 'readonly-researcher', 'lane-xhigh'].map(
          (n) => [n, frontmatterModel(n)],
        ),
      ),
    ).toEqual({
      'lane-high': 'sonnet',
      'lane-medium': 'sonnet',
      'mechanical-worker': 'sonnet',
      'readonly-researcher': 'sonnet',
      'lane-xhigh': 'inherit',
    });
  });

  it('зеркала страж ↔ review-spawn: метка ревью и имя lane-high те же, что у двери ревью-линий', () => {
    const source = readFileSync(join(KIT, 'hooks', 'lib', 'review-spawn.mjs'), 'utf8');
    const tag = source.match(/^const TAG = (\/.*\/i);$/m)?.[1];
    const lane = source.match(/^const LANE_HIGH = (\/.*\/);$/m)?.[1];
    const guard = readFileSync(join(KIT, 'hooks', 'lib', 'spawn-cost-guard.mjs'), 'utf8');
    expect(tag).toBeTruthy();
    expect(guard).toContain(`export const REVIEW_TAG = ${tag};`);
    expect(guard).toContain(`const LANE_HIGH = ${lane};`);
  });

  it('метка причины: все семь категорий принимаются, лишняя — нет', async () => {
    const { OPUS_TAG } = (await import(
      pathToFileURL(join(KIT, 'hooks', 'lib', 'spawn-cost-guard.mjs')).href
    )) as { OPUS_TAG: RegExp };
    for (const c of [
      'root-cause',
      'contract',
      'planning',
      'analysis',
      'review-bar',
      'open-path',
      'retry',
    ])
      expect(OPUS_TAG.test(`[opus: ${c} — a reason that is long enough]`), c).toBe(true);
    expect(OPUS_TAG.test('[opus: because — a reason that is long enough]')).toBe(false);
  });
});
