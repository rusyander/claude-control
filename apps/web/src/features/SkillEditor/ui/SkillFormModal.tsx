import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FieldAction } from '@shared/ui/field-action';
import { Stack } from '@shared/ui/stack';
import { Modal } from '@shared/ui/modal';
import { Button } from '@shared/ui/button';
import { TextField } from '@shared/ui/text-field';
import { Typography } from '@shared/ui/typography';
import { Icon } from '@shared/ui/icon';
import { FormWithAssistant } from '@shared/ui/form-with-assistant';
import { slugify } from '@shared/lib/slug';
import { ResourceFileTree } from '@features/ResourceFiles';
import { useResourceTemplates, useApplyTemplate } from '@entities/Resource';
import { skillApi, useRenameSkill } from '@entities/Skill';
import { SKILL_BODY_TEMPLATE_IDS, type SkillBodyTemplateId } from '../lib/skill-templates';
import { skillAssistantSpec } from '../model/skillAssistant';
import { primaryLabelKey } from './SkillFormModal.lib';
import type { SkillFormModalProps } from './SkillFormModal.types';
import styles from './SkillFormModal.module.scss';
import { toErrorMessage } from '../../../shared/api/toErrorMessage';

/**
 * Конструктор скилла.
 *
 * Скилл бывает и одним SKILL.md, и папкой с модулями по темам, поэтому вверху —
 * явный выбор: простой скилл или конструктор со структурой файлов. В режиме
 * конструктора можно выбрать заготовку структуры ещё до создания, а после —
 * собрать дерево шаблоном, помощником или руками, не выходя из окна.
 */
export function SkillFormModal({ isOpen, onOpenChange, skill }: SkillFormModalProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  // Идентификатор скилла, с которым сейчас работаем: либо переданный на правку,
  // либо выданный после создания. Появился — показываем дерево структуры.
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  // Простой скилл или конструктор со структурой. У скилла с файлами конструктор
  // включаем сразу, чтобы дерево было на виду.
  const [isBuilder, setIsBuilder] = useState(false);
  // Заготовка структуры, выбранная до создания: применяется сразу после него.
  const [templateId, setTemplateId] = useState<string | undefined>(undefined);
  // Выбранная заготовка тела SKILL.md — только для подсветки активной карточки.
  const [bodyTemplateId, setBodyTemplateId] = useState<SkillBodyTemplateId | undefined>(undefined);
  // Новое имя папки при переименовании существующего скилла.
  const [renameId, setRenameId] = useState('');

  const create = skillApi.useCreate();
  const update = skillApi.useUpdate();
  const rename = useRenameSkill();
  const templates = useResourceTemplates('skill');
  const applyTemplate = useApplyTemplate('skill', activeId ?? '');

  useEffect(() => {
    if (!isOpen) return;
    setName(skill?.name ?? '');
    setDescription(skill?.description ?? '');
    setBody(skill?.body ?? '');
    setActiveId(skill?.id);
    // У скилла с вложенными файлами конструктор открываем сразу.
    setIsBuilder(Boolean(skill && skill.files.length > 0));
    setTemplateId(undefined);
    setBodyTemplateId(undefined);
    setRenameId(skill?.id ?? '');
  }, [isOpen, skill]);

  const isPending = create.isPending || update.isPending;
  const canSave = name.trim().length > 0 && description.trim().length > 0 && !isPending;

  const handleSave = (): void => {
    const draft = { name: name.trim(), description: description.trim(), body, groupIds: [] };

    if (activeId) {
      update.mutate({ id: activeId, draft }, { onSuccess: () => onOpenChange(false) });
      return;
    }

    // После создания окно не закрываем: раскрываем дерево, чтобы собрать
    // структуру. Идентификатор совпадает со slug имени.
    create.mutate(draft, { onSuccess: () => setActiveId(slugify(draft.name)) });
  };

  // Заготовка тела заполняет поле «Инструкции» готовым каркасом. Имя скилла
  // подставляется в заголовок; если его ещё не ввели — нейтральное new-skill.
  const applyBodyTemplate = (id: SkillBodyTemplateId): void => {
    setBody(t(`skills.templates.${id}Body`, { name: name.trim() || 'new-skill' }));
    setBodyTemplateId(id);
  };

  // Переименование меняет папку скилла (его идентификатор) и переносит отметки.
  const targetId = activeId ?? skill?.id;
  const canRename =
    Boolean(skill) &&
    renameId.trim().length > 0 &&
    renameId.trim() !== targetId &&
    !rename.isPending;

  const handleRename = (): void => {
    if (!targetId) return;
    const newId = renameId.trim();
    rename.mutate(
      { id: targetId, newId },
      {
        // Папка переехала — переключаем активный id, чтобы дерево файлов и
        // последующее сохранение работали уже с новой папкой.
        onSuccess: () => setActiveId(newId),
      },
    );
  };

  // Выбранную до создания заготовку разворачиваем, когда скилл уже на диске:
  // применять её в onSuccess нельзя — мутация ещё замкнута на пустой id,
  // а верный появляется только со следующим рендером.
  useEffect(() => {
    if (!activeId || skill || !templateId) return;

    applyTemplate.mutate(templateId);
    // Разворачиваем один раз: сбрасываем выбор, чтобы эффект не повторился.
    setTemplateId(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  // Кнопка объясняет, что произойдёт: у конструктора первый шаг — создать скилл,
  // а дерево появится после.
  const primaryLabel = t(
    primaryLabelKey({ hasActiveId: Boolean(activeId), hasSkill: Boolean(skill), isBuilder }),
  );

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={skill ? `${t('common.edit')}: ${skill.name}` : t('skills.addSkill')}
      description={t('skills.liveReload')}
      size="xl"
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>
            {activeId ? t('common.close') : t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={handleSave} disabled={!canSave} isLoading={isPending}>
            {primaryLabel}
          </Button>
        </>
      }
    >
      {/* Явный выбор режима — как в правах и переменных. Пока скилл не создан:
          после создания режим уже определён его содержимым. */}
      {!activeId && (
        <div className={styles.modeTabs}>
          <button
            type="button"
            className={`${styles.modeTab} ${!isBuilder ? styles.modeTabActive : ''}`}
            aria-pressed={!isBuilder}
            onClick={() => setIsBuilder(false)}
          >
            <Icon name="file" size={20} />
            <span>
              <Typography variant="body-sm" weight="medium" as="span">
                {t('skills.modeSimple')}
              </Typography>
              <Typography variant="caption" color="subtle">
                {t('skills.modeSimpleHint')}
              </Typography>
            </span>
          </button>

          <button
            type="button"
            className={`${styles.modeTab} ${isBuilder ? styles.modeTabActive : ''}`}
            aria-pressed={isBuilder}
            onClick={() => setIsBuilder(true)}
          >
            <Icon name="skills" size={20} />
            <span>
              <Typography variant="body-sm" weight="medium" as="span">
                {t('skills.modeBuilder')}
              </Typography>
              <Typography variant="caption" color="subtle">
                {t('skills.modeBuilderHint')}
              </Typography>
            </span>
          </button>
        </div>
      )}

      <FormWithAssistant
        kind="skill"
        fields={{
          name,
          description,
          body,
          structureTemplate: templateId ?? '',
          ...(skill ? { renameTo: renameId } : {}),
        }}
        spec={skillAssistantSpec({
          created: Boolean(activeId),
          editing: Boolean(skill),
          templates: templates.data ?? [],
        })}
        loading={templates.isPending}
        onApply={(applied) => {
          if (applied.name !== undefined) setName(applied.name);
          if (applied.description !== undefined) setDescription(applied.description);
          if (applied.body !== undefined) setBody(applied.body);
          // Заготовка структуры есть только у конструктора — включаем его, как
          // сделал бы человек, прежде чем выбрать карточку.
          if (applied.structureTemplate !== undefined) {
            setIsBuilder(true);
            setTemplateId(applied.structureTemplate);
          }
          if (applied.renameTo !== undefined) setRenameId(applied.renameTo);
        }}
      >
        <Stack gap="var(--spacing-md)">
          <TextField
            label={t('skills.skillName')}
            value={name}
            onChange={setName}
            placeholder={t('skills.skillNamePlaceholder')}
            hint={t('skills.skillNameHint')}
            isMono
            autoFocus={!skill}
            // Имя — это имя папки. У существующего скилла поле заблокировано:
            // сменить папку можно отдельной кнопкой «Переименовать» ниже, которая
            // и переносит отметки. Правка этого поля создала бы новую папку.
            disabled={Boolean(activeId)}
          />

          {/* Переименование существующего скилла: меняет имя папки (его id) и
              переносит отметки. Для нового скилла не нужно — там правится само поле. */}
          {skill && (
            <Stack direction="row" align="start" gap="var(--spacing-xs)" wrap>
              <Stack flex={1} minWidth={0}>
                <TextField
                  label={t('skills.renameLabel')}
                  value={renameId}
                  onChange={setRenameId}
                  placeholder={t('skills.renamePlaceholder')}
                  hint={t('skills.renameHint')}
                  isMono
                />
              </Stack>
              <FieldAction>
                <Button onClick={handleRename} disabled={!canRename} isLoading={rename.isPending}>
                  {t('skills.rename')}
                </Button>
              </FieldAction>
            </Stack>
          )}

          <TextField
            label={t('skills.description')}
            value={description}
            onChange={setDescription}
            multiline
            rows={4}
            placeholder={t('skills.descriptionPlaceholder')}
            hint={t('skills.descriptionHint')}
          />

          {/* Библиотека заготовок тела SKILL.md: до создания простого скилла
              можно заполнить инструкции готовым каркасом. У конструктора своя
              заготовка структуры, поэтому здесь только простой режим. */}
          {!activeId && !isBuilder && (
            <Stack gap="var(--spacing-3xs)">
              <Typography variant="body-sm" weight="medium">
                {t('skills.templates.title')}
              </Typography>
              <Typography variant="caption" color="subtle">
                {t('skills.templates.hint')}
              </Typography>
              <Stack direction="row" gap="var(--spacing-2xs)" wrap>
                {SKILL_BODY_TEMPLATE_IDS.map((id) => (
                  <Button
                    key={id}
                    size="sm"
                    variant={bodyTemplateId === id ? 'primary' : 'ghost'}
                    onClick={() => applyBodyTemplate(id)}
                  >
                    {t(`skills.templates.${id}Title`)}
                  </Button>
                ))}
              </Stack>
            </Stack>
          )}

          <TextField
            label={t('skills.skillBody')}
            value={body}
            onChange={setBody}
            multiline
            rows={isBuilder ? 8 : 12}
            hint={t('skills.skillBodyHint')}
          />

          {/* Причину — в форму: занятое имя объясняется здесь, а не только тостом. */}
          {(create.isError || update.isError) && (
            <Typography variant="body-sm" color="danger">
              {toErrorMessage(create.error ?? update.error ?? t('errors.saveFailed'))}
            </Typography>
          )}

          {/* Конструктор до создания: выбор заготовки структуры. Разворачивается
              она сразу после того, как скилл появится на диске. */}
          {isBuilder && !activeId && (
            <Stack gap="var(--spacing-3xs)" className={styles.structure}>
              <Typography variant="body-sm" weight="medium">
                {t('skills.pickTemplate')}
              </Typography>
              <Typography variant="caption" color="subtle">
                {t('skills.pickTemplateHint')}
              </Typography>

              <Stack gap="var(--spacing-2xs)">
                {templates.data?.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    className={`${styles.template} ${templateId === template.id ? styles.templateActive : ''}`}
                    aria-pressed={templateId === template.id}
                    data-skill-template={template.id}
                    onClick={() =>
                      setTemplateId((current) =>
                        current === template.id ? undefined : template.id,
                      )
                    }
                  >
                    <Stack gap="var(--spacing-3xs)">
                      <Stack direction="row" align="center" gap="var(--spacing-2xs)" wrap>
                        <Typography variant="body-sm" weight="medium" as="span">
                          {t(`resourceTemplate.${template.id}.title`, {
                            defaultValue: template.title,
                          })}
                        </Typography>
                        <Typography variant="caption" color="subtle" as="span">
                          {template.paths.join(', ')}
                        </Typography>
                      </Stack>
                      <Typography variant="caption" color="muted">
                        {t(`resourceTemplate.${template.id}.description`, {
                          defaultValue: template.description,
                        })}
                      </Typography>
                    </Stack>
                  </button>
                ))}
              </Stack>
            </Stack>
          )}

          {/* Структура файлов — дерево со всем: шаблоны, помощник, правка,
              создание. Появляется, когда у скилла есть папка на диске. */}
          {activeId && (
            <Stack gap="var(--spacing-3xs)" className={styles.structure}>
              <Typography variant="body-sm" weight="medium">
                {t('skills.structureTitle')}
              </Typography>
              <Typography variant="caption" color="subtle">
                {t('skills.structureHint')}
              </Typography>
              <ResourceFileTree kind="skill" id={activeId} />
            </Stack>
          )}
        </Stack>
      </FormWithAssistant>
    </Modal>
  );
}
