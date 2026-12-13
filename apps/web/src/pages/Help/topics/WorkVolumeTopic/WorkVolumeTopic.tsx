import { useTranslation } from 'react-i18next';
import { Stack } from '@shared/ui/stack';
import { Typography } from '@shared/ui/typography';
import {
  Callout,
  FieldTable,
  GuideStep,
  GuideSteps,
  HelpSection,
  HelpShot,
  OptionCards,
} from '../../ui';

/**
 * Документ «Рабочий том»: почему быстрее → карточка по кадрам настоящей панели
 * (`tools/help-shots/settings-work-volume.mjs`) → что уходит на том → как завести Dev Drive и почему
 * только Windows → замеры → тонкости. Кадры идут раньше таблиц: сначала человек видит карточку, потом читает подробности.
 */
export function WorkVolumeTopic() {
  const { t } = useTranslation();
  const tr = (key: string): string => t(`help.topics.workVolume.${key}`);

  return (
    <>
      <Callout tone="info" title={tr('guideTitle')}>
        {tr('guideText')}
      </Callout>

      <HelpSection title={tr('whyTitle')}>
        <OptionCards
          items={[
            { title: tr('whyScan'), text: tr('whyScanText') },
            { title: tr('whyClone'), text: tr('whyCloneText') },
            { title: tr('whyNothingElse'), text: tr('whyNothingElseText') },
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('stepsTitle')} caption={tr('stepsCaption')}>
        <GuideSteps>
          <GuideStep title={tr('stepOff')} text={tr('stepOffText')}>
            <HelpShot topic="workVolume" scenario="card" frame="01-off" side="panel" />
          </GuideStep>
          <GuideStep title={tr('stepConsent')} text={tr('stepConsentText')}>
            <HelpShot topic="workVolume" scenario="card" frame="02-consent" side="panel" />
          </GuideStep>
          <GuideStep title={tr('stepReady')} text={tr('stepReadyText')}>
            <HelpShot topic="workVolume" scenario="card" frame="03-ready" side="panel" />
          </GuideStep>
          <GuideStep title={tr('stepFallback')} text={tr('stepFallbackText')}>
            <HelpShot topic="workVolume" scenario="card" frame="04-fallback" side="panel" />
          </GuideStep>
        </GuideSteps>
      </HelpSection>

      <HelpSection title={tr('movesTitle')}>
        <Stack gap="var(--spacing-xs)">
          <OptionCards
            items={[
              { title: tr('movesTemp'), text: tr('movesTempText') },
              { title: tr('movesCopies'), text: tr('movesCopiesText') },
              { title: tr('movesStays'), text: tr('movesStaysText') },
            ]}
          />
          <Callout tone="success" title={tr('allClisTitle')}>
            {tr('allClisText')}
          </Callout>
        </Stack>
      </HelpSection>

      <HelpSection title={tr('setupTitle')}>
        <Stack gap="var(--spacing-xs)">
          <Typography variant="body-sm" color="muted" className="prose">
            {tr('setupText')}
          </Typography>
          <Callout tone="info" title={tr('onlyWindowsTitle')}>
            {tr('onlyWindowsText')}
          </Callout>
        </Stack>
      </HelpSection>

      <HelpSection title={tr('numbersTitle')}>
        <FieldTable
          caption={tr('numbersCaption')}
          nameHeader={tr('numbersName')}
          descriptionHeader={tr('numbersValue')}
          rows={[
            { name: tr('numberWorktreeName'), description: tr('numberWorktree') },
            { name: tr('numberInstallName'), description: tr('numberInstall') },
            { name: tr('numberCoreName'), description: tr('numberCore') },
            { name: tr('numberWebName'), description: tr('numberWeb') },
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('notesTitle')}>
        <Stack gap="var(--spacing-xs)">
          <Callout tone="warning" title={tr('noteCoreDownTitle')}>
            {tr('noteCoreDownText')}
          </Callout>
          <Callout tone="info" title={tr('noteOffTitle')}>
            {tr('noteOffText')}
          </Callout>
          <Callout tone="info" title={tr('noteSweepTitle')}>
            {tr('noteSweepText')}
          </Callout>
          <Callout tone="info" title={tr('noteStrictTitle')}>
            {tr('noteStrictText')}
          </Callout>
        </Stack>
      </HelpSection>
    </>
  );
}
