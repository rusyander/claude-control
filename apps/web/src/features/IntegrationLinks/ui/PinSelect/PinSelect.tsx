import { useTranslation } from 'react-i18next';
import type { IntegrationConnection } from '@agentdeck/contracts';
import { SelectField } from '@shared/ui/select-field';
import { pinOptions, type PinField } from '../../model/linkPins';

interface PinSelectProps {
  field: PinField;
  connections: readonly IntegrationConnection[];
  value: string | undefined;
  onChange: (id: string) => void;
}

/**
 * «Подключение» привязки (P207). Рисуется, только когда выбирать есть из чего: два сайта одной
 * системы или закрепление на подключении, которого уже нет (тогда оно видно с пометкой).
 */
export function PinSelect({ field, connections, value, onChange }: PinSelectProps) {
  const { t } = useTranslation();
  const options = pinOptions(connections, field, value, (id) =>
    t('integrations.links.pin.missing', { id }),
  );
  if (options.length === 0) return null;
  return (
    <div data-link-pin={field}>
      <SelectField
        label={t(`integrations.links.pin.${field}`)}
        value={value ?? ''}
        onChange={onChange}
        hint={t('integrations.links.pin.hint')}
        options={[{ value: '', label: t('integrations.links.pin.auto') }, ...options]}
      />
    </div>
  );
}
