/**
 * Разговоры настоящего Claude в `--real`-прогонах (`real-transcripts.mjs`): уборка из дома человека
 * уносит только каталоги своего рабочего каталога и кладёт их в протокол; зеркало показывает списку
 * чатов панели стенда каталог копии, а настоящий дом только читает.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  forgetRealTranscripts,
  forgetRealTranscriptsSafe,
  mirrorRealTranscripts,
  resolveTranscriptDir,
  transcriptDirOf,
  waitForTranscript,
  projectDirName,
  realProjectsDir,
} from './real-transcripts.mjs';

const root = mkdtempSync(join(tmpdir(), 'real-transcripts-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** Ждёт условие до срока (F-471): фиксированная пауза на нагруженной машине краснела вхолостую. */
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
}

describe('real-transcripts', () => {
  it('projectDirName: всё, кроме латиницы и цифр, — дефис (словарь Claude Code)', () => {
    assert.equal(
      projectDirName('C:\\Users\\me\\Temp\\proof-Ab12Cd\\repo-worktrees\\agentdeck-1f'),
      'C--Users-me-Temp-proof-Ab12Cd-repo-worktrees-agentdeck-1f',
    );
  });

  it('realProjectsDir: заданный CLAUDE_CONFIG_DIR, иначе ~/.claude', () => {
    assert.equal(
      realProjectsDir({ CLAUDE_CONFIG_DIR: 'X:/cfg' }, 'H:/me'),
      join('X:/cfg', 'projects'),
    );
    assert.equal(realProjectsDir({}, 'H:/me'), join('H:/me', '.claude', 'projects'));
  });

  it('forgetRealTranscripts уносит свои каталоги в протокол и не трогает чужие', () => {
    const projects = join(root, 'forget', 'projects');
    const workDir = 'C:\\Temp\\proof-Ab12Cd';
    const own = projectDirName(workDir);
    const names = [own, `${own}-repo`, `${own}-repo-worktrees-agentdeck-1f`];
    // Чужой прогон с тем же началом имени, но другим mkdtemp-хвостом, и проект человека.
    const foreign = [`${own}x-repo`, 'C--work-agentdeck'];
    for (const n of [...names, ...foreign]) {
      mkdirSync(join(projects, n), { recursive: true });
      writeFileSync(join(projects, n, 's.jsonl'), n);
    }
    const keepIn = join(root, 'forget', 'run');
    assert.equal(forgetRealTranscripts(workDir, { keepIn, projectsDir: projects }), 3);
    for (const n of names) {
      assert.equal(existsSync(join(projects, n)), false, `${n} убран из дома`);
      assert.equal(readFileSync(join(keepIn, 'transcripts', n, 's.jsonl'), 'utf8'), n);
    }
    for (const n of foreign) assert.equal(existsSync(join(projects, n)), true, `${n} цел`);
  });

  it('mirrorRealTranscripts: список панели видит каталог копии и разговор, начатый после старта', async () => {
    const projects = join(root, 'mirror', 'real-projects');
    const standCfg = join(root, 'mirror', 'stand-cfg');
    const cwd = 'C:\\Temp\\proof-Zz99Yy\\repo-worktrees\\agentdeck-2a';
    const name = projectDirName(cwd);
    mkdirSync(join(projects, name), { recursive: true });
    writeFileSync(join(projects, name, 'step.jsonl'), 'step');
    const mirror = mirrorRealTranscripts({ standCfg, cwd, projectsDir: projects, everyMs: 20 });
    // Разговор чата перехвата CLI пишет в настоящий дом ПОСЛЕ старта зеркала.
    writeFileSync(join(projects, name, 'chat.jsonl'), 'hello');
    assert.ok(await until(() => existsSync(join(standCfg, 'projects', name, 'chat.jsonl'))));
    // Тот же обход, что у списка чатов панели (ChatHistory.ts): readdir с типами, только каталоги.
    const seen = readdirSync(join(standCfg, 'projects'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    assert.deepEqual(seen, [name]);
    assert.equal(readFileSync(join(standCfg, 'projects', name, 'step.jsonl'), 'utf8'), 'step');
    assert.equal(readFileSync(join(standCfg, 'projects', name, 'chat.jsonl'), 'utf8'), 'hello');
    mirror.stop();
    writeFileSync(join(projects, name, 'late.jsonl'), 'late');
    // Остановленное зеркало не копирует: пауза заведомо дольше такта (20 мс).
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(join(standCfg, 'projects', name, 'late.jsonl')), false, 'остановлено');
    // Снятие стенда не доходит до настоящего дома.
    rmSync(standCfg, { recursive: true, force: true });
    assert.equal(readFileSync(join(projects, name, 'chat.jsonl'), 'utf8'), 'hello', 'дом цел');
  });

  it('F-168: рабочий каталог не из прогона (общий путь) ничего не уносит из дома', () => {
    const projects = join(root, 'guard', 'projects');
    for (const n of ['C--work-agentdeck', 'C--work']) {
      mkdirSync(join(projects, n), { recursive: true });
      writeFileSync(join(projects, n, 's.jsonl'), n);
    }
    for (const bad of ['C:\\work', 'C:\\', '/', 'C:\\Temp\\other-Ab12']) {
      assert.equal(forgetRealTranscripts(bad, { projectsDir: projects }), 0, bad);
    }
    assert.equal(existsSync(join(projects, 'C--work-agentdeck')), true);
    assert.equal(existsSync(join(projects, 'C--work')), true);
    // Имя живой ноги тоже годится.
    mkdirSync(join(projects, 'C--Temp-p10live-Qq11'), { recursive: true });
    assert.equal(forgetRealTranscripts('C:\\Temp\\p10live-Qq11', { projectsDir: projects }), 1);
  });

  it('F-91/F-96: forgetRealTranscriptsSafe не бросает при сбое переноса и называет его в журнале', () => {
    const projects = join(root, 'safe', 'projects');
    const workDir = 'C:\\Temp\\proof-Sf33';
    mkdirSync(join(projects, projectDirName(workDir)), { recursive: true });
    writeFileSync(join(projects, projectDirName(workDir), 's.jsonl'), 'x');
    // Каталог протокола — файл: копирование в него падает.
    const keepIn = join(root, 'safe', 'run-is-a-file');
    writeFileSync(keepIn, 'not a dir');
    assert.throws(() => forgetRealTranscripts(workDir, { keepIn, projectsDir: projects }));
    const lines = [];
    assert.equal(
      forgetRealTranscriptsSafe(workDir, { keepIn, projectsDir: projects }, (l) => lines.push(l)),
      0,
    );
    assert.match(lines.join('\n'), /не унесены/);
    // Разговор остался в доме: не потерян при сбое копирования.
    assert.equal(existsSync(join(projects, projectDirName(workDir), 's.jsonl')), true);
  });

  it('F-167: имя длиннее 200 знаков CLI режет и дописывает хеш — зеркало находит такой каталог', () => {
    const projects = join(root, 'long', 'projects');
    const cwd = `C:\\Temp\\proof-Lg44\\${'deep-'.repeat(60)}repo`;
    const full = projectDirName(cwd);
    assert.ok(full.length > 200);
    const cut = `${full.slice(0, 200)}-9f3a1c`;
    mkdirSync(join(projects, cut), { recursive: true });
    writeFileSync(join(projects, cut, 'chat.jsonl'), 'long');
    assert.equal(transcriptDirOf(projects, cwd), cut);
    const standCfg = join(root, 'long', 'cfg');
    const mirror = mirrorRealTranscripts({ standCfg, cwd, projectsDir: projects, everyMs: 1000 });
    mirror.stop();
    assert.equal(readFileSync(join(mirror.dir, 'chat.jsonl'), 'utf8'), 'long');
  });

  it('F-111: зеркало создано раньше разговора с длинным именем — находит каталог, когда он появился', async () => {
    const projects = join(root, 'late', 'projects');
    mkdirSync(projects, { recursive: true });
    const cwd = `C:\\Temp\\proof-Lt77\\${'deep-'.repeat(46)}repo`;
    const full = projectDirName(cwd);
    assert.ok(full.length > 200);
    const standCfg = join(root, 'late', 'cfg');
    const mirror = mirrorRealTranscripts({ standCfg, cwd, projectsDir: projects, everyMs: 20 });
    // Пока CLI не записал разговор, в стенде не заводится каталог с полным именем.
    assert.equal(existsSync(join(standCfg, 'projects', full)), false);
    const cut = `${full.slice(0, 200)}-9f3a1c`;
    setTimeout(() => {
      mkdirSync(join(projects, cut), { recursive: true });
      writeFileSync(join(projects, cut, 'chat.jsonl'), 'late');
    }, 300);
    assert.equal(await waitForTranscript(mirror, { timeoutMs: 5000, pollMs: 20 }), true);
    mirror.stop();
    assert.equal(mirror.dir, join(standCfg, 'projects', cut));
    assert.equal(existsSync(join(standCfg, 'projects', full)), false);
  });

  it('F-111: имя длиннее предела компонента пути не роняет зеркало, пока каталога разговора нет', () => {
    const projects = join(root, 'toolong', 'projects');
    mkdirSync(projects, { recursive: true });
    const cwd = `C:\\Temp\\proof-Tl88\\${'x'.repeat(300)}`;
    let mirror;
    assert.doesNotThrow(() => {
      mirror = mirrorRealTranscripts({
        standCfg: join(root, 'toolong', 'cfg'),
        cwd,
        projectsDir: projects,
        everyMs: 1000,
      });
    });
    mirror.stop();
  });

  it('F-464: соседние копии с общим началом имени — берётся каталог с разговором этой копии', () => {
    const projects = join(root, 'neighbours', 'projects');
    const base = `C:\\Temp\\proof-Nb99\\${'deep-'.repeat(46)}`;
    const mine = `${base}mine`;
    const other = `${base}other`;
    const head = projectDirName(mine).slice(0, 200);
    assert.equal(head, projectDirName(other).slice(0, 200), 'общее начало');
    // Чужая копия — первой по алфавиту: «первый с таким началом» взял бы её.
    mkdirSync(join(projects, `${head}-aaaaaa`), { recursive: true });
    writeFileSync(
      join(projects, `${head}-aaaaaa`, 's.jsonl'),
      `{"cwd":${JSON.stringify(other)},"type":"user"}\n`,
    );
    mkdirSync(join(projects, `${head}-bbbbbb`), { recursive: true });
    writeFileSync(
      join(projects, `${head}-bbbbbb`, 's.jsonl'),
      `{"cwd":${JSON.stringify(mine)},"type":"user"}\n`,
    );
    assert.equal(transcriptDirOf(projects, mine), `${head}-bbbbbb`);
    assert.equal(transcriptDirOf(projects, other), `${head}-aaaaaa`);
    // Ни один разговор копию не называет — не гадаем: имя остаётся неопределённым.
    assert.equal(resolveTranscriptDir(projects, `${base}third`), null);
  });

  it('F-470: первый проход зеркала не бросает, когда файл занят (копирование падает)', () => {
    const projects = join(root, 'busy', 'projects');
    const cwd = 'C:\\Temp\\proof-Bz55\\repo';
    const name = projectDirName(cwd);
    mkdirSync(join(projects, name), { recursive: true });
    mkdirSync(join(projects, name, 'sub'), { recursive: true });
    writeFileSync(join(projects, name, 'sub', 'a.jsonl'), 'a');
    const standCfg = join(root, 'busy', 'cfg');
    // На месте каталога назначения лежит файл: `cpSync` каталог→файл падает.
    mkdirSync(join(standCfg, 'projects', name), { recursive: true });
    writeFileSync(join(standCfg, 'projects', name, 'sub'), 'занято');
    let mirror;
    assert.doesNotThrow(() => {
      mirror = mirrorRealTranscripts({ standCfg, cwd, projectsDir: projects, everyMs: 1000 });
    });
    mirror.stop();
  });

  it('F-133: waitForTranscript ждёт файл разговора, появившийся позже, и сдаётся по сроку', async () => {
    const projects = join(root, 'wait', 'projects');
    const cwd = 'C:\\Temp\\proof-Wt66\\repo';
    const name = projectDirName(cwd);
    mkdirSync(join(projects, name), { recursive: true });
    const mirror = mirrorRealTranscripts({
      standCfg: join(root, 'wait', 'cfg'),
      cwd,
      projectsDir: projects,
      everyMs: 1000,
    });
    assert.equal(await waitForTranscript(mirror, { timeoutMs: 150, pollMs: 20 }), false);
    setTimeout(() => writeFileSync(join(projects, name, 'chat.jsonl'), 'hi'), 60);
    assert.equal(await waitForTranscript(mirror, { timeoutMs: 5000, pollMs: 20 }), true);
    mirror.stop();
  });
});
