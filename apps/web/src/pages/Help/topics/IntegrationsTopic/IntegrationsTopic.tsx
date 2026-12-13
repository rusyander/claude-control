import { useTranslation } from 'react-i18next';
import { Stack } from '@shared/ui/stack';
import { HelpSection, StorageCard, FieldTable, Callout, OptionCards } from '../../ui';
import { IntegrationsGuideSections } from '../IntegrationsGuideSections/IntegrationsGuideSections';
import { IntegrationsLimitsSections } from '../IntegrationsLimitsSections/IntegrationsLimitsSections';

/**
 * Документ «Интеграции» — про вкладку настроек и про то, что она включает в
 * остальных разделах: привязку проекта, публикацию отчёта, дефекты в Jira.
 *
 * Живёт в группе «Интеграции» рядом с MCP намеренно: вопрос у читателя один —
 * «как панель разговаривает с чужими системами», и MCP отвечает на его половину
 * со стороны агента, а этот документ — со стороны человека.
 *
 * Рукописных шагов подключения здесь больше нет: те же шаги показаны кадрами
 * настоящих карточек в `IntegrationsGuideSections`.
 */
export function IntegrationsTopic() {
  const { t } = useTranslation();
  const tr = (key: string): string => t(`help.topics.integrations.${key}`);
  const common = (key: string): string => t(`help.common.${key}`);

  return (
    <>
      {/* Документ длинный: первым делом он говорит, из чего состоит. */}
      <Callout tone="info" title={tr('guideTitle')}>
        {tr('guideText')}
      </Callout>

      <HelpSection title={common('whyTitle')}>
        <OptionCards
          items={[
            { title: tr('whyOne'), text: tr('whyOneText') },
            { title: tr('whyBoth'), text: tr('whyBothText') },
            { title: tr('whyExtra'), text: tr('whyExtraText') },
            { title: tr('whySecret'), text: tr('whySecretText') },
          ]}
        />
      </HelpSection>

      <IntegrationsGuideSections tr={tr} />

      <IntegrationsLimitsSections tr={tr} common={common} />

      <HelpSection title={tr('cardsTitle')} caption={tr('cardsCaption')}>
        <FieldTable
          nameHeader={tr('cardsHeader')}
          descriptionHeader={tr('cardsWhat')}
          rows={[
            { name: tr('cardJira'), description: tr('cardJiraText'), isMono: false },
            { name: tr('cardConfluence'), description: tr('cardConfluenceText'), isMono: false },
            { name: tr('cardGitlab'), description: tr('cardGitlabText'), isMono: false },
            { name: tr('cardGithub'), description: tr('cardGithubText'), isMono: false },
            { name: tr('cardTelegram'), description: tr('cardTelegramText'), isMono: false },
            { name: tr('cardWebhook'), description: tr('cardWebhookText'), isMono: false },
            { name: tr('cardZephyr'), description: tr('cardZephyrText'), isMono: false },
            { name: tr('cardXray'), description: tr('cardXrayText'), isMono: false },
            { name: tr('cardTestit'), description: tr('cardTestitText'), isMono: false },
            { name: tr('cardCi'), description: tr('cardCiText'), isMono: false },
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('linksTitle')} caption={tr('linksCaption')}>
        <FieldTable
          nameHeader={t('help.common.fieldName')}
          descriptionHeader={t('help.common.fieldPurpose')}
          rows={[
            { name: 'jiraIssueKey', description: tr('fieldIssue') },
            { name: 'jiraProjectKey', description: tr('fieldProject') },
            { name: 'confluencePageId', description: tr('fieldPage') },
            { name: 'forgeRepo', description: tr('fieldRepo') },
            {
              name: 'jiraConnection · confluenceConnection · forgeConnection',
              description: tr('fieldPin'),
            },
            { name: 'note', description: tr('fieldNote') },
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('testsTitle')} caption={tr('testsCaption')}>
        <OptionCards
          items={[
            { title: tr('testsDefect'), text: tr('testsDefectText') },
            { title: tr('testsDefectState'), text: tr('testsDefectStateText') },
            { title: tr('testsCoverage'), text: tr('testsCoverageText') },
            { title: tr('testsPublish'), text: tr('testsPublishText') },
            { title: tr('testsPdf'), text: tr('testsPdfText') },
            { title: tr('testsBaseline'), text: tr('testsBaselineText') },
          ]}
        />
      </HelpSection>

      <HelpSection title={tr('filesTitle')} caption={tr('filesCaption')}>
        <Stack gap="var(--spacing-xs)">
          <StorageCard
            title={tr('filePanelTitle')}
            rows={[
              {
                label: tr('fileSettings'),
                value: '~/.claude/agentdeck/state.json',
                isMono: true,
              },
              {
                label: tr('fileToken'),
                value: '~/.claude/agentdeck/provider-keys.enc',
                isMono: true,
              },
            ]}
          />
          <StorageCard
            title={tr('fileProjectTitle')}
            rows={[
              { label: tr('fileBaselines'), value: '.agent/tests/baselines/', isMono: true },
              { label: tr('fileAttachments'), value: '.agent/tests/attachments/', isMono: true },
            ]}
          />
        </Stack>
      </HelpSection>

      <HelpSection title={t('help.common.notesTitle')}>
        <Stack gap="var(--spacing-xs)">
          <Callout tone="danger" title={tr('noteTokenTitle')}>
            {tr('noteTokenText')}
          </Callout>
          <Callout tone="warning" title={tr('noteWritesTitle')}>
            {tr('noteWritesText')}
          </Callout>
          <Callout tone="info" title={tr('noteOfflineTitle')}>
            {tr('noteOfflineText')}
          </Callout>
          <Callout tone="info" title={tr('noteMcpTitle')}>
            {tr('noteMcpText')}
          </Callout>
          {/* Подпись — единственное, чем приёмник отличает панель от того, кто
              просто узнал адрес: без неё вебхук принимает кто угодно. */}
          <Callout tone="info" title={tr('noteSignatureTitle')}>
            {tr('noteSignatureText')}
          </Callout>
        </Stack>
      </HelpSection>
    </>
  );
}
