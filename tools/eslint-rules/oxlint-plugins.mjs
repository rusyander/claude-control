// Плагин oxlint на JS (`jsPlugins` в `.oxlintrc.json`, имя `eslint-js`): правила ESLint и
// typescript-eslint, которых в oxlint нет (`no-restricted-syntax` с селекторами esquery) или чей
// двойник в oxlint ловит другое. Берётся ИХ ЖЕ реализация из пакетов `eslint` и
// `typescript-eslint` — то, что ловилось, ловится тем же кодом, а не пересказом. Правило ядра
// `no-absent-in-catch` подключается рядом, своим модулем `no-absent-in-catch.mjs`
// (имя `agentdeck-core`).
//
// Экспорт по умолчанию — так oxlint загружает плагин; запрет default-экспорта действует
// только во фронте (`apps/web/src`).

import { builtinRules } from 'eslint/use-at-your-own-risk';
import tseslint from 'typescript-eslint';

// Чем двойники oxlint расходятся с ESLint (сверено подложенными нарушениями):
// `no-unsafe-optional-chaining` видит сквозь `as` (`(a?.b as T).c`), `no-useless-assignment`
// ложно срабатывает, `no-undef` не читает комментарий `/* global … */`, `no-dupe-args` и
// `no-octal` у oxlint нет вовсе (в строгом коде это синтаксические ошибки, но `apps/mobile/*.js` —
// CommonJS), `no-unused-vars` не видит неиспользуемых `declare class`, `declare function`,
// `declare module X {}`.
export const ESLINT_CORE_RULES = [
  'no-restricted-syntax',
  'no-undef',
  'no-useless-assignment',
  'no-unsafe-optional-chaining',
  'no-dupe-args',
  'no-octal',
];
export const TYPESCRIPT_ESLINT_RULES = ['no-unused-vars'];

/** Правило по имени; нет такого — падение при загрузке, а не тихо пропавшая проверка. */
function pick(source, name, rule) {
  if (!rule) throw new Error(`oxlint-plugins: в ${source} нет правила ${name}`);
  return rule;
}

/**
 * Имена из комментариев `/* global a, b:writable -- пояснение *\/` (и `globals`). В ESLint их
 * объявляет сам линтер до запуска правил; среда JS-плагинов oxlint этого не делает, поэтому
 * `no-undef` получает их здесь. `имя:off` глобал снимает — как у ESLint.
 */
export function commentGlobals(sourceCode) {
  const names = new Set();
  for (const comment of sourceCode.getAllComments()) {
    if (comment.type !== 'Block') continue;
    const match = /^\s*globals?\s([\s\S]*)$/u.exec(comment.value);
    if (!match) continue;
    const body = match[1].split(/\s-{2,}\s/u)[0];
    for (const item of body.split(/[\s,]+/u)) {
      if (!item) continue;
      const [name, value] = item.split(':');
      if (value?.trim() === 'off') names.delete(name);
      else names.add(name);
    }
  }
  return names;
}

/** `no-undef` ESLint, который молчит об именах, объявленных комментарием `/* global *\/`. */
function noUndefWithCommentGlobals(rule) {
  return {
    meta: rule.meta,
    create(context) {
      const declared = commentGlobals(context.sourceCode);
      if (declared.size === 0) return rule.create(context);
      // Контекст oxlint заморожен: подменить `report` можно только во view поверх пустой цели.
      const report = (descriptor) => {
        const name = descriptor.data?.name ?? descriptor.node?.name;
        if (!declared.has(name)) context.report(descriptor);
      };
      const view = new Proxy(
        {},
        {
          get(_target, key) {
            if (key === 'report') return report;
            const value = Reflect.get(context, key, context);
            return typeof value === 'function' ? value.bind(context) : value;
          },
        },
      );
      return rule.create(view);
    },
  };
}

const coreRules = ESLINT_CORE_RULES.map((name) => {
  const rule = pick('eslint', name, builtinRules.get(name));
  return [name, name === 'no-undef' ? noUndefWithCommentGlobals(rule) : rule];
});
const typescriptRules = TYPESCRIPT_ESLINT_RULES.map((name) => [
  name,
  pick('typescript-eslint', name, tseslint.plugin.rules[name]),
]);

export default {
  meta: { name: 'eslint-js' },
  rules: Object.fromEntries([...coreRules, ...typescriptRules]),
};
