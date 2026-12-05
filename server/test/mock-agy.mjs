#!/usr/bin/env node
// Fake Antigravity CLI for the tests: spends no Gemini quota. It understands the flags server.mjs passes and
// acts on commands in the prompt (or in TASK.md when the prompt points there):
//   MOCK                 answer at once        tokens=N   usage.input_tokens = N
//   sleep=MS             answer after MS        hang       never answer; starts a grandchild, pids go to pids.json
//   empty                exit 0, no output      big=N      answer of N characters
//   secret               answer and stderr with token-like strings
//   denied               headless permission refusal, as agy prints it
//   env                  answer = names of the environment variables it got
//   args                 answer = argv and the --settings file
//   auth                 first run: "Authentication required" + network error in the log, then hang; next run answers
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
if (argv[0] === "models") process.exit(0);
const opts = {};
const valued = new Set(["--output-format", "--settings", "--log-file", "--conversation", "--model", "--effort", "--mode", "--print-timeout", "-p"]);
for (let i = 0; i < argv.length; i++) {
  if (valued.has(argv[i])) opts[argv[i]] = argv[++i];
  else opts[argv[i]] = true;
}
let prompt = opts["-p"] ?? "";
if (prompt.startsWith("Read TASK.md")) prompt = fs.readFileSync("TASK.md", "utf8");
const has = (k) => prompt.includes(k);
const val = (k) => { const m = prompt.match(new RegExp(`${k}=(\\d+)`)); return m ? Number(m[1]) : null; };
const log = (s) => { if (opts["--log-file"]) fs.appendFileSync(opts["--log-file"], s + "\n"); };
log("mock agy started");

const conv = opts["--conversation"] ?? `conv-${Math.random().toString(16).slice(2, 10)}`;
const answer = (response, extra = {}) => {
  process.stdout.write(JSON.stringify({ status: "SUCCESS", conversation_id: conv, response,
    usage: { input_tokens: val("tokens") ?? 1000, output_tokens: 10, total_tokens: (val("tokens") ?? 1000) + 10 }, ...extra }));
  process.exit(0);
};
const hang = () => {
  const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync("pids.json", JSON.stringify({ agy: process.pid, grandchild: g.pid }));
  setInterval(() => {}, 1000);
};

if (has("auth")) {
  const n = fs.existsSync("auth-count.txt") ? Number(fs.readFileSync("auth-count.txt", "utf8")) : 0;
  fs.writeFileSync("auth-count.txt", String(n + 1));
  if (n === 0) {
    log("E token refresh failed due to network error: TLS handshake timeout");
    process.stderr.write("Authentication required. Opening browser...\n");
    hang();
  } else answer("signed in on retry");
} else if (has("hang")) hang();
else if (has("empty")) process.exit(0);
else if (has("denied")) {
  process.stderr.write('jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n');
  answer("");
} else if (has("secret")) {
  process.stderr.write("debug: access_token=abcdef1234567890 Bearer abcdefghijklmnopqrstuvwxyz0123\n");
  answer("key ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxxxxxxxxx and sk-ant-api03-yyyyyyyyyyyyyyyyyyyyyyyy, password = hunter22",
    { error: { message: "proxy http://user:pa55word@proxy.local:8080 failed" } });
} else if (has("big=")) answer("x".repeat(val("big")));
else if (has("env")) answer(JSON.stringify(Object.keys(process.env)));
else if (has("args")) {
  const settings = opts["--settings"] ? JSON.parse(fs.readFileSync(opts["--settings"], "utf8")) : null;
  answer(JSON.stringify({ argv, settings, cwd: process.cwd() }));
} else if (has("sleep=")) setTimeout(() => answer("slept"), val("sleep"));
else answer(`ok: ${prompt.slice(0, 50)}`);
