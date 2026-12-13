import { claudeRunFacts } from '@agentdeck/providers/claude';
import { describe, it } from 'vitest';
import { hasCli } from '../../e2e/stand.ts';

/**
 * Пропуск живой части набора доказательства с названной причиной. Linux (P13a): прибитый
 * `claude` есть в образе `core-linux.mjs --clis` — там живая часть идёт, а нет его или версия
 * чужая — hasCli бросает (красное, не пропуск); в простом образе пропуск называет флаг.
 */
export function liveSkipReason(): string | null {
  if (hasCli(claudeRunFacts.binary.command)) return null;
  if (process.platform === 'linux')
    return 'Linux: claude CLI not in this image (core-linux.mjs --clis)';
  return 'claude CLI not in PATH';
}

/**
 * describe живой части: без CLI на его месте один пропущенный тест, чьё имя — причина пропуска
 * (её видно в JUnit и в истории блока «Тесты»), имя describe не меняется — привязка кейса держится.
 */
export function describeLive(title: string, reason: string | null, body: () => void): void {
  if (reason === null) describe(title, body);
  else
    describe(title, () => {
      it.skip(`skipped: ${reason}`, () => undefined);
    });
}
