/**
 * Подменные ответы для кадров справки «Ядро задач» о делегировании кусков (этап 18): классы моделей
 * на экране маршрутов, куски делегирования в оценке, кольца обучения, экономия окна в ленте.
 *
 * Зачем подмена. Стенд съёмки гоняет настоящее ядро с заглушкой модели: своей модели, пробных
 * прогонов и делегата у него нет, а без них экран честно показывает «нет данных». Подменяются ТОЛЬКО
 * ответы чтений (`routes`, `config`, `estimate`, `tasks/:id`), а числа и имена выдуманы — ни одного
 * настоящего имени модели или проекта (репозиторий справки — публичный). Форма ответов — та же, что у
 * ядра (`packages/contracts/src/core/{routes,estimate,view}.ts`); экран читает их тем же кодом.
 */

const U1 = '01900000-0000-7000-8000-000000000001';
const U2 = '01900000-0000-7000-8000-000000000002';
const U3 = '01900000-0000-7000-8000-000000000003';
const S1 = '01900000-0000-7000-8000-0000000000a1';

/**
 * Строка маршрута по форме `RouteView`: у входа CLI нет диалектов и привязка `cli-login` с адаптером
 * (провод выбирает сам CLI), у остальных — диалект и привязка адресом (`contracts/core/routes.ts`).
 */
export const rowOf = (id, kind, models) => {
  const login = kind === 'cli-login';
  return {
    id,
    kind,
    credential: { kind: 'none', present: false },
    caps: {
      dialects: login ? [] : ['openai-chat'],
      tools: true,
      images: false,
      streaming: true,
      maskable: !login,
      offline: id.startsWith('local'),
      binding: login ? { via: 'cli-login', adapter: id.split(':')[1] } : { via: 'endpoint' },
      limitsToTell: !login,
    },
    price: { unit: 'none' },
    limit: { kind: 'none' },
    models,
    exhausted: false,
  };
};

/**
 * Ответ `GET /v1/routes`: три маршрута с классами всех источников и кольца обучения. `defaultAdapter` —
 * провайдер по умолчанию, которого называет ядро (F-377): без поля экран писал бы «неизвестно».
 */
export const ROUTES = {
  defaultAdapter: 'claude',
  routes: [
    rowOf('cli-login:claude', 'cli-login', [
      { id: 'sonnet-x', capability: { class: 'strong', source: 'provider', why: ['vendor fact'] } },
      {
        id: 'haiku-x',
        capability: { class: 'standard', source: 'provider', why: ['vendor fact'] },
      },
    ]),
    rowOf('local:own', 'local', [
      { id: 'qwen-small', capability: { class: 'light', source: 'you', why: ['routes.localOwn'] } },
      {
        id: 'qwen-large',
        capability: {
          class: 'standard',
          source: 'learned',
          why: ['routes.localOwn'],
          // Строка ядра дословно (`economy/learned/demotion.ts`): модель, маршрут, счёт, роль, проект, порог.
          demoted: [
            {
              why: 'qwen-large on claude/local:own: first pass 5/10 for implement in repo, below 0.85',
              basis: 'route',
              // Охват разжалования (F-174): пара ключа обучения; в других проектах и ролях модель куски берёт.
              project: 'repo',
              role: 'implement',
            },
          ],
        },
      },
      { id: 'qwen-xl', capability: { class: 'strong', source: 'you', why: ['routes.localOwn'] } },
    ]),
    rowOf('local:user:lab', 'local', [
      {
        id: 'lab-model',
        capability: {
          class: 'light',
          source: 'you',
          why: ['machine row'],
          projects: [{ repoKey: 'repo', class: 'standard' }],
        },
      },
      { id: 'lab-unknown', capability: { class: 'unknown', source: 'none', why: [] } },
    ]),
  ],
  rings: {
    window: 20,
    rings: [
      {
        project: 'repo',
        role: 'mechanical',
        capability: 'light',
        samples: 14,
        passed: 13,
        rate: 13 / 14,
        arms: { ceiling: 4, lowered: 0, delegated: 10 },
        inferred: 0,
      },
      {
        project: 'repo',
        role: 'implement',
        capability: 'standard',
        samples: 10,
        passed: 5,
        rate: 0.5,
        arms: { ceiling: 0, lowered: 0, delegated: 10 },
        inferred: 2,
      },
      {
        project: 'repo',
        role: 'implement',
        capability: 'strong',
        samples: 0,
        passed: 0,
        rate: null,
        arms: { ceiling: 0, lowered: 0, delegated: 0 },
        inferred: 0,
      },
    ],
  },
};

/**
 * Куски делегирования: отдан с оценкой, отдан без оценки верха, оставлен. Причины — те самые строки,
 * что пишет ядро (`apps/core/src/economy/delegate/delegate.ts`: 139 — отдан, 91 — оставлен), по-английски
 * в любом языке: экран показывает их как есть; метка делегата — `адаптер/маршрут/шаблон=модель`
 * (`tier-delegate.ts:129`). Решения сверены с настоящим `decideDelegation` на фактах кусков
 * (`core-delegation-stubs.test.mjs`): механика — пол `light`, обычная реализация — пол `strong`
 * (делегат `qwen-xl`; `qwen-large` по реализации в проекте снят разжалованием кадра 16), трудный кусок
 * держится причиной «не покрыт проверкой договора» и идёт на верх провайдера по умолчанию.
 */
export const PIECES = [
  {
    unitId: U1,
    name: 'unit-1: extract constants',
    stepId: S1,
    verdict: 'delegate',
    difficulty: 'trivial',
    floor: 'light',
    reasons: [
      'trivial piece, floor light: delegates meeting it claude/local:own/*=qwen-small, claude/local:own/*=qwen-large, claude/local:own/*=qwen-xl',
    ],
    route: 'local:own',
    returned: false,
    expectedSaving: 4200,
  },
  {
    unitId: U2,
    name: 'unit-2: migrate callers',
    stepId: null,
    verdict: 'delegate',
    difficulty: 'routine',
    floor: 'strong',
    reasons: ['routine piece, floor strong: delegates meeting it claude/local:own/*=qwen-xl'],
    route: 'local:own',
    returned: false,
    expectedSaving: null,
  },
  {
    unitId: U3,
    name: 'unit-3: rework scheduler',
    stepId: null,
    verdict: 'keep',
    difficulty: 'hard',
    floor: 'strong',
    reasons: [
      'piece is not covered by its contract check: contract check tests does not reach src/scheduler',
    ],
    route: null,
    returned: false,
    expectedSaving: null,
  },
];

/** Экономия окна в ленте: плюс, возвращённый кусок минусом, один кусок без оценки верха. */
export const SAVING = {
  total: 3400,
  unpriced: 1,
  pieces: [
    { unitId: U1, route: 'local:own', saving: 4200, returned: false, line: 'x' },
    { unitId: U2, route: 'local:paid', saving: -800, returned: true, line: 'y' },
  ],
  lines: ['x', 'y'],
};

/** Ведение оценки с кусками: у оценки без плана их нет, поэтому кадр подставляет их сам. */
export function leadWithPieces(lead) {
  return {
    profile: 'balanced',
    class: 'S',
    parallelism: 4,
    warnings: [],
    sessionWaitMs: null,
    ...lead,
    delegation: {
      enabled: true,
      forcedOff: null,
      routes: ['local:own'],
      pieces: PIECES,
      expectedSaving: 4200,
    },
  };
}

/** Настоящий ответ маршрутов стенда с названным провайдером по умолчанию (кадр ролей делегирования). */
export const withDefaultAdapter = (reply) => ({ ...reply, defaultAdapter: ROUTES.defaultAdapter });

/** Настройка ядра с двумя моделями своего сервера: у одной класс записан, у другой нет — выбор открыт. */
export function configWithOwnModels(view) {
  return {
    ...view,
    doc: {
      ...view.doc,
      routes: {
        ...view.doc.routes,
        localOwn: {
          server: { command: 'llama-server' },
          models: [
            { id: 'qwen-small', path: 'small.gguf', sizeBytes: 1, capability: 'light' },
            { id: 'qwen-large', path: 'large.gguf', sizeBytes: 2 },
            { id: 'qwen-xl', path: 'xl.gguf', sizeBytes: 3, capability: 'strong' },
          ],
        },
      },
    },
  };
}

/**
 * Настройка ядра для кадра «Кто какие роли несёт»: делегирование включено, у Claude на своей модели
 * записана «механика» — такая запись есть у человека, у которого маршрута своей модели в ядре нет
 * (галочку на закрытой строке поставить нельзя, снять можно). Остальное — настоящий ответ ядра.
 */
export function configWithMechanicalGrant(view) {
  const lead = view.doc.lead ?? {};
  return {
    ...view,
    doc: {
      ...view.doc,
      lead: {
        ...lead,
        defaults: {
          ...lead.defaults,
          delegation: {
            enabled: true,
            allow: [{ adapter: 'claude', route: 'local:own', roles: ['mechanical'] }],
          },
        },
      },
    },
  };
}
