import { staleRead } from '@agentdeck/contracts/core/stale-read';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Читатель под управлением теста: число обращений и ручное завершение каждого. */
function controlledLoader() {
  const pending: { n: number; done: (v: string) => void; fail: (e: Error) => void }[] = [];
  let started = 0;
  const loader = () =>
    new Promise<string>((done, fail) => {
      started += 1;
      pending.push({ n: started, done, fail });
    });
  const finish = async (n: number) => {
    pending
      .splice(
        pending.findIndex((p) => p.n === n),
        1,
      )[0]
      ?.done(`v${n}`);
    await vi.advanceTimersByTimeAsync(0);
  };
  const crash = async (n: number) => {
    pending
      .splice(
        pending.findIndex((p) => p.n === n),
        1,
      )[0]
      ?.fail(new Error(`load ${n} failed`));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { loader, finish, crash, started: () => started };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('staleRead — последнее хорошее значение сразу, обновление позади', () => {
  it('значение моложе срока свежести отдаётся без обращения к источнику', async () => {
    const c = controlledLoader();
    const read = staleRead(c.loader, { freshMs: 60_000, timeoutMs: 3_000 });
    const first = read();
    await c.finish(1);
    expect(await first).toEqual({ value: 'v1', at: 1_000_000 });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(await read()).toMatchObject({ value: 'v1' });
    expect(c.started()).toBe(1);
  });

  it('значение старше срока отдаётся сразу, обновление идёт одно, позади', async () => {
    const c = controlledLoader();
    const read = staleRead(c.loader, { freshMs: 60_000, timeoutMs: 3_000 });
    const first = read();
    await c.finish(1);
    await first;
    await vi.advanceTimersByTimeAsync(61_000);
    // Три вопроса во время обновления: все получают старое значение, источник трогают один раз.
    const answers = await Promise.all([read(), read(), read()]);
    expect(answers.map((a) => (a.pending ? 'pending' : a.value))).toEqual(['v1', 'v1', 'v1']);
    expect(c.started()).toBe(2);
    await c.finish(2);
    expect(await read()).toMatchObject({ value: 'v2', at: 1_061_000 });
    expect(c.started()).toBe(2);
  });

  it('первое заполнение ждёт не дольше срока, затем pending; заполнение не прерывается', async () => {
    const c = controlledLoader();
    const read = staleRead(c.loader, { freshMs: 60_000, timeoutMs: 3_000 });
    const asked = read();
    await vi.advanceTimersByTimeAsync(2_999);
    let settled = false;
    void asked.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await asked).toEqual({ pending: true });
    // Срок отсчитан от начала заполнения: следующий вопрос не ждёт его заново (чтения подряд —
    // модели, затем цена — стоят один срок, не два) и не запускает второе заполнение.
    expect(await read()).toEqual({ pending: true });
    expect(c.started()).toBe(1);
    // Заполнение дошло поздно — следующий вопрос уже получает значение.
    await c.finish(1);
    expect(await read()).toMatchObject({ value: 'v1' });
    expect(c.started()).toBe(1);
  });

  it('сбой обновления не стирает значение: оно отдаётся со staleSince, повтор — не чаще срока', async () => {
    const c = controlledLoader();
    const read = staleRead(c.loader, { freshMs: 60_000, timeoutMs: 3_000 });
    const first = read();
    await c.finish(1);
    await first;
    await vi.advanceTimersByTimeAsync(61_000);
    await read();
    await c.crash(2);
    const kept = await read();
    expect(kept).toEqual({
      value: 'v1',
      at: 1_000_000,
      staleSince: 1_000_000,
      error: 'load 2 failed',
    });
    // Сразу после сбоя источник не дёргается заново.
    await read();
    expect(c.started()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await read();
    expect(c.started()).toBe(3);
    // Удачное обновление снимает пометку.
    await c.finish(3);
    expect(await read()).toEqual({ value: 'v3', at: 1_121_000 });
  });

  it('сбой самого первого заполнения достаётся вопросу исключением, следующий вопрос читает заново', async () => {
    const c = controlledLoader();
    const read = staleRead(c.loader, { freshMs: 60_000, timeoutMs: 3_000 });
    const first = read().catch((error: Error) => error.message);
    await c.crash(1);
    expect(await first).toBe('load 1 failed');
    const next = read();
    expect(c.started()).toBe(2);
    await c.finish(2);
    expect(await next).toMatchObject({ value: 'v2' });
  });

  it('сбой заполнения после срока ожидания никто не ждёт; следующий вопрос заполняет заново', async () => {
    const c = controlledLoader();
    const read = staleRead(c.loader, { freshMs: 60_000, timeoutMs: 3_000 });
    const asked = read();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await asked).toEqual({ pending: true });
    await c.crash(1);
    const next = read();
    expect(c.started()).toBe(2);
    await c.finish(2);
    expect(await next).toMatchObject({ value: 'v2' });
  });

  it('peek отдаёт лежащее без обращения к источнику, forget — забывает и отбрасывает идущее заполнение', async () => {
    const c = controlledLoader();
    const read = staleRead(c.loader, { freshMs: 60_000, timeoutMs: 3_000 });
    expect(read.peek()).toBeUndefined();
    const first = read();
    await c.finish(1);
    await first;
    expect(read.peek()).toMatchObject({ value: 'v1' });
    expect(c.started()).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000);
    await read();
    read.forget();
    expect(read.peek()).toBeUndefined();
    // Обновление, начатое до forget, в кэш не ложится.
    await c.finish(2);
    expect(read.peek()).toBeUndefined();
    const fresh = read();
    expect(c.started()).toBe(3);
    await c.finish(3);
    expect(await fresh).toMatchObject({ value: 'v3' });
  });
});
