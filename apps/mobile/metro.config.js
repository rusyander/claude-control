const { getDefaultConfig } = require('expo/metro-config');
const path = require('node:path');

/**
 * Приложение живёт в репозитории панели, но вне её pnpm-воркспейса: Metro не
 * дружит с изолированными симлинками pnpm, а менять линковку всему репозиторию
 * ради одного пакета дороже. Свои зависимости у него свои (npm), а типы
 * контрактов берутся ИЗ ИСХОДНИКОВ соседнего пакета — импортом только типов,
 * поэтому в бандл оттуда не попадает ни строчки.
 *
 * Пакет контрактов в watchFolders нужен именно для этого чтения: без него Metro
 * считает всё вне apps/mobile чужой территорией. Больше туда не добавляем — при
 * корне репозитория целиком Metro обходит и node_modules соседних приложений.
 *
 * Путь до репозитория можно передать переменной: релизный APK собирается с
 * укороченного пути (`pnpm mobile:apk` — иначе на Windows не проходит предел в
 * 260 символов), и подъёма на два уровня до репозитория оттуда уже нет.
 */
const projectRoot = __dirname;
// Прежнее имя переменной (до переименования продукта) понимается тоже.
const repoRootEnv =
  process.env.AGENTDECK_REPO_ROOT || process.env[`${['CLAUDE', 'CONTROL'].join('_')}_REPO_ROOT`];
const repoRoot = repoRootEnv ? path.resolve(repoRootEnv) : path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [path.resolve(repoRoot, 'packages/contracts')];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, 'node_modules')];
// Пакеты соседних приложений (у них своя линковка) сюда не тянем намеренно:
// один и тот же react в двух копиях ломает хуки.
config.resolver.disableHierarchicalLookup = true;

/**
 * Модули контрактов, которые нужны как ЗНАЧЕНИЯ, а не как типы: список
 * поддерживаемых вложений, два разбора предложений панели (разделение задач и
 * продолжение в чистой сессии) и разбор тест-кейсов. Каждый самодостаточен — ни
 * одного импорта, это условие записано в самих файлах ради сервера, — поэтому
 * резолвится напрямую в исходник и не тянет за собой zod. Бочку
 * `@agentdeck/contracts` так подключать нельзя: она импортирует zod,
 * которого в node_modules приложения нет.
 */
// `platform-models` — выбор модели прогона через контур (Т6): телефон зовёт ту же
// функцию, что сервер и шапка чата панели, а не третий расчёт.
const VALUE_MODULES = [
  'uploads',
  'task-split',
  'chat-handoff',
  'test-format',
  'chat-timing',
  'platform-models',
  // Выбор модели: свежая модель семейства — та же функция, что у панели; без импортов.
  'model-picks',
  // Разбор блоков агента (рисунок, колода): с 17.09.2026 без zod — колода берёт
  // потолки из `media-deck-model.ts`, а не из модуля со схемами.
  'media-block',
  // Коды текстов сервера: телефон переводит отказы своим словарём.
  'server-messages',
  // Лента разговора с агентом панели (А8): тот же разбор кадров, что у окна панели.
  'panel-agent-feed',
  // Идентификаторы наших слоёв: телефон считает по ним «сняты все слои или часть».
  // Отдельный модуль, а не `contracts/platform`, — тот тянет zod, которого здесь нет.
  'platform-layers',
  // Скрытие блока тикетов разделения из текста агента (лента чата): модуль тянет
  // только `brand.ts`, без zod.
  'split-tickets',
  // Слово режима в названии разговора («Картинка: …») на языке телефона; без импортов.
  'chat-title',
  // Ключ разговора чужого CLI (`codex:<id>`) из данных уведомления; без импортов.
  'foreign-chat-key',
  // Коды текстов карточки агента: телефон переводит карточку тем же словарём, что окно.
  'panel-agent',
  // Скрытие блока `agentdeck:escalate` из текста агента: заметку главному чату
  // рисует его карточка, в ленте ребёнка сырой JSON не нужен. Тянет только `brand.ts`.
  'chat-escalate',
  // Скрытие блока `agentdeck:sieves` (отчёт о ситах перед MR): его читает панель,
  // человеку сырой JSON не нужен. Тянет только `brand.ts`.
  'sieves',
  // Подпись решений ключом телефона: какие маршруты подписывать и точный текст
  // подписи — байт в байт как у сервера. Без импортов.
  'phone-signing',
  // «Ждёт вас» ядра (этап 12, P153): та же функция, что у доски и ретранслятора. Без импортов.
  'core/waiting',
  // Подключения систем (P207): один читатель адреса, почты и репозитория сайта. Без импортов.
  'integration-connections',
  // Невидимые знаки вопроса ядра — метками `⟨U+202E⟩`, как в карточке окна. Без импортов.
  'visible-controls',
];
const aliases = new Map(
  VALUE_MODULES.map((name) => [
    `@agentdeck/contracts/${name}`,
    path.resolve(repoRoot, `packages/contracts/src/${name}.ts`),
  ]),
);
const defaultResolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const filePath = aliases.get(moduleName);
  if (filePath) return { type: 'sourceFile', filePath };
  return (defaultResolve ?? context.resolveRequest)(context, moduleName, platform);
};

module.exports = config;
