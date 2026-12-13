import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { mirroredHolder } from '@agentdeck/contracts/copy-location';
import { createWorkVolumeView, setWorkVolumeView } from '../../work-volume/work-volume.ts';
import { listProjects } from './ChatProjects.ts';

/**
 * Тесты перечисления проектов. Ключевое: список выводится из истории чатов,
 * поэтому проекты и чаты не расходятся; песочницы панели и временные черновики
 * агента в список не попадают; один каталог не двоится; помечается, существует
 * ли он ещё на диске. Тест-кейсы см. .agent/TEST-CASES.md → «Проекты чата».
 */
describe('listProjects', () => {
  let projectsDir: string;

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), 'cc-projects-'));
  });

  afterEach(() => {
    rmSync(projectsDir, { recursive: true, force: true });
  });

  /** Пишет транскрипт (одна сессия) в каталог проекта Claude Code. */
  function writeTranscript(
    projectFolder: string,
    session: string,
    cwd: string,
    opts: { title?: string; mtime?: Date } = {},
  ): void {
    const dir = join(projectsDir, projectFolder);
    mkdirSync(dir, { recursive: true });
    const ts = '2026-07-18T10:00:00.000Z';
    const lines = [
      {
        type: 'user',
        uuid: `${session}-u`,
        timestamp: ts,
        cwd,
        message: { role: 'user', content: 'привет' },
      },
      opts.title
        ? { type: 'ai-title', uuid: `${session}-t`, timestamp: ts, cwd, aiTitle: opts.title }
        : null,
      {
        type: 'assistant',
        uuid: `${session}-a`,
        timestamp: ts,
        cwd,
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'ответ' }],
        },
      },
    ].filter(Boolean);

    const file = join(dir, `${session}.jsonl`);
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    if (opts.mtime) utimesSync(file, opts.mtime, opts.mtime);
  }

  it('группирует чаты по каталогу проекта без дублей', () => {
    // Существующий каталог используем как «настоящий проект».
    const real = mkdtempSync(join(tmpdir(), 'cc-realproj-'));
    try {
      writeTranscript('enc-real-1', 's1', real, { mtime: new Date('2026-07-18T10:00:00Z') });
      writeTranscript('enc-real-2', 's2', real, { mtime: new Date('2026-07-18T12:00:00Z') });

      const projects = listProjects(projectsDir);
      expect(projects).toHaveLength(1);
      expect(projects[0]?.path).toBe(real);
      expect(projects[0]?.chats.map((c) => c.id).sort()).toEqual(['s1', 's2']);
      // Последняя активность — максимум по чатам проекта.
      expect(projects[0]?.lastActivity).toBe(new Date('2026-07-18T12:00:00Z').toISOString());
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it('помечает несуществующий каталог как отсутствующий', () => {
    writeTranscript('enc-gone', 'g1', 'C:/work/удалённый-проект');
    const projects = listProjects(projectsDir);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.exists).toBe(false);
  });

  it('песочницы панели в список проектов не попадают', () => {
    const sandboxCwd = join(homedir(), '.agentdeck', 'chats', 'new-123');
    writeTranscript('enc-sandbox', 'sb1', sandboxCwd);
    expect(listProjects(projectsDir)).toEqual([]);
  });

  it('временные черновики агента отсеиваются', () => {
    const scratch = join(tmpdir(), 'claude', 'abc', 'scratchpad');
    writeTranscript('enc-temp', 't1', scratch);
    expect(listProjects(projectsDir)).toEqual([]);
  });

  it('устаревшая песочница под другим корнем тоже отсеивается', () => {
    // Каталог песочницы мог смениться — старый путь isSandboxPath уже не узнаёт,
    // но по устойчивому признаку agentdeck/chats/new- он всё равно отсеивается.
    writeTranscript('enc-old-sb', 'osb', 'C:/Users/x/.claude/agentdeck/chats/new-123');
    expect(listProjects(projectsDir)).toEqual([]);
  });

  it('служебные подкаталоги (.agent, скриншоты) проектами не считаются', () => {
    writeTranscript('enc-agent', 'a1', 'C:/work/app/.agent');
    writeTranscript('enc-shots', 'sh1', 'C:/work/app/e2e/screenshots/before-after/x');
    expect(listProjects(projectsDir)).toEqual([]);
  });

  it('несуществующая папка проектов → пустой список', () => {
    expect(listProjects(join(projectsDir, 'нет-такой'))).toEqual([]);
  });

  it('сортирует проекты по свежести последней активности', () => {
    const older = mkdtempSync(join(tmpdir(), 'cc-older-'));
    const newer = mkdtempSync(join(tmpdir(), 'cc-newer-'));
    try {
      writeTranscript('enc-older', 'o1', older, { mtime: new Date('2026-07-10T10:00:00Z') });
      writeTranscript('enc-newer', 'n1', newer, { mtime: new Date('2026-07-18T10:00:00Z') });

      const projects = listProjects(projectsDir);
      expect(projects.map((p) => p.path)).toEqual([newer, older]);
    } finally {
      rmSync(older, { recursive: true, force: true });
      rmSync(newer, { recursive: true, force: true });
    }
  });

  // Разговор не-Claude CLI живёт в ядре, транскрипта у него нет: без сводки ядра список проектов
  // телефона его не знал, и открыть разговор qwen/opencode с телефона было нечем.
  it('сводки разговоров ядра (не-Claude CLI) входят в проекты, без дублей и по свежести', () => {
    const real = mkdtempSync(join(tmpdir(), 'cc-foreign-proj-'));
    try {
      writeTranscript('enc-mixed', 'claude-1', real, { mtime: new Date('2026-07-18T10:00:00Z') });
      const summary = (id: string, path: string, updatedAt: string) => ({
        id,
        title: `разговор ${id}`,
        project: path,
        projectPath: path,
        isSandbox: false,
        messageCount: 2,
        createdAt: updatedAt,
        updatedAt,
      });
      const projects = listProjects(projectsDir, [
        summary('qwen-1', real, '2026-07-19T09:00:00.000Z'),
        summary('opencode-1', 'C:/work/только-ядро', '2026-07-17T09:00:00.000Z'),
        // Тот же id, что у транскрипта, — не второй чат.
        summary('claude-1', real, '2026-07-20T09:00:00.000Z'),
      ]);

      expect(projects.map((p) => p.path)).toEqual([real, 'C:/work/только-ядро']);
      expect(projects[0]?.chats.map((c) => c.id)).toEqual(['qwen-1', 'claude-1']);
      expect(projects[0]?.lastActivity).toBe('2026-07-19T09:00:00.000Z');
      expect(projects[1]?.chats.map((c) => c.id)).toEqual(['opencode-1']);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  /**
   * Копия ветки на рабочем томе (S6) приходит телефону с полем `copyOf` — чья копия и её имя;
   * копия рядом с репозиторием — тоже; обычная папка — без поля. Корень тома знает общий вид тома
   * (ответ ядра — внешняя граница, подменён).
   */
  // Рабочий том есть только в Windows (17.11.2026): раскладка — пути Windows.
  it.runIf(process.platform === 'win32')(
    'копия рядом и копия на рабочем томе несут copyOf своего проекта, обычная папка — нет',
    async () => {
      const volumeRoot = 'V:\\wt';
      const main = 'C:\\work\\app';
      const view = createWorkVolumeView({
        readSection: async () => ({ enabled: false, root: volumeRoot }),
      });
      await view.ready();
      setWorkVolumeView(view);
      try {
        const onVolume = join(mirroredHolder(main, volumeRoot) as string, 'fix-x');
        const beside = `${main}-worktrees\\feature-a`;
        writeTranscript('enc-vol', 's-vol', onVolume, { mtime: new Date('2026-07-18T12:00:00Z') });
        writeTranscript('enc-side', 's-side', beside, { mtime: new Date('2026-07-18T11:00:00Z') });
        writeTranscript('enc-main', 's-main', main, { mtime: new Date('2026-07-18T10:00:00Z') });
        const byPath = new Map(listProjects(projectsDir).map((p) => [p.path, p.copyOf]));
        const mainSlashed = main.replace(/\\/g, '/');
        expect(byPath.get(onVolume)).toEqual({ main: mainSlashed, copy: 'fix-x' });
        expect(byPath.get(beside)).toEqual({ main: mainSlashed, copy: 'feature-a' });
        expect(byPath.has(main)).toBe(true);
        expect(byPath.get(main)).toBeUndefined();
      } finally {
        setWorkVolumeView(undefined);
      }
    },
  );
});
