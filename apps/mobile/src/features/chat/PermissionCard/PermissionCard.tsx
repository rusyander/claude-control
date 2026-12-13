import { useState } from 'react';
import { Text, View } from 'react-native';
import { Button, Mono, Row, Title } from '../../../shared/ui';
import { space } from '../../../shared/config/theme';
import { useT } from '../../../shared/config/i18n';
import { decidePermission, type PendingPermission } from '../../../shared/lib/runs';
import { visibleControls } from '@agentdeck/contracts/visible-controls';
import { corePermitQuestion, decideCorePermit } from '../../../entities/core-task';
import { styles } from './PermissionCard.styles';

/**
 * Запрос агента на разрешение. Ради этой карточки телефон и нужен: работа стоит,
 * пока человек не ответит, а человек в этот момент не за столом.
 *
 * Вход инструмента показывается как есть, без сокращений и красивого разбора:
 * решение «пускать ли» принимается по тому, ЧТО именно будет сделано, и любая
 * попытка это упростить кончилась бы разрешением вслепую.
 *
 * Вопрос права задачи ядра («Вопрос ядра») — текстом вопроса ядра, а ответ уходит ядру
 * подписанными командами (`decideCorePermit`): маршрут прогона панели его отвергает. Карточку
 * снимает ответ, записанный ядром (событие `permissionResolved`), а не нажатие.
 */
export function PermissionCard({
  chatId,
  permission,
}: {
  chatId: string;
  permission: PendingPermission;
}) {
  const t = useT();
  const [busy, setBusy] = useState<'allow' | 'deny' | undefined>();
  const [failed, setFailed] = useState('');
  const core = permission.core;

  const decide = (behavior: 'allow' | 'deny') => {
    setBusy(behavior);
    setFailed('');
    const sent = core
      ? decideCorePermit(t, core, behavior).then((outcome) => {
          if (!outcome.ok) setFailed(outcome.message ?? t.chat.permissionFailed);
        })
      : decidePermission(chatId, permission.toolUseId, behavior);
    void sent
      .catch((error: unknown) =>
        setFailed(error instanceof Error ? error.message : t.chat.permissionFailed),
      )
      .finally(() => setBusy(undefined));
  };

  return (
    <View style={styles.card}>
      <Title>{core ? t.coreTask.permitBadge : t.chat.permission}</Title>
      {core ? (
        <>
          <Text style={styles.question}>{corePermitQuestion(permission.input)}</Text>
          <Text style={styles.hint}>{t.coreTask.permitHint}</Text>
        </>
      ) : (
        <>
          <Mono style={styles.tool}>{permission.toolName}</Mono>
          <Mono numberOfLines={12}>
            {visibleControls(JSON.stringify(permission.input, null, 2))}
          </Mono>
        </>
      )}
      {failed ? <Mono style={styles.failed}>{failed}</Mono> : null}
      <Row gap={space.sm}>
        <Button
          title={t.chat.allow}
          tone="accent"
          onPress={() => decide('allow')}
          busy={busy === 'allow'}
          disabled={Boolean(busy)}
          style={styles.grow}
        />
        <Button
          title={t.chat.deny}
          tone="danger"
          onPress={() => decide('deny')}
          busy={busy === 'deny'}
          disabled={Boolean(busy)}
          style={styles.grow}
        />
      </Row>
    </View>
  );
}
