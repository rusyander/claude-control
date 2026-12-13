import { Linking, Pressable, Text, View } from 'react-native';
import { Muted } from '../../../shared/ui';
import { useT } from '../../../shared/config/i18n';
import { usePanelIntegrations } from '../../../entities/integrations/api';
import { linkSites } from '../../../entities/integrations/linkSites';
import { useIntegrationLinks } from '../../../entities/integrations/useIntegrationLinks';
import { jiraIssueUrl } from '../../../entities/integrations/jiraIssueUrl';
import { confluencePageUrl } from '../../../entities/integrations/confluencePageUrl';
import { styles } from './TestLinks.styles';

/**
 * Что этот проект связывает с внешним миром: задача и страница требований.
 *
 * Только чтение и только открытие в браузере. Правят привязку в панели: на
 * телефоне нет ни токенов, ни поиска по трекеру, а нужен он ровно затем, чтобы
 * стоя у стенда открыть требования и посмотреть, как оно должно работать.
 *
 * Привязка группы перекрывает проектную: набор «Оплата» может вестись в другом
 * эпике, и знать это надо до того, как отмечаешь провал.
 */
export function TestLinks({ projectPath, groupId }: { projectPath: string; groupId?: string }) {
  const t = useT();
  const integrations = usePanelIntegrations();
  const links = useIntegrationLinks(projectPath);

  const link = (groupId ? links.data?.groups?.[groupId] : undefined) ?? links.data?.project;
  if (!link) return null;
  // Привязка, закреплённая на втором сайте, открывается на нём, а не на основном.
  const sites = linkSites(integrations, link);

  const rows = [
    {
      key: 'issue',
      label: t.tests.links.issue,
      text: link.jiraIssueKey
        ? `${link.jiraIssueKey}${link.jiraIssueTitle ? ` · ${link.jiraIssueTitle}` : ''}`
        : '',
      url: jiraIssueUrl(sites.jira, link.jiraIssueKey),
    },
    {
      key: 'page',
      label: t.tests.links.page,
      text: link.confluencePageTitle ?? link.confluencePageId ?? '',
      url: confluencePageUrl(sites.confluence, link.confluencePageId),
    },
  ].filter((row) => row.text);

  if (rows.length === 0) return null;

  return (
    <View style={styles.box}>
      <Muted>{t.tests.links.title}</Muted>
      {rows.map((row) => (
        <Pressable
          key={row.key}
          onPress={() => row.url && void Linking.openURL(row.url)}
          disabled={!row.url}
          style={styles.row}
        >
          <Text style={styles.label}>{row.label}</Text>
          <Text style={[styles.text, row.url ? styles.link : undefined]} numberOfLines={2}>
            {row.text}
          </Text>
        </Pressable>
      ))}
      {link.note ? <Muted>{link.note}</Muted> : null}
    </View>
  );
}
