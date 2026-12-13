import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeHarness, type Harness } from './__fixtures__/harness.ts';
import { modelCheck, type ModelCheckContext } from './model-tool.ts';

/**
 * Копия занята прогоном тестов (rr-l-01 e192c730, review 🟡4): проверка модели того же каталога
 * покрытия ждёт слот весь бюджет ответа и возвращается отсрочкой. Без причины модель видела «no slot»
 * и не знала, что ждёт чужой прогон и когда просить снова.
 */

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.close();
});

/** Держатель: прогон единицы `app` — его след занимает каталоги покрытия копии. */
async function holding(): Promise<{ h: Harness; done: Promise<unknown> }> {
  const h = await makeHarness({ answerBudgetMs: 400, slots: 3 });
  open.push(h);
  h.mode('held');
  const done = h.service.requestCheck(h.req({ selection: ['holder'] }));
  await leaseTaken(h);
  return { h, done };
}

/**
 * Ждём, пока аренда держателя появится в очереди. Раньше здесь была пауза 200 мс: при занятом
 * процессоре аренда к её концу ещё не была записана, и второй запрос получал безымянное
 * «another check is running» — честный ответ продукта, но не тот случай, который тест проверяет.
 */
async function leaseTaken(h: Harness): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const view = h.queue.view();
    if ('value' in view && view.value.leases.length > 0) return;
    if (Date.now() > deadline) throw new Error('the holder lease never appeared in the queue');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Аренда, чей держатель мёртв и молчит: файл на диске остался, очередь её уже не считает. */
function killLease(h: Harness): void {
  const view = h.queue.view();
  if (!('value' in view)) throw new Error('queue view unreadable');
  const lease = view.value.leases[0];
  if (!lease) throw new Error('no lease to stale');
  const dead = spawnSync(process.execPath, ['-e', '0']);
  if (dead.pid === undefined) throw new Error('no dead pid');
  const stale = {
    ...lease,
    holder: { ...lease.holder, pid: dead.pid, start: '1' },
    heartbeatAt: 0,
  };
  writeFileSync(
    join(h.dir, 'queue', 'check', 'leases', `${lease.leaseId}.json`),
    JSON.stringify(stale),
  );
}

describe('requestCheck: a deferral caused by a busy copy says so', () => {
  it('a lease the queue already counts stale (holder dead, silent) is not named as the running check', async () => {
    // Гонка: выдача ответила copy-busy, а держатель умер до того, как вход прочёл снимок очереди.
    let race = false;
    const h = await makeHarness({
      answerBudgetMs: 400,
      slots: 3,
      queueView: (q) => ({
        ...q,
        acquire: async (id) =>
          race ? { waiting: 'copy-busy', detail: 'copy-busy: raced' } : q.acquire(id),
      }),
    });
    open.push(h);
    h.mode('held');
    const done = h.service.requestCheck(h.req({ selection: ['holder'] }));
    await leaseTaken(h);
    try {
      killLease(h);
      race = true;
      const asked = await h.service.requestCheck(h.req({ selection: ['other'] }));
      expect(asked.kind).toBe('defer');
      if (asked.kind !== 'defer') return;
      expect(asked.reason).not.toContain('tests is running');
      expect(asked.reason).toContain('copy busy: another check is running');
    } finally {
      h.release();
      await done;
    }
  }, 20_000);

  it('the defer reason names the running check and says to ask again after it ends', async () => {
    const { h, done } = await holding();
    try {
      const asked = await h.service.requestCheck(h.req({ selection: ['other'] }));
      expect(asked.kind).toBe('defer');
      if (asked.kind !== 'defer') return;
      expect(asked.until).toBe('slot');
      expect(asked.reason).toContain('copy busy: tests is running in this copy');
      expect(asked.reason).toContain('ask again after it ends');
    } finally {
      h.release();
      await done;
    }
  }, 20_000);

  it('the reason reaches the model unit text', async () => {
    const { h, done } = await holding();
    try {
      const ctx: ModelCheckContext = {
        taskId: h.req().taskId,
        stepId: 's',
        project: 'p',
        copyDir: h.req().copyDir,
        class: 'work',
        phase: 'final',
        registryUnits: ['app', 'admin', 'shared'],
        changedUnits: ['app'],
        packageChecks: ['tests'],
        registryChecks: ['tests'],
      };
      const reply = await modelCheck(
        h.service,
        { checkId: 'tests', scope: ['app', 'other'] },
        ctx,
        3_000,
      );
      expect(reply.verdict).toBe('deferred');
      expect(reply.units[0]?.reason).toContain('copy busy: tests is running in this copy');
    } finally {
      h.release();
      await done;
    }
  }, 20_000);
});
