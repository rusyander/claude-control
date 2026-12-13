import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import type { RoutesReply, RouteView } from '@agentdeck/contracts/core/panel-api';
import type { RouteCaps } from '@agentdeck/contracts/core/routes';
import { queryKeys } from '@shared/api/query-keys';
import { i18n } from '@shared/config/i18n';
import { RoutesCard } from './RoutesCard';

/**
 * Колонка «Класс» экрана маршрутов настоящей разметкой (этап 18, §5): класс каждой модели с
 * источником, причина понижения обучением, выбор класса только у своей модели и сервера человека.
 */

const CAPS: RouteCaps = {
  dialects: [],
  tools: true,
  images: false,
  streaming: true,
  maskable: false,
  offline: false,
  binding: { via: 'endpoint' },
  limitsToTell: false,
};

const route = (id: string, kind: RouteView['kind'], models: RouteView['models']): RouteView => ({
  id,
  kind,
  credential: null,
  price: null,
  limit: null,
  models,
  exhausted: false,
  caps: CAPS,
});

const ROUTES: RoutesReply = {
  routes: [
    route('cli-login:claude', 'cli-login', [
      { id: 'opus-x', capability: { class: 'frontier', source: 'provider', why: [] } },
    ]),
    route('local:own', 'local', [
      { id: 'small', capability: { class: 'light', source: 'you', why: [] } },
      {
        id: 'large',
        capability: {
          class: 'standard',
          source: 'learned',
          why: [],
          demoted: [{ why: 'first pass 0.50 below 0.85', basis: 'route' }],
        },
      },
    ]),
    route('local:user:lab', 'local', [
      {
        id: 'lab-1',
        capability: {
          class: 'standard',
          source: 'project',
          why: [],
          projects: [{ repoKey: 'repo-a', class: 'strong' }],
        },
      },
      { id: 'lab-2', capability: { class: 'unknown', source: 'none', why: [] } },
    ]),
  ],
};

const CONFIG: ConfigView = {
  doc: {
    routes: {
      localOwn: {
        server: { command: 'srv' },
        models: [
          { id: 'small', path: 'a', sizeBytes: 1, capability: 'light' },
          { id: 'large', path: 'b', sizeBytes: 2 },
        ],
      },
      localUser: [
        {
          id: 'lab',
          baseUrl: 'http://127.0.0.1:1',
          dialect: 'openai-chat',
          capabilities: { 'lab-1': 'standard' },
        },
      ],
    },
  },
  digest: 'd'.repeat(64),
  drift: null,
  issues: [],
};

function render(routes: RoutesReply, config: ConfigView | null = CONFIG): string {
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.core.routes, routes);
  if (config) qc.setQueryData(queryKeys.core.config, config);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <RoutesCard />
    </QueryClientProvider>,
  );
}

const rowOf = (html: string, model: string): string =>
  html.match(
    new RegExp(
      `<div[^>]*data-class-model="${model}"[\\s\\S]*?(?=<div[^>]*data-class-model=|<div[^>]*data-model-classes=|$)`,
    ),
  )?.[0] ?? '';

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('routes card: class column (stage 18, §5)', () => {
  it('names the class of every model with its source chip', () => {
    const html = render(ROUTES);
    expect(html).toContain('data-model-classes="local:own"');
    const opus = rowOf(html, 'opus-x');
    expect(opus).toContain('data-model-class="frontier"');
    expect(opus).toContain('data-class-source="provider"');
    expect(opus).toContain('передовой');
    expect(opus).toContain('поставщик');
    expect(rowOf(html, 'small')).toContain('data-class-source="you"');
    expect(rowOf(html, 'small')).toContain('>вы<');
    // Класс из строки проекта: чип и класс проекта.
    expect(rowOf(html, 'lab-1')).toContain('>проект<');
    expect(rowOf(html, 'lab-1')).toContain('в проекте repo-a: сильный');
    // Класс не назван никем — честное «не задан», не выдуманный класс.
    expect(rowOf(html, 'lab-2')).toContain('data-class-source="none"');
    expect(rowOf(html, 'lab-2')).toContain('не определён');
  });

  it('a demoted delegate keeps its class, shows «понижен обучением» and the reason in the core’s words', () => {
    const large = rowOf(render(ROUTES), 'large');
    expect(large).toContain('data-model-class="standard"');
    expect(large).toContain('data-class-source="learned"');
    expect(large).toContain('понижен обучением');
    expect(large).toContain('data-class-demoted');
    expect(large).toContain('first pass 0.50 below 0.85');
    // Подсказка ведёт в раздел, который в панели есть: «Сброс обучения» карточки «Настройки ведения».
    expect(large).toContain('«Сброс обучения» карточки «Настройки ведения»');
  });

  it('a demotion by the class prior says so and names the class keys to reset, not the model key (F-20)', () => {
    const cold = route('local:cold', 'local', [
      {
        id: 'cold',
        capability: {
          class: 'light',
          source: 'learned',
          why: [],
          demoted: [{ why: 'first pass 2/10 (light capability prior)', basis: 'capability' }],
        },
      },
    ]);
    const html = render({ routes: [cold] });
    expect(html).toContain('data-class-demoted="capability"');
    expect(html).toContain('по пробам моделей того же класса');
    expect(html).toContain('ключи моделей того же класса');
    expect(html).not.toContain('сбросьте её ключ');
    // Своя причина: ключ самой модели, а не класса.
    const own = rowOf(render(ROUTES), 'large');
    expect(own).toContain('data-class-demoted="route"');
    expect(own).toContain('сбросьте её ключ');
    expect(own).not.toContain('по пробам моделей того же класса');
  });

  it('a demotion names the (project, role) it was earned in, on the chip and in the reason; a core without the scope keeps the plain chip (F-174)', () => {
    const scoped = route('local:own', 'local', [
      {
        id: 'large',
        capability: {
          class: 'standard',
          source: 'learned',
          why: [],
          demoted: [
            { why: 'w-route', basis: 'route', project: 'repo-a', role: 'mechanical' },
            // Та же пара от второго CLI маршрута — в чипе одна.
            { why: 'w-again', basis: 'route', project: 'repo-a', role: 'mechanical' },
            { why: 'w-class', basis: 'capability', project: 'repo-b', role: 'implement' },
          ],
        },
      },
    ]);
    const row = rowOf(render({ routes: [scoped] }), 'large');
    expect(row).toContain('понижен обучением: repo-a · Механическая работа, repo-b · Работа');
    expect(row).toContain(
      'Только в паре repo-a · Механическая работа: в других проектах и ролях модель куски получает.',
    );
    expect(row).toContain('Только в паре repo-b · Работа:');
    expect(row).toContain('data-class-demoted-project="repo-a"');
    expect(row).toContain('data-class-demoted-role="implement"');
    // Ответ ядра без охвата: прежний чип, охват не выдуман.
    const old = rowOf(render(ROUTES), 'large');
    expect(old).toContain('>понижен обучением<');
    expect(old).not.toContain('Только в паре');
  });

  it('the class picker exists only for models written in the core settings, with «не задан» and the four classes', () => {
    const html = render(ROUTES);
    expect(html).toContain('data-class-picker="small"');
    expect(html).toContain('data-class-picker="large"');
    expect(html).toContain('data-class-picker="lab-1"');
    // Сервер человека: класс называют по имени модели — и той, у которой класса ещё нет (lab-2).
    expect(html).toContain('data-class-picker="lab-2"');
    // Поставщик называет класс сам: модель его входа правится не здесь.
    expect(html).not.toContain('data-class-picker="opus-x"');
    const picker = html.match(/data-class-picker="large"[\s\S]*?<\/select>/)?.[0] ?? '';
    expect([...picker.matchAll(/value="([^"]*)"/g)].map((m) => m[1])).toEqual([
      '',
      'light',
      'standard',
      'strong',
      'frontier',
    ]);
    // Записанный класс выбран, у модели без записи — «не задан».
    expect(html.match(/data-class-picker="small"[\s\S]*?<\/select>/)?.[0]).toContain(
      'value="light" selected',
    );
  });

  it('without the settings read no picker is drawn; a core without classes draws no column', () => {
    expect(render(ROUTES, null)).not.toContain('data-class-picker');
    const old = render({
      routes: [route('local:own', 'local', [{ id: 'small' }])],
    });
    expect(old).not.toContain('data-model-classes');
    expect(old).toContain('Модели: small');
  });

  it('speaks English with the same facts', async () => {
    await i18n.changeLanguage('en');
    try {
      const html = render(ROUTES);
      expect(html).toContain('demoted by learning');
      expect(html).toContain('under “Learning reset” in the “Leading settings” card');
      expect(html).toContain('>Class<');
      expect(html).toContain('Class of model large');
    } finally {
      await i18n.changeLanguage('ru');
    }
  });
});
