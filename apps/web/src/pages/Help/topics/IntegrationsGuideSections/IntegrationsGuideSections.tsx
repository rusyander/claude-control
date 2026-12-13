import {
  HelpSection,
  Callout,
  GuideSteps,
  GuideStep,
  HelpShot,
  HelpDiagram,
  OptionCards,
} from '../../ui';
import type { SectionProps } from './IntegrationsGuideSections.types';

/**
 * Середина документа «Интеграции»: схема направлений, два пути по входу,
 * Telegram с нуля и мост агента в Telegram.
 *
 * Делятся именно по входу, а не по карточкам. В первый приходят за внешним
 * КОНТЕКСТОМ (требования, задачи, дефекты) и спрашивают «чем панель
 * представится»; во второй — за УВЕДОМЛЕНИЕМ, и там вопрос обратный: «что
 * именно уйдёт наружу». Одна страница ответов на оба вопроса читалась бы как
 * список полей.
 */
export function IntegrationsGuideSections({ tr }: SectionProps) {
  const g = (key: string): string => tr(`guide.${key}`);

  return (
    <>
      <HelpSection title={tr('wireMapTitle')} caption={tr('wireMapCaption')}>
        <HelpDiagram topic="integrations" name="who-calls-whom" />
        {/* Тот же путь словами: справку читают и без картинок. */}
        <Callout tone="info" title={tr('pathTextTitle')}>
          {tr('pathTextText')}
        </Callout>
      </HelpSection>

      <HelpSection title={g('contextTitle')} caption={g('contextCaption')}>
        <GuideSteps>
          <GuideStep title={g('contextCards')} text={g('contextCardsText')}>
            <HelpShot topic="integrations" scenario="atlassian" frame="01-cards" side="panel" />
          </GuideStep>
          <GuideStep title={g('contextFilled')} text={g('contextFilledText')}>
            <HelpShot topic="integrations" scenario="atlassian" frame="02-filled" side="panel" />
          </GuideStep>
          <GuideStep title={g('contextChecked')} text={g('contextCheckedText')}>
            <HelpShot topic="integrations" scenario="atlassian" frame="03-checked" side="panel" />
          </GuideStep>
          <GuideStep title={g('contextMcp')} text={g('contextMcpText')}>
            <HelpShot topic="integrations" scenario="atlassian" frame="04-mcp" side="panel" />
          </GuideStep>
          <GuideStep title={g('contextForge')} text={g('contextForgeText')}>
            <HelpShot topic="integrations" scenario="atlassian" frame="05-forge" side="panel" />
          </GuideStep>
          <GuideStep title={g('contextForgotten')} text={g('contextForgottenText')}>
            <HelpShot topic="integrations" scenario="atlassian" frame="06-forgotten" side="panel" />
          </GuideStep>
          <GuideStep title={g('contextDiscover')} text={g('contextDiscoverText')}>
            <HelpShot topic="integrations" scenario="atlassian" frame="07-discover" side="panel" />
          </GuideStep>
        </GuideSteps>
      </HelpSection>

      <HelpSection title={g('notifyTitle')} caption={g('notifyCaption')}>
        <GuideSteps>
          <GuideStep title={g('notifyWebhook')} text={g('notifyWebhookText')}>
            <HelpShot topic="integrations" scenario="notify" frame="01-webhook" side="panel" />
          </GuideStep>
          <GuideStep title={g('notifyChecked')} text={g('notifyCheckedText')}>
            <HelpShot
              topic="integrations"
              scenario="notify"
              frame="02-webhook-checked"
              side="panel"
            />
          </GuideStep>
          <GuideStep title={g('notifyEvents')} text={g('notifyEventsText')}>
            <HelpShot topic="integrations" scenario="notify" frame="03-events" side="panel" />
          </GuideStep>
        </GuideSteps>
      </HelpSection>

      {/* Telegram с нуля — своим разделом: за ним приходят с вопросом «зачем и как»,
          а не «что уйдёт наружу». Кадры 06/07 — карточка (`access-integrations.mjs`),
          пузыри — настоящие сообщения (`telegram-examples.mjs`). */}
      <HelpSection title={g('tgTitle')} caption={g('tgCaption')}>
        <GuideSteps>
          <GuideStep title={g('tgWhy')} text={g('tgWhyText')}>
            <HelpShot
              topic="integrations"
              scenario="notify"
              frame="06-telegram-howto"
              side="panel"
            />
          </GuideStep>
          <GuideStep title={g('notifyTelegram')} text={g('notifyTelegramText')}>
            <HelpShot topic="integrations" scenario="notify" frame="04-telegram" side="panel" />
          </GuideStep>
          <GuideStep title={g('tgExamples')} text={g('tgExamplesText')}>
            <HelpShot
              topic="integrations"
              scenario="telegram-examples"
              frame="01-question"
              side="phone"
            />
            <HelpShot
              topic="integrations"
              scenario="telegram-examples"
              frame="02-permission"
              side="phone"
            />
            <HelpShot
              topic="integrations"
              scenario="telegram-examples"
              frame="03-turn-end"
              side="phone"
            />
          </GuideStep>
          <GuideStep title={g('notifyAnswers')} text={g('notifyAnswersText')}>
            <HelpShot
              topic="integrations"
              scenario="notify"
              frame="05-telegram-answers"
              side="panel"
            />
          </GuideStep>
          <GuideStep title={g('tgOutside')} text={g('tgOutsideText')}>
            <HelpShot
              topic="integrations"
              scenario="notify"
              frame="07-telegram-examples"
              side="panel"
            />
          </GuideStep>
          <GuideStep title={g('notifyCommands')} text={g('notifyCommandsText')} />
        </GuideSteps>
      </HelpSection>

      {/* Второй отправитель тех же вопросов — мост самого агента. Справка называет
          поле, по которому он уступает, и случай, когда пишут оба (C6). */}
      <HelpSection title={g('bridgeTitle')} caption={g('bridgeCaption')}>
        <HelpDiagram topic="integrations" name="telegram-writers" />
        <OptionCards
          items={[
            { title: g('bridgeNoPoll'), text: g('bridgeNoPollText') },
            { title: g('bridgeContract'), text: g('bridgeContractText') },
            { title: g('bridgeBoth'), text: g('bridgeBothText') },
          ]}
        />
      </HelpSection>

      {/* Ядро задач в Telegram (этап 12): кадры — `tools/help-shots/core-inbox.mjs`. */}
      <HelpSection title={g('coreTitle')} caption={g('coreCaption')}>
        <HelpDiagram topic="integrations" name="telegram-core" />
        <GuideSteps>
          <GuideStep title={g('coreBinding')} text={g('coreBindingText')}>
            <HelpShot
              topic="integrations"
              scenario="telegram-core"
              frame="01-binding"
              side="panel"
            />
          </GuideStep>
          <GuideStep title={g('coreAsks')} text={g('coreAsksText')} />
          <GuideStep title={g('coreNotices')} text={g('coreNoticesText')} />
          <GuideStep title={g('coreTask')} text={g('coreTaskText')}>
            <HelpShot topic="integrations" scenario="telegram-core" frame="02-repos" side="panel" />
          </GuideStep>
          <GuideStep title={g('coreQuiet')} text={g('coreQuietText')}>
            <HelpShot topic="integrations" scenario="telegram-core" frame="03-quiet" side="panel" />
          </GuideStep>
        </GuideSteps>
      </HelpSection>

      <HelpSection title={g('inboxTitle')} caption={g('inboxCaption')}>
        <GuideSteps>
          <GuideStep title={g('inboxReads')} text={g('inboxReadsText')}>
            <HelpShot topic="core" scenario="inbox" frame="02-sources" side="panel" />
          </GuideStep>
          <GuideStep title={g('inboxFails')} text={g('inboxFailsText')} />
        </GuideSteps>
      </HelpSection>
    </>
  );
}
