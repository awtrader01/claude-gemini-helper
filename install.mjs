#!/usr/bin/env node
// One-step installer for claude-gemini-helper:
//   1. npm install for the MCP server
//   2. Gemini's work folder with task memory: GEMINI.md rules, JOURNAL.md, git init
//   3. the skills gemini-helper, gemini-on, gemini-off into Claude Code
//   4. the PreToolUse hook that keeps /gemini-off honest, merged into settings.json
//   5. the MCP server registered in Claude Code as "agy" (user scope)
//
//   node install.mjs [--work-root PATH] [--permissions safe|sandbox|auto-approve] [--force] [--skip-npm] [--skip-mcp]
//
// Safe to run again: it only adds what is missing. Existing files that differ are kept unless --force
// (then a .bak copy is saved first). Claude Code's folder is $CLAUDE_CONFIG_DIR or ~/.claude.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--work-root" || a === "--permissions") { if (!args[i + 1]) die(`${a} needs a value`); i++; continue; }
  if (!["--force", "--skip-npm", "--skip-mcp"].includes(a)) die(`unknown option ${a}\nusage: node install.mjs [--work-root PATH] [--permissions safe|sandbox|auto-approve] [--force] [--skip-npm] [--skip-mcp]`);
}
const FORCE = flag("--force");
const CFG = path.resolve(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"));
const ROOT = path.resolve(opt("--work-root") ?? process.env.AGY_WORK_ROOT ?? path.join(os.homedir(), "gemini-work"));
const SERVER = path.join(HERE, "server", "server.mjs");
const HOOK_MATCHER = "mcp__agy__agy_run";
const PERMISSIONS = opt("--permissions");
const todo = [];

function die(msg) { console.error(`error: ${msg}`); process.exit(1); }
if (PERMISSIONS && !["safe", "sandbox", "auto-approve"].includes(PERMISSIONS)) die("--permissions must be safe, sandbox or auto-approve");
// The work root is where Gemini may write: never the home folder itself, a folder holding it, or a drive root.
{
  const rel = path.relative(ROOT, path.resolve(os.homedir()));
  if (path.parse(ROOT).root === ROOT || rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) die(`work root ${ROOT} is too broad: use a folder of its own`);
}
// Windows runs npm and claude through cmd.exe: these characters would be expanded there or break the quoting.
if (process.platform === "win32" && /["%!^]/.test(ROOT + SERVER)) die('paths with " % ! ^ are not supported by this installer on Windows');
const log = (msg) => console.log(msg);
// On Windows npm and claude are .cmd shims, so they need a shell; quote arguments for it.
const WIN = process.platform === "win32";
const q = (a) => (WIN && /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const run = (cmd, argv, cwd) => (WIN
  ? spawnSync([cmd, ...argv].map(q).join(" "), { cwd, stdio: "pipe", encoding: "utf8", shell: true })
  : spawnSync(cmd, argv, { cwd, stdio: "pipe", encoding: "utf8" }));

// Copy src to dst; an existing different dst is kept unless --force (then backed up).
function place(src, dst) {
  const data = fs.readFileSync(src);
  if (fs.existsSync(dst)) {
    if (Buffer.compare(fs.readFileSync(dst), data) === 0) return "same";
    if (!FORCE) return "kept";
    fs.copyFileSync(dst, `${dst}.bak`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, data);
  return "written";
}

// 1. server dependencies
if (flag("--skip-npm")) log("1. npm ci: skipped");
else {
  // npm ci installs exactly the versions in package-lock.json, checked against their hashes; no dependency
  // needs an install script, so none is run
  const r = run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], path.join(HERE, "server"));
  if (r.status !== 0) die(`npm ci failed:\n${(r.stderr || r.stdout || String(r.error)).slice(-1500)}`);
  log("1. npm ci: done");
}

// 2. Gemini's work folder with task memory
fs.mkdirSync(ROOT, { recursive: true });
const rules = place(path.join(HERE, "gemini-work", "GEMINI.md"), path.join(ROOT, "GEMINI.md"));
const journal = path.join(ROOT, "JOURNAL.md");
if (!fs.existsSync(journal)) fs.writeFileSync(journal, "# Gemini work journal\n");
let gitNote = "git repo already there";
if (!fs.existsSync(path.join(ROOT, ".git"))) {
  const r = run("git", ["init", "-q"], ROOT);
  if (r.status === 0) gitNote = "git init done";
  else { gitNote = "git not found"; todo.push(`run "git init" in ${ROOT}: agy loads GEMINI.md only up to the git root`); }
}
log(`2. work folder ${ROOT}: GEMINI.md ${rules}, JOURNAL.md ok, ${gitNote}`);
if (rules === "kept") todo.push(`${path.join(ROOT, "GEMINI.md")} differs from this repo's version: compare them, or rerun with --force`);

// 3. skills
const skillsDir = path.join(HERE, "skills");
const placed = [];
for (const name of fs.readdirSync(skillsDir)) {
  const st = place(path.join(skillsDir, name, "SKILL.md"), path.join(CFG, "skills", name, "SKILL.md"));
  placed.push(`${name} ${st}`);
  if (st === "kept") todo.push(`skill ${name} in ${CFG} differs from this repo's version: rerun with --force to replace it`);
}
log(`3. skills in ${path.join(CFG, "skills")}: ${placed.join(", ")}`);

// 4. off-switch hook
const settingsPath = path.join(CFG, "settings.json");
let settings = {};
if (fs.existsSync(settingsPath)) {
  try { settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")); }
  catch (e) { die(`${settingsPath} is not valid JSON (${e.message}); fix it and run again`); }
}
const hookEntry = JSON.parse(fs.readFileSync(path.join(HERE, "hooks", "settings.hooks.json"), "utf8")).hooks.PreToolUse[0];
settings.hooks ??= {};
settings.hooks.PreToolUse ??= [];
if (settings.hooks.PreToolUse.some((h) => h?.matcher === HOOK_MATCHER)) log("4. hook: already in settings.json");
else {
  if (fs.existsSync(settingsPath)) fs.copyFileSync(settingsPath, `${settingsPath}.bak`);
  settings.hooks.PreToolUse.push(hookEntry);
  fs.mkdirSync(CFG, { recursive: true });
  // temp file + rename: a crash never leaves a half-written settings.json
  const tmp = `${settingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  fs.renameSync(tmp, settingsPath);
  log(`4. hook: added to ${settingsPath} (backup: settings.json.bak)`);
}

// 5. MCP server
// the name goes before -e: -e takes several values and would swallow it
const addArgs = ["mcp", "add", "--scope", "user", "agy"];
if (ROOT !== path.join(os.homedir(), "gemini-work")) addArgs.push("-e", `AGY_WORK_ROOT=${ROOT}`);
if (PERMISSIONS && PERMISSIONS !== "safe") addArgs.push("-e", `AGY_PERMISSIONS=${PERMISSIONS}`);
addArgs.push("--", "node", SERVER);
const manual = `claude ${addArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`;
if (flag("--skip-mcp")) { log("5. MCP server: skipped"); todo.push(`register the server: ${manual}`); }
else {
  const probe = run("claude", ["mcp", "get", "agy"]);
  if (probe.error || probe.status === null) { log("5. MCP server: the claude command was not found"); todo.push(`register the server: ${manual}`); }
  else if (probe.status === 0) log('5. MCP server: "agy" is already registered (remove it with "claude mcp remove agy" to re-add)');
  else {
    const r = run("claude", addArgs);
    if (r.status === 0) log('5. MCP server: registered as "agy"');
    else { log("5. MCP server: claude mcp add failed"); todo.push(`register the server: ${manual}\n   (${(r.stderr || r.stdout).trim().slice(0, 300)})`); }
  }
}

log("");
if (todo.length) { log("Left to do:"); for (const t of todo) log(` - ${t}`); log(""); }
log("Then restart Claude Code and ask it to send /usage to Gemini (costs no quota) to check the chain.");
