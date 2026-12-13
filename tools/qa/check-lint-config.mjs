/**
 * Кейс lint-config-001: правила линта живут только в `.oxlintrc.json`, и каждый
 * его блок `overrides[].files` указывает на файлы, которые есть в репозитории.
 * Блок для удалённого каталога молча ничего не проверяет — его правила как будто
 * включены, а на деле не действуют ни на один файл.
 *
 * Проверяет: в корне нет `eslint.config.mjs`; `oxlint --print-config` разбирает
 * конфиг без ошибки; у каждого шаблона из `files` существует постоянная часть пути
 * (каталог или файл до первого `*`, `?`, `[`, `{`); в каждом блоке хотя бы один
 * шаблон совпадает с файлом, отслеживаемым git. Отдельный шаблон без совпадений
 * допустим: семейство расширений вроде `.jsx` перечислено впрок. Стенд и CLI
 * не нужны, ничего не пишет.
 *
 * Запуск: `node tools/qa/check-lint-config.mjs [--config <путь к конфигу oxlint>]`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const configIndex = process.argv.indexOf('--config');
const config = configIndex > 0 ? process.argv[configIndex + 1] : '.oxlintrc.json';
const failures = [];

function expect(label, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (!ok) failures.push(`${label}: ${detail}`);
}

expect(
  'в корне нет eslint.config.mjs',
  !existsSync(join(root, 'eslint.config.mjs')),
  'файл найден',
);

const oxlint = join(root, 'node_modules', 'oxlint', 'bin', 'oxlint');
const printed = spawnSync(process.execPath, [oxlint, '-c', config, '--print-config'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
let resolved;
try {
  resolved = printed.status === 0 ? JSON.parse(printed.stdout) : null;
} catch {
  resolved = null;
}
expect(
  `oxlint --print-config разбирает ${config}`,
  resolved !== null,
  `код ${printed.status}: ${(printed.stderr || printed.stdout).trim().slice(0, 400)}`,
);

if (resolved) {
  const listed = spawnSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const tracked = listed.stdout.split('\0').filter(Boolean);
  expect(
    'git ls-files вернул список файлов',
    listed.status === 0 && tracked.length > 0,
    `код ${listed.status}`,
  );

  const overrides = resolved.overrides ?? [];
  expect('в конфиге есть блоки overrides', overrides.length > 0, 'блоков нет — сверять нечего');
  const roots = new Set();
  for (const [index, block] of overrides.entries()) {
    const patterns = block.files ?? [];
    for (const pattern of patterns) {
      const segments = pattern.split('/');
      const firstGlob = segments.findIndex((segment) => /[*?[{]/.test(segment));
      const fixed = (firstGlob === -1 ? segments : segments.slice(0, firstGlob)).join('/');
      if (fixed === '') continue;
      roots.add(fixed);
      expect(
        `overrides[${index}] «${pattern}»: путь ${fixed} существует`,
        existsSync(join(root, fixed)),
        'пути нет',
      );
    }
    const hits = patterns
      .map((pattern) => [pattern, tracked.find((file) => posix.matchesGlob(file, pattern))])
      .filter(([, file]) => file !== undefined);
    expect(
      `overrides[${index}] действует: ${hits.length} из ${patterns.length} шаблонов находят файлы${hits[0] ? ` (${hits[0][1]})` : ''}`,
      hits.length > 0,
      `ни один шаблон блока не находит отслеживаемых файлов: ${patterns.join(', ')}`,
    );
  }
  console.log(`Постоянных путей сверено: ${roots.size}.`);
}

if (failures.length > 0) {
  console.error(`\n${failures.length} провал(а):\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nВсе проверки конфига линта прошли.');
