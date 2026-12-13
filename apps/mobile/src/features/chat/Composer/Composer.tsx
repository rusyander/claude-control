import { useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { useQuery } from '@tanstack/react-query';
import type { ModelCatalogResponse } from '@agentdeck/contracts';
import { isSupportedUpload } from '@agentdeck/contracts/uploads';
import { api } from '../../../shared/api/client';
import type { Upload } from '../../../shared/lib/runs';
import { useVoice } from '../../../shared/lib/voice';
import { useT } from '../../../shared/config/i18n';
import { Field, Icon, Mono, Row } from '../../../shared/ui';
import { colors, space } from '../../../shared/config/theme';
import { runPlanConsumer, runPlanView } from '../../../entities/platform/api';
import { useChats } from '../../../entities/chat/api';
import type { ImageModeState } from '../useImageMode';
import { shownAutoMode } from '../../../entities/chat/shownAutoMode';
import { useChatAutoMode } from '../../../entities/chat/useChatAutoMode';
import { usePlatformRunPlan } from '../../../entities/platform/usePlatformRunPlan';
import { EFFORTS } from './Composer.constants';
import { composerModels } from './composerModels';
import type { ComposerValue } from './Composer.types';
import { styles } from './Composer.styles';
import { Toggle } from './Toggle/Toggle';
import { Chip } from './Chip/Chip';

export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  isRunning,
  busy,
  image,
  chatId,
  sessionId,
}: {
  value: ComposerValue;
  onChange: (next: ComposerValue) => void;
  onSend: () => void;
  onStop: () => void;
  isRunning: boolean;
  busy?: boolean;
  /** Режим «Картинка» (Т9). Пусто — только сообщения. */
  image?: ImageModeState;
  /** Этот разговор: по нему решается, каким потребителем спрашивать маршрут. */
  chatId: string;
  /** Настоящий id разговора, когда он уже известен: выбор авторежима записан и под ним. */
  sessionId?: string | undefined;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [refused, setRefused] = useState('');
  const autoModeView = useChatAutoMode(chatId, sessionId);
  const autoMode = shownAutoMode(value.autoApprove, autoModeView.data);
  const catalog = useQuery({
    queryKey: ['models'],
    queryFn: () => api.get<ModelCatalogResponse>('/models'),
    staleTime: 10 * 60_000,
    enabled: open,
  });

  const models = composerModels(catalog.data?.models ?? [], value.model);

  // Чем прогон пойдёт НА САМОМ ДЕЛЕ (Т6/Т8) — как шапка чата панели: через
  // контур выбор модели — просьба, а не решение, усилие может не отправляться, а
  // наши слои сняты галочкой на карточке контура. Сказать это надо ДО отправки.
  // Потребитель — не константа: ребёнок разделения идёт «Группами», и сервер
  // маршрутизирует его именно так (ревью Т13).
  const chats = useChats();
  const runPlan = usePlatformRunPlan(runPlanConsumer(chats.data, chatId));
  const plan = runPlanView(runPlan.data, value, t.composer);
  const imageMode = image?.mode === 'image';

  const toggleOptions = (): void => {
    // Открытие настроек — момент, когда план точно нужен свежим: дальше человек
    // выбирает модель или режим, а контур могли выключить час назад.
    if (!open) {
      void runPlan.refetch();
      image?.refresh();
    }
    setOpen((state) => !state);
  };

  // Что было набрано руками до нажатия на микрофон: распознанное дописывается к
  // этому, иначе каждый промежуточный результат стирал бы предыдущий текст.
  const typed = useRef('');
  const voice = useVoice((heard) =>
    onChange({ ...value, text: typed.current ? `${typed.current} ${heard}` : heard }),
  );
  const toggleVoice = (): void => {
    if (!voice.listening) typed.current = value.text.trim();
    voice.toggle();
  };

  /**
   * Вложение с телефона — это снимок экрана или фотография; ничего другого
   * отсюда не прикладывают. Base64 просим у самого выбора файлов: читать его
   * потом было бы нечем — файловой системы у приложения нет.
   */
  const attach = async (): Promise<void> => {
    setRefused('');
    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      base64: true,
      quality: 0.8,
    });
    if (picked.canceled) return;

    const files: Upload[] = [];
    const rejected: string[] = [];
    for (const asset of picked.assets) {
      const name = asset.fileName || t.composer.shot(picked.assets.indexOf(asset) + 1);
      // Панель принимает не всякое расширение (на iOS выбор отдаёт ещё и heic),
      // а отказ сервера приходит уже после очистки поля ввода.
      if (!asset.base64 || !isSupportedUpload(name)) rejected.push(name);
      else files.push({ name, base64: asset.base64 });
    }

    if (rejected.length > 0) setRefused(t.composer.unsupported(rejected.join(', ')));
    if (files.length > 0) onChange({ ...value, files: [...value.files, ...files] });
  };

  const drop = (name: string): void =>
    onChange({ ...value, files: value.files.filter((file) => file.name !== name) });

  const note = voice.listening
    ? t.composer.voiceListening
    : voice.problem || refused || image?.error || (image?.drawing ? t.composer.mode.drawing : '');
  const placeholder = imageMode
    ? image?.view.byAgent
      ? t.composer.mode.imagePlaceholderAgent
      : t.composer.mode.imagePlaceholder
    : isRunning
      ? t.composer.queue
      : t.composer.ask;
  const sendOff = !value.text.trim() || busy || image?.drawing;

  return (
    <View style={styles.root}>
      {open ? (
        <View style={styles.options}>
          <Row gap={space.sm} style={styles.wrap}>
            <Toggle
              label={t.composer.allowEdits}
              on={value.allowEdits}
              onPress={() => onChange({ ...value, allowEdits: !value.allowEdits })}
            />
            <Toggle
              label={t.composer.autoApprove}
              on={autoMode}
              onPress={() => onChange({ ...value, autoApprove: !autoMode })}
            />
          </Row>

          {image ? (
            <>
              <Row gap={space.xs} style={styles.wrap}>
                <Chip
                  label={t.composer.mode.text}
                  on={!imageMode}
                  onPress={() => image.setMode('text')}
                />
                {/* Пункт виден всегда: запертый — с причиной сервера рядом, а не
                    спрятан, иначе «картинок на телефоне нет» читалось бы как
                    отсутствие возможности, а не как то, что чинится. */}
                <Chip
                  label={t.composer.mode.image}
                  on={imageMode}
                  disabled={!image.view.available}
                  onPress={() => image.setMode('image')}
                />
              </Row>
              {image.view.available && image.view.sourceText ? (
                <Mono>{image.view.sourceText}</Mono>
              ) : null}
              {!image.view.available && image.view.reasonText ? (
                <Mono style={styles.warn}>{image.view.reasonText}</Mono>
              ) : null}
            </>
          ) : null}

          <Mono>{t.composer.model}</Mono>
          {plan.locked ? (
            // Через контур выбор ЗАПЕРТ и показывает то, что уедет: список моделей
            // вендора рядом с подписью контура заставлял бы гадать, что правда.
            <>
              <Row gap={space.xs} style={styles.wrap}>
                <Chip label={plan.locked.model} on disabled onPress={() => undefined} />
              </Row>
              <Mono>{t.composer.effort}</Mono>
              <Row gap={space.xs} style={styles.wrap}>
                <Chip label={plan.locked.effort} on disabled onPress={() => undefined} />
              </Row>
              <Mono>{plan.locked.hint}</Mono>
            </>
          ) : (
            <>
              <Row gap={space.xs} style={styles.wrap}>
                <Chip
                  label={t.composer.modelDefault}
                  on={!value.model}
                  onPress={() => onChange({ ...value, model: '' })}
                />
                {models.map((model) => (
                  <Chip
                    key={model.id}
                    label={model.name}
                    on={value.model === model.id}
                    onPress={() => onChange({ ...value, model: model.id })}
                  />
                ))}
              </Row>

              <Mono>{t.composer.effort}</Mono>
              <Row gap={space.xs} style={styles.wrap}>
                {EFFORTS.map((effort) => (
                  <Chip
                    key={effort}
                    label={effort}
                    on={value.effort === effort}
                    onPress={() => onChange({ ...value, effort })}
                  />
                ))}
              </Row>
            </>
          )}
        </View>
      ) : null}

      {/* Подписи контура — вне настроек: они про то, что случится с ЭТИМ
          сообщением, и смотреть на них надо перед отправкой, не открывая шестерёнку. */}
      {plan.lines.map((line) => (
        <Mono key={line.text} style={line.warn ? styles.warn : undefined}>
          {line.text}
        </Mono>
      ))}

      {value.files.length > 0 || note ? (
        <Row gap={space.xs} style={styles.wrap}>
          {value.files.map((file) => (
            <Pressable key={file.name} onPress={() => drop(file.name)} style={styles.chip}>
              <Text style={styles.chipText} numberOfLines={1}>
                {file.name} ✕
              </Text>
            </Pressable>
          ))}
          {note ? (
            <Mono
              style={
                voice.listening || (image?.drawing && !image.error)
                  ? styles.listening
                  : styles.refused
              }
            >
              {note}
            </Mono>
          ) : null}
        </Row>
      ) : null}

      <Row gap={space.sm} style={styles.bar}>
        <Pressable onPress={toggleOptions} style={styles.gear}>
          <Text style={styles.gearText}>{open ? '×' : '⚙'}</Text>
        </Pressable>
        <Pressable
          onPress={() => void attach()}
          style={styles.gear}
          accessibilityLabel={t.composer.attach}
        >
          <Text style={styles.gearText}>📎</Text>
        </Pressable>
        <Field
          value={value.text}
          onChangeText={(text) => {
            typed.current = text.trim();
            onChange({ ...value, text });
          }}
          placeholder={placeholder}
          multiline
          autoCapitalize="sentences"
          style={styles.input}
        />
        {isRunning ? (
          <Pressable
            onPress={onStop}
            accessibilityRole="button"
            accessibilityLabel={t.composer.stop}
            style={({ pressed }) => [styles.round, styles.stop, pressed && styles.pressed]}
          >
            <View style={styles.stopMark} />
          </Pressable>
        ) : null}
        <Pressable
          onPress={toggleVoice}
          accessibilityRole="button"
          accessibilityLabel={t.composer.voice}
          style={({ pressed }) => [
            styles.round,
            styles.mic,
            voice.listening && styles.micOn,
            pressed && styles.pressed,
          ]}
        >
          <Icon
            ios="mic.fill"
            android="mic"
            size={22}
            color={voice.listening ? '#ffffff' : colors.text}
          />
        </Pressable>
        <Pressable
          onPress={onSend}
          disabled={sendOff}
          accessibilityRole="button"
          accessibilityLabel={t.composer.send}
          style={({ pressed }) => [
            styles.round,
            styles.send,
            sendOff && styles.sendOff,
            pressed && styles.pressed,
          ]}
        >
          {busy || image?.drawing ? (
            <ActivityIndicator color={colors.text} size="small" />
          ) : (
            <Icon ios="arrow.up" android="arrow_upward" size={22} color="#ffffff" />
          )}
        </Pressable>
      </Row>
    </View>
  );
}
