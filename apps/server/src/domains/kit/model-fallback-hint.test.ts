import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * model-fallback-hint набора — настоящий модуль. Новые модели Claude гоняют классификаторы
 * безопасности, и помеченный запрос молча переигрывается на старой модели — след остаётся только
 * в транскрипте. Ход, отвеченный моделью слабее той, на которой шёл транскрипт, должен прозвучать
 * один раз; всё прочее — тишина. Агент, нарочно запущенный на модели дешевле, не помечается:
 * эталон — его собственный сильнейший ход.
 */

const T = mkdtempSync(join(tmpdir(), 'kit-mfh-'));
afterAll(() => rmSync(T, { recursive: true, force: true }));
// Каталог состояния и порог «большого файла» читаются при загрузке модуля — до импорта.
process.env.AGENTDECK_KIT_STATE = join(T, 'state');
process.env.MODEL_FALLBACK_FIRST_MAX = '20000';
const mod = (await import(
  pathToFileURL(join(builtinKitDir(), 'hooks', 'lib', 'prompt', 'model-fallback-hint.mjs')).href
)) as {
  default: (input: Record<string, unknown>) => string | null;
  modelRank: (model: string) => number[] | null;
};
const hint = mod.default;

const O55 = 'claude-opus-5-5';
const O48 = 'claude-opus-4-8';
const S55 = 'claude-sonnet-5-5';
let seq = 0;
const turn = (
  model: string,
  id = `m${++seq}`,
  content: unknown[] = [{ type: 'text', text: 'x' }],
) =>
  JSON.stringify({
    type: 'assistant',
    uuid: `u${++seq}`,
    message: { id, role: 'assistant', model, content },
  });
// Порядок полей, в котором пишет Claude Code (model первым, content последним), — быстрый путь заголовка.
const realTurn = (model: string, id = `msg_${++seq}`) =>
  `{"parentUuid":"p${seq}","isSidechain":true,"message":{"model":"${model}","id":"${id}","type":"message","role":"assistant","content":[{"type":"text","text":"x"}]},"type":"assistant","uuid":"u${seq}"}`;
const userLine = JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } });
const lines = (arr: string[]) =>
  `${arr.map((x) => (x.startsWith('{') ? x : turn(x))).join('\n')}\n`;
const meta = { description: 'review: auth flow', agentType: 'lane-high', finished: true };
type Sub = { turns: string[]; meta?: object };

/** Транскрипт сессии и её субагентов на диске; отдаёт вход хука. */
function session(name: string, main: string[], subs: Record<string, Sub> = {}) {
  const transcript = join(T, `${name}.jsonl`);
  writeFileSync(transcript, `${userLine}\n${lines(main)}`);
  for (const [id, sub] of Object.entries(subs)) {
    const dir = join(T, name, 'subagents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `agent-${id}.jsonl`), `${userLine}\n${lines(sub.turns)}`);
    if (sub.meta) writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify(sub.meta));
  }
  return { session_id: name, transcript_path: transcript };
}
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
const pad = (m: string) => turn(m, undefined, [{ type: 'text', text: 'p'.repeat(600) }]);

describe('model-fallback-hint набора', () => {
  it('ранги моделей: суффикс даты, старый формат, служебная', () => {
    expect([
      mod.modelRank('claude-haiku-4-5-20251001'),
      mod.modelRank('claude-3-sonnet'),
      mod.modelRank('<synthetic>'),
      mod.modelRank('gpt-5-codex'),
    ]).toEqual([[1, 4, 5], [2, 3, 0], null, null]);
  });

  it('все ходы на одной модели — тишина', () => {
    expect(hint(session('clean', [O55, O55], { a1: { turns: [O55, O55, O55], meta } }))).toBeNull();
  });

  it('агент: 2 из 5 ходов на Opus 4.8 — строка с описанием, моделью и счётом; повтор — тишина', () => {
    const input = session('sub', [O55], { a1: { turns: [O55, O55, O48, O48, O55], meta } });
    const out = hint(input) ?? '';
    expect(out).toContain('review: auth flow');
    expect(out).toContain(O48);
    expect(out).toContain('2 of 5');
    expect(out).toContain(`below the ${O55}`);
    expect(hint(input)).toBeNull();
  });

  it('дочитывает только новое: откат, дописанный после чистого прогона, — строка про сессию', () => {
    const input = session('incr', [O55]);
    expect(hint(input)).toBeNull();
    appendFileSync(input.transcript_path, `${turn(O48)}\n`);
    const second = hint(input) ?? '';
    expect(second).toContain('this session');
    expect(second).toContain('1 of 2');
  });

  it('сессия: переход Sonnet → Opus (вверх) — тишина; Opus → Sonnet (вниз) — строка', () => {
    expect(hint(session('up', [S55, S55, O55]))).toBeNull();
    expect(hint(session('down', [O55, S55]))).toContain(S55);
  });

  it('агент: откат на первом же ходе ловится; агент, весь на Sonnet, — тишина', () => {
    expect(hint(session('first', [O55], { a1: { turns: [O48, O55, O55], meta } }))).toContain(
      '1 of 3',
    );
    expect(hint(session('cheap', [O55], { a1: { turns: [S55, S55], meta } }))).toBeNull();
  });

  it('имя модели во вводе tool_use и служебная <synthetic> не считаются ответом', () => {
    const toolUse = turn(O55, 'q1', [
      { type: 'tool_use', name: 'Bash', input: { model: O48, cmd: `"model":"${O48}"` } },
    ]);
    expect(hint(session('content', [O55], { a1: { turns: [toolUse, O55], meta } }))).toBeNull();
    expect(
      hint(session('synth', [O55], { a1: { turns: [O55, turn('<synthetic>')], meta } })),
    ).toBeNull();
  });

  it('одно сообщение API в трёх строках JSONL — один ход; настоящий формат строк читается', () => {
    const same = [turn(O48, 'same'), turn(O48, 'same'), turn(O48, 'same'), O55, O55];
    expect(hint(session('dedupe', [O55], { a1: { turns: same, meta } }))).toContain('1 of 3');
    const real = [realTurn(O55), realTurn(O48), realTurn(O55)];
    expect(hint(session('real', [O55], { a1: { turns: real, meta } }))).toContain('1 of 3');
  });

  it('агент без meta, ещё работающий, — строка с именем файла', () => {
    expect(hint(session('nometa', [O55], { a9: { turns: [O55, O48] } }))).toContain(
      'agent-a9.jsonl',
    );
  });

  it('большой файл при первом знакомстве: старая история пропущена, новый откат пойман', () => {
    const input = session('big', [O48, ...Array.from({ length: 60 }, () => pad(O55))]);
    pause();
    expect(hint(input)).toBeNull();
    appendFileSync(input.transcript_path, `${turn(O48)}\n`);
    const second = hint(input) ?? '';
    expect(second).toContain('this session');
    expect(second).not.toContain('2 of');
  });

  it('большой агент, рождённый после начала слежки, читается целиком', () => {
    const input = session('born', [O55]);
    expect(hint(input)).toBeNull();
    pause();
    const dir = join(T, 'born', 'subagents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'agent-b1.jsonl'),
      `${userLine}\n${lines([O48, ...Array.from({ length: 60 }, () => pad(O55))])}`,
    );
    writeFileSync(join(dir, 'agent-b1.meta.json'), JSON.stringify(meta));
    expect(hint(input)).toContain('1 of 61');
  });

  it('выключатель AGENTDECK_MODEL_FALLBACK=0 и CLAUDE_MODEL_FALLBACK=0 — тишина', () => {
    for (const key of ['AGENTDECK_MODEL_FALLBACK', 'CLAUDE_MODEL_FALLBACK']) {
      process.env[key] = '0';
      try {
        expect(hint(session(`off-${key}`, [O55], { a1: { turns: [O55, O48], meta } }))).toBeNull();
      } finally {
        delete process.env[key];
      }
    }
  });
});
