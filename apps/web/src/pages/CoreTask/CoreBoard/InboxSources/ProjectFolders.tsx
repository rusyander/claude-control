import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjects } from '@entities/Project';
import { SelectField } from '@shared/ui/select-field';
import { Stack } from '@shared/ui/stack';
import { TextField } from '@shared/ui/text-field';

const P = 'coreInbox.sources';
const OTHER = '\u0000other';

interface ProjectFoldersProps {
  /** Выбранные проекты GitLab. */
  projects: readonly string[];
  folders: Record<string, string>;
  onChange: (folders: Record<string, string>) => void;
}

/**
 * «Локальная папка» каждого выбранного проекта GitLab: проект панели из списка или «Другая
 * папка…» — путь руками. Без папки задача этого проекта встанет с причиной «нет локального
 * репозитория» (как без строки в «Репозиториях»).
 */
export function ProjectFolders({ projects, folders, onChange }: ProjectFoldersProps) {
  const { t } = useTranslation();
  const registered = useProjects().data ?? [];
  const [other, setOther] = useState<ReadonlySet<string>>(() => new Set());
  if (projects.length === 0) return null;

  const known = new Set(registered.map((p) => p.path));
  const set = (project: string, folder: string) => onChange({ ...folders, [project]: folder });

  return (
    <Stack gap="var(--spacing-xs)" data-inbox-folders>
      {projects.map((project) => {
        const folder = folders[project] ?? '';
        const typed = other.has(project) || (folder !== '' && !known.has(folder));
        return (
          <Stack key={project} gap="var(--spacing-2xs)" data-inbox-folder={project}>
            <SelectField
              label={t(`${P}.folder`, { project })}
              value={typed ? OTHER : folder}
              onChange={(value) => {
                const next = new Set(other);
                if (value === OTHER) next.add(project);
                else next.delete(project);
                setOther(next);
                set(project, value === OTHER ? folder : value);
              }}
              options={[
                { value: '', label: t(`${P}.folderNone`) },
                ...registered.map((p) => ({ value: p.path, label: `${p.name} — ${p.path}` })),
                { value: OTHER, label: t(`${P}.folderOther`) },
              ]}
            />
            {typed && (
              <TextField
                label={t(`${P}.folderPath`, { project })}
                value={folder}
                onChange={(value) => set(project, value)}
                isMono
              />
            )}
          </Stack>
        );
      })}
    </Stack>
  );
}
