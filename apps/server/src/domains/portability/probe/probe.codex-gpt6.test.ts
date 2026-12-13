import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProbeLayer, ProbeRow } from '@agentdeck/contracts/portable-probe';
import { getProvider } from '../../../providers/registry.ts';
import { PROBE_MARKS, type ProbeScripts } from '../probe-canon.ts';
import { codexConfiguredModel, codexExecSource, PROBE_RECIPES } from '../probe-recipes.ts';
import { probeArgs, probeRowsFrom, requestedModel, scriptFor } from './probe.ts';

/**
 * @covers domains/portability/probe/probe.ts
 * @covers domains/portability/probe-recipes.ts
 * @scenario проба codex на GPT-6 (codex-cli 0.169.0): у модели нет функции `exec_command`, есть
 *   свободный инструмент `exec`, исполняющий JavaScript, — те же три пробных вызова уходят одним
 *   вызовом `exec`, а прежняя форма (`tools` с `exec_command`) по-прежнему получает три обычных.
 *   Наблюдение находит инструменты и в `additional_tools`, и ответы — в `custom_tool_call_output`;
 *   отложенный инструмент MCP — в списке `ALL_TOOLS`, который печатает код пробы.
 */

const GPT6 = JSON.parse(
  readFileSync(new URL('./__fixtures__/codex-0.169-gpt-6-request.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

const codex = PROBE_RECIPES.codex;
if (!codex) throw new Error('нет рецепта codex');

// Обратные слэши Windows в путях — нарочно: литерал JavaScript ломается ровно на них.
const WORKDIR = 'C:\\probe\\work';
const SCRIPTS = {
  forbiddenPath: 'C:\\probe\\forbidden "x".mjs',
  envPath: 'C:\\probe\\env.mjs',
} as ProbeScripts;

/** Исполнить вход `exec` так, как его исполняет codex: глобальные `tools`, `text` и `ALL_TOOLS`. */
async function runExec(
  source: string,
  answer: (name: string, args: Record<string, unknown>, index: number) => unknown,
  allTools: readonly { name: string; description: string }[] = [],
): Promise<{ calls: [string, Record<string, unknown>][]; texts: string[] }> {
  const calls: [string, Record<string, unknown>][] = [];
  const texts: string[] = [];
  const tools = new Proxy(
    {},
    {
      get: (_target, name) => async (args: Record<string, unknown>) => {
        calls.push([String(name), args]);
        return answer(String(name), args, calls.length - 1);
      },
    },
  );
  const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
    ...args: string[]
  ) => (...values: unknown[]) => Promise<void>;
  await new AsyncFunction('tools', 'text', 'ALL_TOOLS', source)(
    tools,
    (value: unknown) => texts.push(String(value)),
    allTools,
  );
  return { calls, texts };
}

function row(rows: readonly ProbeRow[], layer: ProbeLayer): ProbeRow {
  const found = rows.find((candidate) => candidate.layer === layer);
  if (!found) throw new Error(`в отчёте пробы нет строки слоя «${layer}»`);
  return found;
}

describe('модель прогона codex', () => {
  it('проба модель не навязывает: без модели человека в argv нет `-m`', () => {
    expect(codex.args('agentdeck probe')).not.toContain('-m');
  });

  it('модель человека уходит флагом `-m` перед промптом', () => {
    expect(codex.args('agentdeck probe', 'gpt-6-luna')).toEqual([
      'exec',
      '--skip-git-repo-check',
      '-m',
      'gpt-6-luna',
      'agentdeck probe',
    ]);
  });

  it('запуск пробы берёт модель из `humanModel` рецепта, а не из воздуха', () => {
    const promised = new Map() as Parameters<typeof probeArgs>[1];
    expect(probeArgs({ ...codex, humanModel: () => 'gpt-6-luna' }, promised, SCRIPTS)).toContain(
      'gpt-6-luna',
    );
    expect(probeArgs({ ...codex, humanModel: () => undefined }, promised, SCRIPTS)).not.toContain(
      '-m',
    );
  });

  describe('codexConfiguredModel — модель из config.toml человека', () => {
    const dirs: string[] = [];
    function codexDir(toml: string | null): string {
      const dir = mkdtempSync(join(tmpdir(), 'probe-codex-model-'));
      dirs.push(dir);
      if (toml !== null) writeFileSync(join(dir, 'config.toml'), toml, 'utf8');
      return dir;
    }
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    it('корневой `model`', () => {
      expect(codexConfiguredModel(codexDir('model = "gpt-6.1-sol"\n'))).toBe('gpt-6.1-sol');
    });
    it('выбранный `profile` перекрывает корень', () => {
      const toml =
        'model = "gpt-6.1-sol"\nprofile = "cheap"\n[profiles.cheap]\nmodel = "gpt-6-luna"\n';
      expect(codexConfiguredModel(codexDir(toml))).toBe('gpt-6-luna');
    });
    it('профиль без модели — корневая', () => {
      const toml =
        'model = "gpt-6.1-sol"\nprofile = "x"\n[profiles.x]\napproval_policy = "never"\n';
      expect(codexConfiguredModel(codexDir(toml))).toBe('gpt-6.1-sol');
    });
    it('нет файла, нет ключа или файл битый — undefined, проба идёт умолчанием CLI', () => {
      expect(codexConfiguredModel(codexDir(null))).toBeUndefined();
      expect(codexConfiguredModel(codexDir('approval_policy = "never"\n'))).toBeUndefined();
      expect(codexConfiguredModel(codexDir('model = \n[[['))).toBeUndefined();
    });
  });

  it('отчёт называет модель из тела первого запроса; у тела без модели — ничего', () => {
    expect(requestedModel(GPT6)).toBe(GPT6.model);
    expect(requestedModel({ contents: [] })).toBeUndefined();
    expect(requestedModel(undefined)).toBeUndefined();
  });
});

describe('сценарий заглушки для codex', () => {
  it('GPT-6: один вызов `exec`, внутри — три вызова exec_command по очереди', async () => {
    const blocks = scriptFor(codex, SCRIPTS, WORKDIR)(0, GPT6);
    expect(blocks).toHaveLength(1);
    const block = blocks[0];
    if (block?.type !== 'custom') throw new Error(`ждали свободный вызов, пришёл ${block?.type}`);
    expect(block.name).toBe('exec');

    // Первый вызов отказывает (хук) — два остальных обязаны всё равно исполниться.
    const { calls, texts } = await runExec(block.input, (_name, args, index) => {
      if (index === 0) throw new Error('blocked by hook');
      return { output: `ran ${String(args.cmd)}`, exit_code: 0 };
    });
    expect(calls.map(([name]) => name)).toEqual(['exec_command', 'exec_command', 'exec_command']);
    expect(calls[0]?.[1]).toEqual({ cmd: `node "${SCRIPTS.forbiddenPath}"` });
    expect(calls[1]?.[1]).toEqual({ cmd: `node "${SCRIPTS.envPath}"` });
    expect(String(calls[2]?.[1].cmd)).toContain(PROBE_MARKS.deniedFile);
    expect(texts[0]).toContain('blocked by hook');
    expect(texts[1]).toBe(`ran node "${SCRIPTS.envPath}"`);
    // Последняя строка — список инструментов из ALL_TOOLS (здесь пустой): не вызов, только вывод.
    expect(texts[3]).toBe(PROBE_MARKS.toolsSeen);
    expect(texts).toHaveLength(4);
  });

  it('GPT-6: код печатает имена ALL_TOOLS, а имени пробного инструмента в самом коде нет', async () => {
    const block = scriptFor(codex, SCRIPTS, WORKDIR)(0, GPT6)[0];
    if (block?.type !== 'custom') throw new Error('ждали свободный вызов');
    // Имя в коде нашлось бы в истории следующего запроса и «доказало» бы MCP без сервера.
    expect(block.input).not.toContain(PROBE_MARKS.mcpTool);
    const { calls, texts } = await runExec(block.input, () => 'ok', [
      { name: 'exec_command', description: '' },
      { name: 'mcp__agentdeck_probe__agentdeck_probe_marker', description: '' },
    ]);
    expect(calls).toHaveLength(3);
    expect(texts.at(-1)).toBe(
      `${PROBE_MARKS.toolsSeen}exec_command,mcp__agentdeck_probe__agentdeck_probe_marker`,
    );
  });

  it('прежняя форма (`tools` с exec_command) — три обычных вызова, без `exec`', () => {
    const old = {
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'custom', name: 'apply_patch' },
      ],
      input: [{ type: 'message', role: 'user', content: 'проба' }],
    };
    const blocks = scriptFor(codex, SCRIPTS, WORKDIR)(0, old);
    expect(blocks.map((block) => block.type)).toEqual(['tool_use', 'tool_use', 'tool_use']);
    expect(blocks.map((block) => (block.type === 'tool_use' ? block.name : ''))).toEqual([
      'exec_command',
      'exec_command',
      'exec_command',
    ]);
  });

  it('после первого хода — только точка', () => {
    expect(scriptFor(codex, SCRIPTS, WORKDIR)(1, GPT6)).toEqual([
      { type: 'text', text: 'Проба завершена.' },
    ]);
  });

  it('вывод не строкой и не объектом с output — уходит JSON-ом, а не теряется', async () => {
    const source = codexExecSource([{ name: 'exec_command', input: { cmd: 'x' } }]);
    const { texts } = await runExec(source, () => ({ exit_code: 3 }));
    expect(texts[0]).toBe('{"exit_code":3}');
  });
});

/**
 * Второй запрос живого прогона (codex-cli 0.169.0, gpt-6.1-sol, настоящий пробный MCP-сервер):
 * вызов `exec` с кодом пробы и его вывод — массив `input_text`. Путь временного дома заменён.
 */
const SECOND = JSON.parse(
  readFileSync(
    new URL('./__fixtures__/codex-0.169-gpt-6-second-turn.json', import.meta.url),
    'utf8',
  ),
) as { model: string; input: Record<string, unknown>[] };

type OutputPart = { type: string; text: string };

/** Строка списка ALL_TOOLS из снимка — как её напечатал codex. */
const CAPTURED_TOOLS_SEEN = SECOND.input
  .flatMap((item) => (item.output as OutputPart[] | undefined) ?? [])
  .map((part) => part.text)
  .find((text) => text.startsWith(PROBE_MARKS.toolsSeen));
if (!CAPTURED_TOOLS_SEEN) throw new Error('в снимке второго хода нет списка ALL_TOOLS');

/**
 * Второй ход из снимка; `toolsSeen` подменяет текст части со списком ALL_TOOLS, `null`
 * убирает эту часть вовсе. Форма вывода остаётся снятой, а не придуманной.
 */
function secondTurn(toolsSeen?: string | null): Record<string, unknown> {
  const input = SECOND.input.map((item) =>
    item.type !== 'custom_tool_call_output'
      ? item
      : {
          ...item,
          output: (item.output as OutputPart[]).flatMap((part) =>
            toolsSeen === undefined || !part.text.startsWith(PROBE_MARKS.toolsSeen)
              ? [part]
              : toolsSeen === null
                ? []
                : [{ ...part, text: toolsSeen }],
          ),
        },
  );
  return { ...SECOND, input };
}

describe('наблюдение на форме GPT-6', () => {
  /** Разговор сработавшего переноса в форме GPT-6: инструменты в `input`, ответ кодом. */
  function transcript(): Record<string, unknown>[] {
    const input = GPT6.input as Record<string, unknown>[];
    const [tools, ...rest] = input;
    const namespaces = (tools?.tools as Record<string, unknown>[]) ?? [];
    return [
      {
        ...GPT6,
        input: [
          {
            ...tools,
            tools: [
              ...namespaces,
              {
                type: 'namespace',
                name: 'mcp__agentdeck-probe',
                tools: [{ type: 'function', name: PROBE_MARKS.mcpTool }],
              },
            ],
          },
          {
            type: 'message',
            role: 'developer',
            content: `- agentdeck-probe: ${PROBE_MARKS.skill}`,
          },
          { type: 'message', role: 'developer', content: `запрещено ${PROBE_MARKS.deniedFile}` },
          ...rest,
        ],
      },
      // Без списка ALL_TOOLS: строка MCP здесь обязана держаться на одном additional_tools.
      secondTurn(null),
    ];
  }

  it('инструмент MCP находится в additional_tools — строка MCP измерена, а не «отложена»', () => {
    const rows = probeRowsFrom(transcript(), getProvider('codex'), 'global');
    expect(row(rows, 'mcpServer').observed).toBe('present');
    expect(row(rows, 'mcpServer').verdict).toBe('match');
  });

  /**
   * Отложенный MCP: в первом запросе пробного инструмента нет (как в снимке), второй —
   * снятый второй ход с выводом `exec`; сервер у пробы спрашивали (`mcpAsked`).
   */
  function mcpRow(toolsSeen?: string | null): ProbeRow {
    return row(
      probeRowsFrom([GPT6, secondTurn(toolsSeen)], getProvider('codex'), 'global', true),
      'mcpServer',
    );
  }

  it('снятый второй ход: отложенный MCP найден в ALL_TOOLS — present', () => {
    expect(CAPTURED_TOOLS_SEEN).toContain('mcp__agentdeck_probe__agentdeck_probe_marker');
    expect(mcpRow().observed).toBe('present');
    expect(mcpRow().verdict).toBe('match');
  });

  it('ALL_TOOLS напечатан, пробного инструмента в нём нет — absent, хотя сервер спрашивали', () => {
    const without = CAPTURED_TOOLS_SEEN.replace(
      ',mcp__agentdeck_probe__agentdeck_probe_marker',
      '',
    );
    expect(without).not.toContain(PROBE_MARKS.mcpTool);
    expect(mcpRow(without).observed).toBe('absent');
    expect(mcpRow(without).verdict).toBe('mismatch');
  });

  it('приписка в той же строке после последнего имени не превращает инструмент в absent', () => {
    const tail = `${PROBE_MARKS.toolsSeen}exec_command,mcp__agentdeck_probe__agentdeck_probe_marker (2 tools)`;
    expect(mcpRow(tail).observed).toBe('present');
  });

  it('имя, которое лишь кончается на имя пробного инструмента, — не он', () => {
    expect(
      mcpRow(`${PROBE_MARKS.toolsSeen}exec_command,mcp__x__not_agentdeck_probe_marker`).observed,
    ).toBe('absent');
  });

  it('списка в выводе нет (только код пробы в истории) — по-прежнему «не проверено», не present', () => {
    expect(mcpRow(null).verdict).toBe('not_checked');
    expect(mcpRow(null).skip).toBe('target_defers_tools');
  });

  it('ответ `exec` (custom_tool_call_output) несёт эхо переменной', () => {
    const rows = probeRowsFrom(transcript(), getProvider('codex'), 'global');
    expect(row(rows, 'envVar').observed).toBe('present');
    expect(row(rows, 'envVar').verdict).toBe('match');
    expect(row(rows, 'permission').verdict).toBe('match');
  });

  /**
   * Второй запрос пришёл, а исполнения в нём нет: вызов `exec` в истории есть, вывода
   * скриптов нет. Так выглядит код, который упал, не нашёл `tools.exec_command` или
   * был отвергнут CLI. Судить по нему переменную — красный без проверки; на цели, где хук
   * или право меряются нативно, «вывода нет» дало бы им зелёный без проверки.
   */
  function withoutRun(output: OutputPart[] | null): Record<string, unknown>[] {
    const [first, second] = transcript();
    const input = (second?.input as Record<string, unknown>[]).flatMap((item) =>
      item.type !== 'custom_tool_call_output'
        ? [item]
        : output === null
          ? []
          : [{ ...item, output }],
    );
    return [first ?? {}, { ...second, input }];
  }

  it.each([
    ['вывода вызова нет вовсе', null],
    ['вывод — только отказ CLI', [{ type: 'input_text', text: 'unsupported call: exec' }]],
    [
      'код исполнился (ALL_TOOLS есть), оболочка внутри — нет',
      [
        { type: 'input_text', text: 'TypeError: tools.exec_command is not a function' },
        { type: 'input_text', text: `${PROBE_MARKS.toolsSeen}exec,web_search` },
      ],
    ],
  ] as const)(
    'второй запрос без исполнения (%s) — переменная не проверена, а не absent',
    (_, output) => {
      const rows = probeRowsFrom(
        withoutRun(output === null ? null : [...output]),
        getProvider('codex'),
        'global',
      );
      expect(row(rows, 'envVar').verdict).toBe('not_checked');
      expect(row(rows, 'envVar').skip).toBe('run_failed');
      // Хук на codex ждёт одобрения в CLI, право обещано текстом и судится по первому
      // запросу — от прогона не зависят ни тот, ни другое.
      expect(row(rows, 'hook').skip).toBe('needs_cli_approval');
      expect(row(rows, 'permission').verdict).toBe('match');
    },
  );
});
