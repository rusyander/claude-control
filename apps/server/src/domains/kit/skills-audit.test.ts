import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Аудит навыков набора (`<kit>/tools/skills-audit.mjs`) — тот, что велят запускать skill-authoring
 * и doc-hygiene. Правила размера решают, может ли навык расти: бюджет без раннего предупреждения
 * срабатывает в момент правки, и тогда режут смысл. `--usage` — единственное основание сказать
 * «навык мёртв»: сканер, пропустивший форму транскрипта, объявит живой навык мёртвым и не скажет
 * об этом. Здесь всё гоняется по песочнице через SKILLS_AUDIT_DIR / SKILLS_AUDIT_PROJECTS.
 */

const TOOL = join(builtinKitDir(), 'tools', 'skills-audit.mjs');
const root = mkdtempSync(join(tmpdir(), 'kit-skills-audit-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const DESC =
  'Use when something specific happens in the project and the agent has to react to it now.';
// Описание карты не пересекается с DESC: иначе два одинаковых описания — нарушение и выход 1.
const MAP_DESC =
  'Use when unsure which skill fits or several could — the flow map of the whole set.';

let tree = '';
/** Новая пустая песочница навыков. */
function reset(): void {
  tree = mkdtempSync(join(root, 'skills-'));
}

/** Навык, чей SKILL.md добит ровно до `bytes`. */
function skill(name: string, bytes: number, o: { refs?: number; refBytes?: number } = {}): string {
  const dir = join(tree, name);
  mkdirSync(dir, { recursive: true });
  const head = `---\nname: ${name}\ndescription: ${DESC}\n---\n\n# ${name}\n\n`;
  const pad = 'x'.repeat(Math.max(0, bytes - Buffer.byteLength(head) - 1));
  writeFileSync(join(dir, 'SKILL.md'), `${head}${pad}\n`);
  if (o.refs) {
    mkdirSync(join(dir, 'references'), { recursive: true });
    for (let i = 0; i < o.refs; i++)
      writeFileSync(join(dir, 'references', `r${i}.md`), 'y'.repeat(o.refBytes ?? 100));
  }
  return dir;
}

/** Карта навыков называет каждый навык — иначе чужое замечание заглушит проверяемое. */
function router(names: string[], bytes = 500, prefix = ''): void {
  const dir = join(tree, 'skill-map');
  mkdirSync(dir, { recursive: true });
  const head = `---\nname: skill-map\ndescription: ${MAP_DESC}\n---\n\n# map\n\n`;
  const list = names.map((n) => `- \`${prefix}${n}\` — that one.\n`).join('');
  const pad = 'z'.repeat(Math.max(0, bytes - Buffer.byteLength(head + list) - 1));
  writeFileSync(join(dir, 'SKILL.md'), `${head}${list}${pad}\n`);
}

function run(
  args: string[] = [],
  env: Record<string, string> = {},
): { out: string; code: number | null } {
  const r = spawnSync(process.execPath, [TOOL, ...args], {
    encoding: 'utf8',
    env: { ...process.env, SKILLS_AUDIT_DIR: tree, ...env },
  });
  return { out: `${r.stdout ?? ''}${r.stderr ?? ''}`, code: r.status };
}
const about = (out: string, name: string) =>
  out
    .split('\n')
    .filter((l) => l.includes(name))
    .join(' | ');

describe('skills-audit набора: размеры', () => {
  it('SKILLS_AUDIT_DIR направляет скан в песочницу; маленький навык без замечаний', () => {
    reset();
    skill('plain-skill', 2000);
    router(['plain-skill']);
    const { out, code } = run();
    expect(out).toContain('2 skills in');
    expect(about(out, 'plain-skill')).not.toMatch(/cap|references\//);
    expect(code).toBe(0);
  });

  it('--dir сильнее SKILLS_AUDIT_DIR', () => {
    reset();
    skill('plain-skill', 2000);
    router(['plain-skill']);
    const other = tree;
    reset();
    const { out } = run(['--dir', other]);
    expect(out).toContain('2 skills in');
  });

  it('выше 8 KB — замечание, и оно не выдаётся за запас', () => {
    reset();
    skill('fat-skill', 8 * 1024 + 400);
    router(['fat-skill']);
    const line = about(run().out, 'fat-skill');
    expect(line).toMatch(/detail goes into references\//);
    expect(line).not.toMatch(/left under/);
  });

  it('4 байта до потолка — предупреждение заранее с числом; 400 — тишина', () => {
    reset();
    skill('tight-skill', 8 * 1024 - 4);
    skill('roomy-skill', 8 * 1024 - 400);
    router(['tight-skill', 'roomy-skill']);
    const { out } = run();
    expect(about(out, 'tight-skill')).toMatch(/4 B left under the 8 KB cap/);
    expect(about(out, 'roomy-skill')).not.toMatch(/left under/);
  });

  it('карта 11 KB — норма для индекса; 21 KB — выше потолка 20 KB', () => {
    reset();
    skill('plain-skill', 2000);
    router(['plain-skill'], 11 * 1024);
    expect(run().out).not.toMatch(/skill-map: SKILL\.md \d+ KB/);
    router(['plain-skill'], 21 * 1024);
    expect(run().out).toMatch(/skill-map: SKILL\.md \d+ KB/);
  });

  it('справочник в 10 байтах от потолка — предупреждён', () => {
    reset();
    skill('ref-skill', 2000, { refs: 1, refBytes: 20 * 1024 - 10 });
    router(['ref-skill']);
    expect(run().out).toMatch(/references\/r0\.md 10 B left under the 20 KB cap/);
  });

  it('навык с ≥3 справочниками: 19 KB тихо, 30 байт до 20 KB — предупреждение, 21 KB — отказ', () => {
    reset();
    skill('deep-skill', 19 * 1024, { refs: 3 });
    router(['deep-skill']);
    expect(about(run().out, 'deep-skill: SKILL')).toBe('');
    skill('deep-skill', 20 * 1024 - 30, { refs: 3 });
    expect(run().out).toMatch(/deep-skill: SKILL\.md 30 B left under the 20 KB cap/);
    skill('deep-skill', 21 * 1024, { refs: 3 });
    expect(run().out).toMatch(/deep-skill: SKILL\.md 21 KB \(>20\)/);
  });
});

describe('skills-audit набора: справочники, язык, карта', () => {
  it('.md рядом с SKILL.md назван и не считается справочником', () => {
    reset();
    skill('tidy-skill', 2000);
    router(['tidy-skill']);
    expect(run().out).not.toMatch(/sits beside/);
    writeFileSync(join(tree, 'tidy-skill', 'AUDIT.md'), 'x'.repeat(500));
    expect(run().out).toMatch(/tidy-skill: AUDIT\.md sits beside SKILL\.md/);
  });

  it('русский справочник назван по пути; английский, текст в ограде и «цитаты» — нет', () => {
    reset();
    const RU =
      'Правило: компонент и все его спутники лежат в одной папке, без баррелей внутри неё.\n';
    const EN =
      'Rule: a component and all its satellites sit in one folder, with no barrel inside it.\n';
    const dir = skill('lang-skill', 2000);
    mkdirSync(join(dir, 'references'), { recursive: true });
    const files: Record<string, string> = {
      'ru.md': RU.repeat(5),
      'en.md': EN.repeat(5),
      'fenced.md': `${EN}\`\`\`markdown\n${RU.repeat(5)}\`\`\`\n`,
      'quoted.md':
        `${EN}Triggers: «аудит доступности», «проверь доступность», «непереведённый текст».\n`.repeat(
          3,
        ),
    };
    let index = '';
    for (const [f, text] of Object.entries(files)) {
      writeFileSync(join(dir, 'references', f), text);
      index += `See references/${f}.\n`;
    }
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: lang-skill\ndescription: ${DESC}\n---\n\n${index}`,
    );
    router(['lang-skill']);
    const { out } = run();
    expect(out).toMatch(/lang-skill: references\/ru\.md is in Russian/);
    expect(out).not.toMatch(/references\/(en|fenced|quoted)\.md is in Russian/);
  });

  it('висячая ссылка references/x.md — нарушение и выход 1', () => {
    reset();
    const dir = skill('broken-skill', 2000);
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: broken-skill\ndescription: ${DESC}\n---\n\nRead references/gone.md first.\n`,
    );
    router(['broken-skill']);
    const { out, code } = run();
    expect(out).toMatch(/broken-skill: names references\/gone\.md, the file does not exist/);
    expect(code).toBe(1);
  });

  it('справочник, на который ссылается соседний справочник, живой; ни на что не названный — мёртвый', () => {
    reset();
    const dir = skill('index-skill', 2000);
    mkdirSync(join(dir, 'references'), { recursive: true });
    writeFileSync(join(dir, 'references', 'profiles.md'), '| frontend | profile-frontend.md |\n');
    writeFileSync(join(dir, 'references', 'profile-frontend.md'), 'Front steps.\n');
    writeFileSync(join(dir, 'references', 'orphan.md'), 'Nobody links me.\n');
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: index-skill\ndescription: ${DESC}\n---\n\nPick a profile in references/profiles.md.\n`,
    );
    router(['index-skill']);
    const { out } = run();
    expect(out).not.toMatch(/profile-frontend\.md is named by nothing/);
    expect(out).not.toMatch(/profiles\.md is named by nothing/);
    expect(out).toMatch(/index-skill: references\/orphan\.md is named by nothing/);
  });

  it('карта с именами `agentdeck-kit:<навык>` засчитывается; навык вне карты назван', () => {
    reset();
    skill('alpha-skill', 2000);
    skill('beta-skill', 2000);
    router(['alpha-skill'], 500, 'agentdeck-kit:');
    const { out } = run();
    expect(out).not.toMatch(/alpha-skill: not named in skill-map/);
    expect(out).toMatch(/beta-skill: not named in skill-map/);
  });

  it('настоящий набор: выход 0 и не больше 10 навыков вне карты', () => {
    const r = spawnSync(process.execPath, [TOOL, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, SKILLS_AUDIT_DIR: '' },
    });
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout) as { skills: number; warn: string[]; hard: string[] };
    expect(json.hard).toEqual([]);
    expect(json.skills).toBeGreaterThan(30);
    expect(
      json.warn.filter((w) => w.includes('not named in skill-map')).length,
    ).toBeLessThanOrEqual(10);
    expect(json.warn.filter((w) => w.includes('is named by nothing'))).toEqual([]);
  });
});

describe('skills-audit набора: --usage', () => {
  it('вызовы в сессии и у субагента, введённая /команда и префикс набора считаются; старое и определение — нет', () => {
    reset();
    const names = [
      'top-skill',
      'typed-skill',
      'sub-skill',
      'old-skill',
      'defined-skill',
      'kit-skill',
    ];
    for (const n of names) skill(n, 1000);
    router(names);
    const invoke = (s: string) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'toolu_x', name: 'Skill', input: { skill: s } }],
        },
      });
    const definition = (s: string) =>
      JSON.stringify({
        tools: [{ name: 'Skill', description: `Invoke a skill. Example: ${s}`, input_schema: {} }],
      });
    const projects = mkdtempSync(join(root, 'projects-'));
    const proj = join(projects, 'c--work-demo');
    const sub = join(proj, 'sess-1', 'subagents');
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(proj, 'sess-1.jsonl'),
      [
        invoke('top-skill'),
        invoke('top-skill'),
        invoke('agentdeck-kit:kit-skill'),
        definition('defined-skill'),
        JSON.stringify({
          type: 'user',
          message: { content: '<command-name>/typed-skill</command-name>' },
        }),
      ].join('\n'),
    );
    writeFileSync(join(sub, 'agent-a1.jsonl'), invoke('sub-skill'));
    const stale = join(proj, 'sess-old.jsonl');
    writeFileSync(stale, invoke('old-skill'));
    const longAgo = new Date(Date.now() - 60 * 864e5);
    utimesSync(stale, longAgo, longAgo);

    const { out } = run(['--usage', '--json', '--days', '45'], { SKILLS_AUDIT_PROJECTS: projects });
    const usage = (
      JSON.parse(out) as {
        usage: {
          used: Record<string, number>;
          dead: string[];
          transcripts: number;
          provisional: boolean;
          coverageDays: number;
        };
      }
    ).usage;
    expect(usage.transcripts).toBe(2);
    expect(usage.used['top-skill']).toBe(2);
    expect(usage.used['typed-skill']).toBe(1);
    expect(usage.used['sub-skill']).toBe(1);
    expect(usage.used['kit-skill']).toBe(1);
    expect(usage.used['old-skill']).toBeUndefined();
    expect(usage.dead).toContain('old-skill');
    expect(usage.used['defined-skill']).toBeUndefined();
    expect(usage.provisional).toBe(true);
    expect(usage.coverageDays).toBeLessThan(45);
  });
});
