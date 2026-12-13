/**
 * Нога «заметки к правкам» (P10): задача ядра на синтетическом репозитории доходит до шага работы,
 * человек берёт её вручную (`take-over`) — ядро открывает чат перехвата в копии единицы. Дальше
 * ход заметок (`notes-flow.mjs`, он же ход `diff-notes` цепочки B прогона вмешательств): человек
 * правит два файла копии сам, открывает «Код проекта» чата, ставит по заметке на строку в каждом
 * файле («замени строку на `<метка>`») и жмёт «В очередь». Суд: ОДНА команда `message-to-step` со
 * всеми заметками, ОДНА её доставка, в файлах копии — каждая замена (её сделал агент).
 *
 * `--sabotage double-send` — человек после заметок шлёт ещё одно сообщение с меткой: суд обязан
 * покраснеть (двойная отправка — ровно то, от чего лоток заметок защищает).
 */
import { join } from 'node:path';
import {
  driveUntil,
  dropWorkDir,
  estimate,
  liveStand,
  makeWorkDir,
  pinStubRoute,
  syntheticRepo,
  until,
  viewOf,
} from './common.mjs';
import { notesInChat } from './notes-flow.mjs';

export async function legDiffNotes({ dry, sabotage, log, out }) {
  const workDir = makeWorkDir();
  const { dir: repo } = await syntheticRepo(join(workDir, 'repo'));
  const live = await liveStand({
    label: 'p10-notes',
    dry,
    traceDir: out.dir,
    modelOpts: { holdWork: true },
    log: log.line,
  });
  try {
    const { stand, client } = live;
    const taskId = await estimate(client, {
      title: 'P10 заметки к правкам',
      request:
        'В README.md опечатка в слове «Ledgerly» в первом заголовке — проверь и исправь, если она есть.',
      repo,
    });
    log.line(`оценка: задача ${taskId}`);
    await driveUntil({
      client,
      taskId,
      name: 'оценка дошла до запуска (awaiting-launch)',
      reached: (v) => v.state === 'awaiting-launch',
      seconds: dry ? 240 : 900,
      log: log.line,
    });
    if (dry) await pinStubRoute(client, taskId);
    const launched = await client.command(taskId, 'launch', {});
    if (!launched.applied) throw new Error(`launch: ${launched.text.slice(0, 600)}`);
    await driveUntil({
      client,
      taskId,
      name: 'шаг работы идёт',
      reached: (v) =>
        (v.steps ?? []).some((s) => s.state === 'running' && ['work', 'fix'].includes(s.stepKind)),
      seconds: dry ? 300 : 1800,
      log: log.line,
    });
    const take = await client.command(taskId, 'take-over', {});
    if (!take.applied) throw new Error(`take-over: ${take.text.slice(0, 600)}`);
    const { chatTaskId, copy } = take.body.outcome ?? {};
    if (!chatTaskId || !copy) throw new Error(`take-over без чата или копии: ${take.text}`);
    log.line(`перехват: чат ${chatTaskId}, копия ${copy}`);
    await until(
      'сеанс чата перехвата',
      async () => ((await viewOf(client, chatTaskId))?.sessions ?? []).length > 0,
      dry ? 180 : 600,
    );
    const notes = await notesInChat({
      stand,
      chatTaskId,
      copy,
      dry,
      sabotage,
      say: log.line,
      outDir: out.dir,
    });
    return {
      checks: notes.checks,
      facts: { taskId, chatTaskId, copy, sends: notes.facts.sends },
    };
  } finally {
    await live.close();
    dropWorkDir(workDir, { dry, outDir: out.dir, log: log.line });
  }
}
