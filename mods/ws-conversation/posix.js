// posix.js: Herdr's exec, with the POSIX tools found on Windows. The mods run `sh -c …`, `rm`,
// `mkdir` and the package's bin/ scripts; Windows has none of them on PATH, so there they run
// from Git for Windows (bin\sh.exe, which sets up Git's PATH and HOME, runs them all).
// Elsewhere, and on another machine (`on`), it's Herdr's exec as it is. In Herdr's WSL mode
// (Windows with `settings().wsl`) this computer's commands run in the distro, as on Linux: the
// app's folder (`appHome()`, a Windows path) is given to them as its Linux path, and in
// HERDR_APP_HOME, and `fs` (below) reaches the distro's files. Every mod that runs commands or uses
// fs has a copy of this file; the copies are kept the same.
import { exec as hostExec, window, appHome, settings, readTextFile, watchFolder as hostWatch } from "herdr";
import * as realFs from "fs/promises";

// Programs Git for Windows has in usr\bin that the mods call directly.
const TOOLS = new Set(["rm", "mkdir", "env", "sleep", "test", "head", "tail", "find", "mv", "cp", "ln", "chmod", "unlink", "cat", "ls", "grep", "sed", "awk", "tr", "touch", "date", "wc", "sort", "xargs", "stat", "readlink", "dirname", "basename", "printf", "kill"]);

let root = null;
// Git for Windows' folder: from `git --exec-path` (…/<mingw64|clangarm64>/libexec/git-core), else the default.
export function gitRoot() {
  root ??= hostExec("git", ["--exec-path"]).then((r) => {
    const m = (r.code === 0 ? r.stdout.trim() : "").replace(/\\/g, "/").match(/^(.*)\/[^/]+\/libexec\/git-core$/i);
    return m ? m[1] : "C:/Program Files/Git";
  }, () => "C:/Program Files/Git");
  return root;
}

// Herdr's WSL mode: the window is Windows, this computer's commands and files are the distro's.
export const inWsl = () => window()?.platform === "windows" && Boolean(settings()?.wsl);
// The system this computer's commands run on: "linux" in WSL mode, else the window's.
export const hostPlatform = () => (inWsl() ? "linux" : window()?.platform);
export const onWindows = () => hostPlatform() === "windows";

// appHome() as the distro sees it (wslpath, else /mnt/<drive>/…), and a rewrite of every
// mention of it in a command or argument (either slash, any drive case) to that path.
let linuxHome = null;
const fallbackHome = (h) => String(h).replace(/^([A-Za-z]):[\\/]?/, (_m, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, "/").replace(/\/+$/, "");
export function wslAppHome() {
  linuxHome ??= hostExec("wslpath", ["-u", appHome()]).then(
    (r) => (r.code === 0 && r.stdout.trim().startsWith("/") ? r.stdout.trim().replace(/\/+$/, "") : fallbackHome(appHome())),
    () => fallbackHome(appHome()));
  return linuxHome;
}
const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function toWslPaths(text, home, linux) {
  const parts = String(home).replace(/[\\/]+$/, "").split(/[\\/]+/);
  const re = new RegExp(parts.map(escapeRe).join("[\\\\/]+") + "((?:[\\\\/][^\\s'\"]*)?)", "gi");
  return String(text).replace(re, (_m, tail) => linux + tail.replace(/\\/g, "/"));
}

// Windows has no `trash` command: each `sh -c` script that names one gets a function that moves a
// path to the Recycle Bin with ws-switcher's herdr-ws-trash.ps1 (never a dialog: a file in use stays
// and `trash` fails, so the script's own fallback runs). The scripts' `command -v trash && trash "$p"`
// then reach the Recycle Bin, as macOS's trash reaches the Trash.
const trashFn = () => {
  const ps = `${appHome()}/mods/ws-switcher/bin/herdr-ws-trash.ps1`.replace(/\\/g, "/").replace(/'/g, "'\\''");
  return `trash() { [ -e "$1" ] || [ -L "$1" ] || return 1; powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '${ps}' "$(cygpath -w "$1")" >/dev/null 2>&1 && ! [ -e "$1" ]; }\n`;
};

export async function exec(cmd, args = [], opts) {
  if (!opts?.on && inWsl()) {
    const home = appHome(), linux = await wslAppHome();
    const fix = (a) => (typeof a === "string" ? toWslPaths(a, home, linux) : a);
    return hostExec("env", [`HERDR_APP_HOME=${linux}`, fix(cmd), ...args.map(fix)], opts);
  }
  if (opts?.on || !onWindows()) return hostExec(cmd, args, opts);
  const git = await gitRoot();
  if (cmd === "sh" || cmd === "bash") {
    if (args[0] === "-c" && typeof args[1] === "string" && /\btrash\b/.test(args[1])) args = ["-c", trashFn() + args[1], ...args.slice(2)];
    return hostExec(`${git}/bin/${cmd}.exe`, args, opts);
  }
  // Through Git's sh, so the tool sees Git's PATH too (`env … sh -c`, `find -exec`).
  if (TOOLS.has(cmd)) return hostExec(`${git}/bin/sh.exe`, ["-c", 'exec "$0" "$@"', cmd, ...args], opts);
  // A script by path with no extension (bin/herdr-ws-run), or a program found as …/node: Windows
  // can't start either by that name, sh's exec can (a #! line, or node.exe).
  const name = String(cmd).split(/[\\/]/).pop();
  if (name !== cmd && !name.includes(".")) return hostExec(`${git}/bin/sh.exe`, ["-c", 'exec "$0" "$@"', cmd, ...args], opts);
  return hostExec(cmd, args, opts);
}

// "fs/promises" for the mods. In Herdr's WSL mode the app's own fs is Windows': a Linux path is read
// against C:\Users\… (or refused), so there a Linux path goes through exec and readTextFile into the
// distro instead. Windows paths (a drive, UNC, appHome()) and every path elsewhere, the background
// runner included (it has no `wsl`), use the real module.
const winPath = (p) => /^[A-Za-z]:[\\/]/.test(String(p)) || /^[\\/]{2}/.test(String(p));
const native = (p) => !inWsl() || winPath(p);
const CODES = [["No such file", "ENOENT"], ["nonexistent", "ENOENT"], ["File exists", "EEXIST"], ["Not a directory", "ENOTDIR"], ["Is a directory", "EISDIR"],
  ["Permission denied", "EACCES"], ["Directory not empty", "ENOTEMPTY"]];
function fsError(op, path, text) {
  const code = CODES.find(([w]) => String(text).includes(w))?.[1] ?? "EIO";
  const e = new Error(`${code}: ${String(text).trim() || "failed"}, ${op} '${path}'`);
  e.code = code; e.errno = -1; e.syscall = op; e.path = path;
  return e;
}
async function sh(op, path, script, args = []) {
  const r = await hostExec("sh", ["-c", script, "fs", String(path), ...args]);
  if (r.code !== 0) throw fsError(op, path, r.stderr || r.stdout);
  return r.stdout;
}
const NOT_THERE = '[ -e "$1" ] || [ -L "$1" ] || { echo "No such file or directory" >&2; exit 1; }; ';
// A Dirent as Node's: a link is a link, not what it points at.
const dirent = (type, name) => ({ name, isDirectory: () => type === "d", isFile: () => type === "f", isSymbolicLink: () => type === "l" });
// Under 100 KB of UTF-8 a piece (one argument may hold 128 KB), a surrogate pair never cut.
function pieces(text) {
  const out = [];
  for (let i = 0; i < text.length;) {
    let j = Math.min(text.length, i + 25000);
    if (j < text.length && /[\uD800-\uDBFF]/.test(text[j - 1])) j--;
    out.push(text.slice(i, j)); i = j;
  }
  return out;
}
const asText = (data) => (typeof data === "string" ? data : new TextDecoder().decode(data));
const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
export const fs = {
  ...realFs,
  async readdir(path, opts) {
    if (native(path)) return realFs.readdir(path, opts);
    const out = await sh("scandir", path, NOT_THERE + '[ -d "$1" ] || { echo "Not a directory" >&2; exit 1; }; find "$1" -mindepth 1 -maxdepth 1 -printf "%y\\t%f\\0"');
    const ents = out.split("\0").filter(Boolean).map((x) => { const t = x.indexOf("\t"); return dirent(x.slice(0, t), x.slice(t + 1)); });
    return opts?.withFileTypes ? ents : ents.map((d) => d.name);
  },
  async exists(path) {
    if (native(path)) return realFs.exists(path);
    return (await hostExec("sh", ["-c", '[ -e "$1" ] || [ -L "$1" ]', "fs", String(path)])).code === 0;
  },
  async readFile(path, opts) {
    if (native(path)) return realFs.readFile(path, opts);
    const encoding = typeof opts === "string" ? opts : opts?.encoding;
    if (!encoding) return fromBase64((await sh("open", path, NOT_THERE + 'base64 -w0 -- "$1"')).trim());
    const text = await readTextFile(path).catch(() => null);
    if (text === null) throw fsError("open", path, "No such file or directory");
    return text;
  },
  async writeFile(path, data, opts) {
    if (native(path)) return realFs.writeFile(path, data, opts);
    // Whole or not at all: the pieces go into a file beside it, then it's moved over it.
    const tmp = `${path}.ws-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    try {
      await sh("open", tmp, ': > "$1"');
      const all = pieces(asText(data));
      for (let i = 0; i < all.length; i += 10) await sh("write", tmp, 'f=$1; shift; for c; do printf %s "$c" >> "$f" || exit 1; done', all.slice(i, i + 10));
      await sh("rename", tmp, 'mv -f -- "$1" "$2"', [String(path)]);
    } catch (e) {
      await hostExec("rm", ["-f", "--", tmp]).catch(() => {});
      throw e;
    }
  },
  async mkdir(path, opts) {
    if (native(path)) return realFs.mkdir(path, opts);
    await sh("mkdir", path, opts?.recursive ? 'mkdir -p -- "$1"' : 'mkdir -- "$1"');
  },
  async unlink(path) {
    if (native(path)) return realFs.unlink(path);
    await sh("unlink", path, NOT_THERE + '[ -d "$1" ] && ! [ -L "$1" ] && { echo "Is a directory" >&2; exit 1; }; rm -- "$1"');
  },
  async rmdir(path, opts) {
    if (native(path)) return realFs.rmdir(path, opts);
    await sh("rmdir", path, 'rmdir -- "$1"');
  },
};

// watchFolder for the mods. In Herdr's WSL mode a watch on a Linux path can stay quiet through changes
// (files written in the distro by a CLI), so it's raced against a WATCH_FALLBACK_MS wait: whichever
// comes first, the watch's paths or [path] (the root: read everything again, by watchFolder's own
// rule), marked as that wait's (watchFallback()): a reader reads again, but nothing may take it as a
// change (a files automation would fire every time). Its rejection passes through, so a caller's
// timer fallback still starts. Elsewhere, and for
// a Windows path, it's Herdr's watchFolder as it is. A mod has no setTimeout: the wait is `sleep` in
// the distro (only ever in WSL mode).
export const WATCH_FALLBACK_MS = 60000;
// Whether a batch is the wait's [root] (no change seen), not one the watch gave.
export const watchFallback = (paths) => Boolean(paths?.fallback);
// The race, with its wait handed in (delay(ms): a promise), so node can test it. Returns a FolderWatch:
// a promise with cancel(), which cancels the real watch and resolves [] (safe to call again).
export function raceWatch(real, path, ms, delay) {
  let done = false, settle = null;
  const out = new Promise((resolve, reject) => {
    settle = (v) => { if (!done) { done = true; resolve(v); } };
    real.then((v) => settle(v), (e) => { if (!done) { done = true; reject(e); } });
    delay(ms).then(() => {
      if (done) return;
      // The quiet watch is let go (a slot of Herdr's 64), then everything is read again.
      try { real.cancel?.(); } catch { /* gone */ }
      settle(Object.assign([path], { fallback: true }));
    }, () => { /* no wait: the watch alone */ });
  });
  out.cancel = () => { try { real.cancel?.(); } catch { /* gone */ } settle([]); };
  return out;
}
const sleep = (ms) => hostExec("sleep", [String(Math.ceil(ms / 1000))], { timeout: ms + 10000 });
export function watchFolder(path) {
  const real = hostWatch(path);
  if (!inWsl() || winPath(path)) return real;
  return raceWatch(real, path, WATCH_FALLBACK_MS, sleep);
}
