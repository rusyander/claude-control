import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import styles from './field-action.module.scss';
import type { FieldActionProps } from './field-action.types';

/**
 * Кнопка в одной строке с полем (`TextField`, `SelectField`).
 *
 * Строка с `align="end"` равняла кнопку по низу обёртки поля, а у обёртки под
 * самим полем стоят подсказка или ошибка — кнопка «висела» ниже поля на их
 * высоту. Здесь кнопка встаёт на уровень самого поля: сверху невидимая подпись
 * той же высоты, что и настоящая у поля, под ней кнопка по центру коробки поля.
 * Строку при этом выравнивают `align="start"`, а не `end`.
 */
export function FieldAction({ children }: FieldActionProps) {
  return (
    <Stack gap="var(--spacing-2xs)">
      <Typography variant="body-sm" weight="medium" as="span" aria-hidden="true">
        &nbsp;
      </Typography>
      <Stack direction="row" align="center" gap="var(--spacing-xs)" wrap className={styles.slot}>
        {children}
      </Stack>
    </Stack>
  );
}
