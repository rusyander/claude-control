#!/usr/bin/env node
/**
 * Удалённая дорога доказывает человека только подписью устройства (P-1, спека ядра 06 §Authority).
 *
 * Дефект: за Tailscale Serve конец соединения панели держит `tailscaled`. Прокладка панели
 * пересылала его pid, ядро не находило его среди сессий и звало звонящего `clear` — человеком, так что
 * токен панели и число страницы (`GET /api/core/nonce`) открывали и обычные команды (`pause`), и
 * строгие (`answer`) БЕЗ подписи телефона. Теперь прокладка по образу пира отмечает дорогу
 * (`x-agentdeck-peer-road: remote`), pid не шлёт, и ядро требует подпись.
 *
 * Живьём, на настоящих сокетах одноразовой пары «панель + ядро» (временные дома, свободные порты):
 * копия `node` под именем `tailscaled(.exe)` держит TCP-реле 127.0.0.1:<порт> → панель, то есть
 * для панели это тот же `tailscaled` на другом конце сокета. Ход проверки:
 *  1. Звонок С РЕЛЕ: число страницы по токену панели, затем команда без подписи — `pause` (human)
 *     и `answer` (human-strict). Ждём 403 `signature-required`, вопрос остаётся открытым; даже
 *     подложенный клиентом `x-agentdeck-peer-pid` дороги не меняет.
 *  2. Подписанный телефоном `answer` через реле — `applied` (телефон подписывает каждую команду ядра).
 *  3. Тот же звонок НАПРЯМУЮ от проверки (образ `node`): число страницы + команда без подписи —
 *     проходит, как у человека за браузером на этой машине (локальная дорога не тронута), а
 *     подложенный клиентом `x-agentdeck-peer-road: remote` её не ужесточает (заголовок не пересылается).
 *
 * Реле и стенд живут в процессе-копии (`--inner`): ворота человека панели доверяют предкам одноразового
 * стенда, и копия-предок проходит их, а решает дорогу уже ядро — именно оно под проверкой. Проверка
 * без правки (дерево родительского коммита) КРАСНАЯ на строке «команда без подписи с реле — отказ».
 *
 * Запуск: node tools/qa/check-remote-road-relay.mjs. Выход 0 — сошлось, 1 — расхождения, 2 — стенд
 * не поднялся. Настоящие `~/.agentdeck`, `~/.claude*` и панель человека не трогаются; процессы
 * снимаются по записанным номерам.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from '../../apps/server/src/lib/kill-tree.mjs';
import { mobileModule } from './mobile-lib.mjs';
import { NotChecked, REPO, freePort, reporter, startStand, wait } from './throwaway-stand.mjs';

const SEED = join(REPO, 'tools', 'qa', 'core-ask-seed.mjs');
const READY = 'READY ';
const PROXY_IMAGE = process.platform === 'win32' ? 'tailscaled.exe' : 'tailscaled';

/** Вопрос в журнале ядра до его старта (отдельный процесс: аренда журнала снимается его выходом). */
function seedAsk(coreHome, title) {
  const out = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', SEED, coreHome, title],
    { encoding: 'utf8' },
  );
  if (out.status !== 0) throw new Error(`seed failed: ${out.stderr}`);
  return JSON.parse(out.stdout.trim().split('\n').at(-1));
}

/** TCP-реле: то, что делает прокси удалённого доступа, — берёт соединение и открывает своё к панели. */
function startRelay(listenPort, targetPort) {
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
    client.pipe(upstream).pipe(client);
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) socket.on('error', drop).on('close', drop);
  });
  return new Promise((done) => server.listen(listenPort, '127.0.0.1', () => done(server)));
}

/** Внутренний процесс (образ `tailscaled`): стенд + реле; сведения — строкой `READY {json}`, стоп — `stop` в stdin. */
async function inner() {
  const asks = {};
  const stand = await startStand({
    label: 'road-relay',
    core: true,
    web: false,
    seed: ({ coreHome }) => {
      for (const name of [
        'relay-answer',
        'relay-pause',
        'relay-forged',
        'signed',
        'direct-answer',
        'direct-pause',
        'direct-forged',
      ]) {
        asks[name] = seedAsk(coreHome, `Дорога: ${name}`);
      }
    },
  });
  // Токен доступа создаётся первым чтением; удалённый режим включается после старта.
  const status = await stand.api('/remote');
  const patched = await stand.api('/remote', { method: 'PATCH', body: { enabled: true } });
  if (patched.status !== 200)
    throw new NotChecked(`удалённый режим не включился: ${patched.status}`);
  const relayPort = await freePort();
  const relay = await startRelay(relayPort, Number(new URL(stand.apiUrl).port));
  const info = {
    apiUrl: stand.apiUrl,
    relayUrl: `http://127.0.0.1:${relayPort}`,
    token: status.body.token,
    machineId: (
      await fetch(`${stand.apiUrl}/api/system`, {
        headers: { authorization: `Bearer ${status.body.token}` },
      }).then((r) => r.json())
    ).machineId,
    asks,
    pid: process.pid,
  };
  console.log(`${READY}${JSON.stringify(info)}`);
  await new Promise((done) => {
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => line.trim() === 'stop' && done());
    rl.on('close', done);
  });
  relay.close();
  await stand.stop();
  process.exit(0);
}

async function outer() {
  const { check, finish } = reporter();
  const { newId } = await import('../../apps/core/src/lib/ids/uuidv7.ts');
  const { keyFromSeed } = await mobileModule('shared/api/signing/signing.ts');
  const { signedCoreCommand } = await mobileModule('shared/api/signing/coreCommand.ts');

  const dir = mkdtempSync(join(tmpdir(), 'road-relay-'));
  const exe = join(dir, PROXY_IMAGE);
  copyFileSync(process.execPath, exe);
  if (process.platform !== 'win32') chmodSync(exe, 0o755);
  const spawnedAt = Date.now();
  const child = spawn(exe, [fileURLToPath(import.meta.url), '--inner'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  console.log(`процесс-реле (образ ${PROXY_IMAGE}): pid ${child.pid}`);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      child.stdin.write('stop\n');
    } catch {
      // уже вышел
    }
    for (let waited = 0; waited < 120 && child.exitCode === null; waited += 1) await wait(500);
    if (child.exitCode === null) killProcessTree(child.pid, { spawnedAt });
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows держит образ ещё мгновение — каталог в temp, уберёт следующий проход
    }
  };

  let info;
  try {
    info = await new Promise((resolve, reject) => {
      const rl = createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        if (line.startsWith(READY)) resolve(JSON.parse(line.slice(READY.length)));
        else console.log(`  [стенд] ${line}`);
      });
      child.once('exit', (code) => reject(new NotChecked(`процесс-реле вышел: код ${code}`)));
    });
  } catch (error) {
    await stop();
    if (error instanceof NotChecked) {
      console.log(`Не проверено: ${error.message}`);
      process.exit(2);
    }
    throw error;
  }
  console.log(`Одноразовая панель ${info.apiUrl}, реле ${info.relayUrl}\n`);

  try {
    /** Ответ ядра в строку отчёта: код, статус, причина — без снимка задачи целиком. */
    const show = (r) =>
      `${r.status} ${r.body?.status ?? ''} ${r.body?.code ?? ''} ${r.body?.reason ?? JSON.stringify(r.body).slice(0, 200)}`;
    const json = async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) });
    const auth = { authorization: `Bearer ${info.token}` };
    const call = (base, path, init = {}) =>
      fetch(`${base}/api${path}`, {
        ...init,
        headers: {
          ...auth,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
      }).then(json);
    const viaRelay = (path, init) => call(info.relayUrl, path, init);
    const direct = (path, init) => call(info.apiUrl, path, init);
    const post = (go, body, headers = {}) =>
      go('/core/commands', { method: 'POST', body: JSON.stringify(body), headers });
    const nonceOf = async (go) => {
      const page = newId();
      const minted = await go(`/core/nonce?page=${page}`);
      return { page, nonce: minted.body.nonce, status: minted.status };
    };
    const answer = (ask, proof) => ({
      cmdId: newId(),
      kind: 'answer',
      target: { taskId: ask.taskId },
      fields: { askId: ask.askId, answer: 'approve-split' },
      ...(proof ? { proof } : {}),
    });
    const pause = (ask, proof) => ({
      cmdId: newId(),
      kind: 'pause',
      target: { taskId: ask.taskId },
      fields: { now: false },
      proof,
    });
    const AUTHORITY = [
      'signature-required',
      'proof-required',
      'nonce-invalid',
      'forged-authority',
      'signature-invalid',
    ];
    const refused = (r) => r.status === 403 && r.body.code === 'signature-required';
    const passedAuthority = (r) => !AUTHORITY.includes(r.body.code) && r.status !== 403;
    const askState = async (ask) =>
      (await direct(`/core/tasks/${ask.taskId}`)).body.view?.asks?.find(
        (a) => a.askId === ask.askId,
      );
    const { asks } = info;

    // 1. С реле: токен панели + число страницы, подписи нет.
    const n1 = await nonceOf(viaRelay);
    check(
      'с реле: число страницы выдано по токену панели',
      n1.status === 200,
      `status ${n1.status}`,
    );
    const relayPause = await post(
      viaRelay,
      pause(asks['relay-pause'], { nonce: n1.nonce, page: n1.page }),
    );
    check(
      'с реле: команда без подписи (pause, human) — отказ signature-required',
      refused(relayPause),
      show(relayPause),
    );
    const n2 = await nonceOf(viaRelay);
    const relayAnswer = await post(
      viaRelay,
      answer(asks['relay-answer'], { nonce: n2.nonce, page: n2.page }),
    );
    check(
      'с реле: ответ без подписи (answer, human-strict) — отказ signature-required',
      refused(relayAnswer),
      show(relayAnswer),
    );
    const open = await askState(asks['relay-answer']);
    check('с реле: вопрос остался открытым', open?.state !== 'answered', JSON.stringify(open));
    const n3 = await nonceOf(viaRelay);
    const forged = await post(
      viaRelay,
      answer(asks['relay-forged'], { nonce: n3.nonce, page: n3.page }),
      { 'x-agentdeck-peer-pid': String(process.pid), 'x-agentdeck-peer-road': 'local' },
    );
    check(
      'с реле: подложенный клиентом pid человека и «local» дороги не меняют — отказ',
      refused(forged),
      show(forged),
    );

    // 2. Подпись телефона через то же реле — применяется (ключ переносится прямой дорогой человека).
    const key = keyFromSeed(new Uint8Array(randomBytes(32)));
    const na = await nonceOf(direct);
    const adopted = await direct('/core/devices/adopt', {
      method: 'POST',
      body: JSON.stringify({
        cmdId: newId(),
        machineId: info.machineId,
        devices: [{ id: key.deviceId, publicKey: key.publicKey }],
        proof: { nonce: na.nonce, page: na.page },
      }),
    });
    check('ключ телефона перенесён в ядро', adopted.status === 200, JSON.stringify(adopted.body));
    const signedBody = signedCoreCommand({
      key,
      panel: info.machineId,
      command: answer(asks.signed),
      nonce: newId(),
      time: Date.now(),
    });
    const signed = await post(viaRelay, signedBody);
    check(
      'с реле: ответ, подписанный телефоном, — applied',
      signed.status === 200 && signed.body.status === 'applied',
      show(signed),
    );

    // 3. Напрямую от проверки (образ node): локальная дорога — человек с числом страницы.
    const nd = await nonceOf(direct);
    const directAnswer = await post(
      direct,
      answer(asks['direct-answer'], { nonce: nd.nonce, page: nd.page }),
    );
    check(
      'напрямую: ответ без подписи с числом страницы проходит (локальная дорога не тронута)',
      directAnswer.status === 200 && directAnswer.body.status === 'applied',
      show(directAnswer),
    );
    const ne = await nonceOf(direct);
    const directPause = await post(
      direct,
      pause(asks['direct-pause'], { nonce: ne.nonce, page: ne.page }),
    );
    check(
      'напрямую: pause без подписи с числом страницы проходит ядерный суд полномочий',
      passedAuthority(directPause),
      show(directPause),
    );
    const nf = await nonceOf(direct);
    const directForged = await post(
      direct,
      answer(asks['direct-forged'], { nonce: nf.nonce, page: nf.page }),
      { 'x-agentdeck-peer-road': 'remote' },
    );
    check(
      'напрямую: подложенный клиентом «remote» не отнимает у человека локальную дорогу',
      directForged.status === 200 && directForged.body.status === 'applied',
      show(directForged),
    );
  } catch (error) {
    check('сценарий дошёл до конца', false, error?.stack ?? String(error));
  } finally {
    await stop();
  }
  finish();
}

if (process.argv.includes('--inner')) {
  inner().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(error instanceof NotChecked ? 2 : 1);
  });
} else {
  await outer();
}
