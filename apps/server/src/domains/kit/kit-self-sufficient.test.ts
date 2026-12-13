import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DELIVERY_SKILL_ROUTE, SKILL_ROUTE_LINE } from '@agentdeck/contracts/quality-floor';
import { afterEach, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * Набор панели обязан стоять на своих ногах: в режиме «наш набор» у человека
 * нет личного слоя, и каждая команда, навык или агент, которых называет текст
 * набора, должны найтись внутри набора. Висячая ссылка `<kit>/tools/x.mjs`
 * отправляет сессию запускать несуществующий файл, а личный путь вида
 * `~/.claude/tools/…` работает только на машине автора. Проверка читает каждый
 * текстовый файл набора; песочница с подложенной ссылкой обязана покраснеть.
 */

const TEXT = /\.(?:md|mjs|cjs|js|ts|json|txt|yml|yaml|conf)$/;
const KIT_REF = /<kit>\/[A-Za-z0-9_./-]+/g;
const KIT_NAME = /agentdeck-kit:([a-z0-9][a-z0-9-]*)/g;
const PERSONAL_TOOL = '~/.claude/tools/';

function textFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (TEXT.test(entry.name)) out.push(path);
    }
  };
  walk(root);
  return out;
}

/** Все висячие ссылки набора: `файл: что не нашлось`. */
function danglingRefs(root: string): string[] {
  const problems: string[] = [];
  for (const file of textFiles(root)) {
    const text = readFileSync(file, 'utf8');
    const where = relative(root, file).replace(/\\/g, '/');
    for (const match of text.matchAll(KIT_REF)) {
      const ref = match[0].replace(/[.,/]+$/, '');
      if (!existsSync(join(root, ref.slice('<kit>/'.length)))) problems.push(`${where}: ${ref}`);
    }
    for (const match of text.matchAll(KIT_NAME)) {
      const name = (match[1] ?? '').replace(/-+$/, '');
      const found = [
        join('skills', name, 'SKILL.md'),
        join('agents', `${name}.md`),
        join('commands', `${name}.md`),
      ].some((path) => existsSync(join(root, path)));
      if (!found) problems.push(`${where}: agentdeck-kit:${name}`);
    }
    if (text.includes(PERSONAL_TOOL)) problems.push(`${where}: ${PERSONAL_TOOL}`);
  }
  return problems;
}

/** Навыки, которые ядро называет в строке навыков задания. */
function routedSkills(): string[] {
  const text = `${SKILL_ROUTE_LINE}\n${DELIVERY_SKILL_ROUTE}`;
  const names = new Set<string>();
  for (const match of text.matchAll(/→\s+([a-z0-9]+(?:-[a-z0-9]+)+)/g))
    if (match[1]) names.add(match[1]);
  for (const match of text.matchAll(/`([a-z0-9]+(?:-[a-z0-9]+)+)`/g))
    if (match[1]) names.add(match[1]);
  for (const match of text.matchAll(/\(([a-z0-9]+(?:-[a-z0-9]+)+)\)/g))
    if (match[1]) names.add(match[1]);
  return [...names].sort();
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

describe('набор панели самодостаточен', () => {
  it('каждая ссылка <kit>/…, agentdeck-kit:<имя> и ни одного личного пути', () => {
    expect(danglingRefs(builtinKitDir())).toEqual([]);
  });

  it('каждый навык из строки навыков ядра лежит в наборе', () => {
    const skills = routedSkills();
    expect(skills).toEqual(
      expect.arrayContaining([
        'deep-review',
        'log-forensics',
        'resolving-merge-conflicts',
        'skill-map',
        'ticket-delivery-2',
        'unit-integration-tests',
      ]),
    );
    const missing = skills.filter(
      (name) => !existsSync(join(builtinKitDir(), 'skills', name, 'SKILL.md')),
    );
    expect(missing).toEqual([]);
  });

  it('подложенная висячая ссылка краснеет', () => {
    const root = mkdtempSync(join(tmpdir(), 'kit-self-'));
    dirs.push(root);
    put(join(root, 'tools', 'real.mjs'), '// есть\n');
    put(join(root, 'skills', 'real', 'SKILL.md'), '# real\n');
    put(
      join(root, 'skills', 'x', 'SKILL.md'),
      [
        'Run `node <kit>/tools/real.mjs`, then `node <kit>/tools/nope.mjs`.',
        'Load agentdeck-kit:real, then agentdeck-kit:ghost.',
        'Never `node ~/.claude/tools/x.mjs`.',
      ].join('\n'),
    );
    expect(danglingRefs(root)).toEqual([
      'skills/x/SKILL.md: <kit>/tools/nope.mjs',
      'skills/x/SKILL.md: agentdeck-kit:ghost',
      `skills/x/SKILL.md: ${PERSONAL_TOOL}`,
    ]);
  });
});
