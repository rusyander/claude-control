import { freshShared } from '@agentdeck/contracts/core/fresh-read';
import { describe, expect, it } from 'vitest';

/** Чтение под управлением теста: номер чтения и ручное завершение каждого. */
function controlledReads() {
  const pending: { n: number; done: (v: number) => void; fail: (e: Error) => void }[] = [];
  let started = 0;
  const read = () =>
    new Promise<number>((done, fail) => {
      started += 1;
      pending.push({ n: started, done, fail });
    });
  const finish = async (n: number) => {
    const at = pending.findIndex((p) => p.n === n);
    pending.splice(at, 1)[0]?.done(n);
    await new Promise((r) => setTimeout(r, 0));
  };
  const crash = async (n: number) => {
    const at = pending.findIndex((p) => p.n === n);
    pending.splice(at, 1)[0]?.fail(new Error(`read ${n} failed`));
    await new Promise((r) => setTimeout(r, 0));
  };
  return { read, finish, crash, started: () => started };
}

describe('freshShared — одно чтение ОС на очередь вопросов, не старше вопроса', () => {
  it('вопросы во время чтения ждут одного следующего чтения, а не идущего', async () => {
    const c = controlledReads();
    const ask = freshShared(c.read);
    const first = ask();
    const queued = [ask(), ask(), ask()];
    expect(c.started()).toBe(1);
    await c.finish(1);
    expect(await first).toBe(1);
    // Второе чтение началось после всех трёх вопросов — и оно одно на троих.
    expect(c.started()).toBe(2);
    await c.finish(2);
    expect(await Promise.all(queued)).toEqual([2, 2, 2]);
  });

  it('вопрос во время уже очередного чтения ждёт третьего: ответ не старше вопроса', async () => {
    const c = controlledReads();
    const ask = freshShared(c.read);
    void ask();
    const second = ask();
    await c.finish(1);
    const late = ask();
    await c.finish(2);
    expect(await second).toBe(2);
    expect(c.started()).toBe(3);
    await c.finish(3);
    expect(await late).toBe(3);
  });

  it('вопросы по очереди — у каждого своё чтение', async () => {
    const c = controlledReads();
    const ask = freshShared(c.read);
    const one = ask();
    await c.finish(1);
    const two = ask();
    await c.finish(2);
    expect([await one, await two]).toEqual([1, 2]);
    expect(c.started()).toBe(2);
  });

  it('сбой чтения достаётся его вопросу, очередь получает следующее чтение', async () => {
    const c = controlledReads();
    const ask = freshShared(c.read);
    const first = ask().catch((error: Error) => error.message);
    const queued = ask();
    await c.crash(1);
    expect(await first).toBe('read 1 failed');
    await c.finish(2);
    expect(await queued).toBe(2);
  });

  it('сбой чтения «в очереди» достаётся очереди, а следующий вопрос начинает новое чтение (F-327)', async () => {
    const c = controlledReads();
    const ask = freshShared(c.read);
    const first = ask();
    const queued = [ask(), ask()].map((p) => p.catch((error: Error) => error.message));
    await c.finish(1);
    expect(await first).toBe(1);
    expect(c.started()).toBe(2);
    await c.crash(2);
    expect(await Promise.all(queued)).toEqual(['read 2 failed', 'read 2 failed']);
    // Упавшее чтение не остаётся «идущим»: следующий вопрос читает заново, а не ждёт его.
    const next = ask();
    expect(c.started()).toBe(3);
    await c.finish(3);
    expect(await next).toBe(3);
  });

  it('чтение, которое не завершается, держит очередь, но не множит чтения (F-327)', async () => {
    const c = controlledReads();
    const ask = freshShared(c.read);
    const answers: number[] = [];
    void ask().then((v) => answers.push(v));
    for (let i = 0; i < 5; i += 1) void ask().then((v) => answers.push(v));
    await new Promise((r) => setTimeout(r, 50));
    // Срок чтения — забота вызывающего (помощник PowerShell ограничен 20 с): здесь не стартует второе.
    expect(c.started()).toBe(1);
    expect(answers).toEqual([]);
    // Чтение завершилось поздно — очередь получает одно следующее, а не по чтению на вопрос.
    await c.finish(1);
    expect(c.started()).toBe(2);
    await c.finish(2);
    expect(answers.sort()).toEqual([1, 2, 2, 2, 2, 2]);
  });
});
