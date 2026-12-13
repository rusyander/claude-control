/**
 * Сторож версий моделей: прежние поколения моделей (Claude 3/4/5, старые id OpenAI, Gemini,
 * Qwen, Kimi) не возвращаются в репозиторий там, где должна стоять текущая модель, — в
 * примеры, заглушки, тесты, подписи справки.
 *
 *   node tools/qa/check-model-versions.mjs             — проверка, exit 1 на находке
 *   node tools/qa/check-model-versions.mjs --selftest  — сторож обязан краснеть на подброшенной строке
 *
 * Статический прогон: ни стенда, ни сети. Читает все текстовые файлы, которые знает git
 * (отслеживаемые и новые неигнорируемые), кроме `.agent/` и `node_modules`.
 *
 * Проверка в обе стороны. Прежний id вне `KEEP` — находка. Запись `KEEP`, под которую не
 * попало ни одного вхождения, — тоже находка: разрешение пережило то, что оно разрешало,
 * и молча пропустит следующий прежний id в том же файле.
 *
 * Датированные снимки Claude (`claude-…-20250929`) — формат, а не поколение: их держат
 * разбор транскриптов и тесты формата, сторож их не видит.
 *
 * Опись кадра справки (`frames.json`) — текст того, что на картинке, под печатью. Править её
 * рядом с прежней картинкой — ложь описи, поэтому прежний id там печатается долгом
 * пересъёмки и не краснеет: уходит, когда кадр снят заново.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');

/** Текущие id по поставщикам (сверено 15.11.2026). Самопроверка требует, чтобы сторож их не трогал. */
export const CURRENT = {
  anthropic: [
    'claude-fable-5-2',
    'claude-mythos-5-2',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'Claude Opus 5.5',
    'Sonnet 5.5',
    'Haiku 5.5',
    'Fable 5.2',
    'Mythos 5.2',
  ],
  openai: ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  google: [
    'gemini-4-carbon',
    'gemini-3.1-pro-preview',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
  ],
  alibaba: ['qwen3.8-max'],
  moonshot: ['kimi-k3.1-pro'],
};

/** Прежние поколения: Claude — по id и по названию, остальные — по id. */
export const STALE = [
  /claude-(?:opus|sonnet|haiku)-(?:3|4)(?:-\d)?(?!\d)|claude-3(?:-\d)?-(?:opus|sonnet|haiku)|claude-(?:opus|sonnet)-5(?![-\d])|claude-(?:fable|mythos)-5(?:-1)?(?![-\d])|\b(?:Opus|Sonnet|Haiku) 4(?:\.\d)?\b|\b(?:Opus|Sonnet) 5(?![.\d])|\b(?:Fable|Mythos) 5(?:\.1)?(?![.\d])/g,
  /\bgpt-4o(?!-20\d\d)|gpt-4\.1|\bgpt-5(?:\.\d)?(?:-codex[-\w]*)?(?![-.\w])|\bo4-mini\b|\bo3\b|gpt-6-sol|gemini-(?:1\.5|2\.0|2\.5)-|gemini-3-pro|qwen3-coder-plus|qwen3-max\b|qwen-max\b|kimi-k2|moonshot-v1|kimi-latest/g,
];

/** Датированный снимок Claude: маскируется до поиска. */
const DATED = /claude-[a-z0-9-]*?-\d{8}\b/g;

/**
 * Места, где прежний id — правда, а не устаревший пример. `path` — путь или маска (`*`, `**`),
 * `pattern` — если задан, разрешена только строка, где он находится: соседняя строка того же
 * файла с прежним id остаётся находкой.
 */
export const KEEP = [
  // Прошлые данные: цены и расчёты по транскриптам, где модель записана такой, какой была.
  {
    path: 'packages/pricing/src/pricing.ts',
    why: 'строки прайса прошлых моделей — транскрипт считается по цене своей модели',
    // Только строки таблицы и названные пояснения: умолчание или пример в коде — находка.
    pattern:
      /^\s*\{ id: 'claude-[a-z0-9-]+', label: 'Claude [A-Z][a-z]+ [\d.]+', price: p\(|^ \* Opus 4\.8 стоит \$5\/\$25, то есть завышала|Старое имя `claude-3-opus-…`|Объявленный подъём Sonnet 5|`claude-haiku-3-5` ↔ `claude-3-5-haiku`|отдавал `claude-fable-5\[1m\]`|приведения `claude-fable-5-1m`|псевдоним `claude-opus-4-0` = Opus 4|объявлено для Sonnet 5 \(подъём/,
  },
  { path: 'packages/pricing/src/pricing.test.ts', why: 'тесты цен прошлых моделей' },
  { path: 'packages/pricing/src/contour-spend.test.ts', why: 'расход контура по прошлым моделям' },
  {
    path: 'apps/server/src/domains/analytics/pricing-source.test.ts',
    why: 'разбор прайса с прошлыми моделями',
  },
  {
    path: 'apps/server/src/domains/analytics/pricing-source.ts',
    why: 'цитаты строк прайса в описании разбора',
    pattern: /Claude Opus 4\.1 \(\[deprecated|`Claude Sonnet 5 \[through|смену цены Sonnet 5/,
  },
  {
    path: 'apps/server/src/domains/analytics/scanner.test.ts',
    why: 'сканер транскриптов прошлых моделей',
  },
  {
    path: 'apps/server/src/domains/analytics/scanner.sessions.test.ts',
    why: 'сканер сессий прошлых моделей',
  },
  {
    path: 'apps/server/src/domains/analytics/scanner.foreign*.test.ts',
    why: 'транскрипты чужих CLI с моделями того времени, цена задаётся в тесте',
  },
  {
    path: 'apps/server/src/domains/analytics/scanner/scan-file.ts',
    why: 'история: объявленный и отменённый подъём цены',
    pattern: /подъём Sonnet 5/,
  },
  {
    path: 'apps/server/src/domains/analytics/token-audit/token-audit.test.ts',
    why: 'аудит токенов прошлых моделей',
  },
  {
    path: 'apps/server/src/domains/analytics/token-audit/window-weight.test.ts',
    why: 'вес окна прошлых моделей',
  },
  {
    path: 'apps/server/src/domains/analytics/token-audit/window-weight.ts',
    why: 'обоснование весов по прошлым ценам',
    pattern: /\(Opus 5\.5 4, Opus 4\.5–5 5|^ \* Haiku 4\.5 1, Haiku 3\.5 0,8\)/,
  },
  {
    path: 'apps/server/src/routes/analytics-routes/analytics-routes.integration.test.ts',
    why: 'аналитика по транскриптам прошлых моделей',
  },
  { path: 'apps/core/src/economy/price/*.test.ts', why: 'цена ядра по прошлым моделям' },
  { path: 'apps/core/src/hop-host/price.test.ts', why: 'цена хопа по прошлым моделям' },
  {
    path: 'apps/core/src/hop-host/money.integration.test.ts',
    why: 'деньги хопа по прошлой модели',
  },
  {
    path: 'apps/core/src/observer/route-mismatch.test.ts',
    why: 'датированный формат и снимки псевдонимов',
  },
  {
    path: 'apps/core/src/observer/route-mismatch.ts',
    why: 'пример формата датированного снимка',
    pattern: /датированный снимок псевдонима/,
  },
  {
    path: 'apps/server/src/domains/kit/model-fallback-hint.test.ts',
    why: 'откат на старшую прошлую модель',
  },
  {
    path: 'apps/server/src/domains/kit/hooks.test.ts',
    why: 'откат на прошлую модель в транскрипте',
  },
  {
    path: 'apps/server/assets/kit/agentdeck-kit/hooks/lib/prompt/model-fallback-hint.mjs',
    why: 'история: замеченный вживую откат',
    pattern: /turns on claude-opus-4-8/,
  },
  {
    path: 'apps/server/src/domains/chat/model-cascade.test.ts',
    why: 'датированные и чужие id как нераспознанный ввод',
  },
  { path: '**/*.jsonl', why: 'записанный вывод настоящих CLI' },
  { path: '**/__fixtures__/**', why: 'записанные снимки и прайс того дня' },
  {
    path: 'apps/server/src/domains/platform/drivers/conformance/catalog-shapes.ts',
    why: 'записанные формы каталогов платформ',
    pattern:
      /'openai\/gpt-4o-mini'|\/openai\/gpt-4o-mini\/endpoints|'google\/gemini-2\.5-flash-image'/,
  },
  { path: 'changelog/entries/**', why: 'опубликованная история изменений' },
  // История: датированные записи живых прогонов.
  {
    path: 'apps/server/src/domains/model-cascade/model-cascade.ts',
    why: 'история: живой прогон ушёл на прошлую модель',
    pattern: /пошёл на `claude-sonnet-4-6`|при том что в каталоге есть/,
  },
  {
    path: 'apps/server/src/domains/model-cascade/model-cascade.test.ts',
    why: 'история: живой прогон ушёл на прошлую модель',
    pattern: /уходил в `claude-sonnet-4-6`|знает Sonnet 5/,
  },
  {
    path: 'apps/server/src/domains/platform/routing/routing.ts',
    why: 'история: живой прогон 14.09.2026',
    pattern: /назвалась Claude Opus 5/,
  },
  {
    path: 'apps/server/src/domains/platform/routing/routing.test.ts',
    why: 'история: живой прогон 14.09.2026',
    pattern: /Opus 5 — промпт контура/,
  },
  {
    path: 'apps/server/src/routes/chat/run-routes/run-routes.ts',
    why: 'история: живой прогон 29.09',
    pattern: /шёл Sonnet 5/,
  },
  {
    path: 'apps/server/src/routes/chat/run-routes/run-routes.integration.test.ts',
    why: 'история: живой прогон 29.09',
    pattern: /шёл Sonnet 5/,
  },
  {
    path: 'apps/server/src/domains/platform/models/models.test.ts',
    why: 'история: свип run-env 03.11',
    pattern: /свип run-env, 03\.11/,
  },
  {
    path: 'packages/contracts/src/app-settings.ts',
    why: 'обоснование: разница цен поколений Opus',
    pattern: /Opus 4\.1 стоит втрое дороже Opus 4\.8/,
  },
  {
    path: 'apps/web/src/pages/Settings/PricingCard/PricingCard.tsx',
    why: 'обоснование: разница цен поколений Opus',
    pattern: /тогда как Opus 4\.8 стоит \$5\/\$25/,
  },
  {
    path: 'apps/web/src/shared/config/i18n/help/*/topics/analytics.ts',
    why: 'справка: пример разницы цен поколений Opus',
    pattern: /Opus 4\.1 (?:почти вчетверо|is almost four times)/,
  },
  // Устаревшие формы, которые код обязан узнавать.
  {
    path: 'apps/server/src/domains/models/models.test.ts',
    why: 'устаревший псевдоним claude-3 узнаётся',
    pattern: /claude-3-5-sonnet-latest/,
  },
  {
    path: 'apps/server/src/domains/groups/model.test.ts',
    why: 'снятая модель Codex',
    pattern: /codex-spark/,
  },
  {
    path: 'apps/server/src/lib/cli-args/cli-args.test.ts',
    why: 'ARN Bedrock — формат',
    pattern: /arn:aws:bedrock/,
  },
  // Каталог контура и платформ: имена, которые отдаёт чужой сервер.
  {
    path: 'apps/server/src/routes/model-routes/model-routes.integration.test.ts',
    why: 'образец каталога /models контура',
  },
  {
    path: 'apps/server/src/domains/platform/apply/profile.test.ts',
    why: 'имя модели в профиле платформы',
  },
  {
    path: 'apps/server/src/domains/platform/drivers/drivers.test.ts',
    why: 'признак vision в имени модели платформы',
  },
  {
    path: 'apps/server/src/domains/platform/probe/probe.test.ts',
    why: 'каталог платформы в форме catalog-shapes',
  },
  {
    path: 'packages/stub-model/src/clients/oracle.test.ts',
    why: 'пример формы провода из документации поставщика',
  },
  {
    path: 'apps/web/src/shared/config/i18n/help/*/topics/platform.ts',
    why: 'подпись кадра настоящего стенда',
    pattern: /gpt-4o-mini/,
  },
  {
    path: 'apps/web/public/help/platform/connect/frames.json',
    why: 'кадр каталога настоящего стенда',
  },
  {
    path: 'apps/web/src/pages/Chat/ChatHeader/ChatHeader.cli.render.test.tsx',
    why: 'имя семейства models.dev',
    pattern: /family: 'qwen-max'/,
  },
  {
    path: 'apps/web/src/pages/Chat/model/useChatModelPrefs.test.tsx',
    why: 'имя семейства models.dev',
    pattern: /family: 'qwen-max'/,
  },
  {
    path: 'apps/web/public/help/endpoints/local/frames.json',
    why: 'карточка каталога раскрывает весь список CLI, прежние версии в нём есть',
  },
  // Выбор модели убирает прежние версии из каталога — тесту нужен каталог с ними.
  {
    path: 'apps/web/src/shared/lib/chat-model/index.test.ts',
    why: 'каталог с прежними версиями на входе выбора',
  },
  {
    path: 'apps/mobile/src/features/chat/Composer/composerModels.test.ts',
    why: 'каталог с прежними версиями на входе выбора',
  },
  { path: 'tools/qa/check-model-versions.mjs', why: 'шаблоны самого сторожа' },
];

const SKIP = [/^\.agent\//, /(^|\/)node_modules\//];
const BINARY =
  /\.(?:png|jpe?g|gif|webp|ico|pdf|apk|aab|zip|gz|woff2?|ttf|otf|mp4|webm|wasm|jar|keystore)$/i;
const FRAME_INVENTORY = /^apps\/web\/public\/help\/.+\/frames\.json$/;
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** Маска пути → RegExp: `**` — любые каталоги, `*` — любые символы, кроме `/`. */
export function globToRegExp(glob) {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (glob.startsWith('**/', index)) {
      source += '(?:.*/)?';
      index += 2;
    } else if (glob.startsWith('**', index)) {
      source += '.*';
      index += 1;
    } else if (char === '*') source += '[^/]*';
    else source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

/** Прежние id в строке: [match]. Датированные снимки замаскированы. */
export function findStale(line) {
  const masked = line.replace(DATED, (dated) => ' '.repeat(dated.length));
  return STALE.flatMap((re) => [...masked.matchAll(re)].map((match) => match[0]));
}

/**
 * Нарушения по набору файлов { путь: текст }. `owed` собирает строки описей кадров справки
 * (долг пересъёмки). Записи `KEEP` без единого вхождения — тоже нарушения.
 */
export function audit(files, keep = KEEP, owed = []) {
  const rules = keep.map((entry) => ({ ...entry, re: globToRegExp(entry.path), used: 0 }));
  const problems = [];
  for (const [file, source] of Object.entries(files)) {
    const fileRules = rules.filter((rule) => rule.re.test(file));
    const frame = FRAME_INVENTORY.test(file);
    source.split('\n').forEach((line, index) => {
      const hits = findStale(line);
      if (!hits.length) return;
      const rule = fileRules.find(
        (candidate) => !candidate.pattern || candidate.pattern.test(line),
      );
      if (rule) rule.used += 1;
      else if (frame) owed.push(`${file}:${index + 1}`);
      else
        problems.push(
          `${file}:${index + 1}: прежняя модель «${[...new Set(hits)].join('», «')}» — ${line.trim().slice(0, 160)}`,
        );
    });
  }
  for (const rule of rules)
    if (!rule.used)
      problems.push(
        `KEEP ${rule.path}${rule.pattern ? ` ${rule.pattern}` : ''}: ни одного вхождения — разрешение устарело, уберите запись (${rule.why})`,
      );
  return problems;
}

/** Все текстовые пути git (отслеживаемые и новые неигнорируемые). */
function readTree() {
  const git = (args) =>
    execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
      .split('\n')
      .filter(Boolean);
  const files = {};
  for (const file of new Set([
    ...git(['ls-files']),
    ...git(['ls-files', '--others', '--exclude-standard']),
  ])) {
    if (SKIP.some((re) => re.test(file)) || BINARY.test(file)) continue;
    const full = join(ROOT, file);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const buffer = readFileSync(full);
    if (buffer.subarray(0, 8000).includes(0)) continue;
    files[file] = buffer.toString('utf8');
  }
  return files;
}

function selftest() {
  let failed = 0;
  const expect = (ok, label) => {
    console.log(`${ok ? '✓' : '✕'} ${label}`);
    if (!ok) failed += 1;
  };
  // Подброшенные id собираются из частей: буквально их в сторож не кладём.
  const opus = ['claude', 'opus', '4', '8'].join('-');
  const sonnet = ['claude', 'sonnet', '5'].join('-');
  const legacy = ['claude', '3', '5', 'sonnet'].join('-');
  const named = ['Sonnet', '4.6'].join(' ');
  const openai = ['gpt', '4o', 'mini'].join('-');
  const codex = ['gpt', '5.1', 'codex'].join('-');
  const gemini = ['gemini', '2.5', 'flash'].join('-');
  const kimi = ['kimi', 'k2'].join('-');
  const mythos = ['Mythos', '5'].join(' ');
  const planted = 'apps/web/src/pages/Planted.tsx';
  for (const id of [opus, sonnet, legacy, named, openai, codex, gemini, kimi, mythos])
    expect(
      audit({ [planted]: `const model = '${id}';\n` }, []).length === 1,
      `прежняя модель ${id} — находка`,
    );
  const current = Object.values(CURRENT).flat();
  expect(
    audit({ [planted]: current.map((id) => `'${id}'`).join('\n') }, []).length === 0,
    `текущие модели (${current.length}) — не находки`,
  );
  const snapshot = `${opus.replace('-8', '-5')}-${'2025'}1101`;
  expect(
    audit({ [planted]: `'${snapshot}'\n` }, []).length === 0,
    'датированный снимок — не находка',
  );
  const owed = [];
  expect(
    audit({ 'apps/web/public/help/x/y/frames.json': `"${opus}"\n` }, [], owed).length === 0 &&
      owed.length === 1,
    'опись кадра справки — долг пересъёмки, не находка',
  );
  expect(
    audit({ 'apps/web/public/help/x/y/captions.json': `"${opus}"\n` }, []).length === 1,
    'тот же текст в другом файле справки — находка',
  );
  const narrow = [{ path: 'docs/*.md', why: 'история', pattern: /живой прогон/ }];
  expect(
    audit({ 'docs/a.md': `живой прогон шёл на ${opus}\nпример: ${opus}\n` }, narrow).length === 1,
    'строка вне шаблона записи KEEP — находка, строка в шаблоне — нет',
  );
  expect(
    audit({ 'docs/a.md': `живой прогон шёл на ${opus}\n` }, [
      ...narrow,
      { path: 'gone/**', why: 'x' },
    ]).length === 1,
    'запись KEEP без вхождений — находка',
  );
  expect(
    globToRegExp('**/__fixtures__/**').test('apps/core/src/a/__fixtures__/b/c.ts'),
    'маска ** — любые каталоги',
  );
  expect(!globToRegExp('apps/*/x.ts').test('apps/a/b/x.ts'), 'маска * — не пересекает каталог');
  // Подброс в настоящее дерево: ровно на одну находку больше, чем без него.
  const tree = readTree();
  const baseline = audit(tree).length;
  const withPlant = audit({ ...tree, [planted]: `export const model = '${sonnet}';\n` }).length;
  expect(
    withPlant === baseline + 1,
    `подброс в дерево (${Object.keys(tree).length} файлов) — +1 находка`,
  );
  const unused = audit(tree, [...KEEP, { path: 'apps/web/src/never-there.ts', why: 'x' }]).length;
  expect(unused === baseline + 1, 'лишняя запись KEEP в настоящем дереве — +1 находка');
  // Запись KEEP на файл кода (не тест, не снимок) обязана быть строкой, а не всем файлом:
  // подброшенное в него умолчание с прежней моделью — находка.
  const stale = ['claude', 'sonnet', '4', '6'].join('-');
  for (const { path } of KEEP) {
    if (!CODE_FILE.test(path) || /[*]|\.test\.|__fixtures__|check-model-versions/.test(path))
      continue;
    if (!(path in tree)) continue;
    const mutant = `${tree[path]}\nexport const DEFAULT_MODEL = '${stale}';\n`;
    expect(
      audit({ ...tree, [path]: mutant }).length === baseline + 1,
      `умолчание с прежней моделью в ${path} — находка`,
    );
  }
  console.log(failed ? `\n✕ самопроверка провалена: ${failed}` : '\n✓ сторож умеет краснеть');
  return failed;
}

if (process.argv.includes('--selftest')) process.exit(selftest() ? 1 : 0);

const files = readTree();
const owed = [];
const problems = audit(files, KEEP, owed);
console.log(`просмотрено файлов: ${Object.keys(files).length}, записей KEEP: ${KEEP.length}`);
if (owed.length)
  console.log(
    `кадры справки с прежней моделью на картинке (долг пересъёмки, не краснеет): ${owed.length} — ${owed.join(', ')}`,
  );
if (problems.length) {
  console.log(
    `\n✕ прежние модели (${problems.length}):\n${problems.map((p) => `  ${p}`).join('\n')}`,
  );
  console.log(
    '\nЗамените на текущий id (список CURRENT в начале сторожа). Прошлые данные — цены, записанный вывод CLI, датированные записи живых прогонов — вносятся в KEEP с причиной.',
  );
  process.exit(1);
}
console.log('✓ прежних моделей вне KEEP нет');
