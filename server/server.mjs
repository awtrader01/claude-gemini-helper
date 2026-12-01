// MCP server: lets Claude delegate work to Antigravity CLI (agy) using the user's Google AI Pro login.
// Based on agy-gemini-mcp by velime (MIT): https://github.com/velime/agy-gemini-mcp
// Added here: TLS warm-up before each start, retry of stalled token refreshes, keep-alive token refresh,
// pinned agy version (no auto-update), agy_error passthrough, respect for the /gemini-off flag.
// Jobs run async: agy_run starts one, agy_result waits/polls. agy stdout goes to a FILE, not a pipe,
// because agy print mode on Windows can return nothing when stdout is a pipe.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import tls from "node:tls";

const AGY = process.env.AGY_PATH ?? (process.platform === "win32"
  ? path.join(os.homedir(), "AppData", "Local", "agy", "bin", "agy.exe")
  : "agy");
// agy runs with auto-approve, so keep it inside this folder (override with AGY_WORK_ROOT).
const ROOT = path.resolve(process.env.AGY_WORK_ROOT ?? path.join(os.homedir(), "gemini-work"));
const TMP = path.join(os.tmpdir(), "mcp-agy");
// agy updates itself in the background on every start, so its behaviour can change under a running setup.
// Children inherit process.env, so this pins the installed version for every agy we start.
// Only the value "true" works ("1" is ignored).
process.env.AGY_CLI_DISABLE_AUTO_UPDATE ??= "true";
const MAX_ARG = 6000; // longer prompts go via TASK.md (Windows command line limit)
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(ROOT, { recursive: true });

const jobs = new Map(); // ponytail: in-memory only, jobs lost on server restart

const inside = (p) => {
  const r = path.resolve(ROOT, p);
  if (r !== ROOT && !r.startsWith(ROOT + path.sep)) throw new Error(`workdir must be inside ${ROOT}`);
  return r;
};

// agy keeps the Google login as a refresh token and swaps it for a 1 hour access token on start.
// When that refresh call stalls (TLS handshake timeout through a slow proxy or VPN, often the first call after
// a long idle), agy does NOT retry: it falls back to interactive OAuth ("Authentication required..."),
// opens a Google sign-in tab, waits 60 s for a code nobody pastes and fails. The login itself is still valid, so we kill that
// attempt at once and start again after a pause. A real logout (refresh token rejected) is not retried.
const AUTH_PROMPT = "Authentication required";
const NET_FAIL = /token refresh failed due to network error|TLS handshake timeout|i\/o timeout|connection refused|no such host/i;
// pauses before attempts 2..4; AGY_AUTH_RETRY_WAIT_S="5,5" overrides (tests)
const RETRY_WAIT_S = (process.env.AGY_AUTH_RETRY_WAIT_S ?? "15,45,90").split(",").map(Number).filter((n) => n >= 0);

// Every interactive-OAuth fallback also opens a Google sign-in tab in the user's browser. To avoid it,
// open one TLS connection to Google's token endpoint through the same proxy before starting agy: it wakes
// the tunnel up, and agy only starts once a handshake has gone through. Not an IP or region check: nothing
// is sent beyond the handshake. Pauses before tries 2..4; AGY_WARMUP_WAIT_S overrides (tests).
const WARM_HOST = "oauth2.googleapis.com";
const WARM_WAIT_S = (process.env.AGY_WARMUP_WAIT_S ?? "10,30,60").split(",").map(Number).filter((n) => n >= 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function warmUp(timeoutMs = 20_000) {
  const px = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  return new Promise((resolve) => {
    let u = null;
    try { if (px) u = new URL(px); } catch { /* bad proxy url: connect direct */ }
    let sock = null;
    const timer = setTimeout(() => done(false), timeoutMs);
    function done(ok) { clearTimeout(timer); try { sock?.destroy(); } catch {} resolve(ok); }
    const handshake = (socket) => {
      sock = tls.connect({ socket, host: WARM_HOST, servername: WARM_HOST, port: 443 });
      sock.once("secureConnect", () => done(true));
      sock.once("error", () => done(false));
    };
    if (!u) return handshake(undefined);
    const raw = net.connect(Number(u.port) || 80, u.hostname);
    sock = raw;
    raw.once("error", () => done(false));
    raw.once("connect", () => raw.write(`CONNECT ${WARM_HOST}:443 HTTP/1.1\r\nHost: ${WARM_HOST}:443\r\n\r\n`));
    raw.once("data", (d) => (/^HTTP\/1\.[01] 200/.test(d.toString("latin1")) ? handshake(raw) : done(false)));
  });
}

// ---- context guard: Gemini's context must stay small ----
// Every message in an agy conversation re-sends the whole history, so a long conversation burns the
// Google quota fast. The server refuses to continue a conversation that already used too much input or
// already had its fix rounds; the caller must start a new one fed by STATUS.md / NOTES.md instead.
// Stats live in a file in TMP so that several Claude sessions (each with its own server) see the same.
const MAX_CONV_INPUT = Number(process.env.AGY_MAX_CONVERSATION_INPUT_TOKENS ?? 150_000);
const MAX_CONV_JOBS = Number(process.env.AGY_MAX_CONVERSATION_JOBS ?? 3); // the first job + 2 fix rounds
const CONV_FILE = path.join(TMP, "conversations.json");
const CONV_TTL_MS = 7 * 24 * 3600_000;

function loadConvs() {
  try { return JSON.parse(fs.readFileSync(CONV_FILE, "utf8")) ?? {}; } catch { return {}; }
}

function recordConv(id, usage) {
  const all = loadConvs();
  const now = Date.now();
  for (const [k, v] of Object.entries(all)) if (now - (v.updated ?? 0) > CONV_TTL_MS) delete all[k];
  const c = all[id] ?? { jobs: 0, last_input_tokens: 0 };
  c.jobs += 1;
  if (Number.isFinite(usage?.input_tokens)) c.last_input_tokens = usage.input_tokens;
  c.updated = now;
  all[id] = c;
  try { fs.writeFileSync(CONV_FILE, JSON.stringify(all)); } catch { /* the guard is best effort */ }
  return c;
}

// Returns a reason to refuse continuing this conversation, or null.
function tooBig(c) {
  if (!c) return null;
  if (c.jobs >= MAX_CONV_JOBS) return `it already ran ${c.jobs} jobs (limit ${MAX_CONV_JOBS}: the first job + fix rounds)`;
  if (c.last_input_tokens >= MAX_CONV_INPUT) return `its last job read ${c.last_input_tokens} input tokens (limit ${MAX_CONV_INPUT})`;
  return null;
}

function start({ prompt, workdir, conversation_id, model, effort, mode, timeout_min }) {
  if (conversation_id) {
    const why = tooBig(loadConvs()[conversation_id]);
    if (why) throw new Error(`Refused to continue conversation ${conversation_id}: ${why}. `
      + "Start a NEW conversation instead (call agy_run without conversation_id): make sure STATUS.md in the "
      + "work folder says what is done and what is left (or write a NOTES.md memo of up to ~30 lines), and "
      + "give a short brief that points to those files.");
  }
  const cwd = inside(workdir);
  fs.mkdirSync(cwd, { recursive: true });
  let p = prompt;
  if (p.length > MAX_ARG) {
    fs.writeFileSync(path.join(cwd, "TASK.md"), p);
    p = "Read TASK.md in the current directory and do exactly what it says.";
  }
  const id = randomUUID().slice(0, 8);
  const outPath = path.join(TMP, `${id}.out`);
  const errPath = path.join(TMP, `${id}.err`);
  const logPath = path.join(TMP, `${id}.log`);
  // --print consumes the next token as the prompt, so -p must be last.
  const args = ["--output-format", "json", "--dangerously-skip-permissions", "--log-file", logPath];
  if (conversation_id) args.push("--conversation", conversation_id);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  if (mode) args.push("--mode", mode);
  args.push("--print-timeout", `${timeout_min}m`, "-p", p);
  const job = { id, cwd, state: "running", started: Date.now(), outPath, errPath, logPath, attempts: 0, auth_retries: [] };
  const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
  const finish = (state, extra = {}) => {
    if (job.state !== "running") return;
    clearTimeout(job.killer);
    Object.assign(job, { state, ended: Date.now() }, extra);
  };
  job.killer = setTimeout(() => { job.child?.kill(); finish("timeout"); },
    (timeout_min + 1) * 60_000
      + (RETRY_WAIT_S.reduce((a, b) => a + b, 0) + (RETRY_WAIT_S.length + 1) * (WARM_WAIT_S.reduce((a, b) => a + b, 0) + 20 * (WARM_WAIT_S.length + 1))) * 1000);

  const attempt = async () => {
    for (let i = 0; ; i++) {
      if (job.state !== "running" || job.cancelled) return;
      if (await warmUp()) break;
      job.warmup_fails = (job.warmup_fails ?? 0) + 1;
      if (i >= WARM_WAIT_S.length) break; // tunnel still cold: let agy try anyway
      await sleep(WARM_WAIT_S[i] * 1000);
    }
    if (job.state !== "running" || job.cancelled) return;
    job.attempts++;
    const out = fs.openSync(outPath, "w");
    const err = fs.openSync(errPath, "w");
    const child = spawn(AGY, args, { cwd, stdio: ["ignore", out, err], windowsHide: true });
    job.child = child;
    let authHit = false;
    const watch = setInterval(() => {
      if (authHit || !read(errPath).includes(AUTH_PROMPT)) return;
      authHit = true;
      // the network error line lands in the log a few ms after the prompt; give it a moment
      setTimeout(() => {
        const network = NET_FAIL.test(read(logPath));
        child.kill();
        if (!network) { job.auth_kind = "login"; return; } // real logout: let it fail, no retry
        job.auth_kind = "network";
        const wait = RETRY_WAIT_S[job.auth_retries.length];
        if (wait === undefined || job.cancelled) return; // out of retries: report the failure
        job.auth_retries.push({ at: new Date().toISOString(), wait_s: wait });
        job.retrying = true;
      }, 2000);
    }, 1000);
    const closeFds = () => { clearInterval(watch); try { fs.closeSync(out); } catch {} try { fs.closeSync(err); } catch {} };
    child.on("error", (e) => { closeFds(); finish("error", { spawnError: String(e) }); });
    child.on("exit", (code) => {
      closeFds();
      if (job.retrying && !job.cancelled) {
        job.retrying = false;
        const wait = job.auth_retries.at(-1).wait_s;
        setTimeout(attempt, wait * 1000);
        return;
      }
      finish(job.cancelled ? "cancelled" : "done", { code });
    });
  };
  attempt();
  jobs.set(id, job);
  return job;
}

function report(job) {
  const secs = Math.round(((job.ended ?? Date.now()) - job.started) / 1000);
  if (job.state === "running") return { job_id: job.id, state: "running", elapsed_s: secs };
  const read = (f) => { try { return fs.readFileSync(f, "utf8").trim(); } catch { return ""; } };
  const raw = read(job.outPath);
  const stderr = read(job.errPath);
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { /* not json */ }
  const res = { job_id: job.id, state: job.state, elapsed_s: secs, workdir: job.cwd };
  if (parsed) {
    Object.assign(res, { status: parsed.status, conversation_id: parsed.conversation_id, response: parsed.response, usage: parsed.usage });
    // agy reports API trouble here even when the job still finished (e.g. a 5 minute stream idle timeout
    // followed by an automatic retry). Pass it through: it explains jobs that took far too long.
    if (parsed.error) res.agy_error = parsed.error;
    if (parsed.conversation_id) {
      // count each finished job once, even if agy_result is called again for it
      job.conv ??= recordConv(parsed.conversation_id, parsed.usage);
      const why = tooBig(job.conv);
      res.context = { conversation_jobs: job.conv.jobs, last_input_tokens: job.conv.last_input_tokens,
        can_continue: !why };
      if (why) res.context.note = `Do not continue this conversation (${why}). The next job, fix or not, `
        + "must be a new conversation fed by STATUS.md / NOTES.md.";
    }
  } else res.raw_stdout = raw.slice(0, 4000);
  if (stderr) res.stderr = stderr.slice(-2000);
  if (job.spawnError) res.error = job.spawnError;
  // exit 0 with empty output is the known silent-failure mode (quota, bad auth)
  if (!parsed && job.state === "done") res.error = "agy returned no JSON (quota exhausted, auth, or region?). See stderr/raw_stdout.";
  if (job.attempts > 1) res.attempts = job.attempts;
  if (job.warmup_fails) res.warmup_fails = job.warmup_fails;
  if (job.auth_retries.length) res.auth_retries = job.auth_retries;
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

const txt = (o) => ({ content: [{ type: "text", text: JSON.stringify(o, null, 2) }] });
const server = new McpServer({ name: "agy", version: "0.2.0" });

server.tool(
  "agy_run",
  `Delegate a task to Gemini via Antigravity CLI (runs with auto-approve, inside ${ROOT}). Returns job_id immediately; fetch the answer with agy_result. A new task is always a new conversation (omit conversation_id). Pass conversation_id only for a fix round of the same task; the server refuses it after ${MAX_CONV_JOBS} jobs or ${MAX_CONV_INPUT} input tokens in that conversation.`,
  {
    prompt: z.string().describe("Full task for Gemini, including acceptance criteria."),
    workdir: z.string().describe(`Folder (relative to ${ROOT}, or absolute inside it). Created if missing.`),
    conversation_id: z.string().optional(),
    model: z.string().optional().describe("agy model slug; omit for default"),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    mode: z.enum(["accept-edits", "auto", "plan"]).optional(),
    timeout_min: z.number().int().min(1).max(120).default(30),
  },
  async (a) => {
    try { const j = start(a); return txt({ job_id: j.id, workdir: j.cwd, state: "running" }); }
    catch (e) { return { isError: true, content: [{ type: "text", text: String(e.message ?? e) }] }; }
  },
);

server.tool(
  "agy_result",
  "Get a job's result. Waits up to wait_s seconds for it to finish; if still running returns state=running, call again.",
  { job_id: z.string(), wait_s: z.number().int().min(0).max(50).default(45) },
  async ({ job_id, wait_s }) => {
    const job = jobs.get(job_id);
    if (!job) return { isError: true, content: [{ type: "text", text: `unknown job ${job_id}` }] };
    const end = Date.now() + wait_s * 1000;
    while (job.state === "running" && Date.now() < end) await new Promise((r) => setTimeout(r, 500));
    return txt(report(job));
  },
);

server.tool("agy_cancel", "Kill a running job.", { job_id: z.string() }, async ({ job_id }) => {
  const job = jobs.get(job_id);
  if (!job) return { isError: true, content: [{ type: "text", text: `unknown job ${job_id}` }] };
  job.cancelled = true;
  job.child?.kill();
  if (job.state === "running") setTimeout(() => { if (job.state === "running") { clearTimeout(job.killer); Object.assign(job, { state: "cancelled", ended: Date.now() }); } }, 3000);
  return txt({ job_id, killed: true });
});

// ---- keep-alive: keep the proxy tunnel warm and the 1 hour agy token fresh while Claude is open ----
// A job then starts with a valid token and needs no network for sign-in at all, so the browser sign-in
// fallback (and its Google tab) does not happen. Several Claude sessions each run this server: stamp files
// in TMP make them share the work. Nothing runs while Gemini is switched off (/gemini-off).
const OFF_FLAG = path.join(os.homedir(), ".claude", "gemini-helper.off");
const AGY_LOG_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli", "log");
const KA_WARM_MS = 3 * 60_000; // tunnel goes cold somewhere between 3 and 60 minutes idle
const KA_REFRESH_GAP_MS = 10 * 60_000; // after a failed refresh, wait this long before the next one
const stampAge = (name) => { try { return Date.now() - fs.statSync(path.join(TMP, name)).mtimeMs; } catch { return Infinity; } };
const touch = (name) => { try { fs.writeFileSync(path.join(TMP, name), String(Date.now())); } catch {} };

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
    let text = "";
    try { text = fs.readFileSync(p, "utf8"); } catch { continue; }
    const m = [...text.matchAll(/expiry=(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\S* ([+-])(\d\d)(\d\d)/g)].at(-1);
    if (m) {
      const t = new Date(`${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`).getTime();
      if (Number.isFinite(t)) return t;
    }
  }
  return null;
}

// `agy models` signs in from the keyring (refreshing an expired token) and spends no Gemini quota.
function refreshToken() {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try { child = spawn(AGY, ["models"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); }
    catch { return resolve(false); }
    const t = setTimeout(() => child.kill(), 40_000);
    const onData = (d) => { out += d; if (out.includes(AUTH_PROMPT)) child.kill(); }; // never sit in the browser flow
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", () => { clearTimeout(t); resolve(false); });
    child.on("exit", (code) => { clearTimeout(t); resolve(code === 0 && !out.includes(AUTH_PROMPT)); });
  });
}

let kaBusy = false;
async function keepAlive() {
  if (kaBusy || fs.existsSync(OFF_FLAG)) return;
  kaBusy = true;
  try {
    if (stampAge("ka-warm.stamp") >= KA_WARM_MS) { touch("ka-warm.stamp"); await warmUp(); }
    const exp = tokenExpiry();
    const jobRunning = [...jobs.values()].some((j) => j.state === "running");
    if (exp && Date.now() > exp + 30_000 && !jobRunning && stampAge("ka-refresh.stamp") >= KA_REFRESH_GAP_MS) {
      touch("ka-refresh.stamp");
      if (await warmUp()) await refreshToken();
    }
  } catch { /* keep-alive must never take the server down */ }
  finally { kaBusy = false; }
}
setInterval(keepAlive, 60_000).unref();
setTimeout(keepAlive, 5_000).unref();

await server.connect(new StdioServerTransport());
