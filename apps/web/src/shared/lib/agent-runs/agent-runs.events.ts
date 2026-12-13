import type { MessageUsage } from '@agentdeck/contracts';
import { callbacks, pendingUsage } from './agent-runs.state';
import { rebuildStatuses } from './agent-runs.statuses';
import type { AgentRun, CarriedAnswer, ChatEvent, HandoffEvent } from './agent-runs.types';
import { addUsage } from './agent-runs.usage';
import { isOpenAsk } from '@shared/lib/chat-stream';
import { serverMessageText } from '@shared/config/i18n/server-message';
import { persistQueue } from './persistQueue';
import { emit } from './emit';
import { runs } from './agent-runs.state.constants';

/**
 * Ответ хода, который закрывает граница `nextTurn`: его текст и закрытые вызовы. История с ним
 * приходит перечиткой позже границы — до неё ответ держит прогон, иначе он на это время пропадал
 * с экрана (core-chat-097, H2), и карточки вызовов тоже. Открытый вопрос остаётся в прогоне.
 */
function carryOver(run: AgentRun, at: number): CarriedAnswer | undefined {
  const from = run.turnAt ?? run.startedAt;
  const tools = run.tools
    .filter((tool) => !isOpenAsk(tool))
    .map(({ name, input, autoPicks }) =>
      autoPicks ? { name, input, autoPicks } : { name, input },
    );
  if (from === undefined || (!run.text.trim() && tools.length === 0)) return undefined;
  return { text: run.text, ...(tools.length > 0 ? { tools } : {}), from, at };
}

/**
 * Применить одно событие потока к прогону. Обновления иммутабельны (новый объект
 * прогона на каждое событие) — этого ждёт `useSyncExternalStore`.
 */
export function applyEvent(id: string, event: ChatEvent): void {
  const run = runs.get(id);
  if (!run) return;

  const next: AgentRun = { ...run, lastEventAt: Date.now() };
  let firePermission = false;
  let fireHandoff: HandoffEvent | undefined;
  let turnReset = false;
  switch (event.kind) {
    case 'session':
      next.sessionId = event.sessionId;
      next.startedAt = event.startedAt ?? run.startedAt;
      // Сервер отдал с начала ДРУГОЙ ход: вкладка вернулась к потоку с курсором
      // прошлого (скрытая вкладка, обрыв связи), а под тем же ключом уже идёт
      // новый. Пузырь прошлого хода к нему не относится — его правда в
      // транскрипте; без сброса новый ход дописывался бы к старому тексту.
      if (
        event.startedAt !== undefined &&
        run.startedAt !== undefined &&
        event.startedAt !== run.startedAt
      ) {
        turnReset = true;
        pendingUsage.delete(id);
        Object.assign(next, {
          status: 'running',
          text: '',
          thinking: '',
          tools: [],
          tokens: 0,
          textUsage: undefined,
          costUsd: undefined,
          error: undefined,
          errorCode: undefined,
          errorParams: undefined,
          errorOverflow: undefined,
          errorRetriable: undefined,
          askedQuestion: false,
          permissions: [],
          stalled: undefined,
          dropped: undefined,
          tailOnly: undefined,
          steered: undefined,
          turnAt: undefined,
          carried: undefined,
        } satisfies Partial<AgentRun>);
      }
      break;
    case 'nextTurn': {
      // Слово «на ходу» доставлено и начало свой ход того же прогона (чат на ядре). Оно уходит
      // из пузырей ожидания в ленту своей репликой (`sentFromQueue` → оптимистичный пузырь, снимет
      // его история), а поток с этой минуты рисует новый ход: прежний ответ лента берёт из истории
      // (`turnAt` — новая граница «живого хода»). Без этого ответ дописывался к прежнему одним
      // текстом, а слово по концу прогона пропадало: транскрипта чужого CLI панель не читает.
      const steered = run.steered ?? [];
      const at = steered.findIndex((item) => item.text.trim() === event.prompt.trim());
      const rest = at >= 0 ? steered.filter((_, i) => i !== at) : steered;
      Object.assign(next, {
        steered: rest.length > 0 ? rest : undefined,
        sentFromQueue: { id: `turn-${event.at}`, prompt: event.prompt },
        text: '',
        thinking: '',
        // Открытый вопрос агента переживает границу хода — на него ещё не ответили.
        tools: run.tools.filter(isOpenAsk),
        textUsage: undefined,
        turnAt: event.at,
        carried: carryOver(run, event.at),
      } satisfies Partial<AgentRun>);
      break;
    }
    case 'text':
      // Хвост завершённого прогона: ответ уже в истории, пузырю он не нужен.
      if (!run.tailOnly) next.text = run.text + event.text;
      break;
    case 'thinking':
      if (!run.tailOnly) next.thinking = run.thinking + event.text;
      break;
    case 'steer':
      // Та же реплика могла прийти повтором буфера при переподключении — второй раз не кладём.
      if (!(run.steered ?? []).some((item) => item.at === event.at && item.text === event.text)) {
        next.steered = [...(run.steered ?? []), { text: event.text, at: event.at }];
      }
      break;
    case 'tool':
      next.tools = [
        ...run.tools,
        {
          name: event.name,
          input: JSON.stringify(event.input),
          id: event.id || undefined,
          // Расход своего шага приходит РАНЬШЕ самих вызовов — забираем отложенное.
          usage: event.id ? pendingUsage.get(id)?.get(event.id) : undefined,
        },
      ];
      // Вопрос человеку — повод для жёлтой точки, когда ход завершится.
      if (event.name === 'AskUserQuestion') next.askedQuestion = true;
      break;
    case 'autoPick':
      // Вопрос закрыла автономия: строка «Автовыбор» на своём вызове, и
      // «ждёт человека» — только если остался другой, не закрытый вопрос.
      next.tools = run.tools.map((tool) =>
        tool.id === event.toolUseId
          ? {
              ...tool,
              autoPicks: event.picks.map(({ question, label }) => ({ question, label })),
            }
          : tool,
      );
      next.askedQuestion = next.tools.some(isOpenAsk);
      break;
    case 'limit':
      next.limitResetsAt = event.resetsAt;
      // `allowed`/`allowed_warning` — лимит ещё пускает; отказ — только `rejected`.
      next.limitHit = event.status === 'rejected';
      break;
    case 'usage': {
      // Токены прогона — для бейджа этого разговора; общий счётчик за сеанс
      // считает сервер (см. loadSpend), чтобы он не слетал на перезагрузке.
      const spent = event.input + event.output + event.cacheRead + event.cacheCreation;
      next.tokens = run.tokens + spent;
      // Остаток сверки — не шаг: у него нет ни действия, ни текста, к которым
      // его можно было бы приписать. Только счётчик.
      if (event.remainder) break;

      // Тот же расход — ещё и адресно, к действиям этого шага. Порядок не
      // гарантирован: с потоковыми событиями расход замыкает ход и приходит
      // после вызовов, без них — раньше. Поэтому и отложенные (их разберёт
      // case 'tool'), и дополнение уже показанных вызовов ниже.
      const step: MessageUsage = {
        input: event.input,
        output: event.output,
        cacheRead: event.cacheRead,
        cacheCreation: event.cacheCreation,
        cacheCreation1h: event.cacheCreation1h,
        model: event.model,
        costUsd: event.costUsd,
        genMs: event.genMs,
      };
      const toolIds = event.toolIds ?? [];
      if (toolIds.length === 0) {
        // Шаг без вызовов — это цена текста ответа.
        next.textUsage = addUsage(run.textUsage, step);
        break;
      }

      let waiting = pendingUsage.get(id);
      if (!waiting) {
        waiting = new Map();
        pendingUsage.set(id, waiting);
      }
      for (const toolId of toolIds) waiting.set(toolId, step);
      // Вызов мог прийти и раньше расхода — тогда дополняем уже показанный.
      next.tools = run.tools.map((tool) =>
        tool.id && toolIds.includes(tool.id) ? { ...tool, usage: step } : tool,
      );
      break;
    }
    case 'done':
      next.costUsd = event.costUsd;
      next.sessionId = event.sessionId || run.sessionId;
      break;
    case 'error':
      // Текст самой панели по коду — на языке интерфейса (s10 G7): русская строка сервера под
      // переводом была бы повтором; строку CLI показываем как есть, её несут в тикет.
      next.error =
        (event.panel ? serverMessageText(event.code, event.params) : undefined) ?? event.message;
      // Признак временности — только тот, что прислал сервер.
      next.errorRetriable = event.retriable === true;
      // Код известной ошибки CLI: карточка скажет её словами и даст действие.
      next.errorCode = event.code;
      next.errorParams = event.params;
      next.errorOverflow = event.overflow === true || undefined;
      break;
    case 'permission': {
      // Новый запрос прав — добавляем (без дублей по toolUseId).
      const already = run.permissions.some((p) => p.toolUseId === event.toolUseId);
      next.permissions = already
        ? run.permissions
        : [
            ...run.permissions,
            {
              toolName: event.toolName,
              input: event.input,
              toolUseId: event.toolUseId,
              ...(event.guard ? { guard: event.guard } : {}),
              ...(event.core ? { core: event.core } : {}),
            },
          ];
      firePermission = !already;
      break;
    }
    case 'coreTask':
      next.coreTask = { taskId: event.taskId, project: event.project };
      break;
    case 'permissionResolved':
      next.permissions = run.permissions.filter((p) => p.toolUseId !== event.toolUseId);
      break;
    case 'handoff':
      // В самом прогоне ничего не меняется: он закрыт, а работа уехала в другой
      // разговор. Колбэк вызываем ПОСЛЕ записи снимка, ниже, — обработчик
      // переключает вкладку и читает прогон, который должен быть уже актуален.
      fireHandoff = event;
      break;
    case 'notice':
      // Подхвачен без потока: пузырь гасим (текста не будет, правда в
      // транскрипте), лента скажет об этом строкой. Заметка о конце придёт
      // вместе с `done` — прогон закроется как обычный.
      if (event.code === 'adopted') next.detached = true;
      next.notice = event.text;
      next.noticeCode = event.textCode;
      next.noticeParams = event.textParams;
      break;
  }
  runs.set(id, next);
  // Разговор обзавёлся настоящим id — переписываем под него сохранённую
  // очередь. Под временным `new-…` она после перезагрузки недостижима: этого
  // написания больше не существует ни у кого.
  if (next.sessionId !== run.sessionId && next.queued.length > 0) persistQueue(id);
  // Снимок пульта пересобираем только на событиях, которые в нём ВИДНЫ.
  //
  // Запрос и ответ прав меняют «важность» прогона (жёлтая точка). Вопрос
  // человеку — то же самое, и вдобавок родительский разговор читает вопросы
  // детей именно из снимка: пока пересборки не было, карточка не появлялась
  // нигде — ни у ребёнка, ни у родителя — до случайного соседнего события или
  // сторожевого таймера, то есть до двадцати секунд, всё это время агент стоял.
  // Расход — цифры того же пульта, и отставать на двадцать секунд им незачем.
  //
  // Текст и размышления в снимок не входят: пересборка на каждую букву ответа
  // перерисовывала бы ленту табов, ради чего кэш и заводился.
  const shownInSnapshot =
    event.kind === 'permission' ||
    event.kind === 'permissionResolved' ||
    event.kind === 'usage' ||
    (event.kind === 'tool' && event.name === 'AskUserQuestion') ||
    event.kind === 'autoPick' ||
    turnReset;
  if (shownInSnapshot) rebuildStatuses();
  emit();
  if (firePermission) callbacks.onPermissionRequest?.(next);
  if (fireHandoff) callbacks.onHandoff?.(fireHandoff, next);
}
