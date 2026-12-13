export interface WorkVolumeSetupProps {
  /** Корень раздела или умолчание — из него буква тома и каталог в командах. */
  root: string;
  defaultOpen: boolean;
}

export interface WorkVolumeConsentProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  /** Корень в поле; открывается прежним корнем раздела или умолчанием. */
  root: string;
  onRootChange: (root: string) => void;
  /** Пример полного пути для подсказки ошибки — умолчание. */
  example: string;
  isSaving: boolean;
  onConfirm: (root: string) => void;
}
