import type { BoardEntry } from '@agentdeck/contracts/core/board';
import type { EstimateFields } from '@agentdeck/contracts/core/estimate';
import { describe, expect, it } from 'vitest';
import { roadFields, withTelegramWords } from './start.ts';

/**
 * Режим ревью записи доски (S3, D2/R2): слово в тексте записи из Telegram — слово владельца, оно
 * закрепляет режим на старте; тикет трекера (в том числе bug-fix без приёма) слов не даёт.
 */

const entryOf = (source: BoardEntry['source']): BoardEntry => ({ source }) as unknown as BoardEntry;

const fields = (request: string, over: Partial<EstimateFields> = {}): EstimateFields => ({
  title: 't',
  request,
  repos: [{ path: 'C:/work/p', baseRef: null }],
  scenario: { preset: 'feature' },
  launchPolicy: 'auto',
  ciWait: false,
  ...over,
});

describe('board start: review mode words', () => {
  it('a Telegram entry: the mode word in its text becomes a words claim', () => {
    const tg = entryOf({ kind: 'telegram', key: 'tg:1:2', title: 't' } as BoardEntry['source']);
    expect(withTelegramWords(fields('почини и сделай строгое ревью'), tg).reviewMode).toEqual({
      mode: 'strict',
      source: 'words',
      word: 'строгое',
    });
    expect(withTelegramWords(fields('почини баг'), tg).reviewMode).toBeUndefined();
  });

  it('a claim already on the entry is kept (the board form outranks the words)', () => {
    const tg = entryOf({ kind: 'telegram', key: 'tg:1:2', title: 't' } as BoardEntry['source']);
    const own = fields('строгое ревью', { reviewMode: { mode: 'fast', source: 'form' } });
    expect(withTelegramWords(own, tg).reviewMode).toEqual({ mode: 'fast', source: 'form' });
  });

  it('a tracker entry — bug-fix road included — never turns its ticket text into words', () => {
    const tracker = entryOf({ kind: 'tracker', key: 'PROJ-1' } as BoardEntry['source']);
    const ticket = fields('Баг: нужно строгое ревью после фикса', {
      scenario: { preset: 'bug-fix' },
      source: {
        kind: 'tracker',
        key: 'PROJ-1',
        body: 'Баг: нужно строгое ревью после фикса',
        fetchedAt: 1,
        digest: 'b'.repeat(64),
      },
    });
    const road = roadFields(ticket, tracker);
    // bug-fix без приёма: снимок снят, тело тикета осталось запросом — и всё равно без слов.
    expect(road.source).toBeUndefined();
    expect(withTelegramWords(road, tracker).reviewMode).toBeUndefined();
  });
});
