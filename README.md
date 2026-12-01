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

An MCP server plus a set of Claude Code skills that let Claude hand **long, mechanical, low-stakes**
work to Gemini through the Antigravity CLI (`agy`), then review and merge the result. Claude decides
what to delegate, writes a short brief, keeps doing the hard part meanwhile, and checks what Gemini
made before it touches your project.

```
 you ──▶ Claude Code ──── architecture, logic, bugs, review ────────────────▶ your project
              │                                                        ▲
              │ agy_run(brief, workdir)          agy_result()          │ Claude reviews
              ▼                                                        │ and copies in
         MCP server ──▶ agy -p "…" ──▶ Gemini ──▶ ~/gemini-work/<task>/ ─┘
         (warm-up, retries,          (auto-approve,     files + STATUS.md
          keep-alive token)           sandboxed folder)
```

> Built on [agy-gemini-mcp](https://github.com/velime/agy-gemini-mcp) by **velime** (MIT). This repo
> adds the reliability layer to the server and the delegation workflow on top; see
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
how to keep Gemini's context small (new task = new conversation, `STATUS.md` instead of long
history), how to review, what to do when either side runs out of quota, and a `JOURNAL.md` of every
delegated job so you can see whether it paid off.

## What is different from agy-gemini-mcp

Server ([`server/server.mjs`](server/server.mjs)):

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

Workflow:

- [`gemini-helper`](skills/gemini-helper/SKILL.md) skill: delegation rules, standing roles, limits,
  journal (instead of the upstream `gemini-code` skill).
- **On/off switch:** `/gemini-off` and `/gemini-on` skills plus a `PreToolUse` hook that blocks
  `agy_run` while `~/.claude/gemini-helper.off` exists, so "off" holds even if the model forgets.
- [`gemini-work/GEMINI.md`](gemini-work/GEMINI.md): rules agy loads for every job (stay in the task
  folder, no exploring, stages, short replies), so briefs stay short.

For images (`gemini-image-loop`), the live step viewer and the Gemini arena, use the upstream repo.

## Install

**1. Antigravity CLI.** Install it from [antigravity.google](https://antigravity.google/), run `agy`
once in a terminal and sign in with a Google account that has Google AI Pro.

**2. The server.**

```bash
git clone https://github.com/awtrader01/claude-gemini-helper.git
cd claude-gemini-helper/server
npm install
claude mcp add --scope user agy -- node /absolute/path/to/claude-gemini-helper/server/server.mjs
```

Or add it by hand, see [`mcp.example.json`](mcp.example.json). The server name must be `agy`: the
skills and the hook refer to `mcp__agy__agy_run`.

**3. Gemini's work folder.** Gemini runs with auto-approve, so it gets its own folder:

```bash
mkdir -p ~/gemini-work && cp ../gemini-work/GEMINI.md ~/gemini-work/
cd ~/gemini-work && git init   # agy loads GEMINI.md up to the git root
```

Or use the installer and templates from
[gemini-task-memory](https://github.com/awtrader01/gemini-task-memory), which also explains the
`STATUS.md` / `NOTES.md` / `JOURNAL.md` files the skill relies on.

**4. Skills.** Copy the three folders from [`skills/`](skills) into `~/.claude/skills/`.

**5. The off-switch hook.** Merge [`hooks/settings.hooks.json`](hooks/settings.hooks.json) into
`~/.claude/settings.json` (into an existing `hooks` → `PreToolUse` list if you have one). It needs
`bash` (Git Bash on Windows).

Restart Claude Code. Check: ask Claude "send `/usage` to Gemini": it costs no quota and shows that
the whole chain works.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `AGY_PATH` | `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, `agy` elsewhere | agy binary |
| `AGY_WORK_ROOT` | `~/gemini-work` | The only folder jobs may use as `workdir` |
| `HTTPS_PROXY` | unset | Proxy for agy and for the warm-up handshake |
| `AGY_AUTH_RETRY_WAIT_S` | `15,45,90` | Pauses before sign-in retries |
| `AGY_WARMUP_WAIT_S` | `10,30,60` | Pauses between warm-up tries |

## Tools

- `agy_run(prompt, workdir, conversation_id?, model?, effort?, mode?, timeout_min?)` → `job_id` at once.
- `agy_result(job_id, wait_s?)` → state, Gemini's answer, `conversation_id`, token usage, and
  `attempts` / `auth_retries` / `auth_kind` / `agy_error` when something went wrong.
- `agy_cancel(job_id)`.

Prompts over 6000 characters go through `TASK.md` (Windows command-line limit); agy's stdout goes to
a file, not a pipe, because print mode on Windows can return nothing through a pipe.

## Risks

- **Terms of service.** Antigravity is not offered in every country. Using it from a region where it
  is not offered may violate Google's terms and get the account limited. This project does not
  provide or endorse ways around regional limits.
- **Auto-approve.** agy runs with `--dangerously-skip-permissions`. `AGY_WORK_ROOT` is a guard against
  mistakes, not a sandbox. Keep it away from anything you care about and never copy secrets into it.
- **Quota.** Heavy use can exhaust the daily Google limit; the server reports quota errors instead of
  retrying them.
- Tested on Windows 11 with Claude Code in the Claude desktop app. Linux and macOS should work (agy is
  taken from `PATH`) but are not tested.

Not affiliated with Google or Anthropic.

## License

[MIT](LICENSE). Original server © velime, changes © awtrader01.
