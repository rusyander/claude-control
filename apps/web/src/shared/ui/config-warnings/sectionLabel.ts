/**
 * Разделы настройки ядра, которые запись может назвать в предупреждении (`ConfigWidening.section`):
 * ключи документа настройки и `*` — вся настройка (прежний файл не прочитан). Каждому — подпись в
 * `coreLaunch.lead.sections` (ru и en); неизвестный раздел показывается как есть.
 */
export const CONFIG_SECTION_IDS = [
  'v',
  'routes',
  'readAllow',
  'grantRequired',
  'forgePoll',
  'queue',
  'humanPoints',
  'trustedRepos',
  'cliPaths',
  'mcpPicks',
  'economy',
  'lead',
  'board',
  'inbox',
  'telegram',
  'proof',
  'workVolume',
  '*',
] as const;

const KNOWN: ReadonlySet<string> = new Set(CONFIG_SECTION_IDS);

/** Ключ подписи раздела: `*` в ключ i18n не годится. */
const keyOf = (id: string): string => (id === '*' ? 'whole' : id);

/** Подпись раздела человеку; раздел, которого нет в списке, — его собственный id. */
export function sectionLabel(t: (key: string) => string, id: string): string {
  return KNOWN.has(id) ? t(`coreLaunch.lead.sections.${keyOf(id)}`) : id;
}
