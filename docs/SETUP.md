# Setup

Everything needed to get AgentDeck running. Not running — [Troubleshooting](TROUBLESHOOTING.md).

> [!TIP]
> If you would rather not dig into it by hand, open Claude Code in this folder and say "it won't
> start, figure it out". The agent reads [AGENTS.md](../AGENTS.md), runs `pnpm run doctor` and fixes it.

🇷🇺 [Русская версия](SETUP.ru.md) · 📖 [What this project is](../README.md) · 🛠 [Troubleshooting](TROUBLESHOOTING.md) ·
📱 [Access from a phone](REMOTE.md) · 🚫 [What the panel does not do](LIMITATIONS.md)

---

## Contents

- [Requirements](#requirements)
- [Installing](#installing)
- [Finding your `.claude` directory](#finding-your-claude-directory)
- [Platform differences](#platform-differences)
  - [macOS: sandboxes and the Keychain](#macos-sandboxes-and-the-keychain)
  - [Setting access by hand](#setting-access-by-hand)
  - [Linux and Windows](#linux-and-windows)
- [First run](#first-run)
- [A second computer with the same settings](#a-second-computer-with-the-same-settings)
- [Verifying it works](#verifying-it-works)
- [Undoing things](#undoing-things)

---

## Requirements

|                     | Minimum    | Check              | Note                                                                                                                                                                                                                             |
| ------------------- | ---------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Node.js**         | **22.12**  | `node --version`   | Below 22.6 the server does not start at all — [why](TROUBLESHOOTING.md#the-server-exits-with-bad-option---experimental-strip-types); on 22.6–22.11 the tests (vitest 5) do not run. Odd 23 and 25 are not supported by the tests |
| **pnpm**            | 10.34.5    | `pnpm --version`   | `npm install -g pnpm@12.21.0`. The repo pins pnpm 12; pnpm 10.34.5+ and 11.10.0+ switch to it by themselves, older ones fail on every call                                                                                       |
| **Claude Code CLI** | any recent | `claude --version` | On `PATH` and logged in; without it — the CLI you chose, see [first run](#first-run)                                                                                                                                             |
| **Git**             | any        | `git --version`    | Only needed for plugin marketplaces                                                                                                                                                                                              |

The repo ships an `.nvmrc`, so `nvm use` picks the right Node by itself.

**Windows, on its own line — long paths.** The panel creates parallel working copies of a repository
(`git worktree`) next to the project, and a path inside a copy is longer than the original. In a
deeply nested frontend it easily passes 260 characters, and without permission for long paths git
does not see those files at all — it reports them as **deleted**, and `git add -A` inside the copy
would record those deletions as real. Once per machine:

```bash
git config --global core.longpaths true
```

Better still, enable long paths in Windows itself (needs administrator rights): Local Group Policy
Editor → Computer Configuration → Administrative Templates → System → Filesystem → **"Enable Win32
long paths"**, or `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled = 1`.
`pnpm run doctor` checks both and stays quiet if either one is on. Symptoms and details —
[Parallel copies show files as deleted](TROUBLESHOOTING.md#parallel-copies-show-files-as-deleted).

Claude Code must be **logged in**, not merely installed: run `claude` once in a terminal and
authenticate. The panel cannot log you in — without it chat, the assistant, sandbox conversations
and plugins do not work.

## Installing

```bash
git clone <repository-url> agentdeck
cd agentdeck
pnpm install
pnpm qa:setup     # only if you plan to run the browser QA scripts
```

## Finding your `.claude` directory

| System      | Path                     | Open with                        |
| ----------- | ------------------------ | -------------------------------- |
| **Windows** | `C:\Users\<you>\.claude` | `explorer %USERPROFILE%\.claude` |
| **macOS**   | `/Users/<you>/.claude`   | `open ~/.claude`                 |
| **Linux**   | `/home/<you>/.claude`    | `xdg-open ~/.claude`             |

The folder is hidden because of the leading dot: in Explorer enable **View → Hidden items**, in
Finder press <kbd>⌘</kbd><kbd>⇧</kbd><kbd>.</kbd>.

```
~/.claude/
├── CLAUDE.md              your rules
├── settings.json          hooks, permissions, environment
├── settings.local.json    personal hooks and permissions — tagged "local" in the panel
├── skills/                one folder per skill
├── hooks/                 hook scripts
├── projects/              conversation transcripts
├── .credentials.json      your login — do not touch (absent on macOS, see below)
├── .mcp-secrets.env       MCP tokens (optional)
└── agentdeck/        created by this panel
    ├── state.json         groups, automations, panel settings
    └── backups/           pre-write backups (last ten per file)

~/.claude.json             MCP servers and account — NOTE: beside .claude, not inside it
```

That `~/.claude.json` sits beside the folder rather than inside it is a Claude Code quirk.

**If the configuration lives elsewhere** (you set `CLAUDE_CONFIG_DIR`, or keep it on another
drive), the panel finds it through that variable; otherwise set the path by hand in
**Settings → configuration directory**. The choice is remembered.

## Platform differences

The panel behaves the same everywhere; only a few things need attention by hand. To check your
environment in one command (it changes nothing and explains every finding):

```bash
pnpm run doctor
```

| What            | Windows                      | macOS                             | Linux               |
| --------------- | ---------------------------- | --------------------------------- | ------------------- |
| CLI launch      | `claude.cmd` through a shell | `claude`                          | `claude`            |
| Credentials     | `.credentials.json`          | **the Keychain**, usually no file | `.credentials.json` |
| Process listing | PowerShell                   | `ps`                              | `ps`                |
| Path comparison | case-insensitive             | case-sensitive                    | case-sensitive      |

The panel handles all of that. Exactly one case needs you: macOS with the sandbox.

### macOS: sandboxes and the Keychain

**Symptom.** Every section works, ordinary chat answers, but the sandbox says "Not logged in".

**Cause.** On Windows and Linux the token is a file, `~/.claude/.credentials.json`; on macOS it
lives in the Keychain and there is no file. The sandbox runs Claude with a substituted
`CLAUDE_CONFIG_DIR`, so the token cannot get there.

**What the panel does.** It reads the token from the Keychain itself
(`security find-generic-password`). The first access raises a permission prompt — click **Always
Allow**. When Claude Code runs with a non-default config directory (`CLAUDE_CONFIG_DIR`), the
Keychain entry has a different name — `Claude Code-credentials-<8 characters of the directory
hash>`; the panel looks for it too, and `pnpm run doctor` checks the same names.

**If that did not help** (the Keychain entry was renamed, say) — find the name and pass it in:

```bash
security dump-keychain | grep -i -A1 claude
export AGENTDECK_KEYCHAIN_SERVICE="Claude Code-credentials"
pnpm dev
```

**The route that always works:** set access by hand in the panel — see
[Setting access by hand](#setting-access-by-hand). It overrides the automatic source.

**If the Keychain is unavailable** (corporate policy, running over SSH) — put the token in a file:

```bash
security find-generic-password -s "Claude Code-credentials" -w > ~/.claude/.credentials.json
chmod 600 ~/.claude/.credentials.json
```

> [!WARNING]
> This is a real access token for your account: `600` is mandatory and such a file must never reach
> a repository. It only makes sense where the Keychain truly is unavailable: Claude Code refreshes
> an expired token in the Keychain, while the file stays stale and has to be exported again.

### Setting access by hand

The fallback on any system when the automatic source is missing or unsuitable; it **overrides** the
automatic one. Exactly one thing needs it — the **sandbox**: chat, the form assistant, plugins and
MCP run `claude` in your real directory, where the CLI handles authentication itself.

1. **Settings** → the **"Claude Code access"** card. The icon shows the current source: _settings
   file_, _macOS Keychain_, _set by hand_, _API key_ or _not found_.
2. **"Set by hand"** → pick a template, paste yours → **Save**. Input is validated on the spot:
   invalid JSON or a missing field shows an error in the dialog rather than a sandbox refusal later.
3. **"Clear manual"** returns the automatic source.

Three forms, any one of them — exactly one field is required:

```json
{
  "claudeAiOauth": {
    "accessToken": "sk-ant-oat01-…",
    "refreshToken": "sk-ant-ort01-…",
    "expiresAt": 1784000000000,
    "scopes": ["user:inference"]
  }
}
```

A subscription token, the same as in `.credentials.json`; the minimum is a non-empty `accessToken`.

```json
{ "apiKey": "sk-ant-api03-…" }
```

An Anthropic API key — billed at API rates, not against your subscription.

```json
{ "readFrom": "/full/path/to/credentials.json" }
```

The token lives in a file somewhere non-standard.

What you enter is stored in `~/.agentdeck/credentials.json` with `600` permissions and is
never returned to the browser — the panel shows only the source. The same file can be created by
hand.

**Source order** (first hit wins): `~/.agentdeck/credentials.json` (manual) →
`<config>/.credentials.json` (Windows, Linux) → the macOS Keychain → `ANTHROPIC_API_KEY`.

### Linux and Windows

Neither needs special steps. On Linux the file system is case-sensitive, so the configuration path
must match letter for letter (`~/.Claude` and `~/.claude` are different folders), and installing
browsers for QA needs privileges: `sudo pnpm qa:setup` (the panel itself needs no browsers).

On Windows `claude.cmd` is launched through a shell and arguments with spaces are escaped by the
panel. Configuration on another drive:

```powershell
$env:CLAUDE_CONFIG_DIR = "D:\claude-config"
pnpm dev
```

## First run

```bash
pnpm dev
```

Both halves come up and the browser opens by itself.

|           | Address               |                                    |
| --------- | --------------------- | ---------------------------------- |
| **Panel** | http://localhost:8888 | what you use                       |
| **API**   | http://127.0.0.1:5178 | local only, never exposed outwards |

Separately — handy when debugging one half; custom ports through variables:

```bash
cd apps/server && pnpm dev      # API only
cd apps/web && pnpm dev         # frontend only
PORT=5200 API_PORT=5200 pnpm dev
```

> [!WARNING]
> If you change the **frontend** port, give the server `WEB_PORT` too (`WEB_PORT=9000 pnpm dev`):
> it accepts requests only from its own panel's origin, and an unexpected origin gets a 403.

On startup the server prints where it found the configuration:

```
AgentDeck API: http://127.0.0.1:5178
Configuration directory: C:\Users\you\.claude (source: home)
```

`source` names the rule that fired: `manual` (set in the panel), `env` (`CLAUDE_CONFIG_DIR`),
`home` (the default) or `not-found`.

**A machine without Claude Code.** The panel does not need a `.claude` directory: it keeps its own
state in `~/.agentdeck/data`, and `source: not-found` is not an error here. First-run onboarding
asks which CLI to use; with another CLI it has three steps — the Claude access step is gone. The
directory card on Overview is grey, "Claude Code not in use", not red. `pnpm run doctor` passes once the
chosen CLI is found.

## A second computer with the same settings

Claude Code's settings are files in `~/.claude`, and the panel's settings live next to them, in
`~/.claude/agentdeck/`. If your `~/.claude` is a git repository, the panel's settings travel with it.

**What travels.** `state.json` as a whole does not belong in git: it mixes settings with this
machine's state (chat links, plans, caches). So the panel keeps `agentdeck/settings-snapshot.json`
beside it — groups, "disabled" marks, projects, split-group rules and the panel settings. Chat
links, a manually set config directory, the remote access address and secrets stay out. Paths under
the home directory are written as `<HOME>` and expand to the other machine's home.

**Once, on the first machine** — allow the file in the `.gitignore` whitelist of the `~/.claude`
repository and commit it:

```gitignore
!/agentdeck/
/agentdeck/*
!/agentdeck/settings-snapshot.json
!/agentdeck/dlp-rules.json
!/agentdeck/sieves.json
!/agentdeck/skill-knobs.json
```

**On the new machine:**

1. Install Node 22.12+, pnpm 12 and Claude Code, sign in (`claude`).
2. Clone your `~/.claude` repository into the home directory — before the panel's first start.
3. Carry the secrets by hand: `.mcp-secrets.env`, provider keys and tokens never go into git.
4. Clone AgentDeck, `pnpm install`, `pnpm dev` — the panel applies the snapshot at start.
5. Projects outside the home directory must sit at the same paths, otherwise the panel shows them as
   missing. Phone remote access is set up on each machine separately.

**Afterwards.** Changed settings on one machine — commit `settings-snapshot.json` and push; on the
other, pull and restart the panel. The snapshot is applied only at start and only if this machine
has not seen it yet, so its own file is never re-applied. A snapshot with a merge conflict is not
applied: the panel starts with its own settings, logs `settings snapshot not applied` and overwrites
the file with its own.

## Verifying it works

Start with `pnpm run doctor`, then walk through:

1. **Overview** shows non-zero counts of rules, skills and hooks. Zeroes everywhere mean the wrong
   directory — check the `source` line.
2. **Rules** lists the sections of your `CLAUDE.md`.
3. **MCP** → _Check connection_ returns a tool list (that verifies process spawning).
4. **Analytics** shows token history (that verifies transcript reading).
5. **Chat** → send "hi". End-to-end verification of the `claude` CLI and the best short test.

If 1–2 work but 3–5 do not, the panel is fine and the CLI is not:
[`claude` is not recognised](TROUBLESHOOTING.md#claude-is-not-recognised--command-not-found).

---

## Undoing things

**Undo one edit** — **Settings → Backups**, the "Roll back" button. The file is replaced whole and
the pre-rollback state is saved as a new backup, so the rollback itself can be rolled back. The
backups live in `~/.claude/agentdeck/backups/` (last ten per file) and can still be copied by
hand.

**Reset the panel itself** — delete `~/.claude/agentdeck/state.json`: groups, automations and
panel settings are gone, the Claude Code configuration is untouched.

**Remove the panel completely:**

```bash
rm -rf ~/.agentdeck          # chat working folders and sandboxes
rm -rf ~/.claude/agentdeck   # panel state and backups
```

Then delete the repository — nothing else is left behind: your rules, skills, hooks and MCP servers
are ordinary Claude Code files.

> [!TIP]
> Before deleting, look into `~/.agentdeck/chats/` for artifacts you may still want, and keep
> `backups/` until you are sure nothing is needed from it.
