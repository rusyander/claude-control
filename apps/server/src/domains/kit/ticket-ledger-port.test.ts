import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * `tools/ticket-ledger.mjs` набора, отказы `add`: текст MR и QA-комментарий собираются из строк журнала, поэтому
 * неправдивая строка не должна записываться. Перенесено из теста личного слоя: настоящий CLI в одноразовом проекте,
 * единственная подмена — локальный TCP-слушатель вместо дев-сервера, оставленного после живой проверки.
 * Опечатка в имени этапа (`10-lve`) закрыла бы несуществующий этап и оставила настоящий открытым — тоже отказ.
 */

const KIT = process.env.AGENTDECK_KIT_UNDER_TEST || builtinKitDir();
const TOOL = join(KIT, 'tools', 'ticket-ledger.mjs');
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-ledger-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  const run = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [TOOL, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, TICKET_LEDGER_WITNESS: '', ...env },
      windowsHide: true,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const file = join(dir, '.agent', 'tickets', 'PROJ-1.agent.md');
  const lines = () =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('- '));
  run(['init', 'PROJ-1', 't']);
  return { run, file, lines };
}

const p2 = (n: number) => String(n).padStart(2, '0');
const stampOf = (d: Date) =>
  `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
/** Минута с запасом: строки, записанные сейчас, делят её со штампом самого инструмента. */
async function freshMinute(): Promise<string> {
  const s = new Date().getSeconds();
  if (s > 45) await new Promise((r) => setTimeout(r, (61 - s) * 1000));
  return stampOf(new Date());
}
async function listening() {
  const server = createServer(() => {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port };
}

describe('kit ticket-ledger: a line that is not true is not writable', () => {
  it('11-pipeline ok only on success @ sha', () => {
    const p = project();
    let v = p.run(['add', 'PROJ-1', '11-pipeline', 'ok', 'pipeline 4412 running @ 3f9c2ab']);
    expect(v.status, v.out).toBe(2);
    expect(v.out).toMatch(/unfinished/);
    v = p.run(['add', 'PROJ-1', '11-pipeline', 'ok', 'pipeline 4412 still in progress, 3f9c2ab']);
    expect(v.status, v.out).toBe(2);
    expect(v.out).toMatch(/unfinished/);
    v = p.run(['add', 'PROJ-1', '11-pipeline', 'ok', 'pipeline 4412 success']);
    expect([v.status, /sha/.test(v.out)], v.out).toEqual([2, true]);
    v = p.run(['add', 'PROJ-1', '11-pipeline', 'ok', 'pipeline 4412 failed @ 3f9c2ab']);
    expect([v.status, /success/.test(v.out)], v.out).toEqual([2, true]);
    v = p.run(['add', 'PROJ-1', '11-pipeline', 'ok', 'pipeline 4412 success 1234567']);
    expect(v.status, 'a bare number does not pass for a sha').toBe(2);
    expect(p.lines()).toEqual([]);
    v = p.run(['add', 'PROJ-1', '11-pipeline', 'ok', 'pipeline 4412 success @ 3f9c2ab']);
    expect([v.status, p.lines().length], v.out).toEqual([0, 1]);
    v = p.run([
      'add',
      'PROJ-1',
      '11-pipeline',
      'skip',
      'pipeline 4412 running at 14:02, not watched',
    ]);
    expect([v.status, p.lines().length], v.out).toEqual([0, 2]);
  });

  it('the 4th line in one minute is a batch written afterwards; late + evidence, witness and stop pass', async () => {
    const p = project();
    const at = await freshMinute();
    for (const s of ['01-claim', '02-branch', '03-plan'])
      appendFileSync(p.file, `- ${s} — ok — ${at} — done\n`);
    let v = p.run(['add', 'PROJ-1', '05-fix', 'ok', 'fix written']);
    expect([v.status, /one minute/.test(v.out), p.lines().length], v.out).toEqual([2, true, 3]);
    v = p.run(['add', 'PROJ-1', '05-fix', 'ok', 'late']);
    expect(v.status, v.out).toBe(2);
    v = p.run(['add', 'PROJ-1', '05-fix', 'ok', 'late — commit 3f9c2ab at 14:02, diff 3 files']);
    expect([v.status, p.lines().length], v.out).toEqual([0, 4]);
    v = p.run(['add', 'PROJ-1', '06-gates', 'ok', 'lint 0 · test 0'], {
      TICKET_LEDGER_WITNESS: 'gate-run',
    });
    expect([v.status, p.lines().length], v.out).toEqual([0, 5]);
    v = p.run(['add', 'PROJ-1', '09-review', 'stop', 'asked the user about scope']);
    expect([v.status, p.lines().length], v.out).toEqual([0, 6]);
  }, 30_000);

  it('a 3rd line in one minute is a normal start', async () => {
    const p = project();
    const at = await freshMinute();
    for (const s of ['01-claim', '02-branch'])
      appendFileSync(p.file, `- ${s} — ok — ${at} — done\n`);
    const v = p.run(['add', 'PROJ-1', '03-plan', 'ok', '5 items']);
    expect(v.status, v.out).toBe(0);
  }, 30_000);

  it('13-cleanup ok is refused while the 10-live dev server port still listens', async () => {
    const p = project();
    const { server, port } = await listening();
    appendFileSync(
      p.file,
      `- 10-live — ok — 2026-09-25 10:00 — head 3f9c2ab · vite pid 4312 port ${port} · qa-PROJ-1-user\n`,
    );
    let v = p.run(['add', 'PROJ-1', '13-cleanup', 'ok', 'vite stopped']);
    expect([v.status, v.out.includes(`port ${port}`)], v.out).toEqual([2, true]);
    v = p.run(['add', 'PROJ-1', '13-cleanup', 'skip', `${port} kept: the user's own stand`]);
    expect(v.status, v.out).toBe(0);
    await new Promise((r) => server.close(r));
    v = p.run(['add', 'PROJ-1', '13-cleanup', 'ok', 'vite 4312 stopped, port free']);
    expect(v.status, v.out).toBe(0);

    const q = project();
    const second = await listening();
    appendFileSync(
      q.file,
      `- 10-live — ok — 2026-09-25 10:00 — dev server http://localhost:${second.port}/ pid 77\n`,
    );
    v = q.run(['add', 'PROJ-1', '13-cleanup', 'ok', 'stopped']);
    expect(v.status, 'a localhost:<port> spelling is read too').toBe(2);
    await new Promise((r) => second.server.close(r));
  });

  it('a stop halts check only while it is the last line', () => {
    const p = project();
    appendFileSync(
      p.file,
      '- 01-claim — ok — 2026-09-25 10:00 — x\n- 05-fix — stop — 2026-09-25 10:05 — asked about scope\n',
    );
    let v = p.run(['check', 'PROJ-1']);
    expect([v.status, /halted on purpose/.test(v.out)], v.out).toEqual([0, true]);
    appendFileSync(p.file, '- 05-fix — ok — 2026-09-25 11:00 — answered, fix written\n');
    v = p.run(['check', 'PROJ-1']);
    expect([v.status, /halted/.test(v.out), /06-gates/.test(v.out)], v.out).toEqual([
      1,
      false,
      true,
    ]);
  });

  it('only conveyor stages are writable: a typo is refused and nothing is written', () => {
    const p = project();
    const v = p.run(['add', 'PROJ-1', '10-lve', 'ok', 'typo']);
    expect([v.status, /no stage «10-lve»/.test(v.out), p.lines().length], v.out).toEqual([
      2,
      true,
      0,
    ]);
    const ok = p.run(['add', 'PROJ-1', '01-claim', 'ok', 'claimed']);
    expect([ok.status, p.lines().length], ok.out).toEqual([0, 1]);
  });
});
