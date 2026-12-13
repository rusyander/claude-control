import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeProjectPath } from '../../../lib/app-store/projects.ts';
import { makeProject } from '../../projects/projects.ts';
import { createE2eFolder, e2eFolderView, removeE2eFolder } from './e2e-folder.ts';
import { projectEntry } from '../files.ts';
import { shortNameRoot, shortPathOf } from '../../../lib/__fixtures__/short-name-root.ts';

/**
 * Один каталог — два написания: короткое имя 8.3 (`C:\Users\RUSYAN~1\…`, путь из
 * %TEMP% или cwd оболочки агента) и то, что лежит на диске. Реестр проектов
 * хранил путь как ввели, маршруты «Тестов» приводят его к написанию на диске —
 * и запись о папке e2e, заведённой при добавлении проекта, раздел не находил:
 * своя папка показывалась чужой, убрать её было нельзя.
 */
const win = process.platform === 'win32';

describe.runIf(win)('папка e2e при коротком имени каталога', () => {
  let base = '';
  let long = '';
  let short = '';
  let appData = '';

  beforeEach(() => {
    // Под корнем, где 8.3 заводят: temp на Dev Drive (ReFS) коротких имён не даёт.
    base = realpathSync.native(mkdtempSync(join(shortNameRoot(), 'cc-e2e-spelling-')));
    long = join(base, 'project with a long name');
    mkdirSync(long);
    short = shortPathOf(long);
    if (short.toLowerCase() === long.toLowerCase()) {
      throw new Error(`no 8.3 short name for ${long}`);
    }
    appData = join(base, 'data');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('заведённая по короткому имени папка — своя и убирается по написанию на диске', () => {
    expect(createE2eFolder(appData, short, '2026-09-28T10:00:00.000Z').state).toBe('created');

    expect(e2eFolderView(long, appData)).toMatchObject({ state: 'created', origin: 'panel' });
    expect(removeE2eFolder(appData, long, false).state).toBe('missing');
  });

  it('запись, сделанная раньше под коротким ключом, находится по длинному', () => {
    createE2eFolder(appData, long, '2026-09-28T10:00:00.000Z');
    // Так лежали записи до правки: ключ — короткое написание как ввели.
    const file = join(appData, 'tests-e2e.json');
    const state = JSON.parse(readFileSync(file, 'utf8')) as {
      folders: Record<string, { projectPath: string; files: { path: string }[] }>;
    };
    const record = state.folders[normalizeProjectPath(long)]!;
    record.projectPath = short;
    for (const item of record.files) item.path = item.path.replace(long, short);
    writeFileSync(
      file,
      JSON.stringify({ ...state, folders: { [normalizeProjectPath(short)]: record } }),
    );

    expect(e2eFolderView(long, appData)).toMatchObject({ state: 'created', origin: 'panel' });
    expect(removeE2eFolder(appData, long, false).state).toBe('missing');
  });

  it('реестр проектов хранит каталог в написании на диске', () => {
    expect(makeProject({ path: short }).path).toBe(long);
  });

  /**
   * F-134 (сосед): замок прогонов (`runs.holds`, `e2eRuns.isRunning`) ищет запись
   * через `projectEntry`. Сворачивались только регистр и слэши — чат, чей cwd из
   * старой записи реестра в имени 8.3, считал проект свободным, пока под длинным
   * ключом шёл прогон.
   */
  it('запись реестра прогонов находится по любому написанию каталога', () => {
    expect(projectEntry(new Map([[long, 'run']]), short)).toBe('run');
    expect(projectEntry(new Map([[short, 'run']]), long)).toBe('run');
    expect(projectEntry(new Map([[long, 'run']]), join(base, 'other'))).toBeUndefined();
  });
});
