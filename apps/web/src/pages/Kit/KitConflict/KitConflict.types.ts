import type { KitItem } from '@agentdeck/contracts/kit';

export interface KitConflictProps {
  item: KitItem;
  /** Глобальный слой Claude Code — путь двойника показывается относительно него. */
  globalDir: string;
  /** Открыть сравнение «наш — ваш» (окно элемента на разнице). */
  onCompare: (item: KitItem) => void;
}
