import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { deadPortUrl } from '../__fixtures__/dead-port.ts';
import { CORE_VARS } from '../adapters/launcher/env.ts';
import { HOOK_JSON_FLAG, HOOK_WAIT_VAR } from './hook.ts';
import { HOOK_MODE, MCP_RUN } from './main.ts';

/**
 * Хук ядра как процесс — так, как его зовёт CLI: `node run.ts hook`, вызов инструмента на stdin,
 * ответ кодом выхода. Ядро здесь — подставной HTTP-сервер: проверяется, что хук несёт вызов
 * с токеном сессии и отвечает по решению, а всё прочее (нет окружения, мусор, ядро молчит,
 * ответ без решения) — отказ, никогда не «разрешено».
 */

interface Seen {
  path: string;
  auth: string;
  body: unknown;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((r) => server.close(r));
});

async function core(answers: { status: number; body: unknown }[]): Promise<{
  url: string;
  seen: Seen[];
}> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    req.on('end', () => {
      seen.push({
        path: req.url ?? '',
        auth: req.headers.authorization ?? '',
        body: text ? JSON.parse(text) : null,
      });
      const answer = answers[Math.min(seen.length - 1, answers.length - 1)]!;
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function hook(
  env: Record<string, string>,
  stdin: string,
  extra: readonly string[] = [],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', MCP_RUN, HOOK_MODE, ...extra],
      {
        env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env },
        stdio: 'pipe',
        windowsHide: true,
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

const CALL = JSON.stringify({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'git push' },
});
const sessionEnv = (url: string): Record<string, string> => ({
  [CORE_VARS.coreUrl]: url,
  [CORE_VARS.access]: 'FAKE-VENDOR-session-token',
});

describe('core hook process: the CLI asks, the core decides, the exit code answers', () => {
  it('allowed by the core → exit 0 with empty output; the call went with the session token', async () => {
    const c = await core([{ status: 200, body: { allow: true, reason: 'ok' } }]);
    const got = await hook(sessionEnv(c.url), CALL);
    expect(got).toMatchObject({ code: 0, stdout: '' });
    expect(c.seen).toEqual([
      {
        path: '/v1/session/hook',
        auth: 'Bearer FAKE-VENDOR-session-token',
        body: { tool: 'Bash', input: { command: 'git push' } },
      },
    ]);
  }, 30_000);

  it('the CLI tool_use_id goes to the core as toolUseId (stage 8: refusal dedupe)', async () => {
    const c = await core([{ status: 200, body: { allow: true, reason: 'ok' } }]);
    const withId = JSON.stringify({ ...JSON.parse(CALL), tool_use_id: 'toolu_01' });
    expect((await hook(sessionEnv(c.url), withId)).code).toBe(0);
    expect(c.seen[0]?.body).toEqual({
      tool: 'Bash',
      input: { command: 'git push' },
      toolUseId: 'toolu_01',
    });
  }, 30_000);

  it('the CLI cwd (the folder after earlier cd) goes to the core: the backend-guard allow key carries it', async () => {
    const c = await core([{ status: 200, body: { allow: true, reason: 'ok' } }]);
    const withCwd = JSON.stringify({
      ...JSON.parse(CALL),
      tool_use_id: 'toolu_02',
      cwd: 'C:/infra/eu-prod',
    });
    expect((await hook(sessionEnv(c.url), withCwd)).code).toBe(0);
    expect(c.seen[0]?.body).toEqual({
      tool: 'Bash',
      input: { command: 'git push' },
      toolUseId: 'toolu_02',
      cwd: 'C:/infra/eu-prod',
    });
  }, 30_000);

  it('qwen: tool_call_id (the stream id) wins over its internal tool_use_id, so the permit row joins its tool.event', async () => {
    // Записанная проба qwen 0.24.3: первая строка хука и первый tool_use потока той же сессии.
    const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../adapters/qwen/__fixtures__');
    const hookLine = JSON.parse(
      readFileSync(join(fixtures, 's8-probe.hooks.jsonl'), 'utf8').split('\n')[0]!,
    ) as { tool: string; toolUseId: string; toolCallId: string };
    const streamIds = [
      ...readFileSync(join(fixtures, 's8-probe.jsonl'), 'utf8').matchAll(
        /"type":"tool_use","id":"([^"]+)"/g,
      ),
    ].map((m) => m[1]);
    expect(hookLine.toolUseId).not.toBe(hookLine.toolCallId);
    expect(streamIds).toContain(hookLine.toolCallId);
    expect(streamIds).not.toContain(hookLine.toolUseId);

    const c = await core([{ status: 200, body: { allow: true, reason: 'ok' } }]);
    const qwenCall = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: hookLine.tool,
      tool_input: { command: 'echo x' },
      tool_use_id: hookLine.toolUseId,
      tool_call_id: hookLine.toolCallId,
    });
    expect((await hook(sessionEnv(c.url), qwenCall)).code).toBe(0);
    expect((c.seen[0]?.body as { toolUseId?: string }).toolUseId).toBe(hookLine.toolCallId);
    // Пустой tool_call_id — не id: берётся tool_use_id.
    const emptyCallId = JSON.stringify({ ...JSON.parse(qwenCall), tool_call_id: '' });
    expect((await hook(sessionEnv(c.url), emptyCallId)).code).toBe(0);
    expect((c.seen[1]?.body as { toolUseId?: string }).toolUseId).toBe(hookLine.toolUseId);
  }, 30_000);

  it('denied by the core → exit 2, the reason on stderr for the model', async () => {
    const c = await core([
      { status: 200, body: { allow: false, reason: 'publish is a platform step' } },
    ]);
    const got = await hook(sessionEnv(c.url), CALL);
    expect(got.code).toBe(2);
    expect(got.stderr).toContain('Denied by the platform: publish is a platform step.');
  }, 30_000);

  it('an unreadable tool call → exit 2 before the core is asked', async () => {
    const c = await core([{ status: 200, body: { allow: true } }]);
    for (const stdin of [
      'not json',
      '{"tool_input":{}}',
      '{"tool_name":"Bash","tool_input":"x"}',
    ]) {
      expect((await hook(sessionEnv(c.url), stdin)).code).toBe(2);
    }
    expect(c.seen).toEqual([]);
  }, 30_000);

  it('no session env → exit 2, the missing variable named', async () => {
    const got = await hook({}, CALL);
    expect(got.code).toBe(2);
    expect(got.stderr).toContain(CORE_VARS.coreUrl);
  }, 30_000);

  it('the core does not answer → exit 2 (not «allowed»)', async () => {
    const url = await deadPortUrl();
    const got = await hook({ ...sessionEnv(url), [HOOK_WAIT_VAR]: '600' }, CALL);
    expect(got.code).toBe(2);
    expect(got.stderr).toMatch(/core unreachable/);
  }, 30_000);

  it('503 (session not attached yet) is retried; the decision after it counts', async () => {
    const c = await core([
      { status: 503, body: { code: 'permit-unavailable' } },
      { status: 200, body: { allow: true } },
    ]);
    const got = await hook(sessionEnv(c.url), CALL);
    expect(got.code).toBe(0);
    expect(c.seen).toHaveLength(2);
  }, 30_000);

  it('a 200 without a decision, or a refusal status → exit 2', async () => {
    const empty = await core([{ status: 200, body: { ok: true } }]);
    expect((await hook(sessionEnv(empty.url), CALL)).code).toBe(2);
    const refused = await core([{ status: 403, body: { code: 'forged' } }]);
    const got = await hook(sessionEnv(refused.url), CALL);
    expect(got.code).toBe(2);
    expect(got.stderr).toContain('403');
  }, 30_000);
});

describe('core hook process, JSON mode (`hook --json`): a refusal never rides on the exit code', () => {
  // Codex на Windows теряет код 2 («exited with code 1») и исполняет вызов: отказ — JSON при коде 0.
  const json = (env: Record<string, string>, stdin: string) => hook(env, stdin, [HOOK_JSON_FLAG]);
  const denyOf = (stdout: string): Record<string, string> =>
    (JSON.parse(stdout) as { hookSpecificOutput: Record<string, string> }).hookSpecificOutput;

  it('allowed → exit 0 and NO stdout (an empty answer = «go on»)', async () => {
    const c = await core([{ status: 200, body: { allow: true, reason: 'ok' } }]);
    expect(await json(sessionEnv(c.url), CALL)).toMatchObject({ code: 0, stdout: '' });
  }, 30_000);

  it('denied → exit 0 with a PreToolUse deny JSON carrying the reason; stderr keeps it too', async () => {
    const c = await core([
      { status: 200, body: { allow: false, reason: 'publish is a platform step' } },
    ]);
    const got = await json(sessionEnv(c.url), CALL);
    expect(got.code).toBe(0);
    expect(denyOf(got.stdout)).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'agentdeck: Denied by the platform: publish is a platform step.',
    });
    expect(got.stderr).toContain('publish is a platform step');
  }, 30_000);

  it('no session env / unreadable call / silent core → a deny JSON, never an empty stdout', async () => {
    const none = await json({}, CALL);
    expect(none.code).toBe(0);
    expect(denyOf(none.stdout).permissionDecision).toBe('deny');
    expect(denyOf(none.stdout).permissionDecisionReason).toContain(CORE_VARS.coreUrl);
    const c = await core([{ status: 200, body: { allow: true } }]);
    const junk = await json(sessionEnv(c.url), 'not json');
    expect(denyOf(junk.stdout).permissionDecision).toBe('deny');
    expect(c.seen).toEqual([]);
    const url = await deadPortUrl();
    const silent = await json({ ...sessionEnv(url), [HOOK_WAIT_VAR]: '600' }, CALL);
    expect(silent.code).toBe(0);
    expect(denyOf(silent.stdout).permissionDecisionReason).toMatch(/core unreachable/);
  }, 30_000);
});
