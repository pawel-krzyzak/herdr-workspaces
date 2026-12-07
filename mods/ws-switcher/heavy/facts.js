// Machine load, as plain data: the "machine" block of ~/.herdr/settings.jsonc read with its
// defaults, sizes, which shell commands count as heavy, and how one is wrapped for
// herdr-ws-heavy. No imports, so `node --test` can test it.

export const MODES = ["full", "light"];

// What each mode allows: heavy commands at once (slots), the memory one may take before it's
// killed (memory), and in light mode the caps on every agent's processes (cpu, sliceMemory: the
// user's app.slice, where Herdr's terminals run) and the niceness of heavy commands.
export const MACHINE_DEFAULTS = {
  mode: "full",
  full: { slots: 2, memory: "5G", nice: 0, cpu: null, sliceMemory: null },
  light: { slots: 1, memory: "3G", nice: 19, cpu: "300%", sliceMemory: "6G" },
  hook: true,
  heavy: null,
};

// The commands the hook hands to herdr-ws-heavy: tests, builds, bundlers, image builds. Each is
// matched at the start of the command or after `&&`, `||`, `;`, `|` or `(`, with an optional
// `env X=y`, `npx`, `nice …` or `time` before it.
export const HEAVY_DEFAULTS = [
  "jest", "vitest", "mocha", "playwright\\s+test", "cypress\\s+run",
  "(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test|build|e2e)(?::\\S*)?",
  "npm\\s+(?:t|ci)", "tsc\\s+(?:-b|--build)",
  "cargo\\s+(?:build|test|bench|clippy)", "go\\s+(?:build|test)",
  "make", "cmake\\s+--build", "ninja", "meson\\s+compile",
  "docker\\s+(?:build|buildx\\s+build)", "docker\\s+compose\\s+build", "docker-compose\\s+build",
  "mix\\s+(?:test|compile)", "gradle", "gradlew", "\\./gradlew", "mvn", "\\./mvnw",
  "pytest", "tox", "webpack", "vite\\s+build", "next\\s+build", "turbo\\s+run",
];

// "5G", "512M", "2g", "1.5G" -> bytes; null when it isn't a size.
export function parseSize(s) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?\s*$/i.exec(String(s ?? ""));
  if (!m) return null;
  const mult = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()];
  return Math.round(Number(m[1]) * mult);
}

export function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return "?";
  for (const [u, v] of [["T", 1024 ** 4], ["G", 1024 ** 3], ["M", 1024 ** 2], ["K", 1024]]) {
    if (bytes >= v) return `${+(bytes / v).toFixed(1)}${u}`;
  }
  return String(bytes);
}

// "300%" -> 300; null when it isn't a percent of one CPU.
export const parseCpu = (s) => {
  const m = /^\s*(\d+)\s*%\s*$/.exec(String(s ?? ""));
  return m ? Number(m[1]) : null;
};

const profile = (raw, base) => {
  const r = raw && typeof raw === "object" ? raw : {};
  const slots = Number.isInteger(r.slots) && r.slots >= 1 && r.slots <= 64 ? r.slots : base.slots;
  const memory = parseSize(r.memory) ? String(r.memory) : base.memory;
  const nice = Number.isInteger(r.nice) && r.nice >= 0 && r.nice <= 19 ? r.nice : base.nice;
  const cpu = r.cpu === null ? null : parseCpu(r.cpu) ? String(r.cpu) : base.cpu;
  const sliceMemory = r.sliceMemory === null ? null : parseSize(r.sliceMemory) ? String(r.sliceMemory) : base.sliceMemory;
  return { slots, memory, nice, cpu, sliceMemory };
};

// The "machine" block of the parsed settings file (any shape, or nothing) with every default
// filled in. `mode` is the saved mode (herdr-ws-heavy mode keeps it in its own file), else the
// block's, else full.
export function readMachine(raw, savedMode = null) {
  const m = raw && typeof raw === "object" && raw.machine && typeof raw.machine === "object" ? raw.machine : {};
  const mode = MODES.includes(savedMode) ? savedMode : MODES.includes(m.mode) ? m.mode : MACHINE_DEFAULTS.mode;
  const heavy = Array.isArray(m.heavy) && m.heavy.every((p) => typeof p === "string") ? m.heavy : HEAVY_DEFAULTS;
  return {
    mode,
    full: profile(m.full, MACHINE_DEFAULTS.full),
    light: profile(m.light, MACHINE_DEFAULTS.light),
    hook: m.hook !== false,
    heavy,
  };
}

// The JSONC text without comments and trailing commas, for JSON.parse.
export function stripJsonc(text) {
  let out = "", i = 0, s = String(text ?? "");
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      out += s.slice(i, j + 1); i = j + 1;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
    } else if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2); i = end < 0 ? s.length : end + 2;
    } else { out += c; i++; }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function parseMachineFile(text, savedMode = null) {
  let raw = null;
  try { raw = text && String(text).trim() ? JSON.parse(stripJsonc(text)) : null; } catch { raw = null; }
  return readMachine(raw, savedMode);
}

// One leading heavy command: start of the line or after a separator, an optional prefix
// (env assignments, `env`, `npx`, `time`, `nice [-n N]`), then the pattern as a whole word.
export function heavyMatcher(patterns = HEAVY_DEFAULTS) {
  const alt = patterns.map((p) => `(?:${p})`).join("|");
  const prefix = "(?:(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)|(?:env\\s+)|(?:npx\\s+)|(?:time\\s+)|(?:nice(?:\\s+-n\\s*-?\\d+)?\\s+))*";
  return new RegExp(`(?:^|[;&|(]\\s*|&&\\s*|\\|\\|\\s*)\\s*${prefix}(?:\\S*/)?(?:${alt})(?=$|[\\s;&|)])`);
}

// Already going through herdr-ws-heavy (by name or path).
export const isWrapped = (cmd) => /(^|[\s/;&|(])herdr-ws-heavy(\s|$)/.test(String(cmd));

// Shell functions and sourcing don't reach a `bash -c` child: a line that relies on them is left
// as it is (it still works, without the queue).
export const usesShellState = (cmd) => /(^|[\s;&|(])(nvm|source|mise|conda|pyenv|rbenv|asdf|alias)(\s|$)|(^|[;&|(]\s*)\.\s+\S/.test(String(cmd));

export function isHeavy(cmd, patterns = HEAVY_DEFAULTS) {
  const s = String(cmd ?? "");
  if (!s.trim() || isWrapped(s) || usesShellState(s)) return false;
  try { return heavyMatcher(patterns).test(s); } catch { return heavyMatcher(HEAVY_DEFAULTS).test(s); }
}

// A word for sh, in single quotes.
export const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The whole command line handed to herdr-ws-heavy in a bash child, so `cd x && npm test` and
// pipes stay as they were.
export function wrapCommand(cmd, bin = "herdr-ws-heavy", shell = "bash") {
  return `${shQuote(bin)} -- ${shell} -c ${shQuote(cmd)}`;
}

// What the PreToolUse hook prints for a Bash call: the input with its command wrapped, or null
// to leave it alone. It never decides the permission: Claude asks about the command as written.
export function hookAnswer(input, { patterns = HEAVY_DEFAULTS, bin = "herdr-ws-heavy", shell = "bash", on = true } = {}) {
  if (!on || !input || input.tool_name !== "Bash") return null;
  const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : null;
  if (!ti || typeof ti.command !== "string" || ti.run_in_background === true) return null;
  if (!isHeavy(ti.command, patterns)) return null;
  return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...ti, command: wrapCommand(ti.command, bin, shell) } } };
}

// A slot's label: what runs and where (home as ~).
export function slotLabel(name, cwd, home) {
  const where = home && String(cwd).startsWith(home) ? `~${String(cwd).slice(home.length)}` : String(cwd ?? "");
  return name ? `${name} (${where})` : where;
}

// The status line's words for a mode: what agents may do.
export function modeRules(mode, p) {
  return mode === "light"
    ? `light: other work on this computer comes first — at most ${p.slots} heavy command at a time, 1 helper agent, builds -j2, tests --maxWorkers=2`
    : `full: up to ${p.slots} heavy commands at a time, up to 2 helper agents`;
}

// ---- the queue's registry (~/.herdr/heavy/queue/<pid>.json) ----------------------------------

export const QUEUE_STATES = ["waiting", "running"];

// A queue entry as written: what runs, where, from which terminal, and since when. cmd is cut to 200.
export function queueEntry({ pid, name, cmd, cwd, terminal = null, agent = null, state = "waiting", since = Date.now(), startedAt = null }) {
  const c = String(cmd ?? "");
  return {
    pid: Number(pid) || 0, name: name ? String(name).slice(0, 80) : null, cmd: c.length > 200 ? `${c.slice(0, 199)}…` : c,
    cwd: String(cwd ?? ""), terminal: terminal || null, agent: agent || null,
    state: QUEUE_STATES.includes(state) ? state : "waiting", since: Number(since) || 0, startedAt: startedAt == null ? null : Number(startedAt),
  };
}

// Entries read from the folder (raw: parsed JSON or null for a file that didn't parse), split into
// running and waiting, oldest first; `stale` names the pids whose process is gone (or unreadable
// entries' pids), for the reader to remove. isAlive(pid) → boolean.
export function splitQueue(raw, isAlive) {
  const running = [], waiting = [], stale = [];
  for (const r of raw ?? []) {
    if (!r || typeof r !== "object" || !(Number(r.pid) > 0)) { if (r?.pid) stale.push(Number(r.pid)); continue; }
    const e = queueEntry(r);
    if (!isAlive(e.pid)) { stale.push(e.pid); continue; }
    (e.state === "running" ? running : waiting).push(e);
  }
  running.sort((a, b) => (a.startedAt ?? a.since) - (b.startedAt ?? b.since));
  waiting.sort((a, b) => a.since - b.since);
  return { running, waiting, stale };
}

// The queue in a few words, for the sidebar row and the status bar chip: "1/2 · 1 waiting", "" when idle.
export function queueWords(running, waiting, slots) {
  const parts = [];
  if (running > 0) parts.push(`${running}/${slots}`);
  if (waiting > 0) parts.push(`${waiting} waiting`);
  return parts.join(" · ");
}

// How long ago, short: 12s, 4m, 2h.
export function elapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}
