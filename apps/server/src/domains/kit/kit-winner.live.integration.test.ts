import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { KitWinner } from '@agentdeck/contracts/kit';
import { carryOfRunOptions } from '../chat/core-run/session-carry.ts';
import type { RunOptions } from '../chat/run-options/run-options.ts';
import { KitService } from './service.ts';
// Пакет заглушки модели — без сборки, у сервера в зависимостях его нет: путём от корня.
import {
  startStubModel,
  type StepContext,
  type StubModel,
} from '../../../../../packages/stub-model/src/index.mjs';

/**
 * Выбор победителя одноимённого навыка на живой дороге чата (O10): режим «оба набора» у Claude,
 * в слое человека и в наборе панели — навык с одним именем. Настоящее всё, кроме модели:
 * - `KitService` на диске (свой каталог данных, свой встроенный набор, свой дом человека) собирает
 *   плагин и дописку прогона (`runExtras`) — то, что реестр прогонов берёт на каждый старт;
 * - перенос сеанса ядру — настоящий `carryOfRunOptions`: плагины → `--plugin-dir`, дописка →
 *   файл `--append-system-prompt-file` (так её отдаёт CLI адаптер ядра, `claude.ts`);
 * - сеанс — настоящий `claude -p` над заглушкой модели (`packages/stub-model`).
 *
 * Заглушка ведёт себя как послушная модель: зовёт навык, названный строкой выбора в системном
 * промпте, а без строки — голое имя. Что сеанс отдал на вызов — в теле следующего запроса: метка
 * той стороны, чей навык загрузился. Нет `claude` в PATH (контейнер Linux) — пропуск.
 */

const NAME = 'ticket-delivery-2';
const KIT_ID = `agentdeck-kit:${NAME}`;
const MARK = { kit: 'KIT-SIDE-MARK-O10', user: 'USER-SIDE-MARK-O10' } as const;

const present =
  spawnSync('claude', ['--version'], { shell: true, encoding: 'utf8', timeout: 30_000 }).status ===
  0;

const roots: string[] = [];
const stubs: StubModel[] = [];
afterAll(async () => {
  for (const stub of stubs) await stub.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

function write(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

const skillText = (mark: string): string =>
  `---\nname: ${NAME}\ndescription: ${mark} delivery conveyor\n---\n\nSkill body ${mark}\n`;

/**
 * Перечень навыков сеанса: строка `- <имя>` (после неё — описание или конец строки). Тело запроса —
 * JSON, перевод строки в нём записан как \n.
 */
const listed = (body: string, id: string): boolean =>
  new RegExp(`(?:\\\\n|\\n)- ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\\\n|\\n|:)`).test(
    body,
  );

/** Послушная модель: навык, названный строкой выбора (`use \`<kit id>\``), иначе голое имя. */
function obedient(ctx: StepContext) {
  if (ctx.info.hasToolResult) return 'DELIVERED';
  if (!ctx.info.tools.some((tool) => tool.name === 'Skill')) return 'ok';
  const named = /use `(agentdeck-kit:[\w-]+)`/.exec(ctx.request.raw)?.[1];
  return { tool: { name: 'Skill', args: { skill: named ?? NAME } } };
}

interface Seen {
  /** Тело запроса, где модели объявлен инструмент навыков (системный промпт, перечень). */
  ask: string;
  /** Тело запроса с результатом вызова навыка. */
  result: string;
  append: string;
}

async function chatTurn(winner: KitWinner | undefined): Promise<Seen> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-kit-winner-')));
  roots.push(root);
  const home = join(root, 'home');
  const cwd = join(root, 'cwd');
  const builtin = join(root, 'builtin', 'agentdeck-kit');
  for (const dir of [cwd, join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local')])
    mkdirSync(dir, { recursive: true });
  write(join(builtin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'agentdeck-kit' }));
  write(join(builtin, 'skills', NAME, 'SKILL.md'), skillText(MARK.kit));
  write(join(home, '.claude', 'skills', NAME, 'SKILL.md'), skillText(MARK.user));

  const kit = new KitService({
    appDataDir: join(root, 'agentdeck'),
    claudeDir: () => join(home, '.claude'),
    builtinDir: builtin,
    providers: () => [{ id: 'claude', name: 'Claude Code' }],
  });
  kit.setMode('claude', 'hybrid');
  if (winner) kit.setWinner(`skills/${NAME}/SKILL.md`, winner);
  const extras = kit.runExtras({ provider: 'claude', local: false, hasSources: false });
  const carried = carryOfRunOptions({
    platformArgs: extras.args,
    platformEnv: extras.env,
    platformAppend: extras.append ?? '',
  } as RunOptions);
  if (!carried.ok) throw new Error(carried.reason);
  const { session, env } = carried.carry;

  const stub = await startStubModel({ script: obedient });
  stubs.push(stub);
  const appendFile = join(root, 'append.md');
  writeFileSync(appendFile, session.append ?? '');
  const args = [
    '-p',
    'deliver the ticket',
    '--output-format',
    'json',
    '--setting-sources',
    'user',
    '--allowedTools',
    'Skill',
    ...(session.plugins ?? []).flatMap((dir) => ['--plugin-dir', dir]),
    ...(session.append ? ['--append-system-prompt-file', appendFile] : []),
  ];
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'LANG'];
  const pin: Record<string, string> = {};
  for (const name of keep) if (process.env[name] !== undefined) pin[name] = process.env[name]!;
  const code = await new Promise<number | null>((done, fail) => {
    // `claude` на Windows — обёртка `.cmd`: без оболочки её не запустить, аргументы — в кавычках.
    const child = spawn(
      'claude',
      args.map((arg) => `"${arg}"`),
      {
        cwd,
        shell: true,
        windowsHide: true,
        env: {
          ...pin,
          ...env,
          HOME: home,
          USERPROFILE: home,
          APPDATA: join(home, 'AppData', 'Roaming'),
          LOCALAPPDATA: join(home, 'AppData', 'Local'),
          ANTHROPIC_BASE_URL: stub.baseUrl,
          ANTHROPIC_API_KEY: 'sk-ant-o10-stub',
          DISABLE_AUTOUPDATER: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('error', fail);
    child.on('exit', (status) =>
      status === 0 ? done(status) : fail(new Error(`claude ${status}: ${err}`)),
    );
  });
  expect(code).toBe(0);
  const ask = stub.requests.find(
    (request) => request.tools.includes('Skill') && !request.hasToolResult,
  );
  const result = stub.requests.find((request) => request.hasToolResult);
  return { ask: ask?.raw ?? '', result: result?.raw ?? '', append: session.append ?? '' };
}

describe.skipIf(!present)(
  'kit skill winner on the live chat road (real claude over the stub model)',
  () => {
    it('winner = kit: the session hears which of the two to call, and the kit skill is the one loaded', async () => {
      const seen = await chatTurn('kit');
      // В перечне сеанса — обе стороны; вызов загрузил навык набора, а не человека.
      expect(listed(seen.ask, KIT_ID)).toBe(true);
      expect(listed(seen.ask, NAME)).toBe(true);
      expect(seen.result).toContain(`Skill body ${MARK.kit}`);
      expect(seen.result).not.toContain(`Skill body ${MARK.user}`);
      // Потому что строка выбора дошла до модели.
      expect(seen.ask).toContain(`use \`${KIT_ID}\``);
      expect(seen.append).toContain(KIT_ID);
    }, 240_000);

    it('no choice (default): the kit copy yields — one skill, the user one, and no winner line', async () => {
      const seen = await chatTurn(undefined);
      expect(seen.append).toBe('');
      expect(seen.ask).not.toContain(KIT_ID);
      expect(listed(seen.ask, NAME)).toBe(true);
      expect(seen.result).toContain(`Skill body ${MARK.user}`);
      expect(seen.result).not.toContain(`Skill body ${MARK.kit}`);
    }, 240_000);
  },
);
