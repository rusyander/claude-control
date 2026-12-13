/**
 * Нога «карточка лимита» (P10): форма запуска панели `/core/launch` → оценка → CLI получает отказ
 * окна подписки → оценка ждёт окна → карточка лимита на экране запуска и в окне задачи доски.
 *
 * Модель в обоих режимах — настоящий claude против шага окна `packages/stub-model` (образец P148):
 * естественный отказ окна настоящей модели вызвать нельзя, а ждать его — не проверка. Вход CLI —
 * поддельный токен подписки: окно подписки CLI сообщает только входу подписки, не ключу API.
 * `--real` печатает это прямо: нога одна и та же, «настоящего» отказа в ней нет.
 */
import {
  dropWorkDir,
  journalOf,
  liveStand,
  makeWorkDir,
  syntheticRepo,
  until,
  viewOf,
} from './common.mjs';
import { judgeLimit } from './judge.mjs';

export async function legLimitCard({ dry, log, out, chromium }) {
  if (!dry)
    log.line(
      'режим --real: нога карточки лимита — настоящий claude против шага окна заглушки (P148); естественный отказ окна не вызывается',
    );
  const workDir = makeWorkDir();
  const { dir: repo } = await syntheticRepo(`${workDir}/repo`);
  const live = await liveStand({
    label: 'p10-limit',
    dry,
    traceDir: out.dir,
    modelOpts: { window: true },
    cliEnv: {
      ANTHROPIC_MODEL: 'stub-model',
      CLAUDE_CODE_OAUTH_TOKEN: 'FAKE-VENDOR-OAUTH',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HTTP_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost',
    },
    log: log.line,
  });
  const browser = await chromium.launch();
  try {
    const { stand, client } = live;
    const page = await stand.newPage(browser, { width: 1440, height: 2400 });
    await page.goto(`${stand.webUrl}/core/launch`);
    const form = page.locator('[data-core-launch-form]');
    await form.waitFor({ timeout: 60_000 });
    await form.getByLabel('Название').fill('P10 карточка лимита');
    await form.getByLabel('Требования').fill('Исправить опечатку в README.md.');
    await form.getByLabel('Путь к репозиторию').fill(repo);
    const sent = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes('/api/core/estimate'),
      { timeout: 30_000 },
    );
    await page.locator('[data-estimate-button]').click();
    const estimate = await (await sent).json().catch(() => ({}));
    const taskId = estimate?.taskId;
    if (!taskId) throw new Error(`форма запуска: оценка без задачи ${JSON.stringify(estimate)}`);
    log.line(`оценка: задача ${taskId}`);
    const view = await until(
      'оценка ждёт окна (windowWait в виде задачи)',
      async () => {
        const v = await viewOf(client, taskId);
        return v?.windowWait ? v : null;
      },
      240,
      { every: 2000 },
    );
    log.line(`ожидание окна: ${JSON.stringify(view.windowWait)}`);
    const screen = page.locator('[data-core-launch-page]');
    const launchCardLoc = screen.locator('[data-limit-card]');
    await launchCardLoc
      .first()
      .waitFor({ timeout: 60_000 })
      .catch(() => undefined);
    const launchCard = {
      count: await launchCardLoc.count(),
      text: (
        await launchCardLoc
          .first()
          .innerText()
          .catch(() => '')
      ).replace(/\s+/g, ' '),
    };
    await page.screenshot({ path: `${out.dir}/launch-limit-card.png` });
    await page.goto(`${stand.webUrl}/core`);
    const boardCardBtn = page.locator(`[data-board-card="${taskId}"]`).first();
    await boardCardBtn.waitFor({ timeout: 60_000 });
    await boardCardBtn.click();
    const modal = page.locator(`[data-card-modal="${taskId}"]`);
    await modal.waitFor({ timeout: 30_000 });
    const boardCardLoc = modal.locator('[data-limit-card]');
    await boardCardLoc
      .first()
      .waitFor({ timeout: 30_000 })
      .catch(() => undefined);
    const boardCard = {
      count: await boardCardLoc.count(),
      text: (
        await boardCardLoc
          .first()
          .innerText()
          .catch(() => '')
      ).replace(/\s+/g, ' '),
    };
    await page.screenshot({ path: `${out.dir}/board-limit-card.png` });
    const journal = journalOf(stand.coreHome, taskId);
    out.json('journal.json', journal);
    const verdict = judgeLimit({ journal, view, launchCard, boardCard });
    verdict.facts = {
      taskId,
      windowWait: view.windowWait,
      stubRequests: live.cliStub?.requests.length ?? 0,
      mode: dry ? 'dry' : 'real (P148 fallback: real claude + stub window)',
    };
    return verdict;
  } finally {
    await browser.close().catch(() => undefined);
    await live.close();
    dropWorkDir(workDir, { dry, outDir: out.dir, log: log.line });
  }
}
