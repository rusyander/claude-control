/**
 * Кейс help-005: справка на английском не показывает сырых ключей и русского
 * текста — каждый документ целиком на английском, строк вида `help.xxx` нет.
 *
 * Кейс просит пять любых тем — здесь берутся ВСЕ темы реестра
 * `pages/Help/model/topics.constants.ts`: новая тема попадает в проверку сама. Язык —
 * настоящая настройка панели (`language: 'en'` в state.json стенда до старта).
 * Русский ищется по кириллице в видимом тексте документа: `tsc` сверяет
 * полноту `en` с `ru` по ключам, но не видит русскую строку, вписанную прямо в
 * компонент, и ключ, вызванный под несуществующим именем.
 *
 * Запуск: `node tools/qa/check-help-english.mjs` (стенд поднимается сам).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { REPO, runOnStand, wait } from './throwaway-stand.mjs';

const registry = readFileSync(
  join(REPO, 'apps/web/src/pages/Help/model/topics.constants.ts'),
  'utf8',
);
const TOPICS = [...new Set([...registry.matchAll(/\bid:\s*'([^']+)'/g)].map((match) => match[1]))];
/** `help.common.back` английского словаря справки — читается из исходника, не переписывается. */
const HELP_BACK_EN = /\bback:\s*'([^']+)'/.exec(
  readFileSync(join(REPO, 'apps/web/src/shared/config/i18n/help/en.ts'), 'utf8'),
)?.[1];
if (!HELP_BACK_EN) throw new Error('help/en.ts: не найден help.common.back');
const CYRILLIC = /[А-Яа-яЁё]+(?:[\s,.:;«»-]+[А-Яа-яЁё]+)*/g;
/**
 * Слова синтаксиса, который панель разбирает буквально: заголовок правила в
 * CLAUDE.md — «## ПРАВИЛО: …» на любом языке интерфейса. Перевести его значило
 * бы научить человека писать заголовок, который панель не узнает.
 */
const SYNTAX = /ПРАВИЛО/g;
/**
 * Русское в кавычках “…” или "…" — цитата данных, а не непереведённый текст:
 * строка файла на английском кадре, пример склонений фамилии в «Защите данных».
 * Ёлочки не прощаются: английский текст ими не цитирует данные, а называет
 * кнопки и вопросы — русское там и есть непереведённое.
 */
const unquotedRussian = (text) =>
  text
    .replace(/“[^”\n]*”|"[^"\n]*"/g, ' ')
    .replace(SYNTAX, ' ')
    .match(CYRILLIC) ?? [];

await runOnStand({ label: 'help-english', settings: { language: 'en' } }, async (stand, check) => {
  check('темы прочитаны из реестра', TOPICS.length >= 5, `${TOPICS.length}`);
  const browser = await chromium.launch();
  try {
    const page = await stand.newPage(browser, { height: 900 });
    for (const topic of TOPICS) {
      await page.goto(`${stand.webUrl}/help?topic=${topic}`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { level: 1 }).first().waitFor({ timeout: 30_000 });
      // Английский словарь — отдельный чанк, и пока он едет, `t()` по замыслу отдаёт
      // русский (`i18n/instance.ts`): под нагрузкой стенда 400 мс не хватало, и
      // документ читался наполовину русским. Признак, что словарь применён, —
      // боковая панель без кириллицы; не дождались — это отдельный провал, а не
      // повод читать документ.
      // Словарь справки — третий чанк: лоадер /help грузит его по языку на момент
      // входа, а это русский, пока настройки стенда не переключили панель на
      // английский; английская справка дотягивается уже после (`useHelpDictionary`).
      // Боковая панель английская, а документ ещё русский — так «commands» и
      // «platform» краснели под нагрузкой (20.11). Признак второго словаря —
      // ссылка «All sections» (`help.common.back`) в самом документе.
      const applied = await page
        .waitForFunction(
          (back) =>
            !/[А-Яа-яЁё]/.test(document.querySelector('nav')?.innerText ?? 'н') &&
            (document.querySelector('main')?.innerText ?? '').includes(back),
          HELP_BACK_EN,
          { timeout: 30_000 },
        )
        .then(
          () => true,
          () => false,
        );
      check(
        `${topic}: английский словарь применился`,
        applied,
        'за 30 с боковая панель или документ не перешли на английский словарь',
      );
      // Язык не применился — дальше каждая тема ждала бы те же 30 с впустую.
      if (!applied) break;
      await wait(400);
      const text = await page.locator('main').innerText();
      const raw = [...new Set(text.match(/\bhelp\.[a-zA-Z_][\w.]*/g) ?? [])];
      const russian = [...new Set(unquotedRussian(text))];
      check(`${topic}: нет сырых ключей help.…`, raw.length === 0, raw.join(', '));
      // В подробностях — окружение каждого слова: по одному слову не решить,
      // непереведённый это текст или данные (синтаксис, строка файла).
      const around = (word) => {
        const at = text.indexOf(word);
        return text.slice(Math.max(0, at - 50), at + word.length + 30).replace(/\s+/g, ' ');
      };
      check(
        `${topic}: нет русского текста`,
        russian.length === 0,
        russian.slice(0, 8).map(around).join('\n    '),
      );
    }
    const nav = await page.locator('nav').first().innerText();
    check('боковая панель тоже на английском', !CYRILLIC.test(nav), nav.slice(0, 200));
    check('страница без необработанных ошибок', page.errors.length === 0, page.errors.join(' | '));
  } finally {
    await browser.close();
  }
});
