import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * format-on-edit зовёт prettier проекта только там, где ближайший конфиг форматтера — его: пакет,
 * переехавший на oxfmt, держит prettier в node_modules (его тянет eslint-config-prettier), и prettier
 * без конфига на своих умолчаниях переписал целый файл на двойные кавычки посреди rebase (19.11.2026).
 * Запуск идёт с cwd проекта, которому принадлежит prettier: `.prettierignore` читается из cwd, и сессия,
 * ушедшая `cd` в другое место, форматировала игнорируемый файл.
 * Prettier здесь — заглушка, пишущая каждый свой вызов в журнал: вопрос теста — зовёт ли его хук и
 * откуда, а не как prettier форматирует. Вызов — через диспетчер событий, как его зовёт hooks.json.
 */

const DISPATCH = join(
  process.env.AGENTDECK_KIT_UNDER_TEST || builtinKitDir(),
  'hooks',
  'lib',
  'run.mjs',
);
const dir = mkdtempSync(join(tmpdir(), 'kit-format-on-edit-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const STUB = `const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
appendFileSync(join(__dirname, '..', '..', '..', 'calls.log'),
  JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
`;

let n = 0;
/** Проект с заглушкой prettier в node_modules и заданными файлами конфигурации. */
function project(files: Record<string, string>): string {
  const root = join(dir, `p${++n}`);
  mkdirSync(join(root, 'node_modules', 'prettier', 'bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'prettier', 'bin', 'prettier.cjs'), STUB);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

type Call = { argv: string[]; cwd: string };
/** Правка файла `rel` проекта `root` из сессии, стоящей в `cwd`; возвращает вызовы prettier. */
function edit(root: string, rel: string, cwd = dir): Call[] {
  const file = join(root, rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, "const a='x'\n");
  const out = spawnSync(process.execPath, [DISPATCH, 'post-edit'], {
    cwd,
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: file },
      tool_response: {},
      session_id: 'kit-format-on-edit',
      cwd,
    }),
    encoding: 'utf8',
    env: { ...process.env, AGENTDECK_KIT_VARIANT: '', AGENTDECK_KIT_STATE: join(dir, 'state') },
    timeout: 45_000,
  });
  if (out.error || out.signal)
    throw new Error(`post-edit dispatcher did not finish: ${out.error?.message ?? out.signal}`);
  const log = join(root, 'calls.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Call);
}

describe('format-on-edit: prettier только под своим конфигом', () => {
  it('ближайший конфиг — prettier: файл форматируется', () => {
    const root = project({ '.prettierrc': '{}\n' });
    const calls = edit(root, 'src/a.ts');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toContain(join(root, 'src', 'a.ts'));
  });

  it('ключ prettier в package.json — тоже конфиг prettier', () => {
    const root = project({ 'package.json': '{ "name": "p", "prettier": {} }\n' });
    expect(edit(root, 'src/a.ts')).toHaveLength(1);
  });

  it('пакет на oxfmt с prettier в node_modules: файл не трогается', () => {
    const root = project({ '.oxfmtrc.json': '{ "singleQuote": true }\n' });
    expect(edit(root, 'src/a.ts')).toEqual([]);
  });

  it('ближайший конфиг побеждает: oxfmt пакета внутри репозитория на prettier', () => {
    const root = project({ '.prettierrc': '{}\n', 'pkg/biome.json': '{}\n' });
    expect(edit(root, 'pkg/src/a.ts')).toEqual([]);
    expect(edit(root, 'src/b.ts')).toHaveLength(1);
  });

  it('конфига форматтера нет: prettier на умолчаниях не запускается', () => {
    const root = project({ 'package.json': '{ "name": "p" }\n' });
    expect(edit(root, 'src/a.ts')).toEqual([]);
  });

  it('prettier запускается из корня своего проекта, а не из cwd сессии', () => {
    const root = project({ '.prettierrc': '{}\n', '.prettierignore': '.agent/\n' });
    const away = join(dir, 'away');
    mkdirSync(away, { recursive: true });
    const calls = edit(root, 'src/a.ts', away);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cwd.toLowerCase()).toBe(root.toLowerCase());
  });
});

/**
 * ruff format — только там, где проект уже форматирует им: закоммиченная версия файла проходит
 * `ruff format --check`. Репозиторий, где гоняют лишь `ruff check`, получал в диффе MR переформатирование
 * целого файла. Здесь настоящий ruff: вопрос теста — что он скажет о версии из HEAD.
 */
const HAS_RUFF = spawnSync('ruff', ['--version'], { encoding: 'utf8' }).status === 0;
const UGLY = 'x=1\n';
const CLEAN = 'x = 1\n';

/** Git-репозиторий с закоммиченным `a.py` (или без него); возвращает путь к файлу правки. */
function pyRepo(committed: string | null): string {
  const root = join(dir, `py${++n}`);
  mkdirSync(root, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'keep.txt'), 'k\n');
  if (committed !== null) writeFileSync(join(root, 'a.py'), committed);
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'base');
  return join(root, 'a.py');
}

/** Правка `.py` через диспетчер, как его зовёт hooks.json; возвращает текст файла после хука. */
function editPy(file: string, text: string): string {
  writeFileSync(file, text);
  const out = spawnSync(process.execPath, [DISPATCH, 'post-edit'], {
    cwd: dir,
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: file },
      tool_response: {},
      session_id: 'kit-format-on-edit',
      cwd: dir,
    }),
    encoding: 'utf8',
    env: { ...process.env, AGENTDECK_KIT_VARIANT: '', AGENTDECK_KIT_STATE: join(dir, 'state') },
    timeout: 45_000,
  });
  if (out.error || out.signal)
    throw new Error(`post-edit dispatcher did not finish: ${out.error?.message ?? out.signal}`);
  return readFileSync(file, 'utf8');
}

describe.skipIf(!HAS_RUFF)(
  'format-on-edit: ruff только там, где файл уже им отформатирован',
  () => {
    it('версия в HEAD не проходит ruff format --check: файл остаётся как записан', () => {
      expect(editPy(pyRepo(UGLY), 'y=2\n')).toBe('y=2\n');
    });

    it('версия в HEAD отформатирована ruff: правка форматируется', () => {
      expect(editPy(pyRepo(CLEAN), 'y=2\n')).toBe('y = 2\n');
    });

    it('новый, ещё не отслеживаемый файл форматируется', () => {
      expect(editPy(pyRepo(null), 'y=2\n')).toBe('y = 2\n');
    });
  },
);
