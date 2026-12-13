import { describe, expect, it } from 'vitest';
import { linkSites } from './linkSites';
import { jiraIssueUrl } from './jiraIssueUrl';
import { confluencePageUrl } from './confluencePageUrl';

const integrations = {
  jira: {
    enabled: true,
    baseUrl: 'https://jira.main.example.com/',
    email: '',
    deployment: 'server',
    extra: [
      {
        id: 'second-site',
        enabled: true,
        baseUrl: 'https://jira.second.example.com',
        email: '',
        deployment: 'server',
      },
    ],
  },
  confluence: {
    enabled: true,
    baseUrl: 'https://acme.atlassian.net',
    email: 'qa@example.com',
    deployment: 'cloud',
    extra: [
      {
        id: 'wiki-two',
        enabled: true,
        baseUrl: 'https://wiki.two.example.com',
        email: '',
        deployment: 'server',
      },
    ],
  },
};

describe('linkSites', () => {
  it('без закрепления — основной сайт каждого вида', () => {
    const sites = linkSites(integrations, {});
    expect(jiraIssueUrl(sites.jira, 'PRJ-7')).toBe('https://jira.main.example.com/browse/PRJ-7');
    expect(confluencePageUrl(sites.confluence, '42')).toBe(
      'https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=42',
    );
  });

  it('закреплённая привязка открывается на своём сайте', () => {
    const sites = linkSites(integrations, {
      jiraConnection: 'second-site',
      confluenceConnection: 'wiki-two',
    });
    expect(jiraIssueUrl(sites.jira, 'PRJ-7')).toBe('https://jira.second.example.com/browse/PRJ-7');
    expect(confluencePageUrl(sites.confluence, '42')).toBe(
      'https://wiki.two.example.com/pages/viewpage.action?pageId=42',
    );
  });

  it('закрепление на основном по его id — основной сайт', () => {
    const sites = linkSites(integrations, { jiraConnection: 'jira' });
    expect(jiraIssueUrl(sites.jira, 'PRJ-7')).toBe('https://jira.main.example.com/browse/PRJ-7');
  });

  it('закреплённого подключения больше нет — ссылки нет, соседний сайт не подставлен', () => {
    const sites = linkSites(integrations, {
      jiraConnection: 'gone-site',
      confluenceConnection: 'gone-wiki',
    });
    expect(jiraIssueUrl(sites.jira, 'PRJ-7')).toBe('');
    expect(confluencePageUrl(sites.confluence, '42')).toBe('');
  });

  it('старый конфиг без раздела интеграций — пустые адреса без падения', () => {
    const sites = linkSites(undefined, { jiraConnection: 'second-site' });
    expect(sites.jira.baseUrl).toBe('');
    expect(linkSites({}, undefined).confluence.baseUrl).toBe('');
  });
});
