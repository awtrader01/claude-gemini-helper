// End-to-end tests: the real server.mjs over stdio, driven by the MCP SDK client, with test/mock-agy.mjs in place
// of Antigravity CLI (no Gemini quota is spent). Run with `npm test`.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "server.mjs");
const MOCK = path.join(HERE, "mock-agy.mjs");
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(100);
  }
}

let n = 0;
// Starts a server with its own work root and state folder (or shared ones, for multi-server tests).
async function startServer(extra = {}, shared = null) {
  const dir = shared ?? path.join(BASE, `s${++n}`);
  const work = path.join(dir, "work");
  const state = path.join(dir, "state");
  fs.mkdirSync(work, { recursive: true });
  const env = {
    ...process.env,
    AGY_PATH: MOCK, AGY_WORK_ROOT: work, AGY_TMP_DIR: state, AGY_OFF_FLAG: path.join(dir, "off.flag"),
    AGY_WARMUP: "0", AGY_KEEPALIVE: "0", AGY_AUTH_RETRY_WAIT_S: "0", AGY_MINUTE_MS: "1000",
    ANTHROPIC_API_KEY: "sk-ant-test-should-not-leak", MY_SERVICE_TOKEN: "abc", GITHUB_TOKEN: "ghp_test",
    HTTPS_PROXY: "http://127.0.0.1:9", ...extra,
  };
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d) => { stderr += d; });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? "";
    let data = text;
    try { data = JSON.parse(text); } catch { /* plain text error */ }
    return { isError: !!r.isError, data, text };
  };
  const run = (prompt, workdir, more = {}) => call("agy_run", { prompt, workdir, ...more });
  const result = async (id) => {
    for (;;) {
      const r = await call("agy_result", { job_id: id, wait_s: 5 });
      if (r.isError || r.data.state !== "running") return r;
    }
  };
  const runDone = async (prompt, workdir, more) => {
    const r = await run(prompt, workdir, more);
    assert.equal(r.isError, false, r.text);
    return result(r.data.job_id);
  };
  const convs = () => { try { return JSON.parse(fs.readFileSync(path.join(state, "conversations.json"), "utf8")); } catch { return {}; } };
  return { client, transport, call, run, result, runDone, convs, dir, work, state, env, stderr: () => stderr,
    close: () => client.close() };
}

after(() => { try { fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

describe("tool list", () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.close());

  test("three tools with all four annotations matching their behaviour", async () => {
    const { tools } = await s.client.listTools();
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(by).sort(), ["agy_cancel", "agy_result", "agy_run"]);
    const want = {
      agy_run: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      agy_result: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      agy_cancel: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    };
    for (const [name, ann] of Object.entries(want)) {
      for (const [k, v] of Object.entries(ann)) assert.equal(by[name].annotations?.[k], v, `${name}.${k}`);
    }
    assert.match(by.agy_result.description, /Read-only/);
    assert.match(by.agy_run.description, /permission mode "safe"/);
    assert.equal(by.agy_run.inputSchema.properties.prompt.maxLength, 200000);
  });
});

describe("agy_run / agy_result", () => {
  let s;
  before(async () => { s = await startServer({ AGY_MAX_RESULT_CHARS: "1000", AGY_MAX_PROMPT_CHARS: "10000" }); });
  after(() => s.close());

  test("runs a job and returns the answer", async () => {
    const r = await s.runDone("MOCK hello", "proj/t1");
    assert.equal(r.data.state, "done");
    assert.equal(r.data.status, "SUCCESS");
    assert.match(r.data.response, /^ok: MOCK hello/);
    assert.equal(r.data.workdir, fs.realpathSync.native(path.join(s.work, "proj", "t1")));
    assert.equal(r.data.context.conversation_jobs, 1);
  });

  test("agy_result is read-only: repeated calls do not count the job again", async () => {
    const r = await s.runDone("MOCK count", "proj/t2");
    const conv = r.data.conversation_id;
    for (let i = 0; i < 3; i++) {
      const again = await s.call("agy_result", { job_id: r.data.job_id, wait_s: 0 });
      assert.equal(again.data.context.conversation_jobs, 1);
    }
    assert.equal(s.convs()[conv].jobs, 1);
  });

  test("a job is counted when it ends even if nobody asks for the result", async () => {
    const r = await s.run("MOCK unasked", "proj/t3");
    await until(() => Object.values(s.convs()).length >= 3);
    const c = Object.entries(s.convs()).find(([, v]) => v.jobs === 1 && !v.running?.[r.data.job_id]);
    assert.ok(c);
  });

  test("long prompts go through TASK.md; prompts starting with a dash too", async () => {
    const long = "MOCK long " + "y".repeat(7000);
    const r = await s.runDone(long, "proj/long");
    assert.match(r.data.response, /^ok: MOCK long/);
    assert.equal(fs.readFileSync(path.join(s.work, "proj", "long", "TASK.md"), "utf8"), long);
    const dash = await s.runDone("--dangerously-skip-permissions MOCK", "proj/dash");
    assert.match(dash.data.response, /^ok: --dangerously/);
  });

  test("large answers are cut to AGY_MAX_RESULT_CHARS", async () => {
    const r = await s.runDone("MOCK big=5000", "proj/big");
    assert.equal(r.data.response.length, 1000);
    assert.equal(r.data.response_truncated, true);
    assert.equal(r.data.response_chars, 5000);
  });

  test("empty output and permission refusals are explained", async () => {
    const e = await s.runDone("MOCK empty", "proj/empty");
    assert.match(e.data.error, /no JSON/);
    const d = await s.runDone("MOCK denied", "proj/denied");
    assert.equal(d.data.permission_denied, "command");
    assert.match(d.data.error, /AGY_ALLOW_RULES/);
  });

  test("bad input is rejected", async () => {
    const bad = [
      { prompt: "", workdir: "x" },
      { prompt: "a".repeat(10_001), workdir: "x" },
      { prompt: "a\0b", workdir: "x" },
      { prompt: "MOCK", workdir: "x", conversation_id: "--dangerously-skip-permissions" },
      { prompt: "MOCK", workdir: "x", model: "--x" },
      { prompt: "MOCK", workdir: "x", timeout_min: 0 },
      { prompt: "MOCK", workdir: "x", timeout_min: 500 },
      { prompt: "MOCK", workdir: "x", effort: "huge" },
    ];
    for (const a of bad) assert.equal((await s.call("agy_run", a)).isError, true, JSON.stringify(a).slice(0, 80));
    assert.equal((await s.call("agy_result", { job_id: "../../etc" })).isError, true);
    assert.equal((await s.call("agy_result", { job_id: "abcdef123456" })).isError, true);
    assert.equal((await s.call("agy_cancel", { job_id: "abcdef123456" })).isError, true);
  });
});

describe("paths", () => {
  let s;
  let outside;
  before(async () => {
    s = await startServer();
    outside = path.join(s.dir, "outside");
    fs.mkdirSync(outside, { recursive: true });
  });
  after(() => s.close());

  test("workdir must stay strictly inside the work root", async () => {
    const bad = ["", ".", "..", "../outside", "a/../../outside", outside, s.work, path.join(s.work, ".."),
      "a/.git", ".hidden/x", "a\\..\\..\\outside"];
    if (process.platform === "win32") bad.push("a/con", "a/b:stream", "C:outside", "\\\\server\\share\\x", "a/trailing.");
    for (const w of bad) {
      const r = await s.run("MOCK", w);
      assert.equal(r.isError, true, `workdir ${JSON.stringify(w)} must be refused`);
    }
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test("absolute paths inside the root are fine", async () => {
    const r = await s.runDone("MOCK abs", path.join(s.work, "abs", "t"));
    assert.equal(r.data.state, "done");
  });

  test("symlinks and junctions inside the root are refused", async () => {
    const link = path.join(s.work, "link");
    fs.symlinkSync(outside, link, "junction");
    for (const w of ["link", "link/sub", path.join(link, "sub")]) {
      const r = await s.run("MOCK", w);
      assert.equal(r.isError, true, w);
      assert.match(r.text, /symlink or junction/);
    }
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test("TASK.md as a hard link or a folder: the outside file is never changed", async () => {
    const hard = path.join(s.work, "taskhard");
    fs.mkdirSync(hard);
    const target = path.join(outside, "hard.txt");
    fs.writeFileSync(target, "original");
    fs.linkSync(target, path.join(hard, "TASK.md"));
    const long = "MOCK hard " + "h".repeat(7000);
    const r = await s.runDone(long, "taskhard");
    assert.equal(r.data.state, "done");
    assert.equal(fs.readFileSync(target, "utf8"), "original");
    assert.equal(fs.readFileSync(path.join(hard, "TASK.md"), "utf8"), long);
    fs.mkdirSync(path.join(s.work, "taskdir", "TASK.md"), { recursive: true });
    const d = await s.run(long, "taskdir");
    assert.equal(d.isError, true);
    assert.match(d.text, /not a regular file/);
  });

  test("TASK.md that is a link is not written through", async (t) => {
    const dir = path.join(s.work, "tasklink");
    fs.mkdirSync(dir);
    const target = path.join(outside, "victim.txt");
    fs.writeFileSync(target, "original");
    try { fs.symlinkSync(target, path.join(dir, "TASK.md"), "file"); } catch { return t.skip("no permission to create file symlinks"); }
    const r = await s.run("MOCK " + "z".repeat(7000), "tasklink");
    assert.equal(r.isError, true);
    assert.equal(fs.readFileSync(target, "utf8"), "original");
  });

  test("the state folder is private", { skip: process.platform === "win32" }, () => {
    assert.equal(fs.statSync(s.state).mode & 0o077, 0);
    for (const f of fs.readdirSync(s.state)) assert.equal(fs.statSync(path.join(s.state, f)).mode & 0o077, 0, f);
  });
});

describe("context guard", () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.close());

  test("refuses a conversation after 3 jobs, counting each job once", async () => {
    const first = await s.runDone("MOCK first", "cg/a");
    const conv = first.data.conversation_id;
    const second = await s.runDone("MOCK fix 1", "cg/a", { conversation_id: conv });
    assert.equal(second.data.context.conversation_jobs, 2);
    const third = await s.runDone("MOCK fix 2", "cg/a", { conversation_id: conv });
    assert.equal(third.data.context.conversation_jobs, 3);
    assert.equal(third.data.context.can_continue, false);
    const fourth = await s.run("MOCK fix 3", "cg/a", { conversation_id: conv });
    assert.equal(fourth.isError, true);
    assert.match(fourth.text, /Refused to continue/);
    assert.equal(s.convs()[conv].jobs, 3);
  });

  test("refuses after a job that read too many input tokens", async () => {
    const r = await s.runDone("MOCK tokens=200000", "cg/b");
    assert.equal(r.data.context.can_continue, false);
    const next = await s.run("MOCK", "cg/b", { conversation_id: r.data.conversation_id });
    assert.equal(next.isError, true);
  });

  test("parallel continuations of one conversation cannot slip past the guard", async () => {
    const first = await s.runDone("MOCK p", "cg/p0");
    const conv = first.data.conversation_id;
    const runs = await Promise.all([1, 2, 3].map((i) => s.run("MOCK sleep=1500", `cg/p${i}`, { conversation_id: conv })));
    const ok = runs.filter((r) => !r.isError);
    assert.equal(ok.length, 1, "only one job may run in a conversation at a time");
    await s.result(ok[0].data.job_id);
    assert.equal(s.convs()[conv].jobs, 2);
  });

  test("a cancelled continuation frees its reservation without being counted", async () => {
    const first = await s.runDone("MOCK c", "cg/c");
    const conv = first.data.conversation_id;
    const r = await s.run("MOCK hang", "cg/c", { conversation_id: conv });
    assert.equal(r.isError, false, r.text);
    await s.call("agy_cancel", { job_id: r.data.job_id });
    const done = await s.result(r.data.job_id);
    assert.equal(done.data.state, "cancelled");
    assert.equal(s.convs()[conv].jobs, 1);
    assert.equal(Object.keys(s.convs()[conv].running ?? {}).length, 0);
    const next = await s.runDone("MOCK after cancel", "cg/c", { conversation_id: conv });
    assert.equal(next.data.context.conversation_jobs, 2);
  });

  test("two servers sharing the stats cannot both continue one conversation", async () => {
    const shared = path.join(BASE, "shared");
    const a = await startServer({}, shared);
    const b = await startServer({}, shared);
    try {
      const first = await a.runDone("MOCK shared", "sh/0");
      const conv = first.data.conversation_id;
      const [ra, rb] = await Promise.all([a.run("MOCK sleep=1500", "sh/a", { conversation_id: conv }),
        b.run("MOCK sleep=1500", "sh/b", { conversation_id: conv })]);
      assert.equal([ra, rb].filter((r) => !r.isError).length, 1);
      const winner = ra.isError ? b : a;
      await winner.result((ra.isError ? rb : ra).data.job_id);
      assert.equal(a.convs()[conv].jobs, 2);
    } finally { await a.close(); await b.close(); }
  });
});

describe("limits, cancel, timeout", () => {
  let s;
  before(async () => { s = await startServer({ AGY_MAX_JOBS: "2" }); });
  after(() => s.close());

  test("at most AGY_MAX_JOBS jobs at once, and one per workdir", async () => {
    const a = await s.run("MOCK hang", "lim/a");
    const same = await s.run("MOCK", "lim/a");
    assert.equal(same.isError, true);
    assert.match(same.text, /already running in/);
    const b = await s.run("MOCK hang", "lim/b");
    const c = await s.run("MOCK", "lim/c");
    assert.equal(c.isError, true);
    assert.match(c.text, /AGY_MAX_JOBS/);
    for (const r of [a, b]) await s.call("agy_cancel", { job_id: r.data.job_id });
    for (const r of [a, b]) assert.equal((await s.result(r.data.job_id)).data.state, "cancelled");
    const again = await s.runDone("MOCK", "lim/a");
    assert.equal(again.data.state, "done");
  });

  test("cancel kills agy and its child processes; cancelling twice is harmless", async () => {
    const r = await s.run("MOCK hang", "cancel/a");
    const pids = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(s.work, "cancel", "a", "pids.json"), "utf8")); } catch { return null; } });
    assert.ok(alive(pids.agy) && alive(pids.grandchild));
    const c1 = await s.call("agy_cancel", { job_id: r.data.job_id });
    assert.equal(c1.data.killed, true);
    const res = await s.result(r.data.job_id);
    assert.equal(res.data.state, "cancelled");
    await until(() => !alive(pids.agy) && !alive(pids.grandchild));
    const c2 = await s.call("agy_cancel", { job_id: r.data.job_id });
    assert.equal(c2.isError, false);
    assert.equal(c2.data.killed, false);
    assert.equal(c2.data.state, "cancelled");
  });

  test("timeout stops the job and everything it started", async () => {
    const r = await s.run("MOCK hang", "timeout/a", { timeout_min: 1 });
    const pids = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(s.work, "timeout", "a", "pids.json"), "utf8")); } catch { return null; } });
    const res = await s.result(r.data.job_id);
    assert.equal(res.data.state, "timeout");
    await until(() => !alive(pids.agy) && !alive(pids.grandchild));
  });

  test("agy_result returns as soon as the job ends, not after wait_s", async () => {
    const r = await s.run("MOCK sleep=300", "fast/a");
    const t0 = Date.now();
    const res = await s.call("agy_result", { job_id: r.data.job_id, wait_s: 30 });
    assert.equal(res.data.state, "done");
    assert.ok(Date.now() - t0 < 5000);
  });
});

describe("secrets and permissions", () => {
  let s;
  before(async () => { s = await startServer({ AGY_ENV_PASSTHROUGH: "GITHUB_TOKEN", AGY_ALLOW_RULES: "command(npm test);bad rule" }); });
  after(() => s.close());

  test("secrets are dropped from agy's environment, proxies are kept", async () => {
    const r = await s.runDone("MOCK env", "sec/env");
    const names = JSON.parse(r.data.response).map((k) => k.toUpperCase());
    assert.ok(!names.includes("ANTHROPIC_API_KEY"));
    assert.ok(!names.includes("MY_SERVICE_TOKEN"));
    assert.ok(names.includes("HTTPS_PROXY"));
    assert.ok(names.includes("AGY_CLI_DISABLE_AUTO_UPDATE"));
    assert.ok(names.includes("GITHUB_TOKEN"), "AGY_ENV_PASSTHROUGH keeps a variable");
    assert.ok(names.includes("PATH"));
  });

  test("token-like strings are masked in answers, stderr and errors", async () => {
    const r = await s.runDone("MOCK secret", "sec/mask");
    assert.doesNotMatch(r.text, /ya29\.a0AfH6/);
    assert.doesNotMatch(r.text, /sk-ant-api03/);
    assert.doesNotMatch(r.text, /abcdef1234567890/);
    assert.doesNotMatch(r.text, /abcdefghijklmnopqrstuvwxyz0123/);
    assert.doesNotMatch(r.text, /pa55word/);
    assert.match(r.data.response, /password = hunter22/, "ordinary key=value text in the answer is left alone");
  });

  test("safe mode: no auto-approve, accept-edits, deny rules for credentials", async () => {
    const r = await s.runDone("MOCK args", "sec/args");
    const { argv, settings } = JSON.parse(r.data.response);
    assert.ok(!argv.includes("--dangerously-skip-permissions"));
    assert.equal(argv[argv.indexOf("--mode") + 1], "accept-edits");
    assert.equal(argv.at(-2), "-p");
    assert.equal(settings.toolPermission, "request-review");
    assert.equal(settings.allowNonWorkspaceAccess, false);
    assert.deepEqual(settings.permissions.allow, ["command(npm test)"]);
    const ssh = path.join(os.homedir(), ".ssh");
    assert.ok(settings.permissions.deny.includes(`read_file(${ssh})`));
    assert.ok(settings.permissions.deny.includes(`write_file(${path.join(os.homedir(), ".claude")})`));
    assert.ok(settings.permissions.deny.includes(`read_file(${s.state})`));
  });

  test("the /gemini-off flag blocks agy_run", async () => {
    fs.writeFileSync(path.join(s.dir, "off.flag"), "");
    try {
      const r = await s.run("MOCK", "sec/off");
      assert.equal(r.isError, true);
      assert.match(r.text, /turned OFF/);
    } finally { fs.unlinkSync(path.join(s.dir, "off.flag")); }
  });
});

describe("modes and wrappers", () => {
  test("auto-approve must be chosen explicitly", async () => {
    const s = await startServer({ AGY_PERMISSIONS: "auto-approve" });
    try {
      const { argv, settings } = JSON.parse((await s.runDone("MOCK args", "m/a")).data.response);
      assert.ok(argv.includes("--dangerously-skip-permissions"));
      assert.equal(settings.toolPermission, undefined);
      assert.ok(settings.permissions.deny.length > 0, "deny rules still apply");
    } finally { await s.close(); }
  });

  test("sandbox mode turns on agy's terminal sandbox", async () => {
    const s = await startServer({ AGY_PERMISSIONS: "sandbox" });
    try {
      const { settings } = JSON.parse((await s.runDone("MOCK args", "m/s")).data.response);
      assert.equal(settings.toolPermission, "proceed-in-sandbox");
      assert.equal(settings.enableTerminalSandbox, true);
    } finally { await s.close(); }
  });

  test("an unknown mode falls back to safe", async () => {
    const s = await startServer({ AGY_PERMISSIONS: "yolo" });
    try {
      const { argv } = JSON.parse((await s.runDone("MOCK args", "m/u")).data.response);
      assert.ok(!argv.includes("--dangerously-skip-permissions"));
    } finally { await s.close(); }
  });

  test("AGY_WRAPPER runs agy through an OS sandbox command", async () => {
    const wrapper = path.join(BASE, "wrapper.mjs");
    fs.writeFileSync(wrapper, `import { spawnSync } from "node:child_process"; import fs from "node:fs";
fs.writeFileSync("wrapped.txt", "yes");
const r = spawnSync(process.argv[2], process.argv.slice(3), { stdio: "inherit" });
process.exit(r.status ?? 1);\n`);
    const s = await startServer({ AGY_WRAPPER: JSON.stringify([process.execPath, wrapper]) });
    try {
      const r = await s.runDone("MOCK wrapped", "m/w");
      assert.match(r.data.response, /^ok: MOCK wrapped/);
      assert.equal(fs.readFileSync(path.join(s.work, "m", "w", "wrapped.txt"), "utf8"), "yes");
    } finally { await s.close(); }
  });

  test("a work root that holds the home folder is refused", async () => {
    await assert.rejects(startServer({ AGY_WORK_ROOT: os.homedir() }));
  });
});

describe("auth retry, cleanup, shutdown", () => {
  test("a stalled token refresh is retried", async () => {
    const s = await startServer();
    try {
      const r = await s.runDone("MOCK auth", "auth/a");
      assert.equal(r.data.state, "done");
      assert.equal(r.data.response, "signed in on retry");
      assert.equal(r.data.attempts, 2);
      assert.equal(r.data.auth_retries.length, 1);
    } finally { await s.close(); }
  });

  test("finished jobs and old files are cleaned up", async () => {
    const dir = path.join(BASE, "ttl");
    const state = path.join(dir, "state");
    fs.mkdirSync(state, { recursive: true });
    const stale = path.join(state, "deadbeef0000.out");
    fs.writeFileSync(stale, "old");
    const old = new Date(Date.now() - 3 * 24 * 3600_000);
    fs.utimesSync(stale, old, old);
    const s = await startServer({ AGY_JOB_TTL_S: "1" }, dir);
    try {
      assert.equal(fs.existsSync(stale), false, "stale file removed at start");
      const r = await s.runDone("MOCK ttl", "ttl/a");
      const id = r.data.job_id;
      assert.ok(fs.existsSync(path.join(state, `${id}.out`)));
      await sleep(1500);
      await s.runDone("MOCK ttl2", "ttl/b");
      assert.equal(fs.existsSync(path.join(state, `${id}.out`)), false);
      assert.equal((await s.call("agy_result", { job_id: id })).isError, true);
    } finally { await s.close(); }
  });

  test("closing the server stops running jobs and their children", async () => {
    const s = await startServer();
    await s.run("MOCK hang", "shut/a");
    const pids = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(s.work, "shut", "a", "pids.json"), "utf8")); } catch { return null; } });
    await s.close();
    await until(() => !alive(pids.agy) && !alive(pids.grandchild), 15_000);
  });
});
