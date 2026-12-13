import { useTranslation } from 'react-i18next';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import { usePlatformRunPlan } from '@entities/Platform';
import { MODEL_OPTIONS, EFFORT_LEVELS, modelLabel } from '@shared/lib/chat-model';
import type { ChatModelPickerProps } from './ChatModelPicker.types';
import { LocalMcpPicker } from './LocalMcpPicker/LocalMcpPicker';
import styles from './ChatModelPicker.module.scss';
import {
  modelSelectOptions,
  platformRunChoice,
  withCurrentValue,
  platformModelCaption,
  platformRefusalCaption,
  platformBypassCaption,
  platformLayersCaption,
  isLocalRoute,
  routeKey,
} from '../../../shared/lib/chat-model';

/**
 * Выбор модели и глубины продумывания для ТЕКУЩЕГО чата. Пустое значение —
 * «как в настройках» (глобальный дефолт). Выбор конкретного значения — локальный
 * оверрайд этого чата, глобальные настройки он не меняет. Значения хранит
 * страница чата (per-chat), сюда приходят готовыми пропсами.
 *
 * Намеренно нативные select: компактно в шапке, правильно работают с клавиатурой
 * и экранными дикторами, и их не нужно чинить при обновлении браузера.
 */

export function ChatModelPicker({
  model,
  effort,
  defaultModel,
  defaultEffort,
  models,
  cli,
  consumer = 'chat',
  projectPath,
  onModelChange,
  onEffortChange,
}: ChatModelPickerProps) {
  const { t } = useTranslation();
  // Чем прогон пойдёт НА САМОМ ДЕЛЕ (Т6). Через контур выбор человека — просьба,
  // а не решение: имя вендора контур не знает и получил бы 403, поэтому оно
  // переводится картой соответствия, а усилие не отправляется вовсе. Показать
  // выбранное как действующее значило бы соврать ровно в том месте, куда человек
  // смотрит перед отправкой сообщения. Считается ТОЙ ЖЕ функцией, что на
  // сервере, — второй расчёт разошёлся бы с первым молча.
  const plan = usePlatformRunPlan(consumer, projectPath ?? '');
  const routed = plan.data?.routed === true ? plan.data : undefined;
  // Спрашиваем тем же, с чем уйдёт запрос: пустой выбор чата — это модель из
  // настроек, а не пустота (ревью Т13).
  const choice = routed ? platformRunChoice(routed.rules, model, defaultModel) : undefined;
  // Контур локальной модели называется своими словами, не «контуром» (L6).
  const localRoute = isLocalRoute(routed);
  const caption =
    routed && choice ? platformModelCaption(routed.title, choice, localRoute) : undefined;
  // Снятые нами слои (Т8) — здесь же и по той же причине: «агент не читает мои
  // правила» выглядит поломкой агента, пока человек не увидит, что это его
  // собственная галочка на карточке контура. Сказать надо ДО отправки
  // сообщения, а не объяснять постфактум.
  const layers = platformLayersCaption(routed?.layers, routed?.localMcp, localRoute);
  const refusal = platformRefusalCaption(plan.data);
  // «По возможности» без шлюза или ключа: уход мимо контура назван до отправки
  // (решение по контуру №4) — молча данные в облако вендора не уезжают.
  const bypass = platformBypassCaption(plan.data);

  // Разговор другого CLI (W3-17a): алиасы Claude ему чужие — только «по умолчанию» и его каталог.
  const claude = !cli || cli === 'claude';
  // Как подписать пункт «по умолчанию»: показываем, что именно придёт из настроек.
  const ownDefault = claude ? t('chat.modelClaudeDefault') : t('chat.modelCliDefault');
  const defaultModelName = defaultModel ? modelLabel(defaultModel) : ownDefault;
  const defaultEffortName = defaultEffort
    ? t(`chat.effort_${defaultEffort}`)
    : t('chat.effortAuto');
  const effortName = (level: string): string =>
    level ? t(`chat.effort_${level}`) : t('chat.fromSettings', { value: defaultEffortName });

  // Алиасы + конкретные модели каталога; выбранное значение остаётся в списке,
  // даже если каталог не скачался.
  const modelOptions = withCurrentValue(
    modelSelectOptions(
      models ?? [],
      claude ? MODEL_OPTIONS : [''],
      (value) => (value ? modelLabel(value) : t('chat.fromSettings', { value: defaultModelName })),
      model,
    ),
    model,
  );

  // Через контур выбор ЗАПЕРТ и показывает то, что уедет: модель решает контур, а
  // список моделей вендора рядом с подписью «через контур: Qwen» заставлял
  // человека сверять две строки и гадать, какая из них правда (владелец,
  // 14.09.2026). Сохранённый выбор чата не стирается — выключенный контур
  // возвращает его как был. Один пункт в заблокированном select, а не текст:
  // место и порядок в шапке остаются теми же, и диктор читает то же поле.
  // Claude уведён на локальную модель: ответит она, и шапка говорит это, а не «Opus».
  const local = routed ? undefined : plan.data?.local;
  const locked = routed && choice;
  const lockedTitle = routed
    ? t(routeKey('chat.platformLocked', localRoute), { title: routed.title })
    : undefined;
  const lockedModel = choice?.model || t('chat.platformModelNone');
  const lockedEffort = routed?.effort ? effortName(effort) : t('chat.platformEffortOff');

  return (
    // Подписи контура узкой колонкой под выбором: во всю ширину они растягивали
    // блок, и соседние кнопки шапки уезжали на отдельную строку.
    <Stack gap="var(--spacing-3xs)" className={styles.picker}>
      <Stack direction="row" align="center" gap="var(--spacing-3xs)">
        {locked && (
          <>
            <select
              className={styles.select}
              value="locked"
              disabled
              aria-label={t('chat.model')}
              title={lockedTitle}
            >
              <option value="locked">{lockedModel}</option>
            </select>
            <select
              className={styles.select}
              value="locked"
              disabled
              aria-label={t('chat.effort')}
              title={lockedTitle}
            >
              <option value="locked">{lockedEffort}</option>
            </select>
          </>
        )}

        {!locked && (
          <>
            {local ? (
              <select
                className={styles.select}
                value="local"
                disabled
                aria-label={t('chat.model')}
                title={t('chat.localLocked', { title: local.title })}
              >
                <option value="local">{local.title}</option>
              </select>
            ) : (
              <select
                className={styles.select}
                value={model}
                onChange={(event) => onModelChange(event.target.value)}
                aria-label={t('chat.model')}
                title={t('chat.modelHint')}
              >
                {modelOptions.map((option) => (
                  <option key={option.value || 'default'} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}

            <select
              className={styles.select}
              value={effort}
              onChange={(event) => onEffortChange(event.target.value)}
              aria-label={t('chat.effort')}
              title={t('chat.effortHint')}
            >
              {EFFORT_LEVELS.map((level) => (
                <option key={level || 'default'} value={level}>
                  {effortName(level)}
                </option>
              ))}
            </select>
          </>
        )}
      </Stack>

      {/* Подпись появляется ТОЛЬКО когда прогон идёт через контур: в обычном
          разговоре она была бы шумом, а здесь — единственное место, где видно,
          что выбранное имя по дороге заменят. Живой областью, потому что она
          меняется от выбора модели рядом: незрячий человек иначе узнавал бы о
          подмене ниоткуда. */}
      {caption && (
        <Typography
          variant="caption"
          color={caption.warn ? 'warning' : 'muted'}
          as="span"
          role="status"
          aria-live="polite"
        >
          {t(caption.key, caption.params)}
        </Typography>
      )}

      {local && (
        <Typography variant="caption" color="muted" as="span" role="status" aria-live="polite">
          {t('chat.localCaption', { title: local.title })}
        </Typography>
      )}

      {refusal && (
        <Typography variant="caption" color="warning" as="span" role="status" aria-live="polite">
          {t(refusal.key, {
            title: refusal.params.title,
            reason: t(`chat.platformRefusedReason.${refusal.params.reason}`, {
              setting: refusal.params.setting,
            }),
            fix: t(`chat.platformRefusedFix.${refusal.params.reason}`),
          })}
        </Typography>
      )}

      {bypass && (
        <Typography variant="caption" color="warning" as="span" role="status" aria-live="polite">
          {t(bypass.key, {
            title: bypass.params.title,
            reason: t(`chat.platformRefusedReason.${bypass.params.reason}`, {
              setting: bypass.params.setting,
            }),
            fix: t(`chat.platformRefusedFix.${bypass.params.reason}`),
          })}
        </Typography>
      )}

      {layers && routed && (
        <Typography variant="caption" color="muted" as="span" role="status" aria-live="polite">
          {t(layers.key, {
            title: routed.title,
            // Разделитель — точка, а не запятая: в названии самого слоя запятые
            // уже есть («личные правила, хуки и права»), и перечисление через
            // запятую читалось бы как шесть слоёв вместо трёх.
            list: layers.dropped.map((id) => t(`platform.layerTitle.${id}`)).join(' · '),
          })}
          {layers.picked.length > 0 &&
            ` ${t('chat.localMcp.pickedCaption', { list: layers.picked.join(', ') })}`}
        </Typography>
      )}

      {/* Локальный прогон с облегчённым набором: MCP-серверы берутся по выбору человека (L4). */}
      {routed?.localMcp && projectPath && (
        <LocalMcpPicker project={projectPath} picked={routed.localMcp.picked} />
      )}

      {routed && !routed.effort && (
        <Typography variant="caption" color="muted" as="span">
          {t(routeKey('chat.platformNoEffort', localRoute), { title: routed.title })}
        </Typography>
      )}
    </Stack>
  );
}
