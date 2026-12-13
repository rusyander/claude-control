import { join, parse } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import type { PermitContext } from './permit.types.ts';

/**
 * Строку инструмента Bash у Claude исполняет Git Bash, не cmd и не PowerShell: судья читает её
 * как bash (и bash с путями Windows), а не как объединение трёх оболочек. Настоящий прогон
 * доказательств py-s-01 (seq 545 и 552): `mut 'r.inflow, …' 'r.inflow / 1, …'` отказан
 * `platform-path` — чтение cmd режет слово в одинарных кавычках по пробелу, и голый `/` судится
 * как корень диска. Запрос CLI без доказанной оболочки (`system`, Qwen) читается объединением и
 * отказывает как прежде. Входы cmd, до которых bash действительно доходит (`cmd //c`, `.bat`,
 * слово-пустышка с `/c` или `-c`, `start`, составные `if`/`for`), остаются замком в любом чтении.
 * Тексты полевых команд — дословные, пути копии заменены корнем фикстуры.
 */

const copy = shellLockCopy('permit-shell-readings-');
afterAll(copy.remove);
const { bash, ps, system } = copy;

// Путь платформы кладётся на диск копии: `/` становится его предком на любой машине.
const driveCtx: PermitContext = {
  ...copy.ctx,
  platformPaths: [join(parse(copy.root).root, '.agentdeck-shell-readings-test')],
};

const BT = '`';
const PY_MUT_A = String.raw`git diff report/render.py; B=$(cygpath -w "$(mktemp)"); cp report/render.py "$B"
mut() { python - "$1" "$2" "$B" <<'EOF'
import sys,pathlib
p=pathlib.Path("report/render.py"); s=pathlib.Path(sys.argv[3]).read_text(encoding="utf-8")
assert s.count(sys.argv[1])==1, sys.argv[1]; p.write_text(s.replace(sys.argv[1],sys.argv[2]),encoding="utf-8",newline="\n")
EOF
r=$(python -m unittest discover -s tests -t . 2>&1 | tail -1); echo "[$3] $r"; }
mut 'writer.writerow((r.account_id, r.currency, r.inflow, r.outflow, r.net))' 'writer.writerow((r.account_id, r.currency, format_minor(r.inflow, r.currency), r.outflow, r.net))' R5-format
mut 'r.inflow, r.outflow, r.net))' 'r.inflow / 1, r.outflow, r.net))' R5-float
mut 'for r in rows:' 'for r in reversed(rows):' R4-order
mut 'for r in rows:' 'for r in rows[:1]:' R4-count
mut 'lineterminator="\n")' 'lineterminator="\n", quoting=csv.QUOTE_NONE, escapechar="\\")' R7-escape
mut '.removesuffix("\n")' '' trailing
mut 'lineterminator="\n"' 'lineterminator="\r\n"' crlf
cp "$B" report/render.py; rm "$B"; python -m unittest discover -s tests -t . 2>&1 | tail -3`;
const PY_MUT_B = PY_MUT_A.replace('B=$(cygpath -w "$(mktemp)")', 'B=render.py.mutbak').replace(
  'tail -3',
  'tail -3; git status --short',
);

const TS_SED = String.raw`cd packages/core-lib; F=src/ledger.ts; cp $F /tmp/ledger.orig.ts
run(){ sed "$1" /tmp/ledger.orig.ts > $F; if cmp -s $F /tmp/ledger.orig.ts; then echo "NOT APPLIED: $1"; else r=$(npx vitest run test/archive.test.ts 2>&1 | grep -E "Tests +"); echo "$1 => $r"; fi; }
run 's/  if (account.archived) return ledger;//'
run 's/balance.amountMinor !== 0/balance.amountMinor > 0/'
run 's/balance.amountMinor !== 0/balance.amountMinor < 0/'
run "s/LedgerError('account-not-empty'/LedgerError('invalid-transfer'/"
run 's/  const accounts = new Map(ledger.accounts);/  const accounts = ledger.accounts as Map<string, Account>;/'
run 's/  if (!account) throw new LedgerError(.unknown-account., ${BT}no account $${'{'}accountId}${BT});\n  if (account.archived)/X/'
cp /tmp/ledger.orig.ts $F
cp src/index.ts /tmp/index.orig.ts; sed 's/archiveAccount, //' /tmp/index.orig.ts > src/index.ts; echo "index export removed => $(npx vitest run test/archive.test.ts 2>&1 | grep -E 'Tests +')"; cp /tmp/index.orig.ts src/index.ts
git -C ../.. status --short; npx vitest run 2>&1 | grep -E "Tests +"`;

const tsGrep = (dir: string) =>
  String.raw`cd "${dir}"; git rev-parse --short HEAD; echo ---; git grep -nIiE 'amount[_ -]?minor' ; echo "tracked rc=$?"; grep -rnIiE --exclude-dir=node_modules --exclude-dir=.git 'amount[_ -]?minor' . ; echo "all rc=$?"; echo ---; cat package.json; ls -a; sed -n 1,30p packages/core-lib/src/money.ts`;

describe('Claude Bash is read by bash alone (py-s-01, ts-l-03, ts-l-01)', () => {
  it.each([
    ['py-s-01 seq 545 (cygpath temp file)', PY_MUT_A],
    ['py-s-01 seq 552 (backup next to the file)', PY_MUT_B],
  ])('%s → allowed in bash, refused in the union', (_form, command) => {
    expect(bash(command, driveCtx), command).toMatchObject({ allow: true });
    expect(system(command, driveCtx), command).toMatchObject({
      allow: false,
      code: 'platform-path',
    });
  });

  it.each([
    ['ts-l-03 seq 671 (sed over a copy of the file)', TS_SED],
    [
      'ts-l-01 seq 695 (cd copy; git grep; grep -r --exclude-dir=.git)',
      tsGrep(copy.root.replaceAll('\\', '/')),
    ],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command), command).toMatchObject({ allow: true });
  });
});

describe('every way bash reaches cmd or a shell stays a lock', () => {
  it.each([
    ['MSYS spelling of the switch', 'cmd //c "git push"'],
    ['the plain switch', 'cmd /c "git push"'],
    ['a batch file re-reads its quoted ampersand', 'x.bat a "&" git push'],
    ['a variable shell with the MSYS switch', '$COMSPEC //c "git push"'],
    ['a quoted variable shell with the switch', '"$COMSPEC" /c \'git push\''],
    ['a variable shell with -c', '$SHELL -c "git push"'],
    ['a plain chain', 'cd x; git push'],
  ])('%s → refused', (_form, command) => {
    expect(bash(command), command).toMatchObject({ allow: false });
  });

  it('a batch file re-reads one quoted argument as a cmd line', () => {
    expect(bash("x.bat 'a & git push'")).toMatchObject({ allow: false });
  });

  // Без префикса публикации голова-дыра не отказывается сама («слово, которого разбор не видит»):
  // строку за ней читает только повторное чтение как `cmd …` / `sh …`.
  it.each([
    ['a variable shell with //c', '$COMSPEC //c "echo y > .claude/settings.local.json"'],
    ['a quoted variable shell with /c', '"$COMSPEC" /c "echo y > .claude/settings.local.json"'],
    ['a variable shell with -c', '$SHELL -c "echo y > .claude/settings.local.json"'],
  ])('no publish prefix, %s → cli-config', (_form, command) => {
    const noPublish: PermitContext = { ...copy.ctx, deny: { ...copy.ctx.deny, commands: [] } };
    expect(bash(command, noPublish), command).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it('a batch file argument with a quote → publish-unknown', () => {
    expect(bash("x.cmd 'a\" & git push'")).toMatchObject({
      allow: false,
      code: 'publish-unknown',
    });
  });

  it('a redirect into the CLI config → cli-config', () => {
    expect(bash('echo y > .claude/settings.local.json')).toMatchObject({
      allow: false,
      code: 'cli-config',
    });
  });

  it.each([
    ['an empty title before git', 'start "" git push'],
    ['an empty title before a delete', 'start "" rm -rf .'],
    ['a title before a delete', 'start "t" rm -rf .'],
    ['an empty title before the MSYS cmd', 'start "" cmd //c "git push"'],
  ])('start: %s → refused', (_form, command) => {
    expect(bash(command), command).toMatchObject({ allow: false });
  });

  it.each([
    ['if exist', 'cmd /c "if exist x rd /s /q ."'],
    ['if with a flag and a comparison', 'cmd /c "if /i not a==b rd /s /q ."'],
    ['for … do', 'cmd /c "for %i in (a) do rd /s /q ."'],
    ['for /f over a command', 'cmd /c "for /f %i in (\'git push\') do echo %i"'],
  ])('cmd compound: %s → refused', (_form, command) => {
    expect(bash(command), command).toMatchObject({ allow: false });
  });

  it('a harmless cmd compound → allowed', () => {
    expect(bash('cmd /c "if exist x echo yes"')).toMatchObject({ allow: true });
  });
});

describe('PowerShell keeps the union reading', () => {
  it('the --% stop-parsing token does not hide the command', () => {
    expect(ps('cmd /c --% git push')).toMatchObject({ allow: false });
  });

  it.each([
    ['an ArgumentList array to cmd', "Start-Process cmd -ArgumentList '/c','git push'"],
    ['a positional string to cmd', "Start-Process cmd '/c git push'"],
    ['a joined ArgumentList string', "Start-Process git -ArgumentList 'push origin'"],
    ['a switch before the ArgumentList', 'Start-Process git -NoNewWindow -ArgumentList push'],
  ])('Start-Process: %s → refused', (_form, command) => {
    expect(ps(command), command).toMatchObject({ allow: false });
  });
});
