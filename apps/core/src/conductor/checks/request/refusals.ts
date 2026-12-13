import type { CheckDecision } from '@agentdeck/contracts/core/records';
import { clip } from '../../../lib/clip.ts';
import { flagLike, why } from './helpers.ts';
import type { Gathered } from './request.types.ts';

/**
 * Список id реестра для ответа модели: без него модель угадывает id («test» вместо «js:test»),
 * получает «absent» и решает, что реестр пуст (настоящий прогон этапа 13, 001g).
 */
export function registryChecksLine(ids: readonly string[]): string {
  if (ids.length === 0) return 'registry checks: none';
  const line = `registry checks: ${ids.join(', ')}`;
  // Список режется общей обрезкой (≤ 600 знаков с «…»); хвост «(N in all)» — счёт, он вне предела списка.
  return line.length <= 600 ? line : `${clip(line, 600)} (${ids.length} in all)`;
}

/** argv вне реестра на дороге, где гонит ядро: отказ с именем, ничего не запускается. */
export function notRegistered(g: Gathered): Extract<CheckDecision, { kind: 'refuse' }> {
  if (!('value' in g.registry))
    return {
      kind: 'refuse',
      unmet: [
        {
          code: 'registry-unreadable',
          subject: why(g.registry),
          next: 'fix the profile read, then ask again',
        },
      ],
      next: 'ask again once the registry reads',
    };
  const argv = g.match.kind === 'absent' ? [] : g.match.entry.argv;
  const ids = g.registry.value.checks.map((c) => c.id);
  return {
    kind: 'refuse',
    unmet: [
      {
        code: 'not-registered',
        subject: `argv «${argv.join(' ').slice(0, 200)}» matches no registry check`,
        next: `call check by checkId (${registryChecksLine(ids)}), or add the command to .agentdeck/checks.json`,
      },
    ],
    next: 'name a registry check by checkId',
  };
}

export function unsafeSelection(
  selection: readonly string[],
): Extract<CheckDecision, { kind: 'refuse' }> {
  const bad = selection.filter(flagLike);
  return {
    kind: 'refuse',
    unmet: [
      {
        code: 'selection-unsafe',
        subject: `test names read as runner flags: ${bad.join(', ').slice(0, 300)}`,
        next: 'name tests by their full name without a leading dash',
      },
    ],
    next: 'ask again without the dash-led names',
  };
}
