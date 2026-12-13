import { family } from './model-family.ts';
import type { CliRunFacts } from './types.ts';

/** Codex (OpenAI). Источник — каталог панели `providers/catalog/codex.ts` до переезда. */
export const codexRunFacts: CliRunFacts = {
  id: 'codex',
  name: 'Codex (OpenAI)',
  status: 'experimental',
  binary: { command: 'codex', windowsCommand: 'codex.cmd' },
  // Вход учётной записью ChatGPT — отказ CLI «…when using Codex with a ChatGPT account»
  // (`domains/provider-chat/cascade/cheap-deliver.ts`).
  login: 'account',
  // Адрес — из документации OpenAI API (`https://api.openai.com/v1/chat/completions`).
  vendorApi: { kind: 'openai', keyVars: ['OPENAI_API_KEY'], baseUrl: 'https://api.openai.com/v1' },
  cliRunnable: true,
  channels: [
    // Адрес — не переменной окружения, а таблицей `model_providers` в `config.toml`
    // (провайдер с `base_url`/`wire_api`, выбирается корневым `model_provider`). Ручка —
    // `/responses`: `wire_api = "chat"` codex больше не принимает и с таким конфигом не
    // стартует вовсе (живая проба 22.09.2026, `codex-cli 0.155.1`).
    {
      via: 'file',
      dialect: 'openai-responses',
      format: 'codex-toml',
      place: 'model_providers',
      perSession: false,
    },
  ],
  // Единственный аналог глубины среди чужих CLI — ключ конфига на запуск
  // `-c model_reasoning_effort=<low|medium|high>`. Кавычек из примеров документации нет:
  // их снимает оболочка, а argv уходит без неё.
  effort: { argv: ['-c', 'model_reasoning_effort={effort}'], values: ['low', 'medium', 'high'] },
  modelVendors: ['openai'],
  // Семейства текущей линейки Codex снизу вверх: Luna, Terra, Sol (Sol — модель CLI по
  // умолчанию). Astra стоит выше умолчания и в лестницу не входит: подбор понижает и выше
  // модели по умолчанию не поднимается. С каждой ступенью настоящий CLI прошёл пробу переноса
  // против заглушки модели 16.11.2026 (`check-portability-probe-live.mjs codex`, `codex-cli
  // 0.169.0`: gpt-6-luna, gpt-6.1-terra, gpt-6.1-sol, а также gpt-6-astra и умолчание CLI) —
  // это форма запроса и инструменты, а не ответ настоящей модели. Прежний
  // `run_failed` на них был заглушкой пробы, а не моделью: на GPT-6 CLI кладёт инструменты не
  // в `tools`, а элементом `additional_tools` в `input` (`portability/probe-stub.ts`).
  // Прежние кодовые семейства (gpt-codex, gpt-codex-spark) Codex снял.
  modelLadder: ['gpt-luna', 'gpt-terra', 'gpt-sol'],
  // Класс модели Codex по умолчанию (этап 18) — Sol, старшее семейство лестницы и модель по
  // умолчанию (Astra выше, но не умолчание): приор, человек правит его настройкой. Ступеней ядра
  // нет намеренно: `modelLadder` — семейства каталога, не имена `--model` (полные имена несут
  // версию), и ступени лестницы из них вышли бы выдуманными. Класс семейства по имени —
  // `modelClassNames`: младшие Luna и Terra не проходят пол `strong`, выдуманное имя — `unknown`
  // (F-111); класс назвать иначе может человек строкой класса своей модели.
  defaultCapability: 'strong',
  modelClassNames: [
    ...family('luna', 'light'),
    ...family('terra', 'standard'),
    ...family('sol', 'strong'),
    ...family('astra', 'frontier'),
  ],
};
