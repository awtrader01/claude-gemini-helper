// MCP server: lets Claude delegate work to Antigravity CLI (agy) using the user's Google AI Pro login.
// Based on agy-gemini-mcp by velime (MIT): https://github.com/velime/agy-gemini-mcp
// Added here: TLS warm-up before each start, retry of stalled token refreshes, keep-alive token refresh,
// pinned agy version (no auto-update), agy_error passthrough, respect for the /gemini-off flag,
// a safe permission mode by default, workdir/symlink checks, resource limits and secret redaction.
// Jobs run async: agy_run starts one, agy_result waits/polls. agy stdout goes to a FILE, not a pipe,
// because agy print mode on Windows can return nothing when stdout is a pipe.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const WIN = process.platform === "win32";
const env = process.env;
const num = (v, d) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : d; };
const fail = (msg) => { process.stderr.write(`agy-mcp: ${msg}\n`); process.exit(1); };

const AGY = env.AGY_PATH ?? (WIN ? path.join(os.homedir(), "AppData", "Local", "agy", "bin", "agy.exe") : "agy");
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
// Gemini works only below this folder (override with AGY_WORK_ROOT). It is a guard, not a sandbox: see agySettings().
const ROOT = path.resolve(env.AGY_WORK_ROOT ?? path.join(os.homedir(), "gemini-work"));
// Per-user folder for job output, logs, stamps and the shared conversation stats.
const TMP = path.resolve(env.AGY_TMP_DIR ?? path.join(os.tmpdir(), WIN ? "mcp-agy" : `mcp-agy-${os.userInfo().uid}`));
const OFF_FLAG = env.AGY_OFF_FLAG ?? path.join(os.homedir(), ".claude", "gemini-helper.off");
// agy updates itself in the background on every start, so its behaviour can change under a running setup.
// Children inherit this, so it pins the installed version for every agy we start. Only "true" works ("1" is ignored).
env.AGY_CLI_DISABLE_AUTO_UPDATE ??= "true";

// ---- permission mode ----
// safe (default): no --dangerously-skip-permissions. agy approves file edits in the workdir (--mode accept-edits),
//   shell commands and other tools that need approval are refused (headless agy then ends the job), and deny rules
//   keep its file tools away from credentials and from files that would let it run code later.
// sandbox: like safe, but shell commands are approved when they run inside agy's terminal sandbox.
// auto-approve: the old behaviour, every tool call is approved. The deny rules still apply.
const PERM_MODES = ["safe", "sandbox", "auto-approve"];
let PERM = (env.AGY_PERMISSIONS ?? "safe").trim().toLowerCase();
if (!PERM_MODES.includes(PERM)) {
  process.stderr.write(`agy-mcp: unknown AGY_PERMISSIONS "${PERM}" (use ${PERM_MODES.join(", ")}); using safe\n`);
  PERM = "safe";
}
const splitRules = (s) => (s ?? "").split(/[\n;]/).map((r) => r.trim()).filter(Boolean);
const RULE_RE = /^[a-z_]+\(.+\)$/;
const EXTRA_ALLOW = splitRules(env.AGY_ALLOW_RULES).filter((r) => RULE_RE.test(r));
const EXTRA_DENY = splitRules(env.AGY_DENY_RULES).filter((r) => RULE_RE.test(r));
// Optional OS sandbox: a JSON array that is put in front of the agy command, e.g. ["bwrap", ..., "--"].
let WRAPPER = [];
if (env.AGY_WRAPPER) {
  try { WRAPPER = JSON.parse(env.AGY_WRAPPER); } catch { fail("AGY_WRAPPER must be a JSON array of strings"); }
  if (!Array.isArray(WRAPPER) || !WRAPPER.length || !WRAPPER.every((s) => typeof s === "string" && s)) fail("AGY_WRAPPER must be a JSON array of strings");
}

// ---- limits ----
const MAX_ARG = 6000; // longer prompts go via TASK.md (Windows command line limit)
const MAX_PROMPT = num(env.AGY_MAX_PROMPT_CHARS, 200_000);
const MAX_RESULT = num(env.AGY_MAX_RESULT_CHARS, 50_000); // Gemini's reply in agy_result
const MAX_STDOUT_BYTES = 8 * 1024 * 1024; // bigger agy output is not parsed at all
const MAX_RUNNING = Math.max(1, num(env.AGY_MAX_JOBS, 4)); // running jobs per server
const MAX_KEPT_JOBS = 100; // finished jobs kept in memory
const JOB_TTL_MS = num(env.AGY_JOB_TTL_S, 2 * 3600) * 1000; // finished job and its files live this long
const TMP_TTL_MS = num(env.AGY_TMP_TTL_H, 24) * 3600_000; // stray files in TMP (other servers, crashes)
const MINUTE_MS = num(env.AGY_MINUTE_MS, 60_000); // tests shorten it
const WARMUP_ON = env.AGY_WARMUP !== "0";
const KEEPALIVE_ON = env.AGY_KEEPALIVE !== "0";

// ---- folders ----
// TMP must be ours alone: on a shared /tmp another user could pre-create it and plant symlinks.
function ownDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) fail(`${dir} must be a real folder, not a link`);
  if (!WIN) {
    if (st.uid !== process.getuid()) fail(`${dir} belongs to another user; set AGY_TMP_DIR`);
    if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
  }
}
ownDir(TMP);
fs.mkdirSync(ROOT, { recursive: true });
const ROOT_REAL = fs.realpathSync.native(ROOT);
{
  // A work root that holds the home folder (or is a drive root) would let Gemini anywhere.
  const home = fs.realpathSync.native(os.homedir());
  const rel = path.relative(ROOT_REAL, home);
  if (path.parse(ROOT_REAL).root === ROOT_REAL || rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    fail(`AGY_WORK_ROOT ${ROOT_REAL} is too broad: use a folder of its own, e.g. ~/gemini-work`);
  }
}
const within = (base, p) => {
  const rel = path.relative(base, p);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Windows refuses to rename over a file another process has open for a moment: retry briefly.
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
      sleepSync(15);
    }
  }
}
// Write a whole file or nothing: temp file in the same folder, fsync, rename over the target.
// rename replaces a symlink or hard link itself, never the file it points to.
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { renameRetry(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
// Cross-process lock (several Claude sessions each run a server); a lock older than 10 s is stale.
function withLock(lockFile, fn) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try { fs.closeSync(fs.openSync(lockFile, "wx", 0o600)); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 10_000) { fs.unlinkSync(lockFile); continue; } } catch {}
      if (Date.now() > deadline) throw new Error("the conversation stats are locked by another agy server; try again");
      sleepSync(20);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(lockFile); } catch {} }
}
function readHead(file, max) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, max));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.toString("utf8", 0, n), size };
  } catch { return { text: "", size: 0 }; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function readTail(file, max) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8", 0, n);
  } catch { return ""; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// ---- secrets ----
// Children get the environment minus anything that looks like a credential: with tool access Gemini could
// print it, and a prompt injection in a file it reads could ask for exactly that.
const ENV_KEEP = /^(AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_|XDG_|SSL_CERT_)|^(HTTPS?_PROXY|ALL_PROXY|NO_PROXY|GRPC_PROXY|NODE_EXTRA_CA_CERTS|DBUS_SESSION_BUS_ADDRESS)$/i;
const ENV_DROP = /TOKEN|SECRET|PASSW(OR)?D|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|COOKIE|SESSION|AUTH|^(ANTHROPIC|OPENAI|AWS|AZURE|GITHUB|GH|GITLAB|NPM|TELEGRAM|SLACK|DISCORD|STRIPE|DOCKER)_/i;
const ENV_PASS = new Set(splitRules((env.AGY_ENV_PASSTHROUGH ?? "").replace(/,/g, ";")).map((s) => s.toUpperCase()));
function childEnv() {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (ENV_KEEP.test(k) || ENV_PASS.has(k.toUpperCase()) || !ENV_DROP.test(k)) out[k] = v;
  }
  return out;
}
// Known token shapes are masked everywhere, Gemini's reply included.
const SECRET_RES = [
  /ya29\.[0-9A-Za-z_-]{20,}/g, /\b1\/\/0[0-9A-Za-z_-]{20,}/g, /\bAIza[0-9A-Za-z_-]{35}\b/g, /\bGOCSPX-[0-9A-Za-z_-]{20,}/g,
  /\bsk-ant-[0-9A-Za-z_-]{20,}/g, /\bsk-[A-Za-z0-9_-]{32,}/g, /\bgh[pousr]_[A-Za-z0-9]{30,}/g, /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\b\d{8,10}:AA[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
function redact(s, diagnostics = true) {
  if (typeof s !== "string" || !s) return s;
  for (const re of SECRET_RES) s = s.replace(re, "[REDACTED]");
  s = s.replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[REDACTED]");
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[REDACTED]@");
  // in logs and errors also "key = value" pairs; not in Gemini's reply, where they may be ordinary code
  if (diagnostics) s = s.replace(/\b((?:access|refresh|id)_token|client_secret|api[_-]?key|password|secret|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;}]{6,}/gi, "$1$2[REDACTED]");
  return s;
}
// Masks every string inside a JSON value (agy's error object), keeping its shape.
function redactJson(v, depth = 0) {
  if (typeof v === "string") return redact(v);
  if (depth > 8 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => redactJson(x, depth + 1));
  return Object.fromEntries(Object.entries(v).slice(0, 100).map(([k, x]) => [k, redactJson(x, depth + 1)]));
}

// ---- agy permissions for one job ----
function agySettings() {
  const home = os.homedir();
  const h = (...p) => path.join(home, ...p);
  const CLAUDE_DIR = path.resolve(env.CLAUDE_CONFIG_DIR ?? h(".claude"));
  // credentials and agy's own config: neither read nor written
  const secret = [h(".ssh"), h(".aws"), h(".azure"), h(".kube"), h(".docker"), h(".gnupg"), h(".netrc"), h("_netrc"),
    h(".npmrc"), h(".pypirc"), h(".git-credentials"), h(".config", "gcloud"), h(".config", "gh"), h(".gemini", "config"),
    CLAUDE_DIR, h(".claude.json"), TMP, SERVER_DIR];
  // files that would run code or change rules later: not written
  const noWrite = [h(".bashrc"), h(".bash_profile"), h(".profile"), h(".zshrc"), h(".zprofile"), h(".gitconfig"),
    h(".config", "git"), h(".config", "autostart"), h(".config", "systemd"), h("Library", "LaunchAgents"),
    h(".gemini", "antigravity-cli", "settings.json"), h(".gemini", "antigravity-cli", "hooks"),
    h("Documents", "PowerShell"), h("Documents", "WindowsPowerShell"),
    path.join(ROOT, "GEMINI.md"), path.join(ROOT, "JOURNAL.md"), path.join(ROOT, ".git")];
  if (WIN && env.APPDATA) noWrite.push(path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup"));
  // agy matches rules against the path as the model wrote it: give Windows paths in both slash styles
  // (a path with brackets would break the rule syntax, so such a path is left out)
  const forms = (p) => (/[()]/.test(p) ? [] : WIN ? [p, p.replace(/\\/g, "/")] : [p]);
  const deny = [];
  for (const p of secret) for (const f of forms(p)) deny.push(`read_file(${f})`, `write_file(${f})`);
  for (const p of noWrite) for (const f of forms(p)) deny.push(`write_file(${f})`);
  const s = { allowNonWorkspaceAccess: false, permissions: { allow: [...EXTRA_ALLOW], deny: [...deny, ...EXTRA_DENY] } };
  if (PERM === "safe") s.toolPermission = "request-review";
  if (PERM === "sandbox") Object.assign(s, { toolPermission: "proceed-in-sandbox", enableTerminalSandbox: true });
  return s;
}

// ---- workdir ----
const BAD_SEG = WIN ? /[<>:"|?*\x00-\x1f]|[. ]$/ : /[\x00-\x1f\\]/;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
// Resolve workdir to a real folder strictly below the work root. Every existing part must be a plain folder:
// a symlink or junction (made by Gemini in an earlier job, say) could point anywhere. Missing parts are
// created one by one, and the result is checked again through realpath.
function resolveWorkdir(workdir) {
  // "C:foo" is relative to drive C's current folder, not to the work root: too ambiguous to accept
  if (WIN && /^[a-z]:(?![\\/])/i.test(workdir)) throw new Error("workdir: drive-relative paths like C:foo are not allowed");
  const lexical = path.resolve(ROOT, workdir);
  if (!within(ROOT, lexical)) throw new Error(`workdir must be a folder inside ${ROOT} (not the root itself)`);
  let cur = ROOT_REAL;
  for (const seg of path.relative(ROOT, lexical).split(path.sep)) {
    if (seg.startsWith(".") || BAD_SEG.test(seg) || (WIN && RESERVED.test(seg))) throw new Error(`workdir: bad folder name "${seg}"`);
    const next = path.join(cur, seg);
    let st;
    try { st = fs.lstatSync(next); } catch (e) {
      if (e.code !== "ENOENT") throw e;
      try { fs.mkdirSync(next, { mode: 0o700 }); } catch (e2) { if (e2.code !== "EEXIST") throw e2; }
      st = fs.lstatSync(next);
    }
    if (st.isSymbolicLink()) throw new Error(`workdir: ${next} is a symlink or junction; links are not allowed in workdir`);
    if (!st.isDirectory()) throw new Error(`workdir: ${next} is not a folder`);
    cur = next;
  }
  const real = fs.realpathSync.native(cur);
  if (!within(ROOT_REAL, real)) throw new Error(`workdir resolves outside ${ROOT}`);
  return real;
}
// TASK.md: refuse a link or folder in its place, write the new one atomically (never through a link).
function writeTask(cwd, text) {
  const dst = path.join(cwd, "TASK.md");
  let st = null;
  try { st = fs.lstatSync(dst); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error(`${dst} is not a regular file; remove it first`);
  writeAtomic(dst, text);
}

// ---- jobs ----
const jobs = new Map();
const running = () => [...jobs.values()].filter((j) => j.state === "running");
const newId = () => randomUUID().replace(/-/g, "").slice(0, 12);
const jobFiles = (id) => ["out", "err", "log", "settings.json"].map((x) => path.join(TMP, `${id}.${x}`));
const rmQuiet = (f) => { try { fs.unlinkSync(f); } catch {} };

// One running job per workdir across all servers: two jobs in one folder overwrite each other's TASK.md,
// STATUS.md and files. The lock file says until when it holds, so a crashed server does not block forever.
function lockWorkdir(cwd, until) {
  const file = path.join(TMP, `wd-${createHash("sha256").update(cwd.toLowerCase()).digest("hex").slice(0, 16)}.lock`);
  for (let i = 0; i < 2; i++) {
    try { const fd = fs.openSync(file, "wx", 0o600); fs.writeSync(fd, String(until)); fs.closeSync(fd); return file; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const held = Number(readHead(file, 64).text);
      if (Number.isFinite(held) && held > Date.now()) throw new Error(`another job is already running in ${cwd}; wait for it or use another folder`);
      rmQuiet(file);
    }
  }
  throw new Error(`could not lock ${cwd}; try again`);
}

// When agy auth stalls we retry; the hard deadline covers the job plus every pause the server may take.
const AUTH_PROMPT = "Authentication required";
const NET_FAIL = /token refresh failed due to network error|TLS handshake timeout|i\/o timeout|connection refused|no such host/i;
// pauses before attempts 2..4; AGY_AUTH_RETRY_WAIT_S="5,5" overrides (tests)
const RETRY_WAIT_S = (env.AGY_AUTH_RETRY_WAIT_S ?? "15,45,90").split(",").map(Number).filter((n) => n >= 0);
const WARM_WAIT_S = (env.AGY_WARMUP_WAIT_S ?? "10,30,60").split(",").map(Number).filter((n) => n >= 0);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const graceMs = () => MINUTE_MS + sum(RETRY_WAIT_S) * 1000
  + (WARMUP_ON ? (RETRY_WAIT_S.length + 1) * (sum(WARM_WAIT_S) * 1000 + 20_000 * (WARM_WAIT_S.length + 1)) : 0);

// Kill agy and everything it started (shell commands, servers): a plain kill leaves grandchildren behind.
function killTree(child, sync = false) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (WIN) {
    const tk = path.join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const a = ["/PID", String(child.pid), "/T", "/F"];
    try {
      if (sync) spawnSync(tk, a, { stdio: "ignore", windowsHide: true, timeout: 5000 });
      else spawn(tk, a, { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    } catch { child.kill(); }
    return;
  }
  // POSIX: agy is the leader of its own process group (detached), so -pid reaches the whole group
  try { process.kill(-child.pid, sync ? "SIGKILL" : "SIGTERM"); } catch { try { child.kill(sync ? "SIGKILL" : "SIGTERM"); } catch {} }
  if (!sync) setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 3000).unref();
}

// ---- context guard: Gemini's context must stay small ----
// Every message in an agy conversation re-sends the whole history, so a long conversation burns the
// Google quota fast. The server refuses to continue a conversation that already used too much input or
// already had its fix rounds; the caller must start a new one fed by STATUS.md / NOTES.md instead.
// Stats live in TMP so that several Claude sessions (each with its own server) see the same, and are
// changed only under a lock, with an atomic write. A job is counted once, when it ends; while it runs it
// holds a reservation, so parallel calls cannot slip past the limit.
const MAX_CONV_INPUT = num(env.AGY_MAX_CONVERSATION_INPUT_TOKENS, 150_000);
const MAX_CONV_JOBS = Math.max(1, num(env.AGY_MAX_CONVERSATION_JOBS, 3)); // the first job + 2 fix rounds
const CONV_FILE = path.join(TMP, "conversations.json");
const CONV_LOCK = `${CONV_FILE}.lock`;
const CONV_TTL_MS = 7 * 24 * 3600_000;
const MAX_CONVS = 2000;

function loadConvs() {
  try {
    const all = JSON.parse(readHead(CONV_FILE, 4 * 1024 * 1024).text);
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch { return {}; }
}
function saveConvs(all) {
  const now = Date.now();
  let entries = Object.entries(all).filter(([, v]) => now - (v.updated ?? 0) <= CONV_TTL_MS);
  if (entries.length > MAX_CONVS) entries = entries.sort((a, b) => b[1].updated - a[1].updated).slice(0, MAX_CONVS);
  writeAtomic(CONV_FILE, JSON.stringify(Object.fromEntries(entries)));
}
const activeOf = (c) => Object.values(c?.running ?? {}).filter((until) => until > Date.now()).length;

// Returns a reason to refuse continuing this conversation, or null.
function tooBig(c) {
  if (!c) return null;
  const jobsN = (c.jobs ?? 0) + activeOf(c);
  if (jobsN >= MAX_CONV_JOBS) return `it already ran ${jobsN} jobs (limit ${MAX_CONV_JOBS}: the first job + fix rounds)`;
  if ((c.last_input_tokens ?? 0) >= MAX_CONV_INPUT) return `its last job read ${c.last_input_tokens} input tokens (limit ${MAX_CONV_INPUT})`;
  return null;
}
function reserveConv(convId, jobId, until) {
  withLock(CONV_LOCK, () => {
    const all = loadConvs();
    const c = all[convId] ?? { jobs: 0, last_input_tokens: 0 };
    for (const [k, t] of Object.entries(c.running ?? {})) if (t <= Date.now()) delete c.running[k];
    if (activeOf(c)) throw new Error(`Refused to continue conversation ${convId}: another job is still running in it. Wait for it with agy_result.`);
    const why = tooBig(c);
    if (why) {
      throw new Error(`Refused to continue conversation ${convId}: ${why}. `
        + "Start a NEW conversation instead (call agy_run without conversation_id): make sure STATUS.md in the "
        + "work folder says what is done and what is left (or write a NOTES.md memo of up to ~30 lines), and "
        + "give a short brief that points to those files.");
    }
    c.running = { ...(c.running ?? {}), [jobId]: until };
    c.updated = Date.now();
    all[convId] = c;
    saveConvs(all);
  });
}
// Called once per job when it ends: drop the reservation, count the job in the conversation agy reported.
function settleConv(reservedId, jobId, convId, usage) {
  return withLock(CONV_LOCK, () => {
    const all = loadConvs();
    if (reservedId && all[reservedId]?.running) delete all[reservedId].running[jobId];
    let c = null;
    if (convId) {
      c = all[convId] ?? { jobs: 0, last_input_tokens: 0 };
      c.jobs = (c.jobs ?? 0) + 1;
      if (Number.isFinite(usage?.input_tokens)) c.last_input_tokens = usage.input_tokens;
      c.updated = Date.now();
      all[convId] = c;
    }
    saveConvs(all);
    return c && { jobs: c.jobs, last_input_tokens: c.last_input_tokens };
  });
}

// ---- TLS warm-up ----
// agy keeps the Google login as a refresh token and swaps it for a 1 hour access token on start.
// When that refresh call stalls (TLS handshake timeout through a slow proxy or VPN, often the first call after
// a long idle), agy does NOT retry: it falls back to interactive OAuth ("Authentication required..."),
// opens a Google sign-in tab, waits 60 s for a code nobody pastes and fails. The login itself is still valid,
// so we kill that attempt at once and start again after a pause. A real logout is not retried.
// To avoid the sign-in tab, open one TLS connection to Google's token endpoint through the same proxy before
// starting agy: it wakes the tunnel up. Not an IP or region check: nothing is sent beyond the handshake.
const WARM_HOST = "oauth2.googleapis.com";
function warmUp(timeoutMs = 20_000) {
  if (!WARMUP_ON) return Promise.resolve(true);
  const px = env.HTTPS_PROXY ?? env.https_proxy;
  return new Promise((resolve) => {
    let u = null;
    try { if (px) u = new URL(px); } catch { /* bad proxy url: connect direct */ }
    let raw = null;
    let sec = null;
    let finished = false;
    const timer = setTimeout(() => done(false), timeoutMs);
    function done(ok) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { sec?.destroy(); } catch {}
      try { raw?.destroy(); } catch {}
      resolve(ok);
    }
    const handshake = (socket) => {
      sec = tls.connect({ socket, host: WARM_HOST, servername: WARM_HOST, port: 443 });
      sec.once("secureConnect", () => done(true));
      sec.once("error", () => done(false));
    };
    if (!u) return handshake(undefined);
    raw = net.connect(Number(u.port) || 80, u.hostname);
    raw.once("error", () => done(false));
    raw.once("connect", () => raw.write(`CONNECT ${WARM_HOST}:443 HTTP/1.1\r\nHost: ${WARM_HOST}:443\r\n\r\n`));
    raw.once("data", (d) => (/^HTTP\/1\.[01] 200/.test(d.toString("latin1")) ? handshake(raw) : done(false)));
  });
}

// agy as a command: a .js/.mjs path runs under this node (mock agy in tests); AGY_WRAPPER goes in front.
function command(args) {
  const base = /\.[cm]?js$/i.test(AGY) ? [process.execPath, AGY, ...args] : [AGY, ...args];
  const full = [...WRAPPER, ...base];
  return [full[0], full.slice(1)];
}

function start({ prompt, workdir, conversation_id, model, effort, mode, timeout_min }) {
  if (fs.existsSync(OFF_FLAG)) throw new Error("Gemini helper is turned OFF by the user (/gemini-off). Do not call agy; do the whole task yourself.");
  if (running().length >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} jobs are already running (AGY_MAX_JOBS); wait for one with agy_result or cancel one`);
  sweep();
  const cwd = resolveWorkdir(workdir);
  const id = newId();
  const deadline = Date.now() + timeout_min * MINUTE_MS + graceMs();
  const wdLock = lockWorkdir(cwd, deadline);
  try {
    if (conversation_id) reserveConv(conversation_id, id, deadline);
    try {
      let p = prompt;
      if (p.length > MAX_ARG || p.startsWith("-")) {
        writeTask(cwd, p);
        p = "Read TASK.md in the current directory and do exactly what it says.";
      }
      const [outPath, errPath, logPath, setPath] = jobFiles(id);
      writeAtomic(setPath, JSON.stringify(agySettings()));
      // --print consumes the next token as the prompt, so -p must be last.
      const args = ["--output-format", "json", "--settings", setPath, "--log-file", logPath];
      if (PERM === "auto-approve") args.push("--dangerously-skip-permissions");
      if (conversation_id) args.push("--conversation", conversation_id);
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort);
      args.push("--mode", mode ?? "accept-edits");
      args.push("--print-timeout", `${timeout_min}m`, "-p", p);
      const job = { id, cwd, state: "running", started: Date.now(), outPath, errPath, logPath, setPath, wdLock,
        conv_reserved: conversation_id ?? null, attempts: 0, auth_retries: [], waiters: new Set() };
      job.killer = setTimeout(() => { job.timedOut = true; killTree(job.child); finish(job, "timeout"); }, deadline - Date.now());
      jobs.set(id, job);
      run(job, args);
      return job;
    } catch (e) {
      if (conversation_id) try { settleConv(conversation_id, id, null, null); } catch {}
      throw e;
    }
  } catch (e) { rmQuiet(wdLock); throw e; }
}

// Ends a job once: state, timers, locks, conversation stats, waiters.
function finish(job, state, extra = {}) {
  if (job.state !== "running") return;
  clearTimeout(job.killer);
  clearTimeout(job.retryTimer);
  Object.assign(job, { state, ended: Date.now() }, extra);
  job.result = collect(job);
  rmQuiet(job.wdLock);
  try {
    const p = job.result.parsed;
    job.conv = settleConv(job.conv_reserved, job.id, p?.conversation_id ?? null, p?.usage);
  } catch (e) { job.conv_error = String(e.message ?? e); }
  for (const w of job.waiters) w();
  job.waiters.clear();
}

const alive = (c) => c && c.exitCode === null && c.signalCode === null;
// attempt() is async: an unexpected throw must end the job, not the server
const run = (job, args) => attempt(job, args).catch((e) => finish(job, "error", { spawnError: String(e?.message ?? e) }));

async function attempt(job, args) {
  for (let i = 0; ; i++) {
    if (job.state !== "running" || job.cancelled) return;
    if (await warmUp()) break;
    job.warmup_fails = (job.warmup_fails ?? 0) + 1;
    if (i >= WARM_WAIT_S.length) break; // tunnel still cold: let agy try anyway
    await sleep(WARM_WAIT_S[i] * 1000);
  }
  if (job.state !== "running" || job.cancelled) return;
  // the folder may have changed while we waited: check it again right before agy starts in it
  try {
    if (fs.realpathSync.native(job.cwd) !== job.cwd || !within(ROOT_REAL, job.cwd)) throw new Error("workdir changed");
  } catch (e) { return finish(job, "error", { spawnError: `workdir check failed before start: ${e.message}` }); }
  job.attempts++;
  let out, err;
  try {
    out = fs.openSync(job.outPath, "w", 0o600);
    err = fs.openSync(job.errPath, "w", 0o600);
    // agy would create its log with the umask's mode; an existing file keeps ours
    fs.closeSync(fs.openSync(job.logPath, "a", 0o600));
  } catch (e) {
    for (const fd of [out, err]) if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    return finish(job, "error", { spawnError: String(e.message ?? e) });
  }
  const [cmd, argv] = command(args);
  let child;
  try {
    child = spawn(cmd, argv, { cwd: job.cwd, env: childEnv(), stdio: ["ignore", out, err], windowsHide: true, detached: !WIN });
  } catch (e) {
    fs.closeSync(out); fs.closeSync(err);
    return finish(job, "error", { spawnError: String(e.message ?? e) });
  }
  job.child = child;
  let authHit = false;
  let authTimer = null;
  const watch = setInterval(() => {
    if (authHit || !readTail(job.errPath, 64 * 1024).includes(AUTH_PROMPT)) return;
    authHit = true;
    // the network error line lands in the log a few ms after the prompt; give it a moment
    authTimer = setTimeout(() => {
      const network = NET_FAIL.test(readTail(job.logPath, 256 * 1024));
      killTree(child);
      if (!network) { job.auth_kind = "login"; return; } // real logout: let it fail, no retry
      job.auth_kind = "network";
      const wait = RETRY_WAIT_S[job.auth_retries.length];
      if (wait === undefined || job.cancelled) return; // out of retries: report the failure
      job.auth_retries.push({ at: new Date().toISOString(), wait_s: wait });
      job.retrying = true;
    }, 2000);
  }, 1000);
  let closed = false;
  const closeFds = () => {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    clearTimeout(authTimer);
    try { fs.closeSync(out); } catch {}
    try { fs.closeSync(err); } catch {}
  };
  child.on("error", (e) => { closeFds(); finish(job, "error", { spawnError: String(e.message ?? e) }); });
  child.on("exit", (code) => {
    closeFds();
    if (job.retrying && !job.cancelled && job.state === "running") {
      job.retrying = false;
      job.retryTimer = setTimeout(() => run(job, args), job.auth_retries.at(-1).wait_s * 1000);
      return;
    }
    finish(job, job.cancelled ? "cancelled" : "done", { code });
  });
}

// Reads agy's output once, when the job ends, with size limits.
function collect(job) {
  const out = readHead(job.outPath, MAX_STDOUT_BYTES);
  let parsed = null;
  if (out.size <= MAX_STDOUT_BYTES) {
    try {
      const j = JSON.parse(out.text.trim());
      if (j && typeof j === "object") parsed = j;
    } catch { /* not json */ }
  }
  return { parsed, outSize: out.size, rawHead: out.text.slice(0, 4000).trim(), stderr: readTail(job.errPath, 8000).trim() };
}

const DENIED_RE = /a tool required the "([\w-]+)" permission that headless mode cannot prompt for/;

// Pure: builds agy_result's answer from the job. Nothing is written here.
function report(job) {
  const secs = Math.round(((job.ended ?? Date.now()) - job.started) / 1000);
  if (job.state === "running") return { job_id: job.id, state: "running", elapsed_s: secs };
  const { parsed, outSize, rawHead, stderr } = job.result;
  const res = { job_id: job.id, state: job.state, elapsed_s: secs, workdir: job.cwd };
  if (parsed) {
    let response = typeof parsed.response === "string" ? redact(parsed.response, false) : parsed.response;
    if (typeof response === "string" && response.length > MAX_RESULT) {
      res.response_truncated = true;
      res.response_chars = response.length;
      response = response.slice(0, MAX_RESULT);
    }
    Object.assign(res, { status: parsed.status, conversation_id: parsed.conversation_id, response, usage: parsed.usage });
    // agy reports API trouble here even when the job still finished (e.g. a 5 minute stream idle timeout
    // followed by an automatic retry). Pass it through: it explains jobs that took far too long.
    if (parsed.error) res.agy_error = redactJson(parsed.error);
    if (job.conv) {
      const why = tooBig(job.conv);
      res.context = { conversation_jobs: job.conv.jobs, last_input_tokens: job.conv.last_input_tokens, can_continue: !why };
      if (why) res.context.note = `Do not continue this conversation (${why}). The next job, fix or not, `
        + "must be a new conversation fed by STATUS.md / NOTES.md.";
    }
  } else res.raw_stdout = redact(rawHead);
  if (stderr) res.stderr = redact(stderr.slice(-2000));
  if (job.spawnError) res.error = redact(job.spawnError);
  if (job.conv_error) res.context_error = job.conv_error;
  if (outSize > MAX_STDOUT_BYTES) res.error = `agy wrote ${outSize} bytes of output; over the ${MAX_STDOUT_BYTES} byte limit, not parsed`;
  // exit 0 with empty output is the known silent-failure mode (quota, bad auth)
  else if (!parsed && job.state === "done") res.error = "agy returned no JSON (quota exhausted, auth, or region?). See stderr/raw_stdout.";
  if (job.state === "timeout") res.error = "the job hit its time limit and was stopped (with everything it started)";
  if (job.attempts > 1) res.attempts = job.attempts;
  if (job.warmup_fails) res.warmup_fails = job.warmup_fails;
  if (job.auth_retries.length) res.auth_retries = job.auth_retries;
  const denied = stderr.match(DENIED_RE);
  if (denied) {
    res.permission_denied = denied[1];
    res.error = `Gemini stopped: it needed the "${denied[1]}" permission, which the ${PERM} permission mode does not grant, `
      + "and agy ends the whole job on such a refusal. Rewrite the task so Gemini does not need it (no shell commands, "
      + "only files in workdir), or let the user add a narrow rule to AGY_ALLOW_RULES (e.g. command(npm test)) "
      + "or switch AGY_PERMISSIONS.";
  }
  const authFailed = stderr.includes(AUTH_PROMPT) && parsed?.status !== "SUCCESS";
  if (authFailed && job.auth_kind === "network") {
    res.auth_kind = "network";
    res.error = "Login is still valid, but agy could not reach oauth2.googleapis.com to refresh its 1 hour token "
      + `(TLS timeout through the proxy) after ${job.attempts} attempts. Not a logout: try again in a few minutes.`;
  } else if (authFailed && job.auth_kind === "login") {
    res.auth_kind = "login";
    res.error = "Google rejected the saved login: the user must sign in to agy again (run agy once in a terminal).";
  }
  return res;
}

// ---- cleanup: finished jobs, their files, stray files in TMP ----
let lastSweep = 0;
function sweep(force = false) {
  const now = Date.now();
  if (!force && now - lastSweep < Math.min(30_000, JOB_TTL_MS / 2)) return;
  lastSweep = now;
  const done = [...jobs.values()].filter((j) => j.state !== "running").sort((a, b) => a.ended - b.ended);
  done.forEach((j, i) => {
    if (now - j.ended > JOB_TTL_MS || done.length - i > MAX_KEPT_JOBS) { jobs.delete(j.id); jobFiles(j.id).forEach(rmQuiet); }
  });
  const mine = new Set(running().map((j) => j.id));
  let names = [];
  try { names = fs.readdirSync(TMP); } catch { return; }
  for (const f of names) {
    const m = f.match(/^([a-f0-9]{8,32})\.(out|err|log|settings\.json)$/) ?? f.match(/^()wd-[a-f0-9]+\.lock$|^()conversations\.json\..+\.tmp$/);
    if (!m || mine.has(m[1])) continue;
    const p = path.join(TMP, f);
    try { if (now - fs.statSync(p).mtimeMs > TMP_TTL_MS) fs.unlinkSync(p); } catch {}
  }
}

// ---- MCP tools ----
const txt = (o) => ({ content: [{ type: "text", text: JSON.stringify(o, null, 2) }] });
const errOut = (e) => ({ isError: true, content: [{ type: "text", text: redact(String(e?.message ?? e)) }] });
const JOB_ID = z.string().regex(/^[a-f0-9]{8,32}$/, "job_id is the id agy_run returned");
const server = new McpServer({ name: "agy", version: "0.3.0" });

const PERM_TEXT = {
  safe: "Gemini may edit files in workdir; shell commands and other actions that need approval are refused, which ends the job",
  sandbox: "Gemini may edit files in workdir and run shell commands inside agy's terminal sandbox; anything else is refused, which ends the job",
  "auto-approve": "every tool call is auto-approved (--dangerously-skip-permissions), shell commands included",
}[PERM];

server.registerTool("agy_run", {
  title: "Delegate a task to Gemini",
  description: `Delegate a task to Gemini via Antigravity CLI. Starts a background job inside ${ROOT} and returns job_id at once; fetch the answer with agy_result. Side effects: Gemini reads and writes files in workdir and may use the network; permission mode "${PERM}": ${PERM_TEXT}. workdir is not an OS sandbox. A new task is always a new conversation (omit conversation_id). Pass conversation_id only for a fix round of the same task; the server refuses it after ${MAX_CONV_JOBS} jobs or ${MAX_CONV_INPUT} input tokens in that conversation, or while another job runs in it. One running job per workdir, at most ${MAX_RUNNING} at once.`,
  inputSchema: {
    prompt: z.string().min(1).max(MAX_PROMPT).refine((s) => !s.includes("\0"), "prompt must not contain NUL")
      .describe("Full task for Gemini, including acceptance criteria."),
    workdir: z.string().min(1).max(400).refine((s) => !s.includes("\0"), "workdir must not contain NUL")
      .describe(`Task folder: relative to ${ROOT}, or absolute inside it (not the root itself). Created if missing.`),
    conversation_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, "not a conversation id").optional(),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/, "not a model slug").optional().describe("agy model slug; omit for default"),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    mode: z.enum(["accept-edits", "auto", "plan"]).optional().describe("agy agent mode; default accept-edits"),
    timeout_min: z.number().int().min(1).max(120).default(30),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
}, async (a) => {
  try { const j = start(a); return txt({ job_id: j.id, workdir: j.cwd, state: "running", permissions: PERM }); }
  catch (e) { return errOut(e); }
});

server.registerTool("agy_result", {
  title: "Get a Gemini job's result",
  description: "Read-only: returns a job's state and, once it ended, Gemini's answer, token usage and the conversation's context-guard status. Waits up to wait_s seconds for the job to finish; if it is still running returns state=running, call again. Changes nothing: the server counts the job in its conversation by itself when the job ends, so calling this again is safe.",
  inputSchema: { job_id: JOB_ID, wait_s: z.number().int().min(0).max(50).default(45) },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async ({ job_id, wait_s }, extra) => {
  const job = jobs.get(job_id);
  if (!job) return errOut(`unknown job ${job_id} (finished jobs are forgotten after ${Math.round(JOB_TTL_MS / 60_000)} minutes or a server restart)`);
  if (job.state === "running" && wait_s > 0) {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); job.waiters.delete(done); extra?.signal?.removeEventListener?.("abort", done); resolve(); };
      const t = setTimeout(done, wait_s * 1000);
      job.waiters.add(done);
      extra?.signal?.addEventListener?.("abort", done, { once: true });
    });
  }
  return txt(report(job));
});

server.registerTool("agy_cancel", {
  title: "Cancel a Gemini job",
  description: "Stops a running job: kills agy and every process it started. Work Gemini has not saved is lost; files it already wrote stay. Cancelling a job that already ended changes nothing.",
  inputSchema: { job_id: JOB_ID },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
}, async ({ job_id }) => {
  const job = jobs.get(job_id);
  if (!job) return errOut(`unknown job ${job_id}`);
  if (job.state !== "running") return txt({ job_id, state: job.state, killed: false });
  job.cancelled = true;
  if (alive(job.child)) {
    killTree(job.child);
    // the exit event ends the job; this is only for a child that does not die
    setTimeout(() => finish(job, "cancelled"), 5000).unref();
  } else finish(job, "cancelled"); // still in warm-up or a retry pause
  return txt({ job_id, state: "cancelled", killed: true });
});

// ---- keep-alive: keep the proxy tunnel warm and the 1 hour agy token fresh while Claude is open ----
// A job then starts with a valid token and needs no network for sign-in at all, so the browser sign-in
// fallback (and its Google tab) does not happen. Several Claude sessions each run this server: stamp files
// in TMP make them share the work. Nothing runs while Gemini is switched off (/gemini-off).
const AGY_LOG_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli", "log");
const KA_WARM_MS = 3 * 60_000; // tunnel goes cold somewhere between 3 and 60 minutes idle
const KA_REFRESH_GAP_MS = 10 * 60_000; // after a failed refresh, wait this long before the next one
const stampAge = (name) => { try { return Date.now() - fs.statSync(path.join(TMP, name)).mtimeMs; } catch { return Infinity; } };
const touch = (name) => { try { writeAtomic(path.join(TMP, name), String(Date.now())); } catch {} };

// Expiry of the token agy holds, taken from the newest agy log that mentions it (job logs live in TMP,
// other runs log to AGY_LOG_DIR). Format: "expiry=2026-11-26 12:24:32.8659176 +0400 +04".
function tokenExpiry() {
  const files = [];
  for (const d of [AGY_LOG_DIR, TMP]) {
    try {
      for (const f of fs.readdirSync(d)) if (f.endsWith(".log")) {
        const p = path.join(d, f);
        files.push([fs.statSync(p).mtimeMs, p]);
      }
    } catch { /* folder missing */ }
  }
  files.sort((a, b) => b[0] - a[0]);
  for (const [, p] of files.slice(0, 10)) {
    const text = readTail(p, 256 * 1024);
    const m = [...text.matchAll(/expiry=(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\S* ([+-])(\d\d)(\d\d)/g)].at(-1);
    if (m) {
      const t = new Date(`${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`).getTime();
      if (Number.isFinite(t)) return t;
    }
  }
  return null;
}

// `agy models` signs in from the keyring (refreshing an expired token) and spends no Gemini quota.
let kaChild = null;
function refreshToken() {
  return new Promise((resolve) => {
    let out = "";
    let child;
    const [cmd, argv] = command(["models"]);
    try { child = spawn(cmd, argv, { cwd: ROOT, env: childEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !WIN }); }
    catch { return resolve(false); }
    kaChild = child;
    const t = setTimeout(() => killTree(child), 40_000);
    const onData = (d) => { if (out.length < 65_536) out += d; if (out.includes(AUTH_PROMPT)) killTree(child); }; // never sit in the browser flow
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", () => { clearTimeout(t); kaChild = null; resolve(false); });
    child.on("exit", (code) => { clearTimeout(t); kaChild = null; resolve(code === 0 && !out.includes(AUTH_PROMPT)); });
  });
}

let kaBusy = false;
async function keepAlive() {
  sweep();
  if (!KEEPALIVE_ON || kaBusy || fs.existsSync(OFF_FLAG)) return;
  kaBusy = true;
  try {
    if (stampAge("ka-warm.stamp") >= KA_WARM_MS) { touch("ka-warm.stamp"); await warmUp(); }
    const exp = tokenExpiry();
    if (exp && Date.now() > exp + 30_000 && !running().length && stampAge("ka-refresh.stamp") >= KA_REFRESH_GAP_MS) {
      touch("ka-refresh.stamp");
      if (await warmUp()) await refreshToken();
    }
  } catch { /* keep-alive must never take the server down */ }
  finally { kaBusy = false; }
}
setInterval(keepAlive, 60_000).unref();
setTimeout(keepAlive, 5_000).unref();
sweep(true);

// ---- shutdown: never leave agy running when Claude closes the server ----
let stopping = false;
function stopAll() {
  for (const j of jobs.values()) {
    if (j.state !== "running") continue;
    j.cancelled = true;
    killTree(j.child, true);
    finish(j, "cancelled");
  }
  killTree(kaChild, true);
}
function shutdown() {
  if (stopping) return;
  stopping = true;
  stopAll();
  process.exit(0);
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, shutdown);
process.on("exit", () => { if (!stopping) { stopping = true; stopAll(); } });

await server.connect(new StdioServerTransport());
