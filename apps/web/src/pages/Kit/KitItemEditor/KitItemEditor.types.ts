import type { KitItem } from '@agentdeck/contracts/kit';
import { VIEWS } from './KitItemEditor.constants';

export interface KitItemEditorProps {
  /** Открытый элемент; нет — окно закрыто. */
  item: KitItem | undefined;
  /** С какого вида открыть: из спора имён — сразу «Разница»; нет двойника — всё равно текст набора. */
  initialView?: View;
  onClose: () => void;
}

export type View = (typeof VIEWS)[number];
