import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ClaudeLocation } from '@agentdeck/contracts';
import { AppStore } from '../../lib/app-store/app-store.ts';
import { readHooks } from '../hooks/hooks.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  createSandbox,
  markSandboxBusy,
  markSandboxFree,
  removeSandbox,
  removeSandboxSettled,
  sandboxPaths,
  stopSandboxSweeper,
} from './SandboxConfig.ts';

/**
 * Тесты изоляции песочницы. Суть песочницы — временный каталог настроек, куда
 * попадает только проверяемое. Здесь закрепляем главное: границы соблюдаются,
 * учётные данные переносятся (без них Claude Code не работает), а файл с
 * токенами не копируется никогда.
 *
 * Песочница пишет в ~/.agentdeck/sandboxes — тест использует уникальный
 * id и убирает его за собой.
 */
describe('SandboxConfig', () => {
  let root: string;
  let location: ClaudeLocation;
  let store: AppStore;
  const sandboxId = `qa-test-${process.pid}`;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cc-sandbox-'));
    mkdirSync(join(root, 'skills'), { recursive: true });
    mkdirSync(join(root, 'hooks'), { recursive: true });
    writeFileSync(join(root, 'CLAUDE.md'), '');
    writeFileSync(join(root, '.credentials.json'), '{"token":"secret"}');
    writeFileSync(join(root, '.mcp-secrets.env'), 'GITLAB_TOKEN=real-secret');

    location = {
      source: 'manual',
      paths: {
        root,
        settings: join(root, 'settings.json'),
        settingsLocal: join(root, 'settings.local.json'),
        claudeMd: join(root, 'CLAUDE.md'),
        secretsEnv: join(root, '.mcp-secrets.env'),
        skills: join(root, 'skills'),
        hooks: join(root, 'hooks'),
        mcpConfig: join(root, '.claude.json'),
        appData: join(root, 'agentdeck'),
      },
      isValid: true,
      missing: [],
    } as ClaudeLocation;

    store = new AppStore(join(root, 'agentdeck'));
  });

  afterEach(() => {
    // Сборка песочницы взводит фоновое подметание — тест не оставляет его тикать.
    stopSandboxSweeper();
    removeSandbox(sandboxId);
    rmSync(root, { recursive: true, force: true });
  });

  it('сборка, упавшая после копии доступа, не оставляет её на диске (ревью 28.09, m9)', () => {
    // Хранилище ломается на первом же обращении — это уже ПОСЛЕ записи .credentials.json.
    const broken = new Proxy(store, {
      get: () => {
        throw new Error('store down');
      },
    });
    expect(() => createSandbox(sandboxId, { ruleIds: ['any'] }, location, broken)).toThrow(
      'store down',
    );
    expect(existsSync(sandboxPaths(sandboxId).root)).toBe(false);
  });

  it('создаёт каталог конфигурации и рабочую папку', () => {
    const sandbox = createSandbox(sandboxId, {}, location, store);
    expect(existsSync(sandbox.configDir)).toBe(true);
    expect(existsSync(sandbox.workDir)).toBe(true);
  });

  it('переносит учётные данные — без них Claude Code не запустится', () => {
    const sandbox = createSandbox(sandboxId, {}, location, store);
    expect(existsSync(join(sandbox.configDir, '.credentials.json'))).toBe(true);
  });

  it('НЕ копирует файл с токенами MCP', () => {
    const sandbox = createSandbox(sandboxId, {}, location, store);
    expect(existsSync(join(sandbox.configDir, '.mcp-secrets.env'))).toBe(false);
  });

  it('настройки песочницы закрывают настоящий каталог на запись', () => {
    const sandbox = createSandbox(sandboxId, {}, location, store);
    const settings = JSON.parse(readFileSync(join(sandbox.configDir, 'settings.json'), 'utf8'));
    const deny: string[] = settings.permissions?.deny ?? [];

    const realPath = root.replace(/\\/g, '/');
    expect(deny.some((rule) => rule.includes(`Write(${realPath}`))).toBe(true);
    expect(deny.some((rule) => rule.includes('.credentials.json'))).toBe(true);
    expect(deny.some((rule) => rule.includes('.mcp-secrets.env'))).toBe(true);
  });

  it('пустой набор — пустое описание состава', () => {
    const sandbox = createSandbox(sandboxId, {}, location, store);
    expect(sandbox.description.rules).toEqual([]);
    expect(sandbox.description.skills).toEqual([]);
  });

  it('sandboxPaths кладёт песочницы вне настоящего каталога .claude', () => {
    const { root: sandboxRoot } = sandboxPaths(sandboxId);
    expect(sandboxRoot).toContain('.agentdeck');
  });

  it('id из запрещённых символов не схлопывается в корень всех песочниц', () => {
    // Регрессия: чистка `[^a-zA-Z0-9-]` превращает такие id в пустую строку, и
    // тогда root совпадал с корнем sandboxes — а по нему createSandbox/
    // removeSandbox делают rmSync(recursive), то есть снесли бы ВСЕ песочницы
    // разом (в каждой — копия .credentials.json). Теперь это ошибка.
    for (const bad of ['', '..', '///', '!!!']) {
      expect(() => sandboxPaths(bad)).toThrow(/идентификатор/i);
    }
  });

  it('обход каталога через id не выводит за пределы корня песочниц', () => {
    const { root } = sandboxPaths('../../etc');
    // Точки и слэши вычищены — остаётся безобидное имя внутри корня.
    expect(root).toMatch(/[\\/]sandboxes[\\/]etc$/);
  });

  it('черновик правила попадает в CLAUDE.md и в состав', () => {
    const sandbox = createSandbox(
      sandboxId,
      { draftRule: { title: 'Тестовое', text: 'Текст правила' } },
      location,
      store,
    );

    const claudeMd = readFileSync(join(sandbox.configDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('Тестовое');
    expect(claudeMd).toContain('Текст правила');
    expect(sandbox.description.rules.some((name) => name.includes('черновик'))).toBe(true);
  });

  it('выбранный скрипт копируется в песочницу, а не берётся из оригинала', () => {
    writeFileSync(join(root, 'hooks', 'guard.mjs'), 'process.exit(0)');

    const sandbox = createSandbox(sandboxId, { scriptNames: ['guard.mjs'] }, location, store);

    expect(existsSync(join(sandbox.configDir, 'hooks', 'guard.mjs'))).toBe(true);
    expect(sandbox.description.scripts).toContain('guard.mjs');
  });

  // Ревью 28.09 (F-120, сосед): песочница собирала хук как `{type:'command', command}` —
  // prompt-хук становился командой без команды, таймаут и statusMessage терялись.
  it('выбранные хуки едут в песочницу со всеми своими полями', () => {
    const prompt = { type: 'prompt', prompt: 'Check done', timeout: 30 };
    const guard = { type: 'command', command: 'echo g', timeout: 5, statusMessage: 'Guarding' };
    writeFileSync(
      location.paths.settings,
      JSON.stringify({
        hooks: { Stop: [{ hooks: [prompt] }], PreToolUse: [{ matcher: 'Bash', hooks: [guard] }] },
      }),
    );
    const hookIds = readHooks(location.paths.settings, store).map((hook) => hook.id);

    const sandbox = createSandbox(sandboxId, { hookIds }, location, store);
    const saved = JSON.parse(readFileSync(join(sandbox.configDir, 'settings.json'), 'utf8')) as {
      hooks: Record<string, { hooks: unknown[] }[]>;
    };
    expect(saved.hooks.Stop?.[0]?.hooks).toEqual([prompt]);
    expect(saved.hooks.PreToolUse?.[0]?.hooks).toEqual([guard]);
  });

  it('рабочая папка едет в sandbox.env, а не в глобальный process.env', () => {
    delete process.env.AGENTDECK_SANDBOX_WORKDIR;

    // hookIds непуст — collectHooks идёт ровно по тому пути, который РАНЬШЕ писал
    // рабочую папку в process.env сервера (даже когда конкретный хук не найден).
    const sandbox = createSandbox(sandboxId, { hookIds: ['нет-такого-хука'] }, location, store);

    // Значение доступно запуску через окружение самой песочницы.
    expect(sandbox.env.AGENTDECK_SANDBOX_WORKDIR).toBe(sandbox.workDir);
    // А глобальное окружение сервера не тронуто: раньше при параллельной сборке
    // двух песочниц значение протекало во все последующие дочерние процессы.
    expect(process.env.AGENTDECK_SANDBOX_WORKDIR).toBeUndefined();
  });

  // ── Удаление песочницы: внутри копия доступа к аккаунту ──
  describe('removeSandbox', () => {
    it('сносит песочницу со скиллом, у которого русское имя папки', () => {
      // Регрессия: рекурсивный rmSync на таких путях под Windows рапортует об
      // успехе, ничего не удалив (см. safe-io.ts), — и копия .credentials.json
      // оставалась на диске, пока панель докладывала «песочница стёрта».
      mkdirSync(join(root, 'skills', 'мой-скилл'), { recursive: true });
      writeFileSync(join(root, 'skills', 'мой-скилл', 'SKILL.md'), '# скилл');

      const sandbox = createSandbox(sandboxId, { skillIds: ['мой-скилл'] }, location, store);
      expect(existsSync(join(sandbox.configDir, 'skills', 'мой-скилл', 'SKILL.md'))).toBe(true);

      removeSandbox(sandboxId);

      const { root: sandboxRoot } = sandboxPaths(sandboxId);
      expect(existsSync(sandboxRoot)).toBe(false);
      expect(existsSync(join(sandbox.configDir, '.credentials.json'))).toBe(false);
    });

    it('повторное удаление не считается ошибкой', () => {
      createSandbox(sandboxId, {}, location, store);
      removeSandbox(sandboxId);

      expect(() => removeSandbox(sandboxId)).not.toThrow();
    });

    it.runIf(process.platform === 'win32')(
      'папку не отдали — наружу ошибка с путём, а не молчаливое «удалено»',
      () => {
        // Ради чего всё затевалось: маршрут DELETE возвращает {ok:true}
        // последней строкой, поэтому неудача обязана прийти исключением, иначе
        // пользователю сообщат об удалении оставшейся на диске копии доступа.
        // Занятую папку воспроизводим текущим каталогом процесса — Windows не
        // даёт её удалить (на POSIX даёт, поэтому проверка только здесь).
        const sandbox = createSandbox(sandboxId, {}, location, store);
        const { root: sandboxRoot } = sandboxPaths(sandboxId);
        const cwd = process.cwd();
        process.chdir(sandboxRoot);

        try {
          expect(() => removeSandbox(sandboxId)).toThrow(/удалить/i);
          expect(existsSync(sandboxRoot)).toBe(true);
        } finally {
          process.chdir(cwd);
        }

        expect(sandbox.configDir).toContain(sandboxRoot);
      },
    );

    /** Живой процесс, стоящий в `work` текущей папкой, — как CLI, который ещё выходит. */
    async function holdWorkDir(ms: number): Promise<ChildProcess> {
      const { workDir } = sandboxPaths(sandboxId);
      mkdirSync(workDir, { recursive: true });
      // «spawn» приходит, когда процесс создан, а текущую папку Windows открывает ему чуть позже, при
      // старте: удаление в этот зазор проходит, и тест ловил гонку вместо занятой папки. Ждём строку
      // от самого процесса — к ней он уже стоит в папке.
      const child = spawn(
        process.execPath,
        ['-e', `process.stdout.write('ready\\n'); setTimeout(() => {}, ${ms})`],
        { cwd: workDir, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      await new Promise<void>((ready, fail) => {
        child.once('error', fail);
        child.stdout?.once('data', () => ready());
      });
      return child;
    }
    const exited = (child: ChildProcess) =>
      child.exitCode !== null ? Promise.resolve() : new Promise((done) => child.once('exit', done));
    /**
     * Жив ли процесс — по самой ОС (сигнал 0), а не по `exitCode`: тот ставит событие `exit`,
     * которое Node разбирает позже таймера, освободившего папку, — под нагрузкой проверка
     * сразу после удаления видела `null` у уже вышедшего процесса.
     */
    const alive = (child: ChildProcess): boolean => {
      try {
        process.kill(child.pid ?? 0, 0);
        return true;
      } catch {
        return false;
      }
    };

    it.runIf(process.platform === 'win32')(
      'сразу после прогона занятую папку ждёт, пока процесс выйдет, и стирает её',
      async () => {
        // Ядро закрывает сеанс CLI через секунду-две после конца хода: удаление по кнопке
        // или агентом панели сразу после прогона упиралось в EBUSY и советовало стереть
        // папку вручную, хотя через миг она освобождалась.
        createSandbox(sandboxId, {}, location, store);
        const cli = await holdWorkDir(1_500);
        try {
          markSandboxBusy(sandboxId);
          markSandboxFree(sandboxId);
          // Папка действительно занята: без ожидания — отказ.
          expect(() => removeSandbox(sandboxId)).toThrow(/удалить/i);
          markSandboxFree(sandboxId);
          expect(alive(cli)).toBe(true);

          await removeSandboxSettled(sandboxId);
          expect(existsSync(sandboxPaths(sandboxId).root)).toBe(false);
          expect(alive(cli)).toBe(false);
        } finally {
          cli.kill();
          await exited(cli);
        }
      },
    );

    it.runIf(process.platform === 'win32')(
      'без недавнего прогона занятая папка — отказ сразу, без ожидания',
      async () => {
        createSandbox(sandboxId, {}, location, store);
        const holder = await holdWorkDir(5_000);
        try {
          const started = Date.now();
          await expect(removeSandboxSettled(sandboxId)).rejects.toThrow(/удалить/i);
          expect(Date.now() - started).toBeLessThan(1_000);
        } finally {
          holder.kill();
          await exited(holder);
        }
      },
    );
  });

  it('MCP-сервер попадает в settings.json песочницы со своими полями', () => {
    writeFileSync(
      join(root, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          local: { type: 'stdio', command: 'npx', args: ['-y', 'demo'], env: { A: '1' } },
        },
      }),
    );

    const sandbox = createSandbox(sandboxId, { mcpIds: ['local'] }, location, store);
    const settings = JSON.parse(readFileSync(join(sandbox.configDir, 'settings.json'), 'utf8')) as {
      mcpServers?: Record<string, { command?: string; env?: Record<string, string> }>;
    };

    expect(settings.mcpServers?.local?.command).toBe('npx');
    expect(settings.mcpServers?.local?.env).toEqual({ A: '1' });
    expect(sandbox.description.mcpServers).toContain('local');
  });
});
