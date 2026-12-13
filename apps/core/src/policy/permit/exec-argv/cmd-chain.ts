/**
 * Встроенные команды cmd, которые ничего не пишут по своим операндам. Чтение cmd (`parseCmd`) не
 * режет строку по `;`, `,` и `=`, хотя сама cmd делит по ним аргументы встроенных команд: в
 * `cd x; grep -rn --exclude-dir=.git y .` голова у всей строки — `cd`, и образец `grep` в чтении cmd
 * теряет метку `pattern`, хотя чтения bash и PowerShell его пометили. Операнды таких встроенных
 * команд суду потомков не цель записи (`ExecWord.inert`).
 *
 * Метки из чтения bash сюда не переносятся: `rd /s /q x; grep … --exclude-dir=.git …` удаляет под
 * `.git`, а cmd увидит в `rd` те же слова. Набор закрыт: cmd ищет встроенную команду до PATH, и
 * только эти шесть (`cd chdir pushd popd echo rem`) не пишут файл из аргументов; всё остальное
 * (`copy`, `move`, `type`, `set`) остаётся как было.
 *
 * Слово берётся сырым и с индекса 0: у cmd нет `X=1 cmd`, а `.\cd.bat` или `cd.exe` — другая
 * программа (не `commandName`). `cd..`, `cd\` и `echo.` не совпадают — это осторожно.
 */
const INERT_HEADS = new Set(['cd', 'chdir', 'pushd', 'popd', 'echo', 'rem']);

export function cmdInertHead(words: readonly string[]): boolean {
  return INERT_HEADS.has((words[0] ?? '').toLowerCase());
}
