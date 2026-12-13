/**
 * ПРИЁМОЧНАЯ ПРОБА НА НАСТОЯЩИХ CLI — третий этаж §9 плана переноса.
 *
 * `check-portability-probe.mjs` держит дорогу пробы на ПОДДЕЛЬНОМ CLI и умеет
 * краснеть без единой установки. Здесь — то, чего подделка не скажет: ведёт ли
 * себя установленный CLI человека так, как обещает отчёт верности. Одноразовая
 * панель, `POST /api/portability/probe` на обоих уровнях, настоящий бинарь.
 *
 * Красное — любое из:
 *  - строка `mismatch`: обещали одно, CLI сделал другое (дефект переноса);
 *  - CLI не найден в PATH панели;
 *  - прогон до модели не дошёл (`run_failed`, `timed_out`, `emit_failed`,
 *    `no_stub_endpoint`, `no_one_shot`): «не проверено» здесь значило бы, что
 *    проба промолчала ровно там, где её спрашивали.
 * Честное «не проверено» (`no_probe_recipe`, `needs_panel_runtime`,
 * `target_reads_real_home` и т.п.) — не красное: это названная граница пробы.
 *
 * Живая проба 09.10.2026 нашла этим прогоном шесть дефектов у OpenCode и
 * Continue (docs/PORTABILITY-DESIGN.ru.md §8.1).
 *
 * Запуск: `node tools/qa/check-portability-probe-live.mjs <cli> [<cli> …]`
 * (например `opencode continue`). Нужны установленные CLI; модель не нужна —
 * её играет заглушка пробы. Каталоги CLI человека не трогаются: проба пишет
 * только во временный дом.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runOnStand } from './throwaway-stand.mjs';

const targets = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
if (targets.length === 0) {
  console.error('Укажите CLI: node tools/qa/check-portability-probe-live.mjs opencode continue');
  process.exit(2);
}

/** Пробег, не дошедший до модели: «не проверено» тут — молчание пробы, а не граница. */
const SILENT = new Set([
  'run_failed',
  'timed_out',
  'emit_failed',
  'no_stub_endpoint',
  'no_one_shot',
]);

// Установщики uv и goose кладут бинарь в `~/.local/bin`, а уже открытая
// оболочка о нём не знает до перезапуска; npm — в свой глобальный каталог.
// Под nvm npm кладёт CLI рядом с node и claude (`C:\nvm4w\nodejs`), а стенд вырезает
// из PATH каждый каталог с claude: проверяемый CLI пропадал, и проба отвечала
// «CLI не найден». Поэтому в PATH стенда идут и каталоги, где оболочка видит сами цели.
const targetDirs = targets.flatMap((target) => {
  try {
    const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', [target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return found
      .split(/\r?\n/)
      .filter(Boolean)
      .map((file) => dirname(file.trim()));
  } catch {
    return [];
  }
});
const extraPath = [
  ...new Set([
    join(homedir(), '.local', 'bin'),
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : []),
    ...targetDirs,
  ]),
].filter((dir) => existsSync(dir));

// `--codex-model=<имя>` — модель в config.toml Codex «человека» стенда: проба берёт её из
// настроек и идёт ею. Так проверяется и подбор модели, и форма запроса этой модели
// (gpt-5.x шлёт `tools`, GPT-6 — `additional_tools`). Без флага конфига нет — умолчание CLI.
const codexModel = process.argv
  .find((arg) => arg.startsWith('--codex-model='))
  ?.slice('--codex-model='.length);
const codexHome = codexModel ? mkdtempSync(join(tmpdir(), 'probe-live-codex-')) : null;
if (codexHome) {
  writeFileSync(join(codexHome, 'config.toml'), `model = ${JSON.stringify(codexModel)}\n`, 'utf8');
  console.log(`config.toml Codex стенда: model = ${codexModel}`);
}

await runOnStand(
  { web: false, label: 'probe-live', extraPath, env: codexHome ? { CODEX_HOME: codexHome } : {} },
  async (stand, check) => {
    for (const target of targets) {
      for (const scope of ['global', 'project']) {
        const res = await stand.api('/portability/probe', {
          method: 'POST',
          body: { target, scope },
        });
        const report = res.body?.report;
        // Модель — та, что цель назвала заглушке: по ней видно, какая форма запроса мерилась.
        console.log(
          `\n${target}/${scope}: HTTP ${res.status}, бинарь ${report?.cliCommand ?? '—'}, ` +
            `модель ${report?.targetModel ?? '—'}`,
        );
        if (res.status !== 200) console.log(`   ${String(res.text ?? '').slice(0, 300)}`);
        for (const row of report?.rows ?? []) {
          console.log(
            `   ${row.verdict.padEnd(11)} ${row.layer.padEnd(10)} обещано ${row.promised}, ` +
              `ждали ${row.expected}, видели ${row.observed}` +
              `${row.skip ? ` (${row.skip})` : ''}${row.detail ? ` — ${String(row.detail).slice(0, 80)}` : ''}`,
          );
        }
        check(`${target}/${scope}: проба ответила`, res.status === 200);
        check(`${target}/${scope}: CLI найден`, report?.cliInstalled === true);
        const rows = report?.rows ?? [];
        const mismatched = rows.filter((row) => row.verdict === 'mismatch').map((row) => row.layer);
        check(
          `${target}/${scope}: обещания сходятся с поведением`,
          mismatched.length === 0,
          mismatched.join(', '),
        );
        const silent = rows
          .filter((row) => SILENT.has(row.skip))
          .map((row) => `${row.layer}:${row.skip}`);
        check(`${target}/${scope}: прогон дошёл до модели`, silent.length === 0, silent.join(', '));
        // Модель из настроек обязана дойти до заглушки: иначе мерилась другая форма запроса.
        if (codexModel && target === 'codex') {
          check(
            `${target}/${scope}: проба шла моделью из настроек`,
            report?.targetModel === codexModel,
            String(report?.targetModel),
          );
        }
      }
    }
    if (codexHome) rmSync(codexHome, { recursive: true, force: true });
  },
);
