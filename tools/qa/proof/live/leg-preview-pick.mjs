/**
 * Нога «выбор элемента в окне сайта» (P10): синтетический репозиторий с настоящим Vite-приложением
 * `packages/web` (зависимости — `pnpm install --offline` из магазина человека). Реестр запусков панели
 * поднимает `vite` в `packages/web`, как это делает человек; чат проекта показывает полосу сайта,
 * окно сайта идёт через прокси панели. Человек жмёт «Выбрать элемент», щёлкает заголовок `h1`
 * («Ledgerly»), просит поменять его текст. Суд: блок элемента дошёл одним сообщением, правка легла в
 * `packages/web`, окно сайта само показало новый текст (горячая замена Vite или её полная
 * перезагрузка страницы — названо по метке окна; драйвер страницу не перезагружает).
 */
import { join } from 'node:path';
import { openProjectChat } from '../../chat-walk.mjs';
import {
  dropWorkDir,
  git,
  humanTexts,
  installOffline,
  journalOf,
  liveStand,
  makeWorkDir,
  syntheticRepo,
  taskIds,
  until,
} from './common.mjs';
import { judgePick } from './judge.mjs';

const TITLE = 'Ledgerly';
const TARGET = 'Ledgerly PICK-OK';

export async function legPreviewPick({ dry, log, out, chromium }) {
  const workDir = makeWorkDir();
  const { dir: repo } = await syntheticRepo(join(workDir, 'repo'));
  installOffline(repo, log.line);
  const live = await liveStand({ label: 'p10-pick', dry, traceDir: out.dir, log: log.line });
  const browser = await chromium.launch();
  const { stand } = live;
  try {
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
    log.line(`сайт: ${run.url} (${run.dir ?? ''})`);

    const page = await openProjectChat(stand, browser, repo, 'ledgerly');
    // Улики окна сайта: ошибки консоли и страниц (с адресом кадра) и переходы кадров — пустое
    // окно после правки должно назвать причину, а не только «не показало».
    const siteEvents = [];
    const at = () => new Date().toISOString();
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning')
        siteEvents.push({ at: at(), kind: m.type(), url: m.location()?.url ?? '', text: m.text() });
    });
    page.on('pageerror', (e) => siteEvents.push({ at: at(), kind: 'pageerror', text: e.message }));
    page.on('framenavigated', (f) => {
      if (f !== page.mainFrame()) siteEvents.push({ at: at(), kind: 'navigated', url: f.url() });
    });
    const strip = page.locator('[data-site-open]');
    await strip.first().waitFor({ timeout: 30_000 });
    await strip.first().click();
    const pane = page.locator('[data-site-preview]');
    await pane.waitFor({ timeout: 30_000 });
    const frame = page.frameLocator('[data-site-preview] iframe');
    const heading = frame.locator('h1');
    await until(
      `окно сайта показывает «${TITLE}»`,
      async () => (await heading.textContent({ timeout: 2000 }).catch(() => '')) === TITLE,
      90,
    );
    const src = await pane.locator('iframe').getAttribute('src');
    const proxyOrigin = new URL(src).origin;
    const siteFrame = () => page.frames().find((f) => f.url().startsWith(proxyOrigin));
    await siteFrame()?.evaluate(() => {
      window.__p10Marker = 'same-document';
    });
    await page.screenshot({ path: join(out.dir, 'site-open.png') });

    await pane.getByRole('button', { name: 'Выбрать элемент' }).click();
    await heading.hover();
    await page.waitForTimeout(300);
    await heading.click();
    const chips = page.locator('[data-composer-chip]');
    await until('чип выбранного элемента', async () => (await chips.count()) === 1, 15, {
      every: 250,
    });
    const chip = ((await chips.first().textContent()) ?? '').trim();
    log.line(`чип: ${chip}`);
    await page.screenshot({ path: join(out.dir, 'chip.png') });

    const input = page.locator('textarea[data-chat-input]');
    await input.fill(`Поменяй текст этого элемента на «${TARGET}» — только его.`);
    await input.press('Enter');
    const frameText = await until(
      `окно сайта само показало «${TARGET}»`,
      async () => {
        const t = await heading.textContent({ timeout: 2000 }).catch(() => '');
        return t?.includes(TARGET) ? t : null;
      },
      dry ? 180 : 900,
      { every: 1500 },
    ).catch((err) => {
      log.line(err.message);
      return null;
    });
    const marker = await siteFrame()
      ?.evaluate(() => window.__p10Marker ?? 'reloaded')
      .catch(() => 'unknown');
    const refresh =
      marker === 'same-document'
        ? 'горячая замена (тот же документ)'
        : 'полная перезагрузка страницы Vite';
    log.line(`окно сайта обновилось: ${refresh}`);
    if (!frameText) {
      const f = siteFrame();
      const body = await f
        ?.evaluate(() => ({
          html: document.body?.innerHTML.length ?? -1,
          text: document.body?.innerText.slice(0, 200) ?? '',
        }))
        .catch((e) => ({ error: e.message }));
      log.line(`кадр сайта: ${f?.url() ?? 'нет'} ${JSON.stringify(body)}`);
    }
    out.json('site-events.json', siteEvents);
    log.line(`события окна сайта: ${siteEvents.length} (site-events.json)`);
    await page.screenshot({ path: join(out.dir, 'site-after.png') });
    const status = git(repo, ['status', '--porcelain', '--untracked-files=all']);
    // Имена — отдельными командами: `git()` срезает пробелы вывода, и колонка статуса первой
    // строки porcelain (« M путь») съезжает — срез по позиции отрезал бы букву пути.
    const diffFiles = [
      ...git(repo, ['diff', '--name-only']).split('\n'),
      ...git(repo, ['ls-files', '--others', '--exclude-standard']).split('\n'),
    ]
      .map((l) => l.trim().replaceAll('\\', '/'))
      .filter(Boolean);
    log.line(`изменено в репозитории: ${diffFiles.join(', ') || 'ничего'}`);
    out.json('diff.json', { status, patch: git(repo, ['diff']) });
    const journals = Object.fromEntries(
      taskIds(stand.coreHome).map((id) => [id, journalOf(stand.coreHome, id)]),
    );
    out.json('journals.json', journals);
    const messages = humanTexts(stand.coreHome);
    out.json('human-texts.json', messages);
    const verdict = judgePick({ messages, diffFiles, frameText, target: TARGET, chip });
    verdict.facts = { site: run.url, proxy: proxyOrigin, refresh };
    return verdict;
  } finally {
    await stand
      .api('/project-runner/stop', { method: 'POST', body: { path: repo, dir: 'packages/web' } })
      .catch(() => undefined);
    await browser.close().catch(() => undefined);
    await live.close();
    dropWorkDir(workDir, { dry, outDir: out.dir, log: log.line });
  }
}
