import { useTranslation } from 'react-i18next';
import { Stack } from '@shared/ui/stack';
import {
  HelpSection,
  FieldTable,
  Callout,
  OptionCards,
  GuideSteps,
  GuideStep,
  HelpShot,
  HelpDiagram,
} from '../../ui';
import { CoreBoardSections } from '../CoreBoardSections/CoreBoardSections';

/**
 * Документ «Задачи ядра».
 *
 * Первое, на чём спотыкается читатель, — «раздел пустой»: ядро — свой процесс, и `pnpm dev` его
 * не запускает. Поэтому запуск ядра стоит раньше экрана запуска задачи, а карточка «не запущено» —
 * в том же разделе. Плашка «звено не записано» — отдельным разделом: без неё отказ команды
 * `signature-required` выглядит поломкой. Доска — сразу за запуском (`CoreBoardSections`): с неё
 * раздел открывается.
 */
export function CoreTopic() {
  const { t } = useTranslation();
  const tr = (key: string): string => t(`help.topics.core.${key}`);
  const common = (key: string): string => t(`help.common.${key}`);
  const row = (key: string, isMono = false) => ({
    name: tr(key),
    description: tr(`${key}Text`),
    isMono,
  });

  return (
    <>
      <Callout tone="info" title={tr('guideTitle')}>
        {tr('guideText')}
      </Callout>

      <HelpSection title={common('whyTitle')}>
        <OptionCards
          items={[
            { title: tr('whyJournal'), text: tr('whyJournalText') },
            { title: tr('whyReason'), text: tr('whyReasonText') },
            { title: tr('whyHuman'), text: tr('whyHumanText') },
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('mapTitle')} caption={tr('mapCaption')}>
        <HelpDiagram topic="core" name="panel-to-core" />
        {/* Тот же путь словами: справку читают и без картинок. */}
        <Callout tone="info" title={tr('pathTextTitle')}>
          {tr('pathTextText')}
        </Callout>
      </HelpSection>

      <HelpSection title={tr('startTitle')} caption={tr('startCaption')}>
        <GuideSteps>
          <GuideStep title={tr('startRun')} text={tr('startRunText')} />
          <GuideStep title={tr('startOpen')} text={tr('startOpenText')}>
            <HelpShot topic="core" scenario="tasks" frame="01-list" side="panel" />
          </GuideStep>
          <GuideStep title={tr('startFault')} text={tr('startFaultText')}>
            <HelpShot topic="core" scenario="fault" frame="01-fault" side="panel" />
          </GuideStep>
          <GuideStep title={tr('startAbsent')} text={tr('startAbsentText')}>
            <HelpShot topic="core" scenario="absent" frame="01-card" side="panel" />
          </GuideStep>
        </GuideSteps>
        <FieldTable
          nameHeader={tr('cmdHeader')}
          descriptionHeader={tr('cmdWhat')}
          rows={[row('cmdCore', true), row('cmdDev', true), row('cmdKeepalive', true)]}
        />
      </HelpSection>

      <CoreBoardSections />

      <HelpSection title={tr('launchTitle')} caption={tr('launchCaption')}>
        <GuideSteps>
          <GuideStep title={tr('launchForm')} text={tr('launchFormText')}>
            <HelpShot topic="core" scenario="launch" frame="01-form" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchSource')} text={tr('launchSourceText')}>
            <HelpShot topic="core" scenario="launch" frame="10-items" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchReview')} text={tr('launchReviewText')}>
            <HelpShot topic="core" scenario="launch" frame="07-review-link" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchEstimate')} text={tr('launchEstimateText')}>
            <HelpShot topic="core" scenario="launch" frame="02-estimate" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchRoads')} text={tr('launchRoadsText')}>
            <HelpShot topic="core" scenario="launch" frame="03-roads" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchRejected')} text={tr('launchRejectedText')}>
            <HelpShot topic="core" scenario="launch" frame="04-rejected" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchSplit')} text={tr('launchSplitText')}>
            <HelpShot topic="core" scenario="launch" frame="05-split" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchGo')} text={tr('launchGoText')}>
            <HelpShot topic="core" scenario="launch" frame="06-launch" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchMcp')} text={tr('launchMcpText')}>
            <HelpShot topic="core" scenario="launch" frame="08-mcp-picks" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchLead')} text={tr('launchLeadText')}>
            <HelpShot topic="core" scenario="launch" frame="09-lead" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchPlanFloor')} text={tr('launchPlanFloorText')}>
            <HelpShot topic="core" scenario="launch" frame="15-plan-floor" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchRoutes')} text={tr('launchRoutesText')}>
            <HelpShot topic="core" scenario="launch" frame="16-routes" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchPieces')} text={tr('launchPiecesText')}>
            <HelpShot topic="core" scenario="launch" frame="17-delegation-pieces" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchGrants')} text={tr('launchGrantsText')}>
            <HelpShot topic="core" scenario="launch" frame="22-delegation-grants" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchLearned')} text={tr('launchLearnedText')}>
            <HelpShot topic="core" scenario="launch" frame="18-learned-rings" side="panel" />
          </GuideStep>
          <GuideStep title={tr('launchGroup')} text={tr('launchGroupText')}>
            <HelpShot topic="core" scenario="launch" frame="11-group-estimate" side="panel" />
            <HelpShot topic="core" scenario="launch" frame="12-group-launch" side="panel" />
          </GuideStep>
        </GuideSteps>
      </HelpSection>

      {/* Схема — после шагов: путь задачи целиком читается, когда экран уже знаком. */}
      <HelpSection title={tr('launchDiagramTitle')}>
        <HelpDiagram topic="core" name="launch-to-steps" />
      </HelpSection>

      {/* Режим моделей ревью: таблица режимов, где выбрать, где видно; оговорка о локальном
          маршруте — последней: она про то, что маршрут может ответить не той моделью. */}
      <HelpSection title={tr('reviewModeTitle')} caption={tr('reviewModeCaption')}>
        <FieldTable
          nameHeader={tr('reviewModeHeader')}
          descriptionHeader={tr('reviewModeWhat')}
          rows={[row('reviewModeMixed'), row('reviewModeStrict'), row('reviewModeFast')]}
        />
        <GuideSteps>
          <GuideStep title={tr('reviewModeSetting')} text={tr('reviewModeSettingText')}>
            <HelpShot topic="core" scenario="launch" frame="13-review-mode" side="panel" />
          </GuideStep>
          <GuideStep title={tr('reviewModeWords')} text={tr('reviewModeWordsText')}>
            <HelpShot topic="core" scenario="launch" frame="14-review-words" side="panel" />
          </GuideStep>
          <GuideStep title={tr('reviewModeSeen')} text={tr('reviewModeSeenText')} />
        </GuideSteps>
        <Callout tone="warning" title={tr('reviewModeLocalTitle')}>
          {tr('reviewModeLocalText')}
        </Callout>
      </HelpSection>

      {/* Ведущий: сначала весь путь схемой и словами, потом каждый поворот — класс, единицы,
          места, расход, подъём ступени, сборка. Числа — те, что ядро берёт по умолчанию. */}
      <HelpSection title={tr('leadTitle')} caption={tr('leadCaption')}>
        <HelpDiagram topic="core" name="lead-pipeline" />
        <Callout tone="info" title={tr('leadPathTitle')}>
          {tr('leadPathText')}
        </Callout>
        <GuideSteps>
          <GuideStep title={tr('leadRecon')} text={tr('leadReconText')} />
          <GuideStep title={tr('leadIntake')} text={tr('leadIntakeText')} />
          <GuideStep title={tr('leadClass')} text={tr('leadClassText')} />
        </GuideSteps>
        <FieldTable
          nameHeader={tr('leadClassesHeader')}
          descriptionHeader={tr('leadClassesWhat')}
          rows={[row('leadClassS'), row('leadClassM'), row('leadClassL'), row('leadClassXL')]}
        />
        <OptionCards
          items={[
            { title: tr('leadAsk'), text: tr('leadAskText') },
            { title: tr('leadUnits'), text: tr('leadUnitsText') },
            { title: tr('leadCopyCfg'), text: tr('leadCopyCfgText') },
            { title: tr('leadSubModel'), text: tr('leadSubModelText') },
            { title: tr('leadParallel'), text: tr('leadParallelText') },
            { title: tr('leadSpend'), text: tr('leadSpendText') },
            { title: tr('leadEscalation'), text: tr('leadEscalationText') },
            { title: tr('leadCross'), text: tr('leadCrossText') },
          ]}
        />
        {/* Схема лестницы — перед карточками делегирования: они описывают её словами. */}
        <HelpDiagram topic="core" name="delegation-ladder" />
        <OptionCards
          items={[
            { title: tr('leadDelegation'), text: tr('leadDelegationText') },
            { title: tr('leadPieceRisk'), text: tr('leadPieceRiskText') },
            { title: tr('leadTripwire'), text: tr('leadTripwireText') },
            { title: tr('leadKindChecks'), text: tr('leadKindChecksText') },
            { title: tr('leadHandOff'), text: tr('leadHandOffText') },
            { title: tr('leadPromotion'), text: tr('leadPromotionText') },
            { title: tr('leadIntegration'), text: tr('leadIntegrationText') },
            { title: tr('leadXl'), text: tr('leadXlText') },
          ]}
        />
      </HelpSection>

      {/* Слияние планов: схема, потом путь человека — включить, цена, вердикт, — затем то, что
          ядро делает само: вердикты судьи, кандидаты, судья. */}
      <HelpSection title={tr('fusionTitle')} caption={tr('fusionCaption')}>
        <HelpDiagram topic="core" name="fusion-plans" />
        <GuideSteps>
          <GuideStep title={tr('fusionOn')} text={tr('fusionOnText')}>
            <HelpShot topic="core" scenario="launch" frame="19-fusion-switch" side="panel" />
          </GuideStep>
          <GuideStep title={tr('fusionCost')} text={tr('fusionCostText')}>
            <HelpShot topic="core" scenario="launch" frame="20-fusion-estimate" side="panel" />
          </GuideStep>
          <GuideStep title={tr('fusionVerdict')} text={tr('fusionVerdictText')}>
            <HelpShot topic="core" scenario="launch" frame="21-fusion-verdict" side="panel" />
          </GuideStep>
        </GuideSteps>
        <FieldTable
          nameHeader={tr('fusionVerdictHeader')}
          descriptionHeader={tr('fusionVerdictWhat')}
          rows={[row('fusionPick'), row('fusionMerge'), row('fusionOwn')]}
        />
        <OptionCards
          items={[
            { title: tr('fusionWhen'), text: tr('fusionWhenText') },
            { title: tr('fusionCandidate'), text: tr('fusionCandidateText') },
            { title: tr('fusionJudge'), text: tr('fusionJudgeText') },
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('askTitle')} caption={tr('askCaption')}>
        <GuideSteps>
          <GuideStep title={tr('askLaunch')} text={tr('askLaunchText')}>
            <HelpShot topic="core" scenario="ask" frame="01-launch" side="panel" />
          </GuideStep>
          <GuideStep title={tr('askCap')} text={tr('askCapText')}>
            <HelpShot topic="core" scenario="cap" frame="01-round-cap" side="panel" />
          </GuideStep>
        </GuideSteps>
        <FieldTable
          nameHeader={tr('askKindsHeader')}
          descriptionHeader={tr('askKindsWhat')}
          rows={[
            row('askKindLaunch'),
            row('askKindCap'),
            row('askKindPermit'),
            row('askKindHuman'),
            row('askKindLogin'),
            row('askKindExhausted'),
            row('askKindTrackerWrite'),
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('timelineTitle')} caption={tr('timelineCaption')}>
        <GuideSteps>
          <GuideStep title={tr('timelineOverview')} text={tr('timelineOverviewText')}>
            <HelpShot topic="core" scenario="timeline" frame="01-overview" side="panel" />
          </GuideStep>
          <GuideStep title={tr('timelineDecision')} text={tr('timelineDecisionText')}>
            <HelpShot topic="core" scenario="timeline" frame="02-decision" side="panel" />
          </GuideStep>
          <GuideStep title={tr('timelineCheck')} text={tr('timelineCheckText')}>
            <HelpShot topic="core" scenario="timeline" frame="03-check" side="panel" />
          </GuideStep>
          <GuideStep title={tr('timelineReport')} text={tr('timelineReportText')}>
            <HelpShot topic="core" scenario="timeline" frame="04-report" side="panel" />
          </GuideStep>
          <GuideStep title={tr('timelineSaving')} text={tr('timelineSavingText')}>
            <HelpShot topic="core" scenario="delegation" frame="01-feed-saving" side="panel" />
          </GuideStep>
        </GuideSteps>
        <FieldTable
          nameHeader={tr('checkHeader')}
          descriptionHeader={tr('checkWhat')}
          rows={[row('checkRun'), row('checkReplay'), row('checkNarrow')]}
        />
      </HelpSection>

      <HelpSection title={tr('scenariosTitle')} caption={tr('scenariosCaption')}>
        <GuideSteps>
          <GuideStep title={tr('scenariosLibrary')} text={tr('scenariosLibraryText')}>
            <HelpShot topic="core" scenario="scenarios" frame="01-library" side="panel" />
          </GuideStep>
          <GuideStep title={tr('scenariosNew')} text={tr('scenariosNewText')}>
            <HelpShot topic="core" scenario="scenarios" frame="02-new" side="panel" />
          </GuideStep>
          <GuideStep title={tr('scenariosTask')} text={tr('scenariosTaskText')} />
        </GuideSteps>
      </HelpSection>

      <HelpSection title={tr('hopsTitle')} caption={tr('hopsCaption')}>
        <GuideSteps>
          <GuideStep title={tr('hopsWhat')} text={tr('hopsWhatText')}>
            <HelpShot topic="core" scenario="tasks" frame="02-hops" side="panel" />
          </GuideStep>
          <GuideStep title={tr('hopsDo')} text={tr('hopsDoText')} />
        </GuideSteps>
      </HelpSection>

      <HelpSection title={tr('limitsTitle')}>
        <Stack gap="var(--spacing-xs)">
          <Callout tone="info" title={tr('limitEnglishTitle')}>
            {tr('limitEnglishText')}
          </Callout>
          <Callout tone="info" title={tr('limitNumbersTitle')}>
            {tr('limitNumbersText')}
          </Callout>
        </Stack>
      </HelpSection>
    </>
  );
}
