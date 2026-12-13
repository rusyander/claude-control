/**
 * Заметки к правкам в чате перехвата (P10), вынесенные из ноги `diff-notes` в общий ход: ногу
 * (`leg-diff-notes.mjs`) и цепочку B прогона вмешательств (`proof/interventions.mjs`, ход
 * `diff-notes`) ведёт один и тот же код. Человек правит два файла копии, открывает «Код проекта»
 * чата, ставит по заметке на строку в каждом файле («замени строку на `<метка>`») и жмёт «В очередь».
 * Суд — `judgeDiffNotes`: ОДНА команда `message-to-step` со всеми заметками, ОДНА её доставка, в
 * файлах копии — каждая замена (её сделал агент).
 *
 * Браузер — свой, с пустым профилем: запускается здесь и закрывается по дескриптору в `finally`
 * (чужие окна не трогаются). Стенду нужен фронт панели (`web`).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mirrorRealTranscripts, waitForTranscript } from '../real-transcripts.mjs';
import { journalOf, taskIds, until } from './common.mjs';
import { judgeDiffNotes } from './judge.mjs';
import { NOTES_DONE } from './model.mjs';

/** Правки человека: новый файл копии, строка заметки и её замена (метка). */
export const EDITS = [
  {
    path: 'p10-notes-a.txt',
    text: 'правка человека: файл A\nP10 строка человека A\nконец файла A\n',
    line: 2,
    quote: 'P10 строка человека A',
    mark: 'P10-NOTE-OK-A',
  },
  {
    path: 'p10-notes-b.txt',
    text: 'правка человека: файл B\nP10 строка человека B\nконец файла B\n',
    line: 2,
    quote: 'P10 строка человека B',
    mark: 'P10-NOTE-OK-B',
  },
].map((e) => ({ ...e, replace: e.mark }));

/** Убирает файлы заметок из копии: они не часть правки человека, которую задача получает назад. */
export function removeNoteFiles(copy) {
  for (const e of EDITS) rmSync(join(copy, e.path), { force: true });
}

/**
 * Весь ход заметок в чате `chatTaskId`, чья копия — `copy`; сеанс чата уже идёт. `sabotage:
 * 'double-send'` — после заметок человек шлёт ещё одно сообщение с меткой: суд обязан покраснеть.
 * `say` — строка протокола, `outDir` — куда класть снимки и `journals.json`.
 * Возврат `{ checks: [{ name, ok, detail }], facts: { sends, inTray } }`.
 */
export async function notesInChat({ stand, chatTaskId, copy, dry, sabotage, say, outDir }) {
  mkdirSync(outDir, { recursive: true });
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  // `--real`: разговор чата перехвата пишется в настоящий дом человека, панель стенда читает свой —
  // без соединения чата нет в списке, и окно кода открывалось на основном репозитории (12.12).
  // Зеркало создаётся ВНУТРИ `try`: его сбой (каталог занят файлом) не оставляет браузер открытым (F-166).
  let mirror = null;
  try {
    mirror = dry ? null : mirrorRealTranscripts({ standCfg: stand.cfg, cwd: copy });
    // Сеанс чата открыт, а CLI мог ещё не записать разговор: страница без него падает на вкладку
    // проекта (F-133) — ждём файл разговора в зеркале, прежде чем её открывать.
    if (mirror && !(await waitForTranscript(mirror, { timeoutMs: 120_000 })))
      say(
        'разговор чата перехвата в доме не появился за 120 с — страница может открыться без него',
      );
    // Правка человека в копии — до открытия окна кода, чтобы дифф её показал.
    for (const e of EDITS) writeFileSync(join(copy, e.path), e.text, 'utf8');

    const page = await stand.newPage(browser, { width: 1440, height: 1000 });
    // Отправки с метками заметок — по одной на сообщение: попытка «на ходу» (steer) и досылка
    // того же слова из очереди несут один clientId (agent-runs.steer.ts) — это одно сообщение.
    const sends = [];
    const sendKeys = new Set();
    page.on('request', (req) => {
      if (req.method() !== 'POST' || !req.url().includes('/api/chat/send')) return;
      const body = req.postDataJSON?.() ?? {};
      const prompt = String(body.prompt ?? '');
      if (!EDITS.some((e) => prompt.includes(e.mark))) return;
      const key = body.clientId ? `id:${body.clientId}` : `n:${sendKeys.size}`;
      if (sendKeys.has(key)) return;
      sendKeys.add(key);
      sends.push(prompt);
    });
    await page.goto(`${stand.webUrl}/core/chat?id=${chatTaskId}`);
    await page.waitForURL(/\/chat(\?|$)/, { timeout: 90_000 });
    const input = page.locator('textarea[data-chat-input]');
    await input.waitFor({ timeout: 90_000 });
    const dialog = page.getByRole('dialog');
    const openCode = async () => {
      if ((await dialog.count()) === 0)
        await page.getByRole('button', { name: 'Код проекта' }).first().click();
      await dialog.first().waitFor({ timeout: 30_000 });
    };
    // Холодный Vite стенда может перезагрузить страницу при первом ленивом разделе окна кода —
    // окно → файл → строка проходятся заново, до трёх раз (тот же приём, что cross-zone-steps).
    const noteOn = async (e) => {
      const note = `Замени эту строку целиком на \`${e.replace}\` — больше ничего не меняй.`;
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await openCode();
          await dialog
            .getByRole('button', { name: new RegExp(e.path.replace('.', '\\.')) })
            .first()
            .click({ timeout: 30_000 });
          const row = dialog.locator(`[data-note-line="${e.line}"]`).first();
          await row.waitFor({ timeout: 30_000 });
          await row.click();
          await dialog.locator('[data-testid="diff-note-draft"]').fill(note);
          await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
          return;
        } catch (err) {
          lastErr = err;
          say(`заметка ${e.path}:${e.line}, попытка ${attempt + 1}: ${err.message.split('\n')[0]}`);
        }
      }
      await page.screenshot({ path: join(outDir, `note-failed-${e.mark}.png`) });
      throw new Error(
        `timeout: заметка к ${e.path}:${e.line} (${lastErr?.message.split('\n')[0]})`,
      );
    };
    for (const e of EDITS) await noteOn(e);
    const tray = dialog.locator('[data-testid="diff-note"]');
    const inTray = await tray.count();
    say(`заметок в лотке: ${inTray}`);
    await page.screenshot({ path: join(outDir, 'notes-tray.png') });
    await dialog.getByRole('button', { name: 'В очередь', exact: true }).click();
    await until('заметки ушли (/chat/send)', async () => sends.length > 0, 120);
    await dialog
      .getByRole('button', { name: 'Закрыть' })
      .first()
      .click()
      .catch(() => undefined);
    if (sabotage === 'double-send') {
      say('порча double-send: второе сообщение с меткой заметки');
      await input.fill(`Повторяю: ${EDITS[0].mark}`);
      await input.press('Enter');
      await until('второе сообщение ушло', async () => sends.length > 1, 60);
    }
    const read = () =>
      Object.fromEntries(
        EDITS.map((e) => {
          try {
            return [e.path, readFileSync(join(copy, e.path), 'utf8')];
          } catch {
            return [e.path, ''];
          }
        }),
      );
    await until(
      'агент заменил строки заметок в копии',
      async () => EDITS.every((e) => read()[e.path].includes(e.replace)),
      dry ? 180 : 900,
      { every: 2000 },
    ).catch((err) => say(err.message));
    if (dry)
      await until(
        `ответ модели «${NOTES_DONE}» в ленте`,
        async () => (await page.getByText(NOTES_DONE).count()) > 0,
        60,
      ).catch((err) => say(err.message));
    // Каждое ушедшее слово с меткой должно лечь в журнал командой и доставкой ДО снимка — иначе
    // второе слово, досланное из очереди после хода, суд журналов не увидит (порча double-send
    // 11.11: снимок за секунду до доставки, красной была одна проверка отправок).
    const markedLines = () => {
      const lines = taskIds(stand.coreHome).flatMap((id) => journalOf(stand.coreHome, id));
      const ids = lines
        .filter(
          (l) =>
            l.kind === 'command.received' &&
            l.data?.kind === 'message-to-step' &&
            EDITS.some((e) => String(l.data?.fields?.text ?? '').includes(e.mark)),
        )
        .map((l) => l.cmdId);
      const deliveredIds = lines
        .filter((l) => l.kind === 'message.delivered' && ids.includes(l.data?.ref?.id))
        .map((l) => l.data.ref.id);
      return { ids, delivered: new Set(deliveredIds).size };
    };
    await until(
      `каждое слово с меткой в журнале и доставлено (${sends.length})`,
      async () => {
        const m = markedLines();
        return m.ids.length >= sends.length && m.delivered >= sends.length;
      },
      dry ? 90 : 600,
      { every: 1000 },
    ).catch((err) => say(err.message));
    // Доставка пишется после отправки: короткая пауза, чтобы и лишняя строка успела лечь.
    await page.waitForTimeout(3000);
    await page.screenshot({ path: join(outDir, 'notes-answered.png') });
    const journals = Object.fromEntries(
      taskIds(stand.coreHome).map((id) => [id, journalOf(stand.coreHome, id)]),
    );
    writeFileSync(join(outDir, 'journals.json'), `${JSON.stringify(journals, null, 2)}\n`, 'utf8');
    const verdict = judgeDiffNotes({ journals, edits: EDITS, files: read(), sends });
    verdict.checks.unshift({
      name: `обе заметки в лотке до отправки (${inTray})`,
      ok: inTray === EDITS.length,
      detail: '',
    });
    return { checks: verdict.checks, facts: { sends: sends.length, inTray } };
  } finally {
    await browser.close().catch(() => undefined);
    mirror?.stop();
  }
}
