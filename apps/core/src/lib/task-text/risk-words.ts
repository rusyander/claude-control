import type { RiskTier } from '@agentdeck/contracts/core/risk';

/**
 * Слова риска в тексте задачи (заголовок и запрос, план эталона §3.0 Q3, N4) — разбор прозы
 * человека, поэтому он здесь, а не в модуле решений: судья риска (`decideRisk`) получает готовый
 * факт — имена сработавших правил — и регулярных выражений не держит (P32). Строка = образец +
 * ступень + причина, как у правил путей.
 */
export interface TextRiskRule {
  name: string;
  tier: RiskTier;
  re: RegExp;
  why: string;
}

export const TEXT_RISK_RULES: readonly TextRiskRule[] = [
  {
    name: 'migration-words',
    tier: 'R3',
    re: /миграц|\bmigrat|\balter\s+table\b|\bdrop\s+table\b/i,
    why: 'the task text names a schema migration',
  },
  {
    name: 'secrets-words',
    tier: 'R3',
    re: /секрет|\bsecret|парол|\bpassword|\bapi[-_ ]?key|токен доступа|\baccess token/i,
    why: 'the task text names secrets or credentials',
  },
  {
    name: 'deploy-words',
    tier: 'R3',
    re: /деплой|выкладк|\bdeploy|\bhelm\b|\bterraform\b|\bkubernetes\b|\bk8s\b/i,
    why: 'the task text names deployment',
  },
  {
    name: 'ci-words',
    tier: 'R3',
    re: /пайплайн|\bpipeline|\bci\b|github actions|gitlab-ci/i,
    why: 'the task text names the CI pipeline',
  },
  {
    name: 'access-words',
    tier: 'R3',
    re: /авторизац|аутентифик|права доступа|\bauthenticat|\bauthoriz|\bpermission|\brbac\b/i,
    why: 'the task text names access control',
  },
  {
    name: 'concurrency-words',
    tier: 'R2',
    re: /параллельн|конкурентн|гонк[аиуе](?![а-яё])|\brace condition|\bconcurren|\bmutex|мьютекс|\bdeadlock|взаимоблокир|горутин|\bgoroutine|атомарн|\batomic/i,
    why: 'the task text names concurrency',
  },
  {
    name: 'contract-words',
    tier: 'R2',
    re: /контракт|публичн\w* api|\bpublic api|\bbreaking\b|\bopenapi|\bprotobuf|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/|формат\w* (?:файла|ответа|запроса|сообщени)|json-ключ|\bjson key/i,
    why: 'the task text names a public contract or wire format',
  },
  {
    name: 'deps-words',
    tier: 'R2',
    re: /зависимост|\bdependenc|\bupgrade\b|\bbump\b|lockfile|новый пакет|обнови\w* (?:пакет|библиотек)/i,
    why: 'the task text names dependencies',
  },
];

/** Имена правил, чьи слова есть в тексте, в порядке таблицы — факт для судьи риска. */
export function textRiskOf(text: string): string[] {
  return TEXT_RISK_RULES.filter((rule) => rule.re.test(text)).map((rule) => rule.name);
}
