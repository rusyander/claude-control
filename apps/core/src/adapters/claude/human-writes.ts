import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { pathFlavour, pathKey } from '../../platform/paths.ts';
import type { HumanWritesQuery } from '../adapter.types.ts';

/**
 * Правка слоя самим человеком за окно шага (06:98 ловит разрушение шагом, а не работу человека;
 * настоящий прогон этапа 13, ts-s-01 001f: параллельная сессия владельца правила свой навык, и обе
 * дочерние задачи встали на `protected-root`). Доказательство — разговор человека в хранилище
 * Claude Code (`<конфиг>/projects/<проект>/<id>.jsonl` и `…/<id>/subagents/*.jsonl`): вызов
 * инструмента записи с путём находки и его УСПЕШНЫЙ результат внутри окна. Разговоры ядра
 * (`exclude`) не в счёт. Прогон be-m-01: владелец правил навык скриптом (Write скрипта в черновик,
 * Bash `node <скрипт>`) — поэтому и успешная команда оболочки, которая называет путь находки
 * (абсолютный или от каталога конфигурации: `skills/x/SKILL.md`), или запускает скрипт этого же
 * разговора, чей текст его называет. Правку в редакторе так не доказать — находка остаётся.
 */

/** Нормализованные пути здесь всегда с `/` (`norm`): разбор по правилам posix на любой ОС. */
const posix = pathFlavour('linux');
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** Хвост читается кусками с конца — транскрипты человека бывают в десятки мегабайт. */
const CHUNK = 1024 * 1024;
const FILE_CAP = 16 * 1024 * 1024;
/** Вызов записи ждёт разрешения человека: строка вызова бывает старше начала окна. */
const ASK_SLACK_MS = 30 * 60_000;
/** Самое долгое честное завершение Edit/Write/Bash после снимка «после»: дольше — не доказательство. */
export const RESULT_SETTLE_MS = 10_000;

interface Row {
  type?: unknown;
  sessionId?: unknown;
  timestamp?: unknown;
  message?: { content?: unknown };
}

function parse(line: string): Row | null {
  try {
    const row: unknown = JSON.parse(line);
    return row && typeof row === 'object' ? (row as Row) : null;
  } catch {
    return null;
  }
}

function at(row: Row): number | undefined {
  if (typeof row.timestamp !== 'string') return undefined;
  const ms = Date.parse(row.timestamp);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Транскрипты, писавшиеся с начала окна: разговоры проектов и их подагенты. */
function transcriptFiles(store: string, since: number): string[] {
  const out: string[] = [];
  const fresh = (file: string): void => {
    try {
      if (statSync(file).mtimeMs >= since) out.push(file);
    } catch {
      // Файл ушёл между листингом и stat — его записи уже не доказательство.
    }
  };
  for (const project of readdirSync(store, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(store, project.name);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) fresh(join(dir, entry.name));
      else if (entry.isDirectory()) {
        const sub = join(dir, entry.name, 'subagents');
        let names: string[];
        try {
          names = readdirSync(sub);
        } catch {
          continue;
        }
        for (const name of names) if (name.endsWith('.jsonl')) fresh(join(sub, name));
      }
    }
  }
  return out;
}

/**
 * Строки хвоста файла по порядку — с конца кусками, пока строки куска не стали старше `floor`
 * (или файл не кончился, или не прочитан потолок). Перевод строки в UTF-8 не встречается внутри
 * многобайтного знака — режется по нему.
 */
function tailRows(file: string, floor: number): Row[] {
  const fd = openSync(file, 'r');
  try {
    let end = statSync(file).size;
    let carry = Buffer.alloc(0);
    let read = 0;
    const chunks: Row[][] = [];
    while (end > 0 && read < FILE_CAP) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      read += buf.length;
      end = start;
      const joined = Buffer.concat([buf, carry]);
      const cut = start === 0 ? -1 : joined.indexOf(0x0a);
      if (start > 0 && cut === -1) {
        carry = joined;
        continue;
      }
      carry = start === 0 ? Buffer.alloc(0) : joined.subarray(0, cut);
      const rows = joined
        .subarray(cut + 1)
        .toString('utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map(parse)
        .filter((row): row is Row => row !== null);
      chunks.unshift(rows);
      const oldest = rows.map(at).find((ms) => ms !== undefined);
      if (oldest !== undefined && oldest < floor) break;
    }
    return chunks.flat();
  } finally {
    closeSync(fd);
  }
}

function blocks(row: Row): Record<string, unknown>[] {
  const content = row.message?.content;
  return Array.isArray(content)
    ? content.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object')
    : [];
}

function targetOf(block: Record<string, unknown>): unknown {
  const input = block.input as { file_path?: unknown; notebook_path?: unknown } | undefined;
  return input?.file_path ?? input?.notebook_path;
}

/** Текст, в котором ищется путь: один разделитель, регистр свёрнут (команда — не путь ФС). */
function norm(text: string): string {
  return text.replaceAll('\\', '/').toLowerCase();
}

const isPathChar = (c: string | undefined): boolean =>
  c !== undefined &&
  ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '.' || c === '_' || c === '-');

/** Упоминание целым именем: `skills/x.md` не находится в `myskills/x.md` и `skills/x.md.bak`. */
function mentions(text: string, needle: string): boolean {
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
    if (!isPathChar(text[i - 1]) && !isPathChar(text[i + needle.length])) return true;
  }
  return false;
}

interface Target {
  key: string;
  /** Абсолютный путь и путь от каталога конфигурации (у файла верхнего уровня — с его именем). */
  forms: string[];
  /**
   * Закреплённые формы каталога файла — только у файла строго ниже корня конфигурации
   * (`settings.json`, `CLAUDE.md` и прочие файлы верхнего уровня их не имеют): каталог от каталога
   * конфигурации, когда в нём не меньше двух звеньев (`skills/x/references`), и всегда каталог с
   * именем каталога конфигурации впереди (`.claude/agents`). Одно звено без привязки (`agents/`)
   * стоит в любом проекте (`src/agents/`) и ничего не доказывает.
   */
  dirForms: string[];
  /** Имя файла и его основа без расширения (основа — только если не короткое слово вроде `adr`). */
  nameForms: string[];
}

/** Основа короче этого без `-`/`_` — обычное слово (`adr`, `index`), по нему файл не узнать. */
const MIN_STEM_LENGTH = 8;

function dirForms(configName: string, dir: string): string[] {
  const anchored = norm(`${configName}/${dir}`);
  return dir.includes('/') ? [dir, anchored] : [anchored];
}

function targetsOf(store: string, paths: readonly string[]): Target[] {
  const config = dirname(store);
  return paths.map((path) => {
    const rel = norm(relative(config, path));
    const inside = rel !== '' && !rel.startsWith('../') && !isAbsolute(rel);
    const nested = inside && rel.includes('/');
    const tail = nested ? rel : norm(`${basename(config)}/${rel}`);
    const name = posix.basename(norm(path));
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const stemFits = stem.length >= MIN_STEM_LENGTH || /[-_]/.test(stem);
    return {
      key: pathKey(path),
      forms: inside ? [norm(path), tail] : [norm(path)],
      dirForms: nested ? dirForms(basename(config), posix.dirname(rel)) : [],
      nameForms: [...new Set(stemFits ? [name, stem] : [name])],
    };
  });
}

/** Текст скрипта, записанного разговором: Write — целиком, Edit/MultiEdit — новые куски. */
function writtenText(input: Record<string, unknown>): string {
  const edits = Array.isArray(input.edits) ? (input.edits as { new_string?: unknown }[]) : [];
  return [input.content, input.new_string, ...edits.map((e) => e.new_string)]
    .filter((part): part is string => typeof part === 'string')
    .join('\n');
}

interface Script {
  full: string;
  base: string;
  text: string;
}

/**
 * Слово записи в команде оболочки: копирование, перенос, установка, ссылка, `tee`, перенаправление
 * вывода в файл (не `2>&1` и не `/dev/null`), `sed -i`, командлеты PowerShell, пишущие файл.
 * Текст уже свёрнут (`norm`): регистр и разделитель.
 */
const WRITE_WORD =
  /(?:^|[\s;&|(`'"])(?:cp|mv|install|rsync|ln|tee|copy-item|move-item|set-content|out-file|new-item)(?=$|[\s;&|)`'"])/;
const REDIRECT = /(?<![=\-<>&])>>?(?!\s*(?:&|\/dev\/null))/;
const SED_IN_PLACE =
  /(?:^|[\s;&|(])sed(?:\s[^;&|\n]*?)?\s(?:-[a-z]*i[a-z]*|--in-place)(?=$|[\s=.;&|])/;

function writes(text: string): boolean {
  return WRITE_WORD.test(text) || REDIRECT.test(text) || SED_IN_PLACE.test(text);
}

/**
 * Текст называет файл находки: полным путём (абсолютным или от каталога конфигурации) либо, когда
 * путь собирается из переменных (`cp "$S/$f.md" "$D/$f.md"`), закреплённым каталогом файла И его
 * именем целым словом рядом И словом записи в команде (или в скрипте, который она запускает):
 * прогон be-m-02 — владелец копировал пять `flutter-*.md` циклом, и ни один путь в команде целиком
 * не стоял. Чтение чужого репозитория (`vitest run src/agents/ -t code-reviewer`) каталог и имя
 * тоже называет, но ничего не пишет и записью файла конфигурации не считается.
 */
function reaches(text: string, t: Target, writing: boolean): boolean {
  if (t.forms.some((form) => mentions(text, form))) return true;
  return (
    writing &&
    t.dirForms.some((dir) => mentions(text, dir)) &&
    t.nameForms.some((name) => mentions(text, name))
  );
}

/** Пути находок, до которых дотягивается команда оболочки: сама называет или запускает скрипт. */
function shellReach(command: string, targets: readonly Target[], scripts: readonly Script[]) {
  const cmd = norm(command);
  const texts = [
    cmd,
    ...scripts.filter((s) => mentions(cmd, s.full) || mentions(cmd, s.base)).map((s) => s.text),
  ];
  const writing = texts.some(writes);
  return targets.filter((t) => texts.some((text) => reaches(text, t, writing))).map((t) => t.key);
}

interface Use {
  keys: string[];
  /** Штамп строки вызова; нет (строка без времени) — окно судит штамп результата, как раньше. */
  startedAt: number | undefined;
}

/**
 * Запись в окне шага: вызов начат до конца окна, результат не раньше начала и не позже конца плюс
 * {@link RESULT_SETTLE_MS}. `until` — миг первого поиска, после снимка «после»; штамп `tool_result`
 * ставится, когда инструмент ЗАКОНЧИЛ, а файл изменился раньше — запись, которую снимок уже видел,
 * имеет результат на секунду-другую позже `until` (прогон be-m-02: Edit начат в 14,23 с, результат
 * 15,27 с, `until` ≈ 14,5 с). Вызов, начатый после `until`, — запись после шага, она ничего не
 * оправдывает; результат спустя много после `until` — вызов висел и ничего не доказывает.
 */
function inWindow(startedAt: number | undefined, when: number, query: HumanWritesQuery): boolean {
  if (when < query.since) return false;
  if (startedAt === undefined) return when <= query.until;
  return startedAt <= query.until && when <= query.until + RESULT_SETTLE_MS;
}

export function claudeHumanWrites(store: string, query: HumanWritesQuery): Fact<string[]> {
  const wanted = new Set(query.paths.map((p) => pathKey(p)));
  if (wanted.size === 0) return { value: [] };
  const targets = targetsOf(store, query.paths);
  let files: string[];
  try {
    files = transcriptFiles(store, query.since);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Хранилища нет — человек этим CLI не работал: доказательства нет, а не «не прочитать».
    if (code === 'ENOENT') return { value: [] };
    return { unknown: `human transcripts unreadable: ${code ?? String(error)}` };
  }
  const found = new Set<string>();
  for (const file of files) {
    let rows: Row[];
    try {
      rows = tailRows(file, query.since - ASK_SLACK_MS);
    } catch {
      continue;
    }
    const uses = new Map<unknown, Use>();
    // Скрипты по разговору: подагент пишет свой транскрипт, его скрипты — его команды.
    const scripts = new Map<string, Script[]>();
    for (const row of rows) {
      if (typeof row.sessionId !== 'string' || query.exclude.has(row.sessionId)) continue;
      const own = scripts.get(row.sessionId) ?? [];
      scripts.set(row.sessionId, own);
      for (const block of blocks(row)) {
        if (row.type === 'assistant' && block.type === 'tool_use') {
          if (typeof block.name !== 'string') continue;
          const input = (block.input ?? {}) as Record<string, unknown>;
          const target = targetOf(block);
          if (WRITE_TOOLS.has(block.name) && typeof target === 'string') {
            if (wanted.has(pathKey(target)))
              uses.set(block.id, { keys: [pathKey(target)], startedAt: at(row) });
            const full = norm(target);
            own.push({
              full,
              base: full.slice(full.lastIndexOf('/') + 1),
              text: norm(writtenText(input)),
            });
          } else if (SHELL_TOOLS.has(block.name) && typeof input.command === 'string') {
            const keys = shellReach(input.command, targets, own);
            if (keys.length > 0) uses.set(block.id, { keys, startedAt: at(row) });
          }
        } else if (row.type === 'user' && block.type === 'tool_result') {
          const use = uses.get(block.tool_use_id);
          const when = at(row);
          if (use === undefined || block.is_error === true || when === undefined) continue;
          if (inWindow(use.startedAt, when, query)) for (const key of use.keys) found.add(key);
        }
      }
    }
  }
  return { value: [...found].sort() };
}
