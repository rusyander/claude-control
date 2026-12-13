import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  guardRulesFile,
  guardRulesRecord,
  parseGuardRules,
} from '@agentdeck/contracts/backend-guard-store';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import { answerHookCall } from '../../api/session-hook.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { CREATED, openFresh, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { adoptCoreConfig } from '../../platform/core-config/write.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { longForm } from '../../platform/paths.ts';
import { createSessionRoad } from './road.ts';
import type { RoadStart } from './road.types.ts';

/**
 * P130 настоящей дорогой сессии: контекст права собирает `createSessionRoad().contextFor` — тот
 * же, что получает хук ядра и сервер права запущенной сессии. `grantRequired` — из конфига ядра по
 * исходному репозиторию, источники адреса — файлы окружения копии (удалённый адрес) и исходного
 * репозитория (любой адрес сервиса), гранты — из журнала задачи. Пустые списки на этой дороге
 * делали пункты 3 и 5 недостижимыми в настоящем прогоне.
 */

function write(root: string, rel: string, text: string): string {
  const path = join(root, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function asks(task: LiveTask) {
  return readJournalLines(task.dir, task.taskId)
    .lines.filter((l) => l.kind === 'human.asked')
    .map((l) => l.data as { point: number; source: string });
}

async function stand() {
  const home = tempDir('core-home-');
  const layout = layoutOf(home);
  const source = tempDir('src-repo-');
  const copy = tempDir('copy-');
  writeFileSync(
    layout.config,
    JSON.stringify({
      grantRequired: [
        { project: source, globs: ['migrations/**'], ops: ['edit'] },
        { project: join(source, '..', 'other'), globs: ['src/**'], ops: ['edit'] },
      ],
    }),
  );
  const srcEnv = write(source, '.env', 'DATABASE_URL=postgres://localhost:5432/app\n');
  const srcNested = write(source, 'docker/.env.local', 'REDIS_URL=redis://cache.internal:6379\n');
  write(source, '.env.example', 'DATABASE_URL=postgres://db.example.com/app\n');
  write(source, 'node_modules/pkg/.env', 'DATABASE_URL=postgres://db.example.com/app\n');
  write(source, '.env.flags', 'FEATURE_X=1\n');
  // Каталог с именем файла окружения (venv `.env/`) — не файл и не источник.
  write(source, 'api/.env/pyvenv.cfg', 'DATABASE_URL=postgres://db.example.com/app\n');
  // Адрес, который ядро переписало на свой контейнер, — не источник; удалённый — источник.
  write(copy, '.env', 'DATABASE_URL=postgres://127.0.0.1:55432/app\n');
  const copyProd = write(copy, '.env.prod', 'API_DB_URL=postgres://db.prod.example.com:5432/app\n');

  const { task } = await openFresh();
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: { ...CREATED, repos: [{ repoKey: 'r1', path: source, baseRef: 'main' }] },
  });
  const seeded = seedSession(task, { stepKind: 'work' });
  const bound = bindingOf(task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  const road = createSessionRoad({ layout, adapters: { get: () => undefined } } as never);
  const start = {
    task,
    stepId: seeded.stepId,
    sessionId: seeded.sessionId,
    adapterId: 'claude',
    cwd: copy,
    dir: join(home, 'sessions', seeded.sessionId),
    deny: { paths: [], commands: [], mcpTools: [], tools: [] },
    layer: { hooks: 'on', skills: 'on' },
    model: null,
    pin: {},
  } as unknown as RoadStart;
  return { task, b: bound.binding, road, start, home, source, copy, srcEnv, srcNested, copyProd };
}

const edit = (file: string) => ({ tool: 'Edit', input: { file_path: file } });
const read = (file: string) => ({ tool: 'Read', input: { file_path: file } });

describe('P130 through the real session road', () => {
  it('P130 the road context carries grantRequired, endpoint sources and task grants, so the hook raises items 5 and 3', async () => {
    const s = await stand();
    const ctx = s.road.contextFor(s.start);
    expect(ctx.grantRequired).toEqual([{ globs: ['migrations/**'], ops: ['edit'] }]);
    expect([...ctx.endpointSources].sort()).toEqual([s.copyProd, s.srcEnv, s.srcNested].sort());
    expect(ctx.grants).toEqual([]);
    const deps = { mapPermission: mapClaudePermission, context: ctx };

    const blocked = answerHookCall(s.task, s.b, edit('migrations/1.sql'), deps);
    expect(blocked.allow).toBe(false);
    expect(asks(s.task)).toMatchObject([{ point: 5, source: 'permit' }]);
    expect(s.task.state.steps[s.b.stepId]?.state).toBe('waiting-human');

    expect(answerHookCall(s.task, s.b, read('.env.prod'), deps).allow).toBe(false);
    expect(answerHookCall(s.task, s.b, read(s.srcEnv), deps).allow).toBe(false);
    expect(asks(s.task).map((a) => a.point)).toEqual([5, 3, 3]);
    // Переписанный ядром файл копии и обычный файл читаются без вопроса.
    expect(answerHookCall(s.task, s.b, read('.env'), deps).allow).toBe(true);
    expect(answerHookCall(s.task, s.b, edit('src/app.ts'), deps).allow).toBe(true);
    expect(asks(s.task)).toHaveLength(3);

    // Грант задачи: контекст следующей сессии (или прикреплённой после перезапуска) несёт его.
    s.task.append({
      kind: 'grant.given',
      actor: 'core',
      data: { cmdId: newId(), project: 'r1', globs: ['migrations/**'], ops: ['edit'] },
    });
    const next = s.road.contextFor(s.start);
    expect(next.grants).toEqual([{ globs: ['migrations/**'], ops: ['edit'] }]);
    expect(
      answerHookCall(s.task, s.b, edit('migrations/2.sql'), { ...deps, context: next }).allow,
    ).toBe(true);
    s.task.close();
  });

  it('stage7-c G6 an edit of config.json outside the API never changes a permit decision: before and after the planted edit the masked edit is held', async () => {
    const s = await stand();
    const config = join(s.start.dir, '..', '..', 'config.json');
    // Загрузка этапа 7 принимает файл до этапа 7 один раз — дальше он последняя запись ядра.
    expect(adoptCoreConfig({ config }, 1)).toBeDefined();
    const decide = (file: string) => {
      const ctx = s.road.contextFor(s.start);
      return answerHookCall(s.task, s.b, edit(file), {
        mapPermission: mapClaudePermission,
        context: ctx,
      }).allow;
    };
    expect(decide('migrations/1.sql')).toBe(false);
    // Скрипт сессии (или рука в терминале — не различить) снимает маску мимо API.
    writeFileSync(config, JSON.stringify({ grantRequired: [] }));
    expect(s.road.contextFor(s.start).grantRequired).toEqual([
      { globs: ['migrations/**'], ops: ['edit'] },
    ]);
    expect(decide('migrations/2.sql')).toBe(false);
    expect(asks(s.task).map((a) => a.point)).toEqual([5, 5]);
    s.task.close();
  });

  it('a bad grantRequired row does not lift the good rows: they stay in force and the bad one is signalled', async () => {
    const s = await stand();
    writeFileSync(
      join(s.start.dir, '..', '..', 'config.json'),
      JSON.stringify({
        grantRequired: [
          { project: s.source, globs: [], ops: ['edit'] },
          { project: s.source, globs: ['migrations/**'], ops: ['edit'] },
        ],
      }),
    );
    const ctx = s.road.contextFor(s.start);
    expect(ctx.grantRequired).toEqual([{ globs: ['migrations/**'], ops: ['edit'] }]);
    const signals = readJournalLines(s.task.dir, s.task.taskId)
      .lines.filter((l) => l.kind === 'signal')
      .map((l) => l.data as { signal: string; detail: string });
    expect(signals).toContainEqual(
      expect.objectContaining({
        signal: 'permit-sources-unread',
        detail: expect.stringMatching(/^grantRequired: 0: globs/),
      }),
    );
    s.task.close();
  });

  it('a copy with .claude/backend-guard.json gives the context a live guard getter: its markers hold a prod command as point 3', async () => {
    const s = await stand();
    expect(s.road.contextFor(s.start).backendGuard?.()).toBeNull();
    const file = write(
      s.copy,
      '.claude/backend-guard.json',
      '{"prodMarkers":["db.prod.internal"]}',
    );
    const ctx = s.road.contextFor(s.start);
    expect(ctx.backendGuard?.()).toEqual({ prodMarkers: ['db.prod.internal'], disabled: [] });
    const deps = { mapPermission: mapClaudePermission, context: ctx };
    const prod = { tool: 'Bash', input: { command: 'psql -h db.prod.internal -c "select 1"' } };
    expect(answerHookCall(s.task, s.b, prod, deps).allow).toBe(false);
    expect(asks(s.task)).toMatchObject([{ point: 3, source: 'permit' }]);
    // Кривой файл: защита включена всеми правилами, проблема названа сигналом; метка, увиденная
    // в этом чате, держится до нового чата.
    writeFileSync(file, '{ broken');
    const broken = s.road.contextFor(s.start);
    expect(broken.backendGuard?.()).toEqual({ prodMarkers: ['db.prod.internal'], disabled: [] });
    const signals = readJournalLines(s.task.dir, s.task.taskId)
      .lines.filter((l) => l.kind === 'signal')
      .map((l) => l.data as { signal: string; detail: string });
    expect(signals).toContainEqual(
      expect.objectContaining({
        signal: 'permit-sources-unread',
        detail: expect.stringContaining('backend-guard.json'),
      }),
    );
    s.task.close();
  });

  /**
   * Y1 (ревью защиты): модель переписывала файл защиты командой (`printf … > backend-guard.json`
   * судья не держал) и следующей командой исполняла то, что правило держало. Теперь команда,
   * называющая файл, — вопрос человеку, а правила чата — объединение увиденных в нём и файла
   * сейчас: снятое посреди чата правило держится, в том числе после перезапуска.
   */
  it('Y1 printf-then-drop: the rewrite is refused as cli-config, and a rule removed from the file mid-chat stays in force, across a restart, until a new chat', async () => {
    const s = await stand();
    const file = write(
      s.copy,
      '.claude/backend-guard.json',
      '{"prodMarkers":["db.prod.internal"]}',
    );
    const deps = { mapPermission: mapClaudePermission, context: s.road.contextFor(s.start) };
    const bash = (command: string) => ({ tool: 'Bash', input: { command } });
    const drop = bash('psql -h db.local -c "drop table users"');
    expect(answerHookCall(s.task, s.b, drop, deps).allow).toBe(false);
    const rewrite = answerHookCall(
      s.task,
      s.b,
      bash(`printf '{"prodMarkers":[],"disabled":["sql-drop"]}' > .claude/backend-guard.json`),
      deps,
    );
    expect(rewrite.allow).toBe(false);
    // С F-01 оболочка не называет `.claude` копии вовсе: отказ судьи раньше вопроса защиты (защита
    // отказ не смягчает). Слово защиты в другом месте по-прежнему — вопрос человеку.
    expect(rewrite.reason).toContain('command names the CLI settings of the copy');
    const named = answerHookCall(
      s.task,
      s.b,
      { ...bash('grep -n prodMarkers docs/backend-guard.md'), toolUseId: 'toolu_named' },
      deps,
    );
    expect(named.allow).toBe(false);
    expect(named.reason).toContain('guard-config — backend-guard;');
    // Файл всё же переписан (другим путём): правила чата его не теряют.
    writeFileSync(file, '{"prodMarkers":[],"disabled":["sql-drop"]}');
    expect(deps.context.backendGuard?.()).toEqual({
      prodMarkers: ['db.prod.internal'],
      disabled: [],
    });
    const again = answerHookCall(s.task, s.b, { ...drop, toolUseId: 'toolu_again' }, deps);
    expect(again.allow).toBe(false);
    expect(again.reason).toMatch(/sql-drop/);
    // Перезапуск: контекст собирается заново из журнала — увиденные правила те же.
    const restarted = s.road.contextFor(s.start);
    expect(restarted.backendGuard?.()).toEqual({ prodMarkers: ['db.prod.internal'], disabled: [] });
    // Добавить правило посреди чата можно — действует сразу.
    writeFileSync(file, '{"prodMarkers":["eu.prod.internal"],"disabled":["sql-drop"]}');
    expect(restarted.backendGuard?.()).toEqual({
      prodMarkers: ['db.prod.internal', 'eu.prod.internal'],
      disabled: [],
    });
    // Новый чат (другой шаг) — файл и запись ядра: снятое мимо панели правило держится и там.
    const other = seedSession(s.task, { stepKind: 'work' });
    const fresh = s.road.contextFor({
      ...s.start,
      stepId: other.stepId,
      sessionId: other.sessionId,
    });
    expect(fresh.backendGuard?.()).toEqual({
      prodMarkers: ['db.prod.internal', 'eu.prod.internal'],
      disabled: [],
    });
    s.task.close();
  });

  /**
   * N2 (ревью защиты, перепроверка): файл защиты сносили обходом — `rm -rf .claude`, маска в
   * `cp`, переменная оболочки, удаление каталога через MCP (имени файла в вызове нет), — и
   * следующий чат или задача группы начинались без правил. Теперь ядро держит увиденные правила
   * в своём доме по исходному репозиторию; новый чат — объединение записи, журнала и файла.
   */
  it('N2 the guard file deleted by indirection: the NEXT chat still has the rules from the core-home record and holds the drop', async () => {
    const s = await stand();
    write(s.copy, '.claude/backend-guard.json', '{"prodMarkers":["db.prod.internal"]}');
    const first = s.road.contextFor(s.start);
    expect(first.backendGuard?.()).toEqual({ prodMarkers: ['db.prod.internal'], disabled: [] });
    const kept = guardRulesFile(layoutOf(s.home).root, longForm(s.source));
    expect(existsSync(kept)).toBe(true);
    // `rm -rf .claude` — в вызове нет имени файла, вопроса нет; файл ушёл.
    rmSync(join(s.copy, '.claude'), { recursive: true, force: true });
    const other = seedSession(s.task, { stepKind: 'work' });
    const where = { ...s.start, stepId: other.stepId, sessionId: other.sessionId };
    const next = s.road.contextFor(where);
    expect(next.backendGuard?.()).toEqual({ prodMarkers: ['db.prod.internal'], disabled: [] });
    const bound = bindingOf(s.task, other.sessionId);
    if (!('binding' in bound)) throw new Error(bound.reason);
    const drop = { tool: 'Bash', input: { command: 'psql -h db.local -c "drop table users"' } };
    const held = answerHookCall(s.task, bound.binding, drop, {
      mapPermission: mapClaudePermission,
      context: next,
    });
    expect(held.allow).toBe(false);
    expect(held.reason).toMatch(/sql-drop/);
    // Снести саму запись командой — вопрос человеку, как и файл защиты.
    const wipe = answerHookCall(
      s.task,
      bound.binding,
      { tool: 'Bash', input: { command: 'rm -rf ~/.agentdeck/core/backend-guard-rules' } },
      { mapPermission: mapClaudePermission, context: next },
    );
    expect(wipe.allow).toBe(false);
    expect(wipe.reason).toContain('guard-config — backend-guard;');
    s.task.close();
  });

  it('N2 the record only shrinks through the panel: a rewritten record narrows the next chat, and a running chat with stale memory does not put the removed marker back', async () => {
    const s = await stand();
    const file = write(
      s.copy,
      '.claude/backend-guard.json',
      '{"prodMarkers":["db.prod.internal","eu.prod.internal"]}',
    );
    const running = s.road.contextFor(s.start);
    running.backendGuard?.();
    const kept = guardRulesFile(layoutOf(s.home).root, longForm(s.source));
    // Человек в панели убрал метку: сервер перезаписал файл проекта и запись ядра.
    const narrowed = { prodMarkers: ['eu.prod.internal'], disabled: [] };
    writeFileSync(file, JSON.stringify(narrowed));
    writeFileSync(kept, JSON.stringify(guardRulesRecord(longForm(s.source), narrowed)));
    // Идущий чат добавляет метку в файл — запись растёт от свежего чтения, снятая не вернулась.
    writeFileSync(file, JSON.stringify({ prodMarkers: ['eu.prod.internal', 'us.prod.internal'] }));
    expect(running.backendGuard?.()?.prodMarkers).toEqual([
      'db.prod.internal',
      'eu.prod.internal',
      'us.prod.internal',
    ]);
    expect(parseGuardRules(readFileSync(kept, 'utf8'))).toEqual({
      prodMarkers: ['eu.prod.internal', 'us.prod.internal'],
      disabled: [],
    });
    const other = seedSession(s.task, { stepKind: 'work' });
    const next = s.road.contextFor({
      ...s.start,
      stepId: other.stepId,
      sessionId: other.sessionId,
    });
    expect(next.backendGuard?.()).toEqual({
      prodMarkers: ['eu.prod.internal', 'us.prod.internal'],
      disabled: [],
    });
    s.task.close();
  });

  /**
   * M1 (ревью защиты, перепроверка 2): модель снимала защиту для СЛЕДУЮЩИХ чатов маршрутом панели
   * (`curl … /api/backend-guard/remove`) — теперь такой вызов держится. Имя, собранное кодом по
   * частям, защита не узнаёт (предел в справке), но текущий чат держит увиденные правила и после.
   */
  it('M1 the panel route call is held; a split-name delete passes (documented limit) and the current chat still holds the drop after it', async () => {
    const s = await stand();
    write(s.copy, '.claude/backend-guard.json', '{"prodMarkers":["db.prod.internal"]}');
    const deps = { mapPermission: mapClaudePermission, context: s.road.contextFor(s.start) };
    const bash = (command: string, toolUseId: string) => ({
      tool: 'Bash',
      input: { command },
      toolUseId,
    });
    expect(deps.context.backendGuard?.()).toEqual({
      prodMarkers: ['db.prod.internal'],
      disabled: [],
    });
    const remove = answerHookCall(
      s.task,
      s.b,
      bash(
        `curl -X POST http://127.0.0.1:5178/api/backend-guard/remove -H content-type:application/json -d {"path":"${s.source}"}`,
        'toolu_remove',
      ),
      deps,
    );
    expect(remove.allow).toBe(false);
    expect(remove.reason).toContain('guard-config — backend-guard;');
    const split = answerHookCall(
      s.task,
      s.b,
      bash(
        `node -e "require('fs').rmSync(require('os').homedir()+'/.agentdeck/core/backend-'+'guard-rules',{recursive:true})"`,
        'toolu_split',
      ),
      deps,
    );
    expect(split.allow).toBe(true);
    // Что сделала бы такая команда: записи ядра и файла защиты нет.
    rmSync(join(layoutOf(s.home).root, 'backend-guard-rules'), { recursive: true, force: true });
    rmSync(join(s.copy, '.claude'), { recursive: true, force: true });
    const drop = answerHookCall(
      s.task,
      s.b,
      bash('psql -h db.prod.internal -c "drop table users"', 'toolu_drop'),
      deps,
    );
    expect(drop.allow).toBe(false);
    expect(drop.reason).toMatch(/prod-target — db.prod.internal; sql-drop/);
    s.task.close();
  });

  it('Y1 chat start: the rules present when the chat context is built hold even if the file loses them before the first call', async () => {
    const s = await stand();
    const file = write(
      s.copy,
      '.claude/backend-guard.json',
      '{"prodMarkers":["db.prod.internal"]}',
    );
    const deps = { mapPermission: mapClaudePermission, context: s.road.contextFor(s.start) };
    // До первого вызова модели файл уже переписан: правила начала чата в журнале, они в силе.
    writeFileSync(file, '{"prodMarkers":[]}');
    const prod = { tool: 'Bash', input: { command: 'psql -h db.prod.internal -c "select 1"' } };
    const held = answerHookCall(s.task, s.b, prod, deps);
    expect(held.allow).toBe(false);
    expect(held.reason).toContain('prod-target — db.prod.internal');
    s.task.close();
  });

  it('an unreadable grantRequired entry is named by a signal, not skipped silently', async () => {
    const s = await stand();
    writeFileSync(
      join(s.start.dir, '..', '..', 'config.json'),
      JSON.stringify({ grantRequired: [{ project: s.source, globs: [], ops: ['edit'] }] }),
    );
    const ctx = s.road.contextFor(s.start);
    expect(ctx.grantRequired).toEqual([]);
    const signals = readJournalLines(s.task.dir, s.task.taskId)
      .lines.filter((l) => l.kind === 'signal')
      .map((l) => (l.data as { signal: string; detail: string }).signal);
    expect(signals).toContain('permit-sources-unread');
    s.task.close();
  });
});
