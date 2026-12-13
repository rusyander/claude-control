import { useTranslation } from 'react-i18next';
import { Button } from '@shared/ui/button';
import { Card } from '@shared/ui/card';
import { Icon } from '@shared/ui/icon';
import { SelectField } from '@shared/ui/select-field';
import { Stack } from '@shared/ui/stack';
import { TextField } from '@shared/ui/text-field';
import { Toggle } from '@shared/ui/toggle';
import { Typography } from '@shared/ui/typography';
import { CatalogPick } from './CatalogPick';
import { ProjectFolders } from './ProjectFolders';
import { connectionLabel, labelOfFree } from './inboxSources.lib';
import type { ConnectionChoice, SourceDraft } from './inboxSources.types';

const P = 'coreInbox.sources';

interface ToggleRowProps {
  label: string;
  aria: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

/** Переключатель с видимой подписью; имя для скринридера несёт и имя источника. */
function ToggleRow({ label, aria, hint, checked, onChange }: ToggleRowProps) {
  return (
    <Stack gap="var(--spacing-3xs)">
      <Stack direction="row" gap="var(--spacing-xs)" align="center">
        <Toggle size="sm" checked={checked} onCheckedChange={onChange} aria-label={aria} />
        <Typography variant="body-sm" as="span">
          {label}
        </Typography>
      </Stack>
      {hint && (
        <Typography variant="caption" color="subtle" as="p">
          {hint}
        </Typography>
      )}
    </Stack>
  );
}

interface SourceEditorProps {
  draft: SourceDraft;
  index: number;
  /** Подключения системы этого источника (полоса окна); пусто — ещё не прочитаны. */
  connections: readonly ConnectionChoice[];
  onChange: (patch: Partial<SourceDraft>) => void;
  onRemove: () => void;
}

/**
 * Карточка одного источника в окне. `data-inbox-source` — текущее имя (меняется вместе с полем),
 * `data-inbox-source-index` — место в списке: по нему карточку находит проверка, пока имя правят.
 * Подключения, названного источником, больше нет — красная строка и выбор другого (только человек:
 * окно соседнее не подставляет, P207).
 */
export function SourceEditor({ draft, index, connections, onChange, onRemove }: SourceEditorProps) {
  const { t } = useTranslation();
  const id = draft.id;
  const mine = connections.filter((c) => c.kind === draft.system);
  const current = mine.find((c) => c.id === draft.connection);
  const missing = connections.length > 0 && !current;
  const usable = Boolean(current?.usable);
  const kind = draft.system === 'gitlab' ? 'gitlab' : 'jira';
  const jqlSet = draft.jql.trim() !== '';
  const pickerBase = { kind, connId: draft.connection, usable } as const;

  const connectionOptions = mine.map((c) => ({
    value: c.id,
    label: connectionLabel(c, t(`${P}.connections.primary`)),
  }));
  if (missing)
    connectionOptions.unshift({
      value: draft.connection,
      label: t(`${P}.connectionGone`, { id: draft.connection }),
    });

  return (
    <Card padding="sm" data-inbox-source={id} data-inbox-source-index={index}>
      <Stack gap="var(--spacing-sm)">
        <Stack direction="row" gap="var(--spacing-xs)" align="center">
          <Typography variant="body-sm" weight="medium" as="h3">
            {t(`${P}.systems.${draft.system}`)}
          </Typography>
          <Stack flex={1} />
          <Toggle
            size="sm"
            checked={draft.enabled}
            onCheckedChange={(enabled) => onChange({ enabled })}
            aria-label={t(`${P}.enabled`, { id })}
          />
          <Button
            variant="ghost"
            size="sm"
            aria-label={t(`${P}.remove`, { id })}
            title={t(`${P}.remove`, { id })}
            onClick={onRemove}
            data-inbox-remove
          >
            <Icon name="trash" size={16} />
          </Button>
        </Stack>
        <Stack direction="row" gap="var(--spacing-sm)" align="start" wrap>
          <Stack flex={1} minWidth="200px">
            <TextField
              label={t(`${P}.id`)}
              value={draft.id}
              onChange={(value) => onChange({ id: value })}
              hint={t(`${P}.idHint`)}
              isMono
            />
          </Stack>
          {connectionOptions.length > 0 && (
            <Stack flex={1} minWidth="200px" data-inbox-connection={draft.connection}>
              <SelectField
                label={t(`${P}.connection`)}
                value={draft.connection}
                // Другой сайт — другие проекты и доски: выбор области начинается заново.
                onChange={(connection) =>
                  onChange({ connection, projects: [], boards: [], folders: {} })
                }
                options={connectionOptions}
              />
            </Stack>
          )}
        </Stack>
        {missing && (
          <Typography
            variant="body-sm"
            color="danger"
            as="p"
            role="alert"
            data-inbox-connection-missing
          >
            {t(`${P}.connectionMissing`, { id: draft.connection })}
          </Typography>
        )}
        <ToggleRow
          label={t(`${P}.autoQueue`, { id })}
          aria={t(`${P}.autoQueue`, { id })}
          hint={t(`${P}.autoQueueHint`)}
          checked={draft.autoQueue}
          onChange={(autoQueue) => onChange({ autoQueue })}
        />
        <CatalogPick
          {...pickerBase}
          name="projects"
          catalog="projects"
          label={t(`${P}.projects`)}
          hint={t(`${P}.projectsHint`)}
          values={draft.projects}
          onChange={(projects) => onChange({ projects })}
          max={kind === 'jira' ? 50 : 100}
          dimmed={jqlSet ? t(`${P}.jqlReplaces`) : undefined}
        />
        {kind === 'jira' && (
          <CatalogPick
            {...pickerBase}
            name="boards"
            catalog="boards"
            label={t(`${P}.boards`)}
            hint={t(`${P}.boardsHint`)}
            values={draft.boards}
            onChange={(boards) => onChange({ boards })}
            max={20}
            dimmed={jqlSet ? t(`${P}.jqlReplaces`) : undefined}
          />
        )}
        <CatalogPick
          {...pickerBase}
          name="labels"
          catalog="labels"
          label={kind === 'jira' ? t(`${P}.labels`) : t(`${P}.issueLabels`)}
          hint={t(`${P}.labelsHint`)}
          values={draft.labels}
          onChange={(labels) => onChange({ labels })}
          projects={kind === 'gitlab' ? draft.projects : undefined}
          allowFree
          normalize={labelOfFree}
          max={50}
          dimmed={jqlSet ? t(`${P}.jqlReplaces`) : undefined}
        />
        {kind === 'jira' ? (
          <>
            <ToggleRow
              label={t(`${P}.assignedToMe`, { id })}
              aria={t(`${P}.assignedToMe`, { id })}
              checked={draft.assignedToMe}
              onChange={(assignedToMe) => onChange({ assignedToMe })}
            />
            <details open={jqlSet} data-inbox-jql>
              <Typography variant="body-sm" weight="medium" as="summary">
                {t(`${P}.jql`)}
              </Typography>
              <TextField
                label={t(`${P}.jql`)}
                value={draft.jql}
                onChange={(jql) => onChange({ jql })}
                hint={t(`${P}.jqlHint`)}
                isMono
              />
            </details>
          </>
        ) : (
          <>
            <ToggleRow
              label={t(`${P}.issuesAssigned`, { id })}
              aria={t(`${P}.issuesAssigned`, { id })}
              checked={draft.assignedToMe}
              onChange={(assignedToMe) => onChange({ assignedToMe })}
            />
            <ToggleRow
              label={t(`${P}.reviewerMrs`, { id })}
              aria={t(`${P}.reviewerMrs`, { id })}
              checked={draft.reviewerMrs}
              onChange={(reviewerMrs) => onChange({ reviewerMrs })}
            />
            <ToggleRow
              label={t(`${P}.ownMrs`, { id })}
              aria={t(`${P}.ownMrs`, { id })}
              checked={draft.ownMrsWithThreads}
              onChange={(ownMrsWithThreads) => onChange({ ownMrsWithThreads })}
            />
            <ProjectFolders
              projects={draft.projects}
              folders={draft.folders}
              onChange={(folders) => onChange({ folders })}
            />
          </>
        )}
        <TextField
          label={kind === 'gitlab' ? t(`${P}.reposOther`) : t(`${P}.repos`)}
          value={draft.repos}
          onChange={(repos) => onChange({ repos })}
          hint={t(`${P}.reposHint`)}
          multiline
          rows={2}
          isMono
        />
        <TextField
          label={t(`${P}.bugLabels`)}
          value={draft.bugLabels}
          onChange={(bugLabels) => onChange({ bugLabels })}
          hint={t(`${P}.bugLabelsHint`)}
        />
      </Stack>
    </Card>
  );
}
