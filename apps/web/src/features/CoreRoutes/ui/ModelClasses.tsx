import { useTranslation } from 'react-i18next';
import { CAPABILITY_CLASSES } from '@agentdeck/contracts/core/capability';
import type { CapabilityClass } from '@agentdeck/contracts/core/capability';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { failureOf, failureReason } from '@entities/CoreTask';
import { Badge } from '@shared/ui/badge';
import { ConfigWarnings } from '@shared/ui/config-warnings';
import { SelectField } from '@shared/ui/select-field';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { useSaveModelClass } from '../api/modelClassApi';
import { classEditable, writtenClassOf } from '../model/modelClass';
import {
  demotionScopes,
  SOURCE_KEY,
  sourceTone,
  type DemotionScope,
  type RouteLine,
} from '../model/routeLines';
import styles from './RoutesCard.module.scss';

interface ModelClassesProps {
  line: RouteLine;
  /** Настройка ядра — по ней видно, какие модели правятся; нет — выбор закрыт. */
  config: ConfigView | undefined;
}

const NOT_SET = '';

/**
 * Колонка «Класс» маршрута (этап 18, §5): класс способности каждой модели, откуда он взят (поставщик,
 * вы, проект, понижен обучением) и, у своей модели и сервера человека, выбор класса — его пишет
 * человек, поставщик класса такой модели не знает. «Понижен обучением»: класс остаётся, а суд делегата
 * маршрут не предлагает, причина названа. Разжалование действует в паре (проект, роль), где суд его
 * заработал: чип и причина называют пару (F-174), ответ ядра без охвата — прежнее «понижен обучением».
 * Ответ старого ядра без классов — колонка не рисуется.
 */
export function ModelClasses({ line, config }: ModelClassesProps) {
  const { t } = useTranslation();
  const P = 'coreLaunch.routes';
  const save = useSaveModelClass();
  const rows = line.classes.filter((c) => c.cls !== null);
  if (rows.length === 0) return null;
  // Пара (проект, роль) словами экрана: роль — переведённым именем роли ведения.
  const pairOf = (s: DemotionScope) =>
    t(`${P}.demotedPair`, { project: s.project, role: t(`coreLaunch.lead.role.${s.role}`) });
  const pick = (model: string) => (value: string) => {
    if (!config) return;
    save.mutate({
      view: config,
      routeId: line.id,
      modelId: model,
      cls: value === NOT_SET ? null : (value as CapabilityClass),
    });
  };
  return (
    <div className={styles.classes} data-model-classes={line.id}>
      <Typography variant="caption" color="muted" as="span">
        {t(`${P}.classColumn`)}
      </Typography>
      {rows.map(({ model, cls }) => {
        if (!cls) return null;
        const editable = classEditable(config, line.id, model);
        // Разжалование действует только в своей паре (проект, роль): чип её называет (F-174).
        const scopes = cls.source === 'learned' ? demotionScopes(cls.demoted) : [];
        const sourceText =
          scopes.length > 0
            ? t(`${P}.source.learnedIn`, { scope: scopes.map(pairOf).join(', ') })
            : t(SOURCE_KEY[cls.source]);
        return (
          <div
            key={model}
            className={styles.classRow}
            data-model-class={cls.class}
            data-class-source={cls.source}
            data-class-model={model}
          >
            <Typography variant="caption" as="span" className={styles.mono}>
              {model}
            </Typography>
            <Stack direction="row" gap="var(--spacing-xs)" align="center" wrap>
              <Badge tone="info">{t(`${P}.cls.${cls.class}`)}</Badge>
              <Badge tone={sourceTone(cls.source)}>{sourceText}</Badge>
              {cls.projects?.map((p) => (
                <Typography key={p.repoKey} variant="caption" color="muted" as="span">
                  {t(`${P}.projectClass`, { repo: p.repoKey, cls: t(`${P}.cls.${p.class}`) })}
                </Typography>
              ))}
            </Stack>
            {cls.demoted?.map(({ why, basis, project, role }, i) => {
              const text = t(basis === 'capability' ? `${P}.demotedByClass` : `${P}.demoted`, {
                why,
              });
              // Охват первым: в другом проекте или другой роли модель куски получает.
              const scoped =
                project !== undefined && role !== undefined
                  ? t(`${P}.demotedScope`, { pair: pairOf({ project, role }), text })
                  : text;
              return (
                <Typography
                  key={`${i}:${why}`}
                  variant="caption"
                  color="danger"
                  as="p"
                  data-class-demoted={basis}
                  data-class-demoted-project={project}
                  data-class-demoted-role={role}
                  className={styles.classNote}
                >
                  {scoped}
                </Typography>
              );
            })}
            {editable && (
              <div className={styles.classNote} data-class-picker={model}>
                <SelectField
                  label={t(`${P}.classPick`, { model })}
                  value={writtenClassOf(config, line.id, model) ?? NOT_SET}
                  onChange={pick(model)}
                  disabled={save.isPending}
                  options={[
                    { value: NOT_SET, label: t(`${P}.classNotSet`) },
                    ...CAPABILITY_CLASSES.map((c) => ({ value: c, label: t(`${P}.cls.${c}`) })),
                  ]}
                />
              </div>
            )}
          </div>
        );
      })}
      {save.isSuccess && <ConfigWarnings warnings={save.data.warnings} />}
      {save.isError && (
        <Typography variant="caption" color="danger" as="p" data-class-save-refused>
          {t(`${P}.classSaveFailed`, { reason: failureReason(failureOf(save.error)) })}
        </Typography>
      )}
    </div>
  );
}
