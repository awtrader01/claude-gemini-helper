<div align="center">

# claude-gemini-helper

**Claude Code is the lead developer, Gemini is the junior: routine work goes to your Google AI Pro quota, Claude keeps the core and reviews everything.**

![Claude Code](https://img.shields.io/badge/Claude%20Code-MCP-D97757)
![Gemini](https://img.shields.io/badge/Gemini-Antigravity%20CLI-4285F4)
![Node](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-green)

[Русская версия](README.ru.md)

</div>

---

An MCP server, a set of Claude Code skills and a task memory for Gemini that let Claude hand
**long, mechanical, low-stakes** work to Gemini through the Antigravity CLI (`agy`), then review and
merge the result. Claude decides what to delegate, writes a short brief, keeps doing the hard part
meanwhile, and checks what Gemini made before it touches your project. Gemini's context is kept
small on purpose, so its quota lasts.

```
 you ──▶ Claude Code ──── architecture, logic, bugs, review ────────────────▶ your project
              │                                                        ▲
              │ agy_run(brief, workdir)          agy_result()          │ Claude reviews
              ▼                                                        │ and copies in
         MCP server ──▶ agy -p "…" ──▶ Gemini ──▶ ~/gemini-work/<task>/ ─┘
         (context guard, warm-up,    (safe mode,        files + STATUS.md
          retries, keep-alive)        own folder)
```

> Built on [agy-gemini-mcp](https://github.com/velime/agy-gemini-mcp) by **velime** (MIT). This repo
> adds the context guard, the reliability layer, the task memory and the delegation workflow; see
> [what is different](#what-is-different-from-agy-gemini-mcp).

## What gets delegated

| Gemini | Claude |
|---|---|
| Many similar files from one example Claude wrote | Architecture, interfaces, file layout |
| Data / config tables, translations, placeholder texts | Core logic, algorithms, performance |
| Simple tests, docstrings, README sections, long journal entries | Bugs and debugging |
| First-pass review of screenshot sheets (`DEFECTS.md`) | Security, user data, saving/loading |
| Mechanical edits across many files | Final review and integration of everything |

The [`gemini-helper`](skills/gemini-helper/SKILL.md) skill is the rulebook Claude follows: when a task
is worth delegating (long, cheap to get wrong, describable with one example), how to write the brief,
how to review, what to do when either side runs out of quota, and a `JOURNAL.md` of every delegated
job so you can see whether it paid off.

## Gemini never carries a big context

Every message in an agy conversation re-sends the whole history, so a long conversation burns the
quota fast. Three layers keep it small:

1. **Rules for Claude** (the skill): a new task is always a new conversation in a new folder; the
   same conversation is reused only for 1-2 fix rounds; a big job is split into stages, each its own
   fresh conversation; only the needed files are copied in, never a whole project.
2. **A hard guard in the server:** `agy_run` refuses `conversation_id` once that conversation has run
   3 jobs (first + 2 fixes) or its last job read 150k+ input tokens, and every `agy_result` reports
   `context.can_continue`. Claude then has to start a new conversation fed by `STATUS.md`. Limits are
   set with `AGY_MAX_CONVERSATION_JOBS` and `AGY_MAX_CONVERSATION_INPUT_TOKENS`.
3. **Rules for Gemini** ([`gemini-work/GEMINI.md`](gemini-work/GEMINI.md), loaded into every job):
   stay in the task folder, read only the named files, no exploring, no pasting file contents into
   replies, ≤3-line answers, and chat memory off, so a job never pulls in a personal note.

## Task memory for Gemini

A fresh conversation knows nothing, so what a job needs lives in files that agy loads by itself or
that the brief names. The installer sets this up in `~/gemini-work`:

```
~/gemini-work/                  ← git repo: agy loads GEMINI.md files up to the git root
├── GEMINI.md                   ← rules for EVERY job (loaded automatically)
├── JOURNAL.md                  ← one entry per delegated job: time, tokens, result
└── my-game/
    ├── GEMINI.md               ← project context, ≤40 lines (loaded automatically)
    └── levels-11-20/           ← one folder per task
        ├── level_10.json       ←   the example to copy
        ├── STATUS.md           ←   Gemini writes it after every stage
        └── NOTES.md            ←   memo for a fresh conversation (≤30 lines)
```

| File | Who writes it | What it gives |
|---|---|---|
| [`GEMINI.md`](gemini-work/GEMINI.md) | the installer | The job rules above. Briefs no longer repeat them |
| [`<project>/GEMINI.md`](gemini-work/templates/project-GEMINI.md) | Claude, one line at a time | Conventions learned once (engine, formats, style) |
| [`STATUS.md`](gemini-work/templates/STATUS.md) | Gemini, after each stage | A stopped job is resumed by a **new** conversation that reads it |
| [`NOTES.md`](gemini-work/templates/NOTES.md) | Claude | What an expensive conversation found (a video, big files), so the next one does not re-read it |
| [`JOURNAL.md`](gemini-work/templates/JOURNAL.md) | Claude, append-only | Seconds, tokens, what review found |

This is memory for delegated jobs. For your own chats with Gemini (Antigravity app or `agy` in a
terminal) use [gemini-chat-memory](https://github.com/awtrader01/gemini-chat-memory); its off switch
is the "Chat memory is OFF here" line in this work folder's `GEMINI.md`, so the two never mix.

## What is different from agy-gemini-mcp

Server ([`server/server.mjs`](server/server.mjs)):

- **Context guard** (above).
- **TLS warm-up before every job.** On a slow proxy or VPN the first connection after a long idle
  often times out. agy then does not retry its token refresh: it falls back to a browser sign-in,
  opens a Google tab and fails after 60 s. The server first opens one TLS handshake to
  `oauth2.googleapis.com` through the same proxy (nothing is sent beyond the handshake) and starts agy
  only after it went through.
- **Retry of stalled sign-ins.** If agy still asks for a browser login and its log shows a network
  error, the job is killed at once and retried after 15 / 45 / 90 s. A real logout (refresh token
  rejected) is reported as `auth_kind: "login"` and is not retried.
- **Keep-alive.** While Claude is open the server keeps the tunnel warm and refreshes agy's 1 hour
  token in the background (`agy models`, no quota), so jobs start with a valid token. Several Claude
  sessions share the work through stamp files. Nothing runs while Gemini is switched off.
- **Pinned agy version.** `AGY_CLI_DISABLE_AUTO_UPDATE=true` for every agy it starts.
- **`agy_error` passthrough** explains jobs that finished but took far too long (stream stalls).
- **Safe by default**, with limits, cleanup and secret masking: see [Security](#security).

Workflow:

- [`gemini-helper`](skills/gemini-helper/SKILL.md) skill: delegation rules, standing roles, limits,
  journal (instead of the upstream `gemini-code` skill).
- **On/off switch:** `/gemini-off` and `/gemini-on` skills plus a `PreToolUse` hook that blocks
  `agy_run` while `~/.claude/gemini-helper.off` exists, so "off" holds even if the model forgets.
- **Task memory** and a **one-step installer**.

For images (`gemini-image-loop`), the live step viewer and the Gemini arena, use the upstream repo.

## Install

**1. Antigravity CLI.** Install it from [antigravity.google](https://antigravity.google/), run `agy`
once in a terminal and sign in with a Google account that has Google AI Pro.

**2. Everything else, in one step** (needs Node.js 18+ and git):

```bash
git clone https://github.com/awtrader01/claude-gemini-helper.git
cd claude-gemini-helper
node install.mjs                  # or: node install.mjs --work-root /path/to/gemini-work
```

The installer:

1. runs `npm ci --ignore-scripts` for the server (exact locked versions, no install scripts);
2. creates the work folder with the task memory: `GEMINI.md`, `JOURNAL.md`, `git init`;
3. copies the `gemini-helper`, `gemini-on`, `gemini-off` skills into `~/.claude/skills/`;
4. adds the off-switch hook to `~/.claude/settings.json` (backup: `settings.json.bak`);
5. registers the MCP server in Claude Code as `agy` (`claude mcp add --scope user`).

Running it again only adds what is missing. Files that differ from this repo's version are kept and
listed; `--force` replaces them (with a `.bak`). `--permissions sandbox|auto-approve` registers the
server with that permission mode (default `safe`). `--skip-npm` and `--skip-mcp` skip those steps; if
the `claude` command is not on `PATH`, the installer prints the `claude mcp add` line to run. The
hook needs `bash` (Git Bash on Windows). `$CLAUDE_CONFIG_DIR` is respected.

Restart Claude Code. Check: ask Claude "send `/usage` to Gemini": it costs no quota and shows that
the whole chain works.

<details>
<summary>Manual install</summary>

```bash
cd server && npm ci --omit=dev --ignore-scripts
claude mcp add --scope user agy -- node /absolute/path/to/claude-gemini-helper/server/server.mjs
mkdir -p ~/gemini-work && cp ../gemini-work/GEMINI.md ~/gemini-work/ && (cd ~/gemini-work && git init)
cp -r ../skills/* ~/.claude/skills/
```

Then merge [`hooks/settings.hooks.json`](hooks/settings.hooks.json) into `~/.claude/settings.json`.
The server name must be `agy`: the skills and the hook refer to `mcp__agy__agy_run`.
See also [`mcp.example.json`](mcp.example.json).

</details>

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `AGY_PATH` | `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, `agy` elsewhere | agy binary |
| `AGY_WORK_ROOT` | `~/gemini-work` | Jobs run only in subfolders of it; the home folder or a drive root is refused |
| `AGY_PERMISSIONS` | `safe` | `safe`, `sandbox` or `auto-approve`, see [Security](#security) |
| `AGY_ALLOW_RULES` | unset | Extra agy allow rules, `;`-separated, e.g. `command(npm test)` |
| `AGY_DENY_RULES` | unset | Extra agy deny rules, e.g. `read_file(/srv/data)` |
| `AGY_WRAPPER` | unset | JSON array put in front of the agy command (an OS sandbox such as `bwrap`) |
| `AGY_ENV_PASSTHROUGH` | unset | Variables to pass to agy although they look like secrets, `,`-separated |
| `AGY_MAX_CONVERSATION_JOBS` | `3` | Jobs per conversation before a continue is refused |
| `AGY_MAX_CONVERSATION_INPUT_TOKENS` | `150000` | Input tokens of the last job before a continue is refused |
| `AGY_MAX_JOBS` | `4` | Jobs running at once in one server |
| `AGY_MAX_PROMPT_CHARS` | `200000` | Longest prompt |
| `AGY_MAX_RESULT_CHARS` | `50000` | Longest answer returned by `agy_result` (the rest is cut, `response_truncated`) |
| `AGY_JOB_TTL_S` | `7200` | A finished job, its output and log are deleted this long after it ended |
| `AGY_TMP_TTL_H` | `24` | Stray files in the state folder (crashed servers) are deleted after this |
| `AGY_TMP_DIR` | `<tmp>/mcp-agy` (Windows), `<tmp>/mcp-agy-<uid>` | Private state folder: job output, logs, conversation stats |
| `HTTPS_PROXY` | unset | Proxy for agy and for the warm-up handshake |
| `AGY_AUTH_RETRY_WAIT_S` | `15,45,90` | Pauses before sign-in retries |
| `AGY_WARMUP_WAIT_S` | `10,30,60` | Pauses between warm-up tries |
| `AGY_WARMUP`, `AGY_KEEPALIVE` | on | `0` turns the warm-up handshake / keep-alive off |

## Tools

| Tool | What it does | Annotations |
|---|---|---|
| `agy_run(prompt, workdir, conversation_id?, model?, effort?, mode?, timeout_min?)` | Starts a job, returns `job_id` at once; refuses a conversation that is too big, a busy folder or too many jobs | writes files, talks to Gemini: `readOnly: false`, `destructive: true`, `idempotent: false`, `openWorld: true` |
| `agy_result(job_id, wait_s?)` | State, Gemini's answer, `conversation_id`, token usage, `context` (`conversation_jobs`, `last_input_tokens`, `can_continue`), and `attempts` / `auth_retries` / `auth_kind` / `agy_error` / `permission_denied` when something went wrong | changes nothing: `readOnly: true`, `destructive: false`, `idempotent: true`, `openWorld: false` |
| `agy_cancel(job_id)` | Kills agy and every process it started | `readOnly: false`, `destructive: true`, `idempotent: true`, `openWorld: false` |

The context guard counts a job once, when it ends, whether or not anyone asks for its result; while a
continuation runs it holds a reservation, so parallel calls (also from other Claude sessions) cannot
get past the limit, and only one job at a time runs in a conversation.

Prompts over 6000 characters (or starting with `-`) go through `TASK.md` (Windows command-line limit);
agy's stdout goes to a file, not a pipe, because print mode on Windows can return nothing through a pipe.

## Security

**Permission modes** (`AGY_PERMISSIONS`). agy itself decides which tool calls need approval; in print
mode nobody can approve, so agy refuses them and ends the job. The server picks what agy may do alone:

| Mode | agy flags | Gemini can | Refused (job ends, `permission_denied`) |
|---|---|---|---|
| `safe` (default) | `--mode accept-edits`, `toolPermission: request-review` | read and write files in its folder | shell commands, other tools that need approval |
| `sandbox` | `toolPermission: proceed-in-sandbox`, `enableTerminalSandbox` | the above, plus shell commands inside agy's terminal sandbox (no network, workspace only) | commands that try to leave the sandbox |
| `auto-approve` | `--dangerously-skip-permissions` | everything, commands and files anywhere included | only agy's own command denylist and the deny rules below |

In every mode the server passes deny rules for credentials and agy's own config (`~/.ssh`, `~/.aws`,
`~/.config/gcloud`, `~/.gemini/config`, `~/.claude`, `~/.claude.json`, the state folder, the server
folder, ...) and for files that would run code or change rules later (shell profiles, `.gitconfig`,
autostart folders, agy hooks and settings, `GEMINI.md` / `JOURNAL.md` / `.git` of the work root).
Measured on Windows with agy 2026-11: deny rules hold, but agy's file tools can still read other files
outside the folder when the agy setting "Non-Workspace Access" is `allow`; set it to `ask` or `deny` in
`agy` → `/config` to close that. In `sandbox` mode on Windows the sandboxed shell could not even write
into the job folder, so `sandbox` is mainly for Linux and macOS.

**The work folder is not a sandbox.** `workdir` must be a real subfolder of `AGY_WORK_ROOT`: absolute
paths outside it, `..`, drive-relative paths, device names, alternate data streams, names starting with
a dot and any symlink or junction on the way are refused, the result is checked again through
`realpath` right before agy starts. That stops mistakes and tricks in the path, not a process that is
already running: real isolation needs the OS. On Linux and macOS you can put agy into a sandbox with
`AGY_WRAPPER`, e.g. `["bwrap","--ro-bind","/","/","--bind","/home/me/gemini-work","/home/me/gemini-work","--bind","/home/me/.gemini","/home/me/.gemini","--dev","/dev","--proc","/proc","--"]`
(agy needs the network, its `~/.gemini` folder and the keyring; this example is not tested). On Windows
there is no isolation that keeps the Google login without admin setup (a separate user account needs
its own agy sign-in; Windows Sandbox forgets it).

**Prompt injection.** Text in files or web pages Gemini reads can try to steer it. Defences: `safe`
mode (no commands), deny rules, no secrets in agy's environment, `GEMINI.md` rules that treat file
content as data, and the skill tells Claude to treat Gemini's answer as data too. None of this is
complete: never copy secrets or personal files into a task folder.

**Secrets.** agy gets the server's environment minus variables that look like credentials
(`*TOKEN*`, `*SECRET*`, `*KEY*`, `*PASSWORD*`, `AWS_*`, `GITHUB_*`, ...); proxy settings, `GOOGLE_*`,
`GEMINI_*` and system variables stay, so the Google sign-in and the proxy keep working. Known token
shapes (Google, Anthropic, GitHub, Slack, AWS, Telegram, JWT, private keys, `user:pass@` in URLs) are
masked in everything `agy_result` returns.

**Files.** The state folder is private (`0700` on Linux/macOS; the per-user temp folder on Windows) and
is refused if it is a link or belongs to someone else. Conversation stats are written under a lock with
temp file + rename, so several servers can share them. `TASK.md` is replaced by rename and is refused if
it is a link or a folder. One job runs per folder at a time.

**Limits and cleanup.** Prompt, answer and parsed output sizes are capped, at most `AGY_MAX_JOBS` jobs
run at once, timeouts and cancels kill the whole process tree (`taskkill /T` on Windows, the process
group elsewhere), closing the server stops its jobs, and finished jobs, logs and stray files are deleted
by TTL.

**Tests.** `cd server && npm test` runs the server against a mock agy ([`test/mock-agy.mjs`](server/test/mock-agy.mjs)),
no Gemini quota needed. GitHub Actions run them on Linux, macOS and Windows and check `npm audit`.

## Risks

- **Terms of service.** Antigravity is not offered in every country. Using it from a region where it
  is not offered may violate Google's terms and get the account limited. This project does not
  provide or endorse ways around regional limits.
- **Not a sandbox.** Even in `safe` mode Gemini works with your user's rights; see [Security](#security)
  for what is and is not covered. `auto-approve` gives it everything. Keep the work root away from
  anything you care about and never copy secrets into it.
- **Safe mode ends jobs that need a command.** Briefs must ask for files, not for running things;
  `agy_result` reports `permission_denied` when that happens.
- **Quota.** Heavy use can exhaust the daily Google limit; the server reports quota errors instead of
  retrying them.
- Tested on Windows 11 with Claude Code in the Claude desktop app, including a live run of the context
  guard. Linux and macOS should work (agy is taken from `PATH`) but are not tested.

Not affiliated with Google or Anthropic.

## License

[MIT](LICENSE). Original server © velime, changes © awtrader01.
