import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnectionCatalog, type CatalogKind, type CatalogName } from '@entities/Integration';
import { MultiPick } from '@shared/ui/multi-pick';

const P = 'coreInbox.sources';

interface CatalogPickProps {
  kind: CatalogKind;
  connId: string;
  catalog: CatalogName;
  label: string;
  hint?: string;
  values: readonly string[];
  onChange: (values: string[]) => void;
  /** Метки GitLab — из выбранных проектов. */
  projects?: readonly string[];
  /** Подключение включено и с ключом; иначе список не запрашивается. */
  usable: boolean;
  allowFree?: boolean;
  normalize?: (value: string) => string | null;
  max?: number;
  dimmed?: string;
  name: string;
}

/**
 * Выбор из каталога подключения (проекты, доски, метки): список тянется, только когда окно выбора
 * открыто; обрезанный по потолку — поиск уходит в систему (`?q=`) с задержкой, чтобы не спрашивать
 * на каждую букву. Причина непрочитанного — код сервера словами окна, с «Повторить».
 */
export function CatalogPick(props: CatalogPickProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(typed), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  const base = useConnectionCatalog(
    props.kind,
    props.connId,
    props.catalog,
    { projects: props.projects },
    open && props.usable,
  );
  // Поиск в системе — только когда полный список не пришёл (обрезан по потолку).
  const searching = Boolean(base.data?.truncated && q.trim());
  const found = useConnectionCatalog(
    props.kind,
    props.connId,
    props.catalog,
    { q, projects: props.projects },
    open && props.usable && searching,
  );
  const reply = searching ? found : base;
  const items = reply.data?.items ?? [];
  const problemKey = (): string | undefined => {
    if (!props.usable) return 'unusable';
    if (reply.data?.problem) return reply.data.problem.code;
    return reply.isError ? 'failed' : undefined;
  };
  const key = problemKey();
  const problem = key ? t(`${P}.catalogProblems.${key}`) : undefined;

  return (
    <MultiPick
      name={props.name}
      label={props.label}
      hint={props.hint}
      values={props.values}
      onChange={props.onChange}
      options={items.map((item) => ({
        value: item.id,
        label: item.name && item.name !== item.id ? `${item.id} — ${item.name}` : item.id,
      }))}
      loading={props.usable && reply.isFetching && items.length === 0}
      problem={problem}
      onRetry={props.usable ? () => void reply.refetch() : undefined}
      truncated={reply.data?.truncated ? t(`${P}.pick.truncated`) : undefined}
      allowFree={props.allowFree}
      normalize={props.normalize}
      max={props.max}
      dimmed={props.dimmed}
      onOpenChange={setOpen}
      onQueryChange={setTyped}
      texts={{
        choose: t(`${P}.pick.choose`),
        search: t(`${P}.pick.search`),
        empty: t(`${P}.pick.empty`),
        loading: t(`${P}.pick.loading`),
        retry: t(`${P}.pick.retry`),
        none: t(`${P}.pick.none`),
        add: (value) => t(`${P}.pick.add`, { value }),
        remove: (label) => t(`${P}.pick.remove`, { label }),
      }}
    />
  );
}
