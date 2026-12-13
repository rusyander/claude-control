/**
 * Нога «записанный сценарий» (P10): то же Vite-приложение синтетического репозитория, что у ноги
 * выбора элемента, — окружение «QA» проекта смотрит на него. Вкладка «Сценарии»: «Записать
 * сценарий» → ядро проходит стенд (модель открывает стартовую страницу и проверяет заголовок
 * «Ledgerly») → «Записать в кейс и спек». Затем:
 *   - «Прогнать все» — спек гонится без модели: «модель не вызывалась», за время прогона ни новой
 *     задачи ядра, ни `session.started`, ни запроса к заглушкам модели (сухой прогон);
 *   - драйвер меняет заголовок приложения («Kontor») — «Прогнать все» встаёт на расхождении:
 *     карточка с упавшим шагом и РОВНО одна задача прохода.
 *
 * Спек записи импортирует `playwright` — в репозиторий кладётся ссылка (junction) на пакет
 * agentdeck; снимается она отдельно и первой, до удаления каталога.
 *
 * `--sabotage model-call` (только `--dry`) — во время прогона драйвер сам зовёт заглушку модели:
 * суд «0 вызовов» обязан покраснеть.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  dropWorkDir,
  installOffline,
  journalOf,
  liveStand,
  makeWorkDir,
  REPO,
  syntheticRepo,
  taskIds,
  traceModelLines,
  until,
} from './common.mjs';
import { judgeMismatch, judgeReplayZero } from './judge.mjs';

const TITLE = 'Ledgerly';
const CHANGED = 'Kontor';
const GOAL = 'Открой стартовую страницу и проверь, что виден заголовок Ledgerly.';
const CATALOGS = ['packages/web/src/i18n/en.ts', 'packages/web/src/i18n/ru.ts'];

/** Снимок для суда «0 вызовов»: задачи ядра, `session.started` во всех журналах, запросы к модели. */
function snapshot(live) {
  const ids = taskIds(live.stand.coreHome);
  let sessions = 0;
  for (const id of ids)
    sessions += journalOf(live.stand.coreHome, id).filter(
      (l) => l.kind === 'session.started',
    ).length;
  const modelCalls = live.cliStub
    ? live.cliStub.requests.length + traceModelLines(live.trace).length
    : null;
  return { tasks: ids, sessions, modelCalls };
}

/** Ссылка `node_modules/playwright` репозитория → пакет agentdeck (спек записи его импортирует). */
function linkPlaywright(repo) {
  const link = join(repo, 'node_modules', 'playwright');
  if (existsSync(link)) return null;
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  symlinkSync(join(REPO, 'node_modules', 'playwright'), link, 'junction');
  return link;
}

/** Снять ссылку, не заходя внутрь: удаление каталога репозитория не должно дойти до agentdeck. */
function unlinkPlaywright(link) {
  if (!link) return;
  try {
    unlinkSync(link);
  } catch {
    rmdirSync(link);
  }
}

async function openRecorded(stand, page, path) {
  await page.goto(`${stand.webUrl}/tests?tab=recorded`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('nav');
  const picker = page.getByLabel('Проект', { exact: true });
  if ((await picker.count()) > 0) {
    const norm = (p) => p.replaceAll('\\', '/').toLowerCase();
    const options = await picker
      .locator('option')
      .evaluateAll((list) => list.map((o) => ({ value: o.value, text: o.textContent ?? '' })));
    const want = options.find((o) => norm(o.value) === norm(path) || o.text.includes(path));
    if (want) await picker.selectOption(want.value);
  }
  await page.getByRole('button', { name: 'Записать сценарий' }).waitFor({ timeout: 60_000 });
}

export async function legReplay({ dry, sabotage, log, out, chromium }) {
  if (sabotage === 'model-call' && !dry)
    throw new Error('--sabotage model-call — только с --dry (заглушка модели драйвера)');
  const workDir = makeWorkDir();
  const { dir: repo } = await syntheticRepo(join(workDir, 'repo'));
  installOffline(repo, log.line);
  const link = linkPlaywright(repo);
  const live = await liveStand({ label: 'p10-replay', dry, traceDir: out.dir, log: log.line });
  const browser = await chromium.launch();
  const { stand } = live;
  try {
    // Dev-сервер панель запускает только у проектов раздела «Проекты» — проект первым.
    const added = await stand.api('/projects', {
      method: 'POST',
      body: { path: repo, name: 'ledgerly' },
    });
    if (added.status >= 300) throw new Error(`проект не добавился: ${added.text}`);
    const started = await stand.api('/project-runner/start', {
      method: 'POST',
      body: { path: repo, dir: 'packages/web' },
    });
    if (started.status !== 200) throw new Error(`реестр запусков: ${started.text.slice(0, 600)}`);
    const run = await until(
      'Vite в packages/web работает и назвал адрес',
      async () => {
        const runs = (await stand.api('/project-runner')).body;
        return (Array.isArray(runs) ? runs : []).find(
          (r) =>
            r.projectPath.toLowerCase() === repo.toLowerCase() && r.status === 'running' && r.url,
        );
      },
      90,
    );
    log.line(`сайт: ${run.url}`);
    const saved = await stand.api('/project-tests/environment', {
      method: 'POST',
      body: { path: repo, environment: { title: 'QA', baseUrl: run.url, isDefault: true } },
    });
    const envId = (saved.body?.environments ?? []).find((e) => e.title === 'QA')?.id;
    if (!envId) throw new Error(`окружение QA: ${saved.text.slice(0, 600)}`);

    const page = await stand.newPage(browser, { width: 1440, height: 1200 });
    await page.goto(`${stand.webUrl}/`, { waitUntil: 'domcontentloaded' });
    await openRecorded(stand, page, repo);

    // ── запись ──
    await page.getByRole('button', { name: 'Записать сценарий' }).click();
    const modal = page.getByRole('dialog');
    await modal.getByLabel('Что пройти на стенде').fill(GOAL);
    await modal
      .getByLabel('Окружение')
      .selectOption(envId)
      .catch(() => undefined);
    const opened = page.waitForResponse((r) =>
      r.url().endsWith('/api/project-tests/recorded/walk'),
    );
    await modal.getByRole('button', { name: 'Начать проход' }).click();
    const walk = await (await opened).json().catch(() => ({}));
    if (!walk.taskId) throw new Error(`проход не начался: ${JSON.stringify(walk)}`);
    log.line(`проход записи: задача ${walk.taskId}`);
    const ended = modal.getByText(/Проход кончился: шагов \d+, удавшихся \d+, пробелов \d+/);
    await ended.waitFor({ timeout: dry ? 300_000 : 900_000 });
    log.line(`запись: ${(await ended.innerText()).trim()}`);
    await modal.getByLabel('Название сценария').fill('Заголовок Ledgerly');
    await modal.getByRole('button', { name: 'Записать в кейс и спек' }).click();
    const savedNote = modal.getByText(/Записано: /);
    await savedNote.waitFor({ timeout: 60_000 });
    const spec = /Записано: (\S+)/.exec((await savedNote.innerText()).trim())?.[1] ?? '';
    log.line(`спек: ${spec}`);
    await page.screenshot({ path: join(out.dir, 'recorded-saved.png') });
    if (spec && existsSync(join(repo, spec)))
      writeFileSync(join(out.dir, 'spec.txt'), readFileSync(join(repo, spec), 'utf8'));
    await modal
      .getByRole('button', { name: 'Готово', exact: true })
      .click()
      .catch(() => undefined);
    // Проход записи доходит до конца своей задачи: её поздние строки не должны лечь в счёт прогона.
    await page.waitForTimeout(5000);

    // ── прогон без модели ──
    const before = snapshot(live);
    await page.getByRole('button', { name: 'Прогнать все' }).click();
    if (sabotage === 'model-call') {
      log.line('порча model-call: драйвер зовёт заглушку модели посреди прогона');
      await fetch(`${live.cliStub.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-ant-stand-stub' },
        body: JSON.stringify({
          model: 'stub-model',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'sabotage' }],
        }),
      }).catch((e) => log.line(`порча: ${e.message}`));
    }
    const green = page.getByText(/Все записанные сценарии прошли \(\d+\), модель не вызывалась\./);
    const greenText = await green
      .first()
      .waitFor({ timeout: 240_000 })
      .then(() => green.first().innerText())
      .catch(async () =>
        page
          .getByTestId('recorded-replay-state')
          .innerText()
          .catch(() => ''),
      );
    const after = snapshot(live);
    await page.screenshot({ path: join(out.dir, 'replay-green.png') });
    const zero = judgeReplayZero({
      before,
      after,
      outcome: { ok: /модель не вызывалась/.test(greenText), text: greenText },
    });

    // ── правка интерфейса → расхождение ──
    for (const rel of CATALOGS) {
      const file = join(repo, rel);
      writeFileSync(
        file,
        readFileSync(file, 'utf8').replace(`'app.title': '${TITLE}'`, `'app.title': '${CHANGED}'`),
      );
    }
    log.line(`заголовок приложения → ${CHANGED}`);
    const before2 = snapshot(live);
    await page.getByRole('button', { name: 'Прогнать все' }).click();
    const cardLoc = page.getByTestId('recorded-mismatch');
    await cardLoc.waitFor({ timeout: 300_000 }).catch(() => undefined);
    // Задача прохода открывается при расхождении — ссылка на неё приходит с ответом прогона.
    await until(
      'ссылка на задачу прохода в карточке',
      async () => (await cardLoc.getByRole('link').count()) > 0,
      120,
    ).catch((e) => log.line(e.message));
    const cardText = (await cardLoc.innerText().catch(() => '')).trim();
    const href =
      (await cardLoc
        .getByRole('link')
        .first()
        .getAttribute('href')
        .catch(() => '')) ?? '';
    const card = {
      count: await cardLoc.count(),
      text: cardText,
      step:
        cardText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)[1] ?? '',
      links: await cardLoc.getByRole('link').count(),
      href,
    };
    await page.waitForTimeout(3000);
    const after2 = snapshot(live);
    await page.screenshot({ path: join(out.dir, 'replay-mismatch.png') });
    log.line(`карточка расхождения: ${cardText.replace(/\s+/g, ' ').slice(0, 300)}`);
    const mismatch = judgeMismatch({ before: before2, after: after2, card });
    out.json('snapshots.json', { before, after, before2, after2, card });
    return {
      checks: [...zero.checks, ...mismatch.checks],
      facts: { recordTask: walk.taskId, spec, site: run.url },
    };
  } finally {
    await stand
      .api('/project-runner/stop', { method: 'POST', body: { path: repo, dir: 'packages/web' } })
      .catch(() => undefined);
    await browser.close().catch(() => undefined);
    await live.close();
    unlinkPlaywright(link);
    dropWorkDir(workDir, { dry, outDir: out.dir, log: log.line });
  }
}
