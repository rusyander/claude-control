import { useTranslation } from 'react-i18next';
import { Button } from '@shared/ui/button';
import { MultiPick, type MultiPickTexts } from '@shared/ui/multi-pick';
import { SearchField } from '@shared/ui/search-field';
import { Typography } from '@shared/ui/typography';
import { INBOX_SEARCH_LIMITS } from '../../model/boardSearch';
import { isActive } from '../../model/inboxFilter';
import type { AssigneePick } from '../../model/inboxFilter.types';
import type { AreaValue, LabelClass } from '../../model/inboxTicket.types';
import styles from './InboxFilter.module.scss';
import type { InboxFilterProps } from './InboxFilter.types';
import { useSearchText } from './useSearchText';

/** «Служебная» — только скрытая с плитки метка; метка-область на плитке видна чипом области. */
const visible = (cls: LabelClass) => cls === 'shown' || cls === 'area';

const F = 'coreBoard.inbox.filter';

/** Источники со своим словом в справочнике; прочие (свой источник) — как названы. */
const SYSTEM_IDS: Readonly<Record<string, true>> = {
  jira: true,
  gitlab: true,
  tests: true,
  telegram: true,
  manual: true,
  chat: true,
};

/** Тип-псевдоним фильтра: «дефект» (тип или метка) и «MR на ревью» — слова панели, не источника. */
const PSEUDO_TYPES: Readonly<Record<string, string>> = { '@defect': 'defect', '@mr': 'mr' };

/**
 * Фильтр колонки «Входящие» (A5): поиск, источник, проект, тип, исполнители, авторы, метки,
 * области, сброс и «показано N из M». Сужает только «Входящие»; выбор живёт в адресе (`inq`,
 * `insource`, …) — перезагрузка и ссылка его сохраняют. Метки, скрытые с карточек, предлагаются
 * тоже — с пометкой «служебная». Везде выбор множественный: внутри измерения ИЛИ.
 */
export function InboxFilter({
  filter,
  facets,
  shown,
  total,
  areaName,
  onChange,
  onReset,
}: InboxFilterProps) {
  const { t } = useTranslation();
  const [text, setText] = useSearchText(filter.q, (q) => onChange({ q }));
  const active = isActive(filter) || text.trim() !== '';
  const texts: MultiPickTexts = {
    choose: t(`${F}.pick.choose`),
    search: t(`${F}.pick.search`),
    empty: t(`${F}.pick.empty`),
    loading: t(`${F}.pick.loading`),
    retry: t(`${F}.pick.retry`),
    none: t(`${F}.pick.none`),
    add: (value) => value,
    remove: (label) => t(`${F}.pick.remove`, { label }),
  };
  const system = (id: string) => (id in SYSTEM_IDS ? t(`${F}.system.${id}`) : id);
  const sourceOptions = facets.sources.map((o) => ({
    value: o.value,
    label: t(`${F}.option`, { name: system(o.value), count: o.count }),
  }));
  // «Jira · PROJ» только когда проекты двух систем рядом — иначе приставка ничего не различает.
  const systems = new Set(facets.projects.map((o) => o.value.slice(0, o.value.indexOf(':'))));
  const projectOptions = facets.projects.map((o) => {
    const cut = o.value.indexOf(':');
    const project = o.value.slice(cut + 1);
    const name = systems.size > 1 ? `${system(o.value.slice(0, cut))} · ${project}` : project;
    return { value: o.value, label: t(`${F}.option`, { name, count: o.count }) };
  });
  const typeOptions = facets.types.map((o) => ({
    value: o.value,
    label: t(`${F}.option`, {
      name: o.value in PSEUDO_TYPES ? t(`${F}.${PSEUDO_TYPES[o.value]}`) : o.value,
      count: o.count,
    }),
  }));
  const labelOptions = facets.labels.map((o) => ({
    value: o.value,
    label: t(visible(o.cls) ? `${F}.option` : `${F}.service`, { name: o.value, count: o.count }),
  }));
  const areaOptions = facets.areas.map((o) => ({
    value: o.value,
    label: t(`${F}.option`, { name: areaName(o.value), count: o.count }),
  }));
  const assigneeOptions = [
    {
      value: 'none',
      label: t(`${F}.option`, { name: t(`${F}.unassigned`), count: facets.unassigned }),
    },
    ...facets.assignees.map((o) => ({
      value: `p:${o.value}`,
      label: t(`${F}.option`, { name: o.value, count: o.count }),
    })),
  ];
  const authorOptions = facets.authors.map((o) => ({
    value: `p:${o.value}`,
    label: t(`${F}.option`, { name: o.value, count: o.count }),
  }));

  return (
    <div
      className={styles.row}
      role="group"
      aria-label={t(`${F}.label`)}
      data-inbox-filter
      data-inbox-filter-active={active || undefined}
    >
      <div className={styles.search} data-inbox-filter-search>
        <SearchField
          value={text}
          onChange={setText}
          label={t(`${F}.search`)}
          placeholder={t(`${F}.searchPlaceholder`)}
          maxLength={INBOX_SEARCH_LIMITS.text}
        />
      </div>
      <div className={styles.pick} data-inbox-filter-sources>
        <MultiPick
          name="inbox-sources"
          label={t(`${F}.sources`)}
          values={filter.sources}
          onChange={(sources) => onChange({ sources })}
          options={sourceOptions}
          texts={texts}
        />
      </div>
      <div className={styles.pick} data-inbox-filter-projects>
        <MultiPick
          name="inbox-projects"
          label={t(`${F}.projects`)}
          values={filter.projects}
          onChange={(projects) => onChange({ projects })}
          options={projectOptions}
          texts={texts}
        />
      </div>
      <div className={styles.pick} data-inbox-filter-types>
        <MultiPick
          name="inbox-types"
          label={t(`${F}.types`)}
          values={filter.types}
          onChange={(types) => onChange({ types })}
          options={typeOptions}
          texts={texts}
        />
      </div>
      <div className={styles.pick} data-inbox-filter-assignee>
        <MultiPick
          name="inbox-assignees"
          label={t(`${F}.assignee`)}
          values={filter.assignees}
          onChange={(assignees) => onChange({ assignees: assignees as AssigneePick[] })}
          options={assigneeOptions}
          texts={texts}
        />
      </div>
      <div className={styles.pick} data-inbox-filter-author>
        <MultiPick
          name="inbox-authors"
          label={t(`${F}.author`)}
          values={filter.authors.map((a) => `p:${a}`)}
          onChange={(authors) => onChange({ authors: authors.map((a) => a.slice(2)) })}
          options={authorOptions}
          texts={texts}
        />
      </div>
      <div className={styles.pick} data-inbox-filter-labels>
        <MultiPick
          name="inbox-labels"
          label={t(`${F}.labels`)}
          values={filter.labels}
          onChange={(labels) => onChange({ labels })}
          options={labelOptions}
          texts={texts}
        />
      </div>
      <div className={styles.pick} data-inbox-filter-areas>
        <MultiPick
          name="inbox-areas"
          label={t(`${F}.areas`)}
          values={filter.areas}
          onChange={(areas) => onChange({ areas: areas as AreaValue[] })}
          options={areaOptions}
          texts={texts}
        />
      </div>
      <div className={styles.tail}>
        <Typography
          variant="caption"
          color="subtle"
          as="span"
          role="status"
          aria-live="polite"
          data-inbox-filter-count={shown}
        >
          {t(`${F}.shown`, { shown, total })}
        </Typography>
        <Button
          variant="secondary"
          size="sm"
          disabled={!active}
          onClick={() => {
            setText('');
            onReset();
          }}
          data-inbox-filter-reset
        >
          {t(`${F}.reset`)}
        </Button>
      </div>
    </div>
  );
}
