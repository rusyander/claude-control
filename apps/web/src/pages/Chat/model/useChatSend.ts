import { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatMessage } from '@agentdeck/contracts';
import { agentRuns, type SendOutcome } from '@shared/lib/agent-runs';
import type { DraftBox } from '@shared/lib/draft';
import { toast } from '@shared/lib/toast';
import { SUPPORTED_UPLOAD_EXTENSIONS } from '../lib/uploads';
import { planSend } from '../lib/send';
import { createForkAsk, watchForkDraft } from '../lib/forkDraft';
import type { ChatSendFile } from '../ChatPage.types';

export interface ChatSendInput {
  /** Разговор или черновик, в который уходит сообщение. */
  chatId?: string;
  /** Id существующего разговора — им продолжается сессия Claude Code. */
  activeChatId?: string;
  /** Сессия, выданная потоком новому разговору. */
  sessionId?: string;
  projectPath?: string;
  isRunning: boolean;
  /** Черновик поля: читается в момент отправки, а не подпиской — странице незачем перерисовываться на каждую букву. */
  draft: DraftBox;
  setDraftId: Dispatch<SetStateAction<string | undefined>>;
  setPending: Dispatch<SetStateAction<ChatMessage[]>>;
  allowEdits: boolean;
  /** Авторежим, выбранный в этом чате; не выбирал — сервер берёт глобальную настройку. */
  autoApprove?: boolean;
  /** Модель и глубина продумывания: дефолт из настроек или оверрайд чата. */
  model: string;
  effort: string;
}

export interface ChatSendApi {
  /** Правка своей реплики: текст возвращается в поле, следующая отправка ветвит. */
  editMessage: (text: string) => void;
  /** Отправка готового текста мимо поля ввода — кнопкой «Продолжить», например. */
  dispatch: (prompt: string, files: ChatSendFile[]) => Promise<boolean>;
  /** Отправка из поля ввода; `false` — сообщение не приняли. */
  send: (files: ChatSendFile[]) => Promise<boolean>;
  /** Ответ выбранным вариантом на вопрос агента. */
  answerQuestion: (answer: string) => void;
  /** Окно «отправить веткой?»: отправка после правки реплики ждёт ответа в нём. */
  forkConfirm: { isOpen: boolean; answer: (ok: boolean) => void };
}

/**
 * Отправка сообщений в чат: очередь при занятом агенте, оптимистичный пузырь,
 * ветвление после правки своей реплики и разбор отказа.
 *
 * Правило, которое здесь держится: набранное принадлежит человеку, пока
 * сообщение не принято, — поле и вложения чистятся только после «да» сервера.
 */
export function useChatSend({
  chatId,
  activeChatId,
  sessionId,
  projectPath,
  isRunning,
  draft,
  setDraftId,
  setPending,
  allowEdits,
  autoApprove,
  model,
  effort,
}: ChatSendInput): ChatSendApi {
  const { t } = useTranslation();

  // Правка своего сообщения помечает следующую отправку как ветвление (форк).
  const forkNextRef = useRef(false);
  const editMessage = (text: string): void => {
    forkNextRef.current = true;
    draft.set(text);
  };
  // Очистил поле или ушёл в другой разговор — раздумал править: иначе следующее
  // обычное сообщение молча уходило веткой, и в списке вставал второй чат с тем
  // же названием (Telegram 26.10, R2).
  useEffect(
    () =>
      watchForkDraft(draft, () => {
        forkNextRef.current = false;
      }),
    [draft],
  );
  useEffect(() => {
    forkNextRef.current = false;
  }, [activeChatId]);
  // Ветка — отдельный разговор с той же историей и тем же названием: заводить
  // его молча нельзя, отправка ждёт «да» в окне.
  const [isForkAskOpen, setForkAskOpen] = useState(false);
  const [forkAsk] = useState(() => createForkAsk(setForkAskOpen));

  /** Текст отказа — по структурному коду сервера, а не по разбору сообщения. */
  const notSentText = (outcome: Extract<SendOutcome, { ok: false }>): string => {
    if (outcome.code === 'run_busy') return t('chat.notSent.busy');
    if (outcome.code === 'unsupported_upload')
      return t('chat.notSent.files', {
        names: (outcome.files ?? []).join(', '),
        supported: SUPPORTED_UPLOAD_EXTENSIONS.join(', '),
      });
    // Неполная копия репозитория: сервер уже назвал, чего не хватает, и уже
    // попробовал добрать это сам. Человеку нужен следующий шаг, а не повтор
    // отказа, — поэтому текст ведёт в пульт git, где стоит «Добрать».
    if (outcome.code === 'copy_not_ready')
      return t('chat.notSent.copyNotReady', { message: outcome.message });
    return t('chat.notSent.other', { message: outcome.message });
  };

  // Общий путь отправки: и для поля ввода, и для клика по варианту вопроса.
  // Показываем реплику сразу (pending), продолжаем существующую сессию.
  // Возвращает, ПРИНЯЛ ли сервер сообщение: отказ обязан быть виден и не должен
  // ничего стоить — ни текста в поле, ни оптимистичного пузыря в ленте.
  const dispatch = async (
    prompt: string,
    files: ChatSendFile[],
    asFork = false,
  ): Promise<boolean> => {
    let id = chatId;
    if (!id) {
      id = `new-${Date.now()}`;
      setDraftId(id);
    }

    // Одна метка у пузыря и у прогона: по ней лента отличает пузыри этого прогона от прошлых.
    const sentAt = Date.now();
    const pendingId = `pending-${sentAt}`;
    setPending((current) => [
      ...current,
      {
        id: pendingId,
        role: 'user',
        blocks: [{ type: 'text', text: prompt }],
        timestamp: new Date(sentAt).toISOString(),
      },
    ]);

    const resumeSession = activeChatId ?? sessionId;
    // Правка своего сообщения ветвит разговор: отправка после «изменить» уходит
    // в форк сессии, а исходный разговор остаётся нетронутым. Форк осмыслен
    // только при существующей сессии. Решает отправка из поля (`send`): ответ
    // вариантом и «Продолжить» — не правка реплики и ветку не заводят.
    const fork = asFork && Boolean(resumeSession);

    const outcome = await agentRuns.start({
      chatId: id,
      prompt,
      sentAt,
      // Продолжаем существующую сессию; у нового чата её ещё нет.
      sessionId: resumeSession,
      files,
      allowEdits,
      autoApprove,
      fork,
      // Модель и глубина: дефолт из настроек или локальный оверрайд чата.
      model,
      effort,
      // Каталог проекта: серверу — рабочая папка нового чата, стору — группировка
      // статусов. У продолжения сессии рабочая папка уже известна.
      projectPath,
    });

    if (!outcome.ok) {
      // Сообщение не дошло ни до агента, ни до транскрипта — убираем пузырь,
      // возвращаем пометку ветвления и говорим человеку, что произошло.
      setPending((current) => current.filter((message) => message.id !== pendingId));
      if (fork) forkNextRef.current = true;
      toast.error(notSentText(outcome));
      return false;
    }
    return true;
  };

  /**
   * Отправка из поля ввода. Набранное не теряется при отказе: когда-то поле
   * чистилось до запроса, и отказ сервера стирал текст безвозвратно (черновик в
   * localStorage очищался вместе с ним). Теперь поле пустеет сразу, а отказ
   * возвращает текст. Ответ `false` — сигнал композеру оставить вложения на месте.
   */
  const send = async (files: ChatSendFile[]): Promise<boolean> => {
    // Неподдерживаемое вложение отсеиваем здесь, а не ответом сервера: только
    // так отказ приходит до того, как композер снял чипы, и человеку не нужно
    // прикладывать файлы заново. Сервер всё равно проверит ещё раз.
    const plan = planSend(draft.get(), files);
    if (plan.action === 'ignore') return false;
    if (plan.action === 'reject') {
      toast.error(
        t('chat.notSent.files', {
          names: plan.names.join(', '),
          supported: SUPPORTED_UPLOAD_EXTENSIONS.join(', '),
        }),
      );
      return false;
    }

    // Агент ещё занят — слово уходит ему сразу, как в самом Claude Code: он
    // дочитает текущий шаг, увидит сообщение и учтёт его, не дожидаясь конца
    // всей работы. Не вышло (вложения, прогон не живой) — очередь, как раньше.
    if (isRunning && chatId) {
      void agentRuns.steer(chatId, {
        prompt: plan.prompt,
        files,
        allowEdits,
        autoApprove,
        model,
        effort,
      });
      draft.set('');
      return true;
    }

    // Поле пустеет сразу, а не после ответа сервера (~0,3 с, отправленный текст
    // висел в поле на глазах); отказ возвращает набранное, если человек за это
    // время не начал писать новое.
    // Ветка — только с «да» человека. Пометку снимаем до очистки поля (её снял
    // бы и сторож пустого поля); отказ сервера возвращает её в `dispatch`.
    const fork = forkNextRef.current && Boolean(activeChatId ?? sessionId);
    if (fork && !(await forkAsk.ask())) return false;
    forkNextRef.current = false;
    const typed = draft.get();
    draft.set('');
    const accepted = await dispatch(plan.prompt, files, fork);
    if (!accepted && draft.get() === '') draft.set(typed);
    return accepted;
  };

  /**
   * Клик по варианту в карточке вопроса: отвечаем этим вариантом, продолжая тот
   * же разговор — выбрать можно прямо в чате, не уходя в терминал.
   *
   * ОТВЕЧАТЬ МОЖНО И ПОКА АГЕНТ РАБОТАЕТ. Раньше здесь стоял отказ, а кнопки
   * карточки гасились на время хода — и это ломало ровно тот случай, ради
   * которого карточка существует: `AskUserQuestion` в пакетном режиме сразу
   * возвращает ошибку (см. `QUESTION_PROMPT` на сервере), агент задаёт вопрос
   * ПОСРЕДИ работы и продолжает писать код ещё минуту. Всё это время человек
   * видел «нужен ваш выбор», по которому нельзя щёлкнуть, а к концу хода про
   * вопрос уже никто не помнил. Занятому агенту ответ уходит сразу, на ходу, —
   * тем же путём, что и обычное сообщение; не вышло — в очередь.
   */
  const answerQuestion = (answer: string): void => {
    const prompt = answer.trim();
    if (!prompt) return;
    if (isRunning && chatId) {
      void agentRuns.steer(chatId, { prompt, files: [], allowEdits, autoApprove, model, effort });
      return;
    }
    void dispatch(prompt, []);
  };

  return {
    editMessage,
    dispatch,
    send,
    answerQuestion,
    forkConfirm: { isOpen: isForkAskOpen, answer: forkAsk.answer },
  };
}
