// herdr-ws-heavy: runs a heavy command (tests, a build) so several agents can't sink the machine
// together. A queue lets at most N run at once, across every agent and terminal; where systemd
// runs this user's services (Linux, WSL with systemd), each one runs in a scope of its own with a
// memory cap, so only that command is killed when it goes over. The mode (full | light) is the
// person's: light also caps every agent's processes (the user's app.slice, where herdr-core's
// terminals run).
//
//   herdr-ws-heavy [--name NAME] -- <command...>   run it through the queue (exit code: the command's)
//   herdr-ws-heavy mode [full|light]               show or set the mode
//   herdr-ws-heavy status [--json]                 the mode, what runs, the caps, load and memory
//   herdr-ws-heavy apply                           apply the saved mode's caps again (Herdr does at start)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseMachineFile, formatSize, slotLabel, modeRules, MODES, queueEntry, splitQueue } from "./facts.js";

const HOME = os.homedir();
const DIR = path.join(HOME, ".herdr", "heavy");
const SLOTS = path.join(DIR, "slots");
const LOCK = path.join(SLOTS, ".lock");
const MODE_FILE = path.join(DIR, "mode");
const QUEUE = path.join(DIR, "queue");
const SETTINGS = path.join(HOME, ".herdr", "settings.jsonc");
const linux = process.platform === "linux";

const say = (s) => process.stderr.write(`herdr-ws-heavy: ${s}\n`);
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };
const savedMode = () => { const m = (read(MODE_FILE) ?? "").trim(); return MODES.includes(m) ? m : null; };
const machine = () => parseMachineFile(read(SETTINGS), savedMode());
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let systemdOk = null;
function systemd() {
  if (systemdOk !== null) return systemdOk;
  if (!linux || process.env.HERDR_WS_HEAVY_SYSTEMD === "off") return (systemdOk = false);
  const r = spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 5000 });
  const run = spawnSync("sh", ["-c", "command -v systemd-run"], { stdio: "ignore" });
  return (systemdOk = r.status === 0 && run.status === 0);
}
const appSlice = () => systemd() && spawnSync("systemctl", ["--user", "show", "app.slice", "-p", "LoadState", "--value"], { encoding: "utf8", timeout: 5000 }).stdout.trim() === "loaded";

// ---- the queue ----------------------------------------------------------------

// The slots held now: [{ dir, pid, name, cwd, at }], with stale ones (their process gone) removed.
function holders() {
  let names = [];
  try { names = fs.readdirSync(SLOTS).filter((n) => /^\d+$/.test(n)); } catch { return []; }
  const out = [];
  for (const n of names) {
    const dir = path.join(SLOTS, n);
    let info = null;
    try { info = JSON.parse(fs.readFileSync(path.join(dir, "info.json"), "utf8")); } catch { info = null; }
    // A slot being made has no info yet: give it a few seconds.
    if (!info) {
      let age = 0;
      try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch { continue; }
      if (age > 10000) fs.rmSync(dir, { recursive: true, force: true }); else out.push({ dir, pid: 0, name: "?", cwd: "", at: 0 });
      continue;
    }
    if (!alive(info.pid)) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
    out.push({ dir, ...info });
  }
  return out;
}

// The short lock around looking and taking, so two can't take the last slot together.
async function locked(fn) {
  fs.mkdirSync(SLOTS, { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(LOCK); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 10000) fs.rmSync(LOCK, { recursive: true, force: true }); } catch {}
      await sleep(50 + Math.random() * 100);
    }
  }
  try { return fn(); } finally { fs.rmSync(LOCK, { recursive: true, force: true }); }
}

async function takeSlot(name) {
  let told = null;
  for (;;) {
    const got = await locked(() => {
      const held = holders();
      const { slots } = machine()[machine().mode];
      if (held.length >= slots) return { held, slots };
      for (let i = 0; ; i++) {
        const dir = path.join(SLOTS, String(i));
        try { fs.mkdirSync(dir); } catch (e) { if (e.code === "EEXIST") continue; throw e; }
        fs.writeFileSync(path.join(dir, "info.json"), JSON.stringify({ pid: process.pid, name, cwd: process.cwd(), at: Date.now() }));
        return { dir };
      }
    });
    if (got.dir) {
      if (told) say(`got a heavy slot after ${Math.round((Date.now() - told.at) / 1000)} s`);
      return got.dir;
    }
    const words = got.held.map((h) => slotLabel(h.name, h.cwd, HOME)).join("; ");
    if (!told || told.words !== words) {
      say(`waiting for a heavy slot (${got.held.length} busy of ${got.slots}: ${words})`);
      told = { words, at: told?.at ?? Date.now() };
    }
    await sleep(1000);
  }
}

// ---- the queue's registry: who waits and who runs, for Herdr's screens ----------

const entryFile = () => path.join(QUEUE, `${process.pid}.json`);
function writeEntry(e) {
  try {
    fs.mkdirSync(QUEUE, { recursive: true });
    const tmp = `${entryFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(queueEntry(e)));
    fs.renameSync(tmp, entryFile());
  } catch { /* the queue still works without its registry */ }
}
const dropEntry = () => { try { fs.rmSync(entryFile(), { force: true }); } catch {} };

// The registry now: { running, waiting }, removing entries whose process is gone.
function queueNow() {
  let names = [];
  try { names = fs.readdirSync(QUEUE).filter((n) => /^\d+\.json$/.test(n)); } catch { return { running: [], waiting: [] }; }
  const raw = names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(QUEUE, n), "utf8")); } catch { return { pid: Number(n.split(".")[0]) }; } });
  const q = splitQueue(raw, alive);
  for (const pid of q.stale) try { fs.rmSync(path.join(QUEUE, `${pid}.json`), { force: true }); } catch {}
  return { running: q.running, waiting: q.waiting };
}

// ---- running ------------------------------------------------------------------

async function run(args) {
  let name = null;
  while (args.length && args[0] !== "--") {
    const a = args.shift();
    if (a === "--name") name = args.shift() ?? null;
    else if (a.startsWith("--name=")) name = a.slice(7);
    else { say(`unknown option ${a} (herdr-ws-heavy --help)`); return 2; }
  }
  if (args[0] === "--") args.shift();
  if (!args.length) { say("nothing to run: herdr-ws-heavy [--name NAME] -- <command...>"); return 2; }
  if (process.env.HERDR_WS_HEAVY_SLOT) return exec(args, null); // already inside one: no second slot
  name ??= args.join(" ").replace(/^(bash|sh) -c /, "").slice(0, 60);
  const m = machine(), p = m[m.mode];
  const entry = { pid: process.pid, name, cmd: args.join(" "), cwd: process.cwd(), terminal: process.env.HC_TERMINAL_ID ?? null,
    agent: process.env.CLAUDECODE ? "claude" : null, state: "waiting", since: Date.now() };
  writeEntry(entry);
  process.on("exit", dropEntry);
  const slot = await takeSlot(name);
  writeEntry({ ...entry, state: "running", startedAt: Date.now() });
  const release = () => { try { fs.rmSync(slot, { recursive: true, force: true }); } catch {} };
  process.on("exit", release);
  try { return await exec(args, p, slot); } finally { release(); dropEntry(); }
}

function exec(args, p, slot = null) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...(slot ? { HERDR_WS_HEAVY_SLOT: slot } : {}) };
    let cmd = args[0], argv = args.slice(1), unit = null;
    if (p && systemd()) {
      unit = `herdr-heavy-${process.pid}-${Date.now().toString(36)}`;
      argv = ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", `MemoryMax=${p.memory}`, "-p", "MemorySwapMax=0",
        ...(p.nice ? [`--nice=${p.nice}`] : []), ...(p.nice ? ["-p", "CPUWeight=20"] : []), "--", ...args];
      cmd = "systemd-run";
    } else if (p && p.nice && linux) {
      argv = ["-n", String(p.nice), ...args]; cmd = "nice";
    }
    const child = spawn(cmd, argv, { stdio: "inherit", env });
    const forward = (sig) => { try { child.kill(sig); } catch {} };
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => forward(sig));
    child.on("error", (e) => { say(`couldn't start ${args[0]}: ${e.message}`); resolve(127); });
    child.on("exit", (code, signal) => {
      let out = code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1);
      if (unit) {
        const r = spawnSync("systemctl", ["--user", "show", `${unit}.scope`, "-p", "Result", "--value"], { encoding: "utf8", timeout: 5000 });
        if (r.stdout.trim() === "oom-kill") {
          say(`killed: over the ${p.memory} memory cap of a heavy command (mode ${machine().mode}). Run less at once (fewer test workers, -j2) or ask the person to raise the cap.`);
          out = out || 137;
        }
        spawnSync("systemctl", ["--user", "reset-failed", `${unit}.scope`], { stdio: "ignore", timeout: 5000 });
      }
      resolve(out);
    });
  });
}

// ---- mode, caps, status -------------------------------------------------------

// Light mode's caps on every agent's processes (the user's app.slice); full takes them off.
function applyCaps(mode, quiet = false) {
  if (!appSlice()) { if (!quiet) say("no systemd user app.slice here: only the queue and each command's cap apply"); return false; }
  const p = machine()[mode];
  const props = mode === "light"
    ? [`CPUQuota=${p.cpu ?? ""}`, `MemoryHigh=${p.sliceMemory ?? "infinity"}`]
    : ["CPUQuota=", "MemoryHigh=infinity"];
  const r = spawnSync("systemctl", ["--user", "set-property", "--runtime", "app.slice", ...props], { encoding: "utf8", timeout: 10000 });
  if (r.status !== 0 && !quiet) say(`couldn't set app.slice's caps: ${(r.stderr || "").trim()}`);
  return r.status === 0;
}

function sliceCaps() {
  if (!appSlice()) return null;
  const r = spawnSync("systemctl", ["--user", "show", "app.slice", "-p", "CPUQuotaPerSecUSec", "-p", "MemoryHigh"], { encoding: "utf8", timeout: 5000 });
  const v = Object.fromEntries(r.stdout.trim().split("\n").map((l) => l.split("=")));
  const cpuS = v.CPUQuotaPerSecUSec;
  const cpu = !cpuS || cpuS === "infinity" ? null : `${Math.round(parseFloat(cpuS) * (cpuS.endsWith("ms") ? 0.1 : 100))}%`;
  const mem = !v.MemoryHigh || v.MemoryHigh === "infinity" ? null : formatSize(Number(v.MemoryHigh));
  return { cpu, memory: mem };
}

function memoryNow() {
  const mi = read("/proc/meminfo");
  const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(mi ?? "")?.[1] ?? NaN) * 1024;
  const total = mi ? kb("MemTotal") : os.totalmem(), avail = mi ? kb("MemAvailable") : os.freemem();
  return { total, available: avail, swapTotal: mi ? kb("SwapTotal") : null, swapFree: mi ? kb("SwapFree") : null };
}

function statusData() {
  const m = machine(), p = m[m.mode];
  return {
    mode: m.mode, rules: modeRules(m.mode, p), profile: p, profiles: { full: m.full, light: m.light },
    busy: holders().filter((h) => h.pid).map((h) => ({ name: h.name, cwd: h.cwd, pid: h.pid, since: h.at })),
    slots: p.slots, ...queueNow(), now: Date.now(),
    caps: sliceCaps(), perCommand: systemd() ? p.memory : null,
    load: os.loadavg().map((x) => +x.toFixed(2)), cpus: os.cpus().length, memory: memoryNow(),
  };
}

function status(json) {
  const s = statusData();
  if (json) { process.stdout.write(JSON.stringify(s) + "\n"); return 0; }
  const lines = [`Mode: ${s.rules}`];
  lines.push(`Heavy commands running: ${s.busy.length} of ${s.profile.slots}${s.busy.length ? ` — ${s.busy.map((b) => slotLabel(b.name, b.cwd, HOME)).join("; ")}` : ""}`);
  lines.push(`Each heavy command: ${s.perCommand ? `up to ${s.perCommand} of memory` : "no memory cap here (queue only)"}${s.profile.nice ? `, nice ${s.profile.nice}` : ""}`);
  if (s.caps) lines.push(`Every agent's processes: CPU ${s.caps.cpu ?? "no cap"}, memory ${s.caps.memory ?? "no cap"}`);
  lines.push(`Load: ${s.load.join(" ")} (${s.cpus} CPUs) · memory available ${formatSize(s.memory.available)} of ${formatSize(s.memory.total)}${s.memory.swapTotal ? ` · swap used ${formatSize(s.memory.swapTotal - s.memory.swapFree)} of ${formatSize(s.memory.swapTotal)}` : ""}`);
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

function setMode(mode) {
  if (!MODES.includes(mode)) { say(`no mode ${mode}: full or light`); return 2; }
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${MODE_FILE}.${process.pid}`;
  fs.writeFileSync(tmp, mode + "\n");
  fs.renameSync(tmp, MODE_FILE);
  applyCaps(mode);
  return status(false);
}

const HELP = `herdr-ws-heavy: run heavy commands (tests, builds) so agents can't sink the machine together.

  herdr-ws-heavy [--name NAME] -- <command...>   run it through the queue; exit code is the command's
  herdr-ws-heavy mode [full|light]               show or set the mode (the person's choice, not an agent's)
  herdr-ws-heavy status [--json]                 the mode, what runs, the caps, load and memory
  herdr-ws-heavy apply                           apply the saved mode's caps again

Settings: "machine" in ~/.herdr/settings.jsonc ({ "full": { "slots", "memory" }, "light": { "slots",
"memory", "nice", "cpu", "sliceMemory" }, "hook": true, "heavy": [regex…] }).`;

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { dropEntry(); if (!process.listenerCount(sig)) process.exit(128 + (os.constants.signals[sig] ?? 0)); });

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") { process.stdout.write(HELP + "\n"); return 0; }
  if (cmd === "status") return status(rest.includes("--json"));
  if (cmd === "mode") return rest[0] ? setMode(rest[0]) : (process.stdout.write(machine().mode + "\n"), 0);
  if (cmd === "apply") { applyCaps(machine().mode, true); return 0; }
  return run([cmd, ...rest]);
}

main().then((code) => process.exit(code), (e) => { say(String(e?.stack ?? e)); process.exit(1); });

