import type { TFunction } from 'i18next';
import type { ReasonPart, ReasonView } from '../../model/entryReason';

const R = 'coreBoard.inbox.reason';

/** Часть причины словами панели; неизвестная проза ядра — как есть (её не перевести). */
export function reasonPartText(part: ReasonPart, t: TFunction): string {
  switch (part.kind) {
    case 'no-repo':
      return t(`${R}.noRepo`, { project: part.project });
    case 'changed':
      return t(`${R}.changed`);
    case 'changed-queued':
      return t(`${R}.changedQueued`);
    case 'raw':
      return part.text;
  }
}

/** Причина одной строкой: части через « · ». */
export function reasonText(view: ReasonView, t: TFunction): string {
  return view.parts.map((p) => reasonPartText(p, t)).join(' · ');
}
