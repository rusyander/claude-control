import { describe, expect, it } from 'vitest';
import type { ChatSummary } from '@agentdeck/contracts';
import { runViewChat } from './runViewChat';
import { childOfRun } from './childOfRun';
import { runForUrl } from './runForUrl';

const chat = (id: string, parentId?: string): ChatSummary =>
  ({ id, title: id, ...(parentId ? { parentId } : {}) }) as ChatSummary;

const CHATS = [chat('сессия-группы', 'родитель'), chat('сессия-человека')];

/**
 * Чат группы, открытый посреди её хода (живой прогон 25.09.2026, N4): шапка
 * показывала модель и «До MR» проекта до конца хода, потому что вид прогона
 * становился разговором только по концу хода.
 */
describe('вид прогона → разговор', () => {
  it('группа разделения становится разговором сразу, посреди хода', () => {
    expect(runViewChat(CHATS, 'сессия-группы', true)?.id).toBe('сессия-группы');
  });

  it('черновик человека — только по концу первого хода, как раньше', () => {
    expect(runViewChat(CHATS, 'сессия-человека', true)).toBeUndefined();
    expect(runViewChat(CHATS, 'сессия-человека', false)?.id).toBe('сессия-человека');
  });

  // core-chat-097: список разговоров пришёл уже во время второго хода нового чата — до конца
  // хода лента жила без истории, ответы прошлых ходов пропадали на границе хода и после F5.
  it('черновик продолжающегося разговора становится разговором посреди хода', () => {
    expect(runViewChat(CHATS, 'сессия-человека', true, true)?.id).toBe('сессия-человека');
    expect(runViewChat(CHATS, 'другая', true, true)).toBeUndefined();
  });

  it('разговора в списке ещё нет — вид остаётся прогоном', () => {
    expect(runViewChat(CHATS, 'другая', false)).toBeUndefined();
    expect(runViewChat(CHATS, undefined, false)).toBeUndefined();
  });

  it('ребёнок из пульта находится и по sessionId, когда ключ прогона временный', () => {
    expect(childOfRun(CHATS, { id: 'new-1', sessionId: 'сессия-группы' })?.id).toBe(
      'сессия-группы',
    );
    expect(childOfRun(CHATS, { id: 'сессия-группы' })?.id).toBe('сессия-группы');
    // Разговор человека ребёнком не считается — его ведёт прежняя дорога.
    expect(childOfRun(CHATS, { id: 'new-2', sessionId: 'сессия-человека' })).toBeUndefined();
  });
});

describe('адрес → живой прогон', () => {
  const runs = [{ id: 'new-1', sessionId: 'сессия-агента' }];

  it('разговора ещё нет в списке — адрес открывает его идущий первый ход', () => {
    expect(runForUrl('сессия-агента', CHATS, runs)).toBe(runs[0]);
  });

  it('разговор уже в списке или список не пришёл — прогон не подменяет разговор', () => {
    expect(
      runForUrl('сессия-человека', CHATS, [{ id: 'new-2', sessionId: 'сессия-человека' }]),
    ).toBeUndefined();
    expect(runForUrl('сессия-агента', undefined, runs)).toBeUndefined();
    expect(runForUrl(undefined, CHATS, runs)).toBeUndefined();
    expect(runForUrl('чужая', CHATS, runs)).toBeUndefined();
  });
});
