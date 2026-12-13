import { kitSkillId, type KitTwinKind } from '@agentdeck/contracts/kit';

/** Элемент набора, у которого в слое человека есть одноимённый, и человек выбрал набор. */
export interface KitWonTwin {
  kind: KitTwinKind;
  name: string;
}

const LABEL: Record<KitTwinKind, string> = {
  skill: 'skill',
  command: 'command',
  agent: 'subagent',
};

/** Команда зовётся с косой чертой (`/agentdeck-kit:deliver`), навык и субагент — без. */
const call = (kind: KitTwinKind, id: string): string => (kind === 'command' ? `/${id}` : id);

/**
 * Строка сеансу о споре одноимённых (режим «оба набора» у Claude): человек выбрал версию набора,
 * и в сеансе видны обе — `<имя>` из `~/.claude` и `agentdeck-kit:<имя>` из плагина. Без строки
 * модель выбирает сама, и выбор человека ничего не значит. Имя набора — по тому же правилу
 * `kitSkillId`, что у брифа шага ядра. Текст английский: его читает только модель.
 * Пусто — спора, решённого в пользу набора, нет.
 */
export function kitWinnerLine(won: readonly KitWonTwin[]): string {
  if (won.length === 0) return '';
  const rows = [...won]
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
    .map(
      ({ kind, name }) =>
        `- ${LABEL[kind]}: use \`${call(kind, kitSkillId(name, true, 'kit'))}\`, not \`${call(kind, name)}\`.`,
    );
  return [
    'Same-name items exist in the panel kit (plugin agentdeck-kit) and in your own ~/.claude; the user chose the kit version for these:',
    ...rows,
  ].join('\n');
}
