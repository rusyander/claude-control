import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KitMode } from '@agentdeck/contracts/local-models';
import { SESSION_APPEND_MAX } from '@agentdeck/contracts/core/session-carry';
import {
  GUARD_HOOKS,
  GUARD_TWINS,
  KIT_CLAUDE_MODEL_ENV,
  KIT_VARIANT_ENV,
  KitRefusal,
  KitService,
  OURS_CLAUDE_CAPS,
  builtinKitDir,
} from './service.ts';

/**
 * Сервис набора на временных данных панели и временном каталоге Claude:
 * настоящий встроенный набор приложения, настоящая сборка, ни одного обращения
 * к `~/.claude`. Режим, копии «моё», выключенные и выбор в конфликте — всё на
 * диске, как в работе.
 */

const SKILL = 'skills/read-before-edit/SKILL.md';
const COMMAND = 'commands/review.md';
const RULE = 'rules/standard.md';

let root: string;
let appData: string;
let claudeDir: string;
let legacy: Partial<Record<string, KitMode>>;

const service = () =>
  new KitService({
    appDataDir: appData,
    claudeDir: () => claudeDir,
    providers: () => [
      { id: 'claude', name: 'Claude Code' },
      { id: 'qwen', name: 'Qwen Code' },
      { id: 'codex', name: 'Codex' },
    ],
    legacyModes: () => legacy,
  });

const statePath = () => join(appData, 'kit', 'state.json');
const effective = (mode: string) => join(appData, 'kit', 'effective', mode, 'agentdeck-kit');

/** Слой человека со своими стражами (`GUARD_TWINS`) — как у владельца: стражи набора уступают. */
function ownGuards(): void {
  mkdirSync(join(claudeDir, 'hooks', 'lib'), { recursive: true });
  for (const twin of new Set(Object.values(GUARD_TWINS)))
    writeFileSync(join(claudeDir, 'hooks', 'lib', `${twin}.mjs`), '// own guard');
}

function refusal(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof KitRefusal) return error.code;
    throw error;
  }
  return undefined;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-kit-service-')));
  appData = join(root, 'app-data');
  claudeDir = join(root, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  // Человек со своим слоем: без выбора режима у него «глобальные».
  writeFileSync(join(claudeDir, 'CLAUDE.md'), 'мои правила');
  legacy = {};
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('режимы по провайдерам', () => {
  it('по умолчанию «глобальные»; что кто умеет — честно', () => {
    const view = service().describe();
    expect(view.version).toBe('1.5.0');
    expect(view.builtinDir).toBe(builtinKitDir());
    expect(view.mineDir).toBe(join(appData, 'kit', 'mine'));
    expect(view.providers).toEqual([
      {
        id: 'claude',
        title: 'Claude Code',
        mode: 'global',
        modes: ['global', 'hybrid', 'ours'],
        hooks: 'run',
      },
      {
        id: 'qwen',
        title: 'Qwen Code',
        mode: 'global',
        modes: ['global', 'ours'],
        localOnly: true,
        hooks: 'run',
      },
      {
        id: 'codex',
        title: 'Codex',
        mode: 'global',
        modes: ['global', 'hybrid'],
        carries: ['rule', 'skill'],
        hooks: 'variant',
      },
    ]);
    expect(existsSync(statePath())).toBe(false);
  });

  it('куда доходят хуки набора — у каждого из десяти CLI своя честная отметка', () => {
    const ids = ['claude', 'qwen', 'codex', 'gemini', 'goose', 'kimi', 'opencode'];
    const all = [...ids, 'continue', 'cursor', 'aider'];
    const view = new KitService({
      appDataDir: appData,
      claudeDir: () => claudeDir,
      providers: () => all.map((id) => ({ id, name: id })),
      legacyModes: () => legacy,
    }).describe();
    expect(Object.fromEntries(view.providers.map((p) => [p.id, p.hooks]))).toEqual({
      claude: 'run',
      qwen: 'run',
      codex: 'variant',
      gemini: 'variant',
      goose: 'variant',
      kimi: 'variant',
      opencode: 'variant',
      continue: 'never-fire',
      cursor: 'not-runnable',
      aider: 'no-tool-loop',
    });
  });

  it('смена режима записывается и читается новым экземпляром', () => {
    service().setMode('claude', 'hybrid');
    service().setMode('qwen', 'ours');
    expect(service().modeOf('claude')).toBe('hybrid');
    expect(service().modeOf('qwen')).toBe('ours');
    expect(JSON.parse(readFileSync(statePath(), 'utf8'))).toMatchObject({
      modes: { claude: 'hybrid', qwen: 'ours' },
    });
  });

  it('неподдержанный режим — отказ с кодом, состояние не тронуто', () => {
    const kit = service();
    expect(refusal(() => kit.setMode('codex', 'ours'))).toBe('kit-mode-unsupported');
    expect(refusal(() => kit.setMode('qwen', 'hybrid'))).toBe('kit-mode-unsupported');
    expect(refusal(() => kit.setMode('nobody', 'global'))).toBe('kit-mode-unsupported');
    expect(existsSync(statePath())).toBe(false);
    expect(kit.modeOf('qwen')).toBe('global');
  });

  it('режим, записанный руками мимо поддержки, читается как «глобальные»', () => {
    mkdirSync(join(appData, 'kit'), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ modes: { codex: 'ours', qwen: 'hybrid' } }));
    expect(service().modeOf('codex')).toBe('global');
    expect(service().modeOf('qwen')).toBe('global');
  });
});

describe('режим по умолчанию у человека без своего слоя', () => {
  let codexHome: string;
  const bare = () =>
    new KitService({
      appDataDir: appData,
      claudeDir: () => claudeDir,
      codexHome: () => codexHome,
      providers: () => [
        { id: 'claude', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' },
      ],
    });

  beforeEach(() => {
    rmSync(join(claudeDir, 'CLAUDE.md'));
    codexHome = join(root, 'codex');
    mkdirSync(codexHome, { recursive: true });
  });

  it('пустой слой — набор встаёт рядом («оба набора») и уходит в прогон', () => {
    expect(bare().modeOf('claude')).toBe('hybrid');
    expect(bare().modeOf('codex')).toBe('hybrid');
    expect(
      bare().runExtras({ provider: 'claude', local: false, hasSources: false }).args,
    ).toContain('--plugin-dir');
  });

  it('каталога CLI нет вовсе — тоже набор', () => {
    rmSync(claudeDir, { recursive: true });
    expect(bare().modeOf('claude')).toBe('hybrid');
  });

  it('любой признак своего слоя возвращает «глобальные»', () => {
    for (const make of [
      () => writeFileSync(join(claudeDir, 'CLAUDE.md'), 'x'),
      () => writeFileSync(join(claudeDir, 'AGENTS.md'), 'x'),
      () => mkdirSync(join(claudeDir, 'skills', 'mine'), { recursive: true }),
      () => mkdirSync(join(claudeDir, 'agents', 'mine'), { recursive: true }),
    ]) {
      rmSync(claudeDir, { recursive: true, force: true });
      mkdirSync(claudeDir, { recursive: true });
      make();
      expect(bare().modeOf('claude')).toBe('global');
    }
  });

  it('пустая папка навыков слоем не считается', () => {
    mkdirSync(join(claudeDir, 'skills'), { recursive: true });
    expect(bare().modeOf('claude')).toBe('hybrid');
  });

  it('выбор человека сильнее умолчания', () => {
    bare().setMode('claude', 'global');
    expect(bare().modeOf('claude')).toBe('global');
  });

  it('Codex без известного дома и CLI без набора остаются на «глобальных»', () => {
    expect(service().modeOf('codex')).toBe('global');
    expect(bare().modeOf('qwen')).toBe('global');
  });
});

describe('перенос режима со страницы «Локальная модель»', () => {
  it('state.json ещё нет — режим берётся оттуда и закрепляется первой записью', () => {
    legacy = { claude: 'ours', qwen: 'ours' };
    const kit = service();
    expect(kit.modeOf('claude')).toBe('ours');
    expect(kit.modeOf('qwen')).toBe('ours');
    kit.setEnabled(SKILL, false);
    legacy = {};
    expect(service().modeOf('claude')).toBe('ours');
  });

  it('state.json уже есть — прежний режим не читается вовсе', () => {
    mkdirSync(join(appData, 'kit'), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ modes: {} }));
    legacy = { claude: 'hybrid' };
    expect(service().modeOf('claude')).toBe('global');
  });

  it('прежний «глобальный» и неподдержанный режим не переносятся', () => {
    legacy = { claude: 'global', qwen: 'hybrid' };
    expect(service().modeOf('claude')).toBe('global');
    expect(service().modeOf('qwen')).toBe('global');
  });
});

describe('копия «моё»: правка, чтение, возврат встроенного в архив', () => {
  it('правка ложится копией, встроенный файл не меняется', () => {
    const kit = service();
    const builtin = readFileSync(join(builtinKitDir(), SKILL), 'utf8');
    kit.write(SKILL, '---\ndescription: моя версия\n---\nМОЁ\n');
    expect(kit.read(SKILL)).toEqual({
      id: SKILL,
      builtin,
      mine: '---\ndescription: моя версия\n---\nМОЁ\n',
      global: null,
      diff: null,
    });
    expect(readFileSync(join(appData, 'kit', 'mine', SKILL), 'utf8')).toContain('МОЁ');
    expect(readFileSync(join(builtinKitDir(), SKILL), 'utf8')).toBe(builtin);
    const item = kit.describe().items.find((entry) => entry.id === SKILL);
    expect(item).toMatchObject({ origin: 'modified', description: 'моя версия', enabled: true });
  });

  it('без копии — mine: null и origin builtin', () => {
    const kit = service();
    expect(kit.read(COMMAND).mine).toBeNull();
    expect(kit.describe().items.find((entry) => entry.id === COMMAND)?.origin).toBe('builtin');
  });

  it('«Вернуть встроенный» уносит копию в архив, а не удаляет', () => {
    const kit = service();
    kit.write(RULE, 'МОИ ПРАВИЛА\n');
    kit.reset(RULE);
    expect(kit.read(RULE).mine).toBeNull();
    expect(existsSync(join(appData, 'kit', 'mine', RULE))).toBe(false);
    const archive = join(appData, 'kit', 'archive');
    const stamps = readdirSync(archive);
    expect(stamps).toHaveLength(1);
    expect(readFileSync(join(archive, stamps[0] ?? '', RULE), 'utf8')).toBe('МОИ ПРАВИЛА\n');
  });

  it('возврат без копии — ничего, и архив не заводится', () => {
    service().reset(RULE);
    expect(existsSync(join(appData, 'kit', 'archive'))).toBe(false);
  });
});

describe('неизвестный id — отказ на каждом входе, и ни байта мимо набора', () => {
  const bad = [
    '',
    'nope',
    '../x',
    'skills/../../etc',
    'skills/../../../escape/SKILL.md',
    '../../outside.md',
    '.claude-plugin/plugin.json',
    'skills/read-before-edit/reference.md',
    'rules/../rules/standard.md',
  ];

  it.each(bad)('%j', (id) => {
    const kit = service();
    expect(refusal(() => kit.read(id))).toBe('kit-item-unknown');
    expect(refusal(() => kit.write(id, 'ВЗЛОМ'))).toBe('kit-item-unknown');
    expect(refusal(() => kit.reset(id))).toBe('kit-item-unknown');
    expect(refusal(() => kit.setEnabled(id, false))).toBe('kit-item-unknown');
    expect(refusal(() => kit.setWinner(id, 'kit'))).toBe('kit-item-unknown');
    expect(existsSync(join(appData, 'kit'))).toBe(false);
    expect(existsSync(join(root, 'x'))).toBe(false);
    expect(existsSync(join(root, 'outside.md'))).toBe(false);
  });
});

describe('выключение и конфликт имён', () => {
  it('выключенный элемент виден выключенным, список без повторов и по порядку', () => {
    const kit = service();
    kit.setEnabled(SKILL, false);
    kit.setEnabled(COMMAND, false);
    kit.setEnabled(SKILL, false);
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).disabled).toEqual([COMMAND, SKILL]);
    expect(kit.describe().items.find((entry) => entry.id === SKILL)?.enabled).toBe(false);
    kit.setEnabled(SKILL, true);
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).disabled).toEqual([COMMAND]);
  });

  it('одноимённый навык и команда человека — конфликт, по умолчанию побеждает человек', () => {
    mkdirSync(join(claudeDir, 'skills', 'read-before-edit'), { recursive: true });
    writeFileSync(join(claudeDir, 'skills', 'read-before-edit', 'SKILL.md'), 'мой навык');
    mkdirSync(join(claudeDir, 'commands'), { recursive: true });
    writeFileSync(join(claudeDir, 'commands', 'review.md'), 'моя команда');
    const kit = service();
    const items = kit.describe().items;
    expect(items.find((entry) => entry.id === SKILL)?.conflict).toEqual({
      userPath: join(claudeDir, 'skills', 'read-before-edit', 'SKILL.md'),
      winner: 'user',
      chosen: false,
      same: false,
    });
    expect(items.find((entry) => entry.id === COMMAND)?.conflict?.winner).toBe('user');
    expect(items.filter((entry) => entry.conflict)).toHaveLength(2);
    kit.setWinner(SKILL, 'kit');
    const chosen = kit.describe().items.find((entry) => entry.id === SKILL)?.conflict;
    expect(chosen).toMatchObject({ winner: 'kit', chosen: true });
    // Выбор «ваш» — тоже выбор: спор решён, хотя победитель тот же, что по умолчанию.
    kit.setWinner(SKILL, 'user');
    expect(kit.describe().items.find((entry) => entry.id === SKILL)?.conflict).toMatchObject({
      winner: 'user',
      chosen: true,
    });
  });

  it('«оба набора» у Claude: выбор «набор» — строка сеансу, какой из двух звать; без выбора и «ваш» — строки нет', () => {
    mkdirSync(join(claudeDir, 'skills', 'read-before-edit'), { recursive: true });
    writeFileSync(join(claudeDir, 'skills', 'read-before-edit', 'SKILL.md'), 'мой навык');
    mkdirSync(join(claudeDir, 'commands'), { recursive: true });
    writeFileSync(join(claudeDir, 'commands', 'review.md'), 'моя команда');
    const kit = service();
    kit.setMode('claude', 'hybrid');
    const line = (local = false) =>
      kit.runExtras({ provider: 'claude', local, hasSources: false }).append;
    expect(line()).toBeUndefined();
    kit.setWinner(SKILL, 'kit');
    expect(line()).toContain(
      'skill: use `agentdeck-kit:read-before-edit`, not `read-before-edit`.',
    );
    // Команда зовётся с косой чертой; выбор по навыку её не касается, пока не выбран свой.
    expect(line()).not.toContain('review');
    kit.setWinner(COMMAND, 'kit');
    expect(line()).toContain('command: use `/agentdeck-kit:review`, not `/review`.');
    // Локальная модель с набором — та же строка (сеанс видит те же два навыка).
    expect(line(true)).toBe(line());
    // Выключенный элемент набора в сеанс не едет — и звать его некому.
    kit.setEnabled(COMMAND, false);
    expect(line()).not.toContain('review');
    // «Только наш»: источника `user` нет, спорить не с кем.
    kit.setMode('claude', 'ours');
    expect(line()).toBeUndefined();
    kit.setMode('claude', 'hybrid');
    kit.setWinner(SKILL, 'user');
    expect(line()).toBeUndefined();
    // Двойник у человека пропал — выбор остался в состоянии, но спора нет.
    kit.setWinner(SKILL, 'kit');
    rmSync(join(claudeDir, 'skills', 'read-before-edit'), { recursive: true, force: true });
    expect(line()).toBeUndefined();
  });
});

describe('runExtras: что получает прогон', () => {
  const extras = (provider: string, local = false, hasSources = false) =>
    service().runExtras({ provider, local, hasSources });

  it('Claude «глобальные» со своими стражами в слое — ничего', () => {
    ownGuards();
    expect(extras('claude')).toEqual({ args: [], env: {} });
    expect(existsSync(join(appData, 'kit', 'effective'))).toBe(false);
  });

  it('Claude «глобальные» на локальной модели — набор не подключается, но блок дисциплины едет дописью', () => {
    ownGuards();
    const result = extras('claude', true);
    expect(result.args).toEqual([]);
    expect(result.env).toEqual({});
    expect(result.append).toContain('Local model discipline');
    expect(result.append).toContain('One tool call per step');
    // Облачный прогон и чужой CLI при «глобальных» — по-прежнему ничего.
    expect(extras('claude', false)).toEqual({ args: [], env: {} });
    expect(extras('qwen', true)).toEqual({ args: [], env: {} });
  });

  /**
   * L4, п.4: контрольная точка перед сжатием (`precompact-checkpoint`) на локальном
   * прогоне. На «глобальных» набор не подключается и хук PreCompact не стоит —
   * поэтому блок дисциплины сам просит вести PROGRESS.md; в режимах с набором хук
   * приезжает в плагине и в локальном варианте тоже.
   */
  it('контрольная точка сжатия доезжает до локального прогона в обоих путях', () => {
    expect(extras('claude', true).append).toContain('.agent/PROGRESS.md');
    for (const mode of ['hybrid', 'ours'] as const) {
      service().setMode('claude', mode);
      const [flag, dir] = extras('claude', true).args;
      expect(flag).toBe('--plugin-dir');
      const hooks = readFileSync(join(dir ?? '', 'hooks', 'hooks.json'), 'utf8');
      expect(hooks).toContain('"PreCompact"');
      expect(existsSync(join(dir ?? '', 'hooks', 'lib', 'precompact-checkpoint.mjs'))).toBe(true);
    }
  });

  it('блок дисциплины едет ОДИН раз: при режимах с набором его даёт хук плагина, а не допись', () => {
    service().setMode('claude', 'hybrid');
    expect(extras('claude', true)).not.toHaveProperty('append');
  });

  it('человек выключил элемент «local.md» — на «глобальных» дописи нет; своя копия читается первой', () => {
    ownGuards();
    const kit = service();
    kit.setEnabled('rules/local.md', false);
    expect(kit.runExtras({ provider: 'claude', local: true, hasSources: false })).toEqual({
      args: [],
      env: {},
    });
    kit.setEnabled('rules/local.md', true);
    mkdirSync(join(appData, 'kit', 'mine', 'rules'), { recursive: true });
    writeFileSync(join(appData, 'kit', 'mine', 'rules', 'local.md'), 'моя дисциплина');
    expect(kit.runExtras({ provider: 'claude', local: true, hasSources: false }).append).toBe(
      'моя дисциплина',
    );
  });

  it('Claude «оба» — плагин собранного набора и стандартный вариант правил', () => {
    service().setMode('claude', 'hybrid');
    const result = extras('claude');
    expect(result).toEqual({
      args: ['--plugin-dir', effective('hybrid')],
      env: { [KIT_VARIANT_ENV]: 'standard', ...KIT_CLAUDE_MODEL_ENV },
    });
    expect(existsSync(join(effective('hybrid'), '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(join(effective('hybrid'), 'hooks', 'hooks.json'))).toBe(true);
  });

  it('Claude на контуре локальной модели — локальный вариант правил и вызовы по одному', () => {
    service().setMode('claude', 'hybrid');
    expect(extras('claude', true).env).toEqual({
      [KIT_VARIANT_ENV]: 'local',
      CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY: '1',
    });
    // В облаке параллельность — забота самого Claude Code: переменной нет.
    expect(extras('claude').env).not.toHaveProperty('CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY');
  });

  it('Claude «только наш» — плагин и без источника user', () => {
    service().setMode('claude', 'ours');
    expect(extras('claude').args).toEqual([
      '--plugin-dir',
      effective('ours'),
      '--setting-sources',
      'project,local',
    ]);
  });

  it('Claude «только наш», флаг источников уже от слоёв контура — второй не добавляется', () => {
    service().setMode('claude', 'ours');
    expect(extras('claude', true, true)).toEqual({
      args: ['--plugin-dir', effective('ours')],
      env: {
        [KIT_VARIANT_ENV]: 'local',
        CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY: '1',
        ...OURS_CLAUDE_CAPS,
      },
    });
  });

  // Фаза G.6: без личного слоя пропадают и личные потолки окна — «только наш» ставит свои.
  it('потолки окна едут только в «только наш», не в «оба» и не в «глобальные»', () => {
    expect(OURS_CLAUDE_CAPS).toEqual({
      BASH_MAX_OUTPUT_LENGTH: '8000',
      CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '10000',
    });
    service().setMode('claude', 'ours');
    expect(extras('claude').env).toEqual({
      [KIT_VARIANT_ENV]: 'standard',
      ...KIT_CLAUDE_MODEL_ENV,
      ...OURS_CLAUDE_CAPS,
    });
    service().setMode('claude', 'hybrid');
    expect(extras('claude').env).not.toHaveProperty('BASH_MAX_OUTPUT_LENGTH');
    expect(extras('claude', true).env).not.toHaveProperty(
      'CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS',
    );
    service().setMode('claude', 'global');
    expect(extras('claude').env).toEqual({});
  });

  // Страж набора судит субагента по предсказанной модели; без этой переменной general-purpose
  // пошёл бы на модель сеанса и страж отказал бы ему.
  it('субагенты по умолчанию на Sonnet: переменная едет в «наш» и «оба», не на локальную модель и не в «глобальные»', () => {
    expect(KIT_CLAUDE_MODEL_ENV).toEqual({ CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' });
    service().setMode('claude', 'ours');
    expect(extras('claude').env).toMatchObject(KIT_CLAUDE_MODEL_ENV);
    expect(extras('claude', true).env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL');
    service().setMode('claude', 'hybrid');
    expect(extras('claude').env).toMatchObject(KIT_CLAUDE_MODEL_ENV);
    service().setMode('claude', 'global');
    expect(extras('claude').env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL');
  });

  it('гибрид: одноимённый навык человека побеждает — навыка набора в сборке нет; выбор «набор» возвращает его', () => {
    mkdirSync(join(claudeDir, 'skills', 'read-before-edit'), { recursive: true });
    writeFileSync(join(claudeDir, 'skills', 'read-before-edit', 'SKILL.md'), 'мой');
    service().setMode('claude', 'hybrid');
    extras('claude');
    expect(existsSync(join(effective('hybrid'), 'skills', 'read-before-edit'))).toBe(false);
    expect(existsSync(join(effective('hybrid'), 'skills', 'verify-by-running', 'SKILL.md'))).toBe(
      true,
    );
    service().setWinner(SKILL, 'kit');
    extras('claude');
    expect(existsSync(join(effective('hybrid'), 'skills', 'read-before-edit', 'SKILL.md'))).toBe(
      true,
    );
  });

  it('«только наш» не уступает человеку: его навыки сняты флагом источников', () => {
    mkdirSync(join(claudeDir, 'skills', 'read-before-edit'), { recursive: true });
    writeFileSync(join(claudeDir, 'skills', 'read-before-edit', 'SKILL.md'), 'мой');
    service().setMode('claude', 'ours');
    extras('claude');
    expect(existsSync(join(effective('ours'), 'skills', 'read-before-edit', 'SKILL.md'))).toBe(
      true,
    );
  });

  it('выключенный хук и правка «моё» доезжают до сборки прогона', () => {
    const kit = service();
    kit.setMode('claude', 'hybrid');
    const wired = (): string =>
      JSON.stringify(
        (
          JSON.parse(readFileSync(join(effective('hybrid'), 'hooks', 'hooks.json'), 'utf8')) as {
            hooks: Record<string, unknown>;
          }
        ).hooks,
      );
    extras('claude');
    expect(wired()).toContain('guard-destructive.mjs');
    kit.setEnabled('hooks/guard-destructive.mjs', false);
    kit.write(RULE, '# МОИ ПРАВИЛА\n');
    extras('claude');
    const hooks = JSON.parse(
      readFileSync(join(effective('hybrid'), 'hooks', 'hooks.json'), 'utf8'),
    ) as { hooks: Record<string, unknown> };
    expect(wired()).not.toContain('guard-destructive.mjs');
    // Выключение одного хука не снимает соседей: прочие события набора на месте.
    expect(Object.keys(hooks.hooks)).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'Stop',
      'PreCompact',
      'PostCompact',
    ]);
    expect(existsSync(join(effective('hybrid'), 'hooks', 'guard-destructive.mjs'))).toBe(false);
    expect(readFileSync(join(effective('hybrid'), RULE), 'utf8')).toBe('# МОИ ПРАВИЛА\n');
  });

  it('«глобальные» без своих стражей — набор-страховка: одни стражи PreToolUse', () => {
    const result = extras('claude');
    expect(result).toEqual({ args: ['--plugin-dir', effective('guards')], env: {} });
    const dir = effective('guards');
    for (const id of Object.keys(GUARD_TWINS)) expect(existsSync(join(dir, id)), id).toBe(true);
    // `nvm use` ломает Node всей машины — страж едет и в наборе-страховке.
    expect(existsSync(join(dir, 'hooks', 'nvm-use-guard.mjs'))).toBe(true);
    // Ни навыков, ни правил, ни прочих хуков: слой человека остаётся его слоем.
    for (const gone of [
      SKILL,
      COMMAND,
      RULE,
      'hooks/session-rules.mjs',
      'hooks/read-discipline.mjs',
    ])
      expect(existsSync(join(dir, gone)), gone).toBe(false);
    const hooks = JSON.parse(readFileSync(join(dir, 'hooks', 'hooks.json'), 'utf8')) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
    };
    expect(Object.keys(hooks.hooks)).toEqual(['PreToolUse']);
    const dispatcher = hooks.hooks.PreToolUse!.find((group) =>
      group.hooks.some((h) => h.command.includes('/hooks/lib/run.mjs" pre')),
    );
    expect(dispatcher?.matcher).toBe(GUARD_HOOKS.preMatcher);
    // Чужой CLI при «глобальных» — по-прежнему ничего.
    expect(extras('qwen')).toEqual({ args: [], env: {} });
  });

  it('страж с двойником в слое человека уступает ему; выключенный не едет', () => {
    mkdirSync(join(claudeDir, 'hooks', 'lib'), { recursive: true });
    writeFileSync(join(claudeDir, 'hooks', 'lib', 'git-guard.mjs'), '// own');
    const kit = service();
    kit.setEnabled('hooks/secret-guard.mjs', false);
    const [, dir] = kit.runExtras({ provider: 'claude', local: false, hasSources: false }).args;
    expect(existsSync(join(dir ?? '', 'hooks', 'git-guard.mjs'))).toBe(false);
    expect(existsSync(join(dir ?? '', 'hooks', 'secret-guard.mjs'))).toBe(false);
    expect(existsSync(join(dir ?? '', 'hooks', 'forge-merge-guard.mjs'))).toBe(true);
    // Остальные выключены — набора-страховки нет вовсе.
    for (const id of Object.keys(GUARD_TWINS)) kit.setEnabled(id, false);
    expect(kit.runExtras({ provider: 'claude', local: false, hasSources: false }).args).toEqual([]);
  });

  it('«оба набора»: страж уступает своему двойнику и там', () => {
    ownGuards();
    service().setMode('claude', 'hybrid');
    const [, dir] = extras('claude').args;
    for (const id of Object.keys(GUARD_TWINS))
      expect(existsSync(join(dir ?? '', id)), id).toBe(false);
    expect(existsSync(join(dir ?? '', 'hooks', 'read-discipline.mjs'))).toBe(true);
  });

  it('набор-страховка — рабочий: его диспетчер отказывает git-записи без согласия', () => {
    const [, dir] = extras('claude').args;
    const out = spawnSync(process.execPath, [join(dir ?? '', 'hooks', 'lib', 'run.mjs'), 'pre'], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m x' },
        session_id: 'guards-overlay',
      }),
      encoding: 'utf8',
      env: { ...process.env, AGENTDECK_STEP_KIND: '' },
      timeout: 15_000,
    });
    const verdict = JSON.parse(out.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(verdict.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(verdict.hookSpecificOutput.permissionDecisionReason).toContain('git-guard');
  });

  it('matcher набора-страховки ловит каждый инструмент, который судят его стражи', async () => {
    const items = (await import(
      pathToFileURL(join(builtinKitDir(), 'hooks', 'lib', 'items.mjs')).href
    )) as { PRE_TOOLS: Record<string, RegExp> };
    const matcher = new RegExp(`^(?:${GUARD_HOOKS.preMatcher})$`);
    const sample = [
      'Bash',
      'PowerShell',
      'Write',
      'Edit',
      'NotebookEdit',
      'AskUserQuestion',
      'Read',
      'Grep',
      'Agent',
      'mcp__gitlab__merge_merge_request',
      'mcp__github__merge_pull_request',
      'mcp__agentdeck-atlassian__jira_create_issue',
    ];
    for (const id of Object.keys(GUARD_TWINS)) {
      const name = id.replace(/^hooks\/|\.mjs$/g, '');
      const reach = items.PRE_TOOLS[name];
      if (!reach) continue; // guard-destructive стоит своей строкой hooks.json, не через диспетчер
      for (const tool of sample.filter((t) => reach.test(t)))
        expect(matcher.test(tool), `${name}: ${tool}`).toBe(true);
    }
  });

  it('смена режима действует со следующего старта, без нового экземпляра', () => {
    ownGuards();
    const kit = service();
    expect(kit.runExtras({ provider: 'claude', local: false, hasSources: false }).args).toEqual([]);
    kit.setMode('claude', 'hybrid');
    expect(kit.runExtras({ provider: 'claude', local: false, hasSources: false }).args[0]).toBe(
      '--plugin-dir',
    );
    kit.setMode('claude', 'global');
    expect(kit.runExtras({ provider: 'claude', local: false, hasSources: false }).args).toEqual([]);
  });

  it('Qwen «только наш» на контуре локальной модели — свой QWEN_HOME с локальными правилами', () => {
    service().setMode('qwen', 'ours');
    const result = extras('qwen', true);
    const home = join(appData, 'kit', 'qwen-home');
    expect(result).toEqual({ args: [], env: { QWEN_HOME: home, AGENTDECK_KIT_VARIANT: 'local' } });
    const rules = readFileSync(join(home, 'QWEN.md'), 'utf8');
    expect(rules).toContain('agentdeck kit rules');
    expect(rules).toContain('One tool call per step');
    const ext = join(home, 'extensions', 'agentdeck-kit');
    expect(existsSync(join(ext, 'skills', 'read-before-edit', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(ext, 'qwen-extension.json'))).toBe(true);
    expect(readFileSync(join(ext, 'hooks', 'hooks.json'), 'utf8')).toContain('session-rules.mjs');
    expect(readFileSync(join(ext, 'commands', 'review.md'), 'utf8')).toContain('{{args}}');
    expect(existsSync(join(ext, 'rules'))).toBe(false);
  });

  it('Qwen «только наш» мимо контура локальной модели — ничего', () => {
    service().setMode('qwen', 'ours');
    expect(extras('qwen', false)).toEqual({ args: [], env: {} });
    expect(existsSync(join(appData, 'kit', 'qwen-home'))).toBe(false);
  });

  it('Qwen «глобальные» на контуре — ничего', () => {
    expect(extras('qwen', true)).toEqual({ args: [], env: {} });
  });

  it('Codex «оба» — правила и навыки набора текстом дописки сеанса ядра (G6), без переменной AGENTDECK_*', () => {
    service().setMode('codex', 'hybrid');
    const result = extras('codex');
    expect(result.args).toEqual([]);
    // Переменные `AGENTDECK_*` ядро держит само — файл наложения в окружении сеанс не увидел бы.
    expect(result.env).toEqual({});
    const append = result.append ?? '';
    expect(append).toContain('# agentdeck kit rules');
    expect(append).toContain('verify-by-running');
    // Предел дописки ядра минус место под строки о тестах и профиле.
    expect(append.length).toBeLessThanOrEqual(SESSION_APPEND_MAX - 4_000);
    const local = extras('codex', true);
    expect(local.env).toEqual({});
    expect(local.append).toContain('# agentdeck kit rules');
  });

  it('Codex — ничего, даже с режимом, записанным в state.json руками', () => {
    mkdirSync(join(appData, 'kit'), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ modes: { codex: 'ours' } }));
    expect(extras('codex', true)).toEqual({ args: [], env: {} });
  });
});

describe('набор ↔ глобальный слой', () => {
  const putGlobal = (rel: string, text: string) => {
    mkdirSync(join(claudeDir, rel, '..'), { recursive: true });
    writeFileSync(join(claudeDir, rel), text);
  };
  const serviceWithBackups = () =>
    new KitService({
      appDataDir: appData,
      claudeDir: () => claudeDir,
      providers: () => [{ id: 'claude', name: 'Claude Code' }],
      backupDir: join(root, 'backups'),
    });

  it('совпадающий текст — «как в глобальном», разница пуста', () => {
    putGlobal(SKILL, readFileSync(join(builtinKitDir(), SKILL), 'utf8').replace(/\n/g, '\r\n'));
    const kit = service();
    expect(kit.describe().items.find((entry) => entry.id === SKILL)?.conflict?.same).toBe(true);
    const content = kit.read(SKILL);
    expect(content.global).not.toBeNull();
    expect(content.diff?.every((line) => line.kind === 'ctx')).toBe(true);
  });

  it('разный текст — построчная разница «глобальный → набор»', () => {
    putGlobal(COMMAND, 'ГЛОБАЛЬНАЯ СТРОКА\n');
    const diff = service().read(COMMAND).diff ?? [];
    expect(diff).toContainEqual(
      expect.objectContaining({ kind: 'del', text: 'ГЛОБАЛЬНАЯ СТРОКА' }),
    );
    expect(diff.some((line) => line.kind === 'add')).toBe(true);
  });

  it('только в глобальном — в списке, после «Из глобального» — элемент набора «added» и в сборке', () => {
    putGlobal('agents/helper.md', '---\nname: helper\ndescription: Helper agent\n---\nBody\n');
    const kit = service();
    expect(kit.describe().globalOnly).toContainEqual(
      expect.objectContaining({ kind: 'agent', name: 'helper', description: 'Helper agent' }),
    );
    kit.importFromGlobal('agent', 'helper');
    const after = kit.describe();
    expect(after.globalOnly.some((item) => item.name === 'helper')).toBe(false);
    expect(after.items.find((entry) => entry.id === 'agents/helper.md')).toMatchObject({
      kind: 'agent',
      origin: 'added',
      conflict: { same: true },
    });
    // «Только набор панели» — двойник не уступает, файл должен доехать до сборки.
    expect(readFileSync(join(kit.composed('ours'), 'agents', 'helper.md'), 'utf8')).toContain(
      'Body',
    );
    kit.reset('agents/helper.md');
    expect(kit.describe().items.some((entry) => entry.id === 'agents/helper.md')).toBe(false);
    expect(readdirSync(join(appData, 'kit', 'archive'))).toHaveLength(1);
  });

  it('«В глобальный»: файл ложится, прежняя версия — в резервной копии', () => {
    putGlobal(COMMAND, 'старая версия\n');
    const kit = serviceWithBackups();
    const backup = kit.exportToGlobal(COMMAND);
    expect(readFileSync(join(claudeDir, COMMAND), 'utf8')).toBe(
      readFileSync(join(builtinKitDir(), COMMAND), 'utf8'),
    );
    expect(backup && readFileSync(backup, 'utf8')).toBe('старая версия\n');
    expect(kit.describe().items.find((entry) => entry.id === COMMAND)?.conflict?.same).toBe(true);
  });

  it('кривой hooks.json не сохраняется — сборка не сломается на каждом прогоне', () => {
    const kit = service();
    for (const text of ['{', '[]', '{"hooks": []}', '{"other": {}}', 'null']) {
      expect(refusal(() => kit.write('hooks/hooks.json', text))).toBe('kit-hooks-invalid');
    }
    expect(existsSync(join(kit.mineDir, 'hooks', 'hooks.json'))).toBe(false);
    kit.write('hooks/hooks.json', '{"hooks": {}}');
    expect(readFileSync(join(kit.mineDir, 'hooks', 'hooks.json'), 'utf8')).toBe('{"hooks": {}}');
  });

  it('изменённый встроенный элемент — одна строка, не две', () => {
    const kit = service();
    kit.write(COMMAND, 'МОЯ КОМАНДА\n');
    const ids = kit.describe().items.map((entry) => entry.id);
    expect(ids.filter((id) => id === COMMAND)).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('взятый из глобального навык сбрасывается папкой — соседние файлы не остаются в сборке', () => {
    putGlobal('skills/own/SKILL.md', '---\ndescription: Own\n---\nBody\n');
    putGlobal('skills/own/notes.md', 'NOTES\n');
    const kit = service();
    kit.importFromGlobal('skill', 'own');
    expect(existsSync(join(kit.mineDir, 'skills', 'own', 'notes.md'))).toBe(true);
    kit.reset('skills/own/SKILL.md');
    expect(existsSync(join(kit.mineDir, 'skills', 'own'))).toBe(false);
    expect(existsSync(join(kit.composed('ours'), 'skills', 'own'))).toBe(false);
  });

  it('имя с разделителем не уводит импорт в подпапку, даже если там лежит файл', () => {
    putGlobal('commands/sub/x.md', 'NESTED\n');
    putGlobal('skills/.hidden/SKILL.md', 'HIDDEN\n');
    const kit = service();
    expect(refusal(() => kit.importFromGlobal('command', 'sub/x'))).toBe('kit-global-missing');
    expect(refusal(() => kit.importFromGlobal('command', 'sub\\x'))).toBe('kit-global-missing');
    expect(refusal(() => kit.importFromGlobal('skill', '.hidden'))).toBe('kit-global-missing');
    expect(existsSync(kit.mineDir)).toBe(false);
  });

  it('отказы: правило не переносится, нет такого в глобальном, имя-путь', () => {
    const kit = service();
    expect(refusal(() => kit.exportToGlobal(RULE))).toBe('kit-global-unsupported');
    expect(refusal(() => kit.importFromGlobal('skill', 'absent'))).toBe('kit-global-missing');
    for (const name of ['..', '.hidden', 'a/b', 'a\b']) {
      expect(refusal(() => kit.importFromGlobal('command', name))).toBe('kit-global-missing');
    }
    expect(existsSync(kit.mineDir)).toBe(false);
  });
});
