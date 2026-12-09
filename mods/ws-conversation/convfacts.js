// convfacts.js: an agent's conversation read from its Claude Code transcript (the session JSONL), as items
// the Conversation pane draws. Ported from Herdr Pilot's server/lib/history.js (the phone's History view),
// so a message reads the same on both. No imports, so `node` can test it directly.
//
// Kinds: user (what the person typed), hc (a message hc typed in: a helper's report, a task, hc's own note),
// task (Claude Code's note that a background command or agent finished), assistant (Markdown), tool (a call),
// result (a call's output, by id), note (compaction). Thinking, sub-agent (sidechain) and meta lines are left out.

export const MAX_TEXT = 20000;
export const MAX_RESULT = 4000;
// How much of a transcript the first read takes from its end; what's before stays unread.
export const FIRST_READ = 1500000;
// How many items the pane keeps; older ones go (a long session would otherwise grow without end).
export const MAX_ITEMS = 1500;

const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

// The resume hook's note for a terminal (~/.herdr/resume/<core>/<terminal>.session): the session id, then the
// transcript's path. Only an absolute .jsonl path under home counts.
export function parseSessionNote(text, home) {
  const [id = "", file = ""] = String(text ?? "").split(/\r?\n/);
  const p = file.trim();
  if (!p || !p.startsWith("/") || !p.endsWith(".jsonl") || p.split("/").includes("..")) return null;
  if (home && !p.startsWith(`${String(home).replace(/\/+$/, "")}/`)) return null;
  return { id: id.trim(), file: p };
}

// A terminal's address as hc writes it (t7, t5b); a remote one (vps/t7) has no transcript here.
export const okAddress = (a) => /^t[0-9a-z]+$/i.test(String(a ?? ""));

// Text a person typed, without the tags Claude Code wraps around it.
export function cleanUserText(text) {
  let t = String(text);
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  t = t.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "");
  t = t.replace(/<command-message>[\s\S]*?<\/command-message>/g, "");
  t = t.replace(/<command-name>([\s\S]*?)<\/command-name>/g, (_, n) => n.trim());
  t = t.replace(/<command-args>([\s\S]*?)<\/command-args>/g, (_, a) => (a.trim() ? ` ${a.trim()}` : ""));
  t = t.replace(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/g, (_, o) => (o.trim() ? `\n${o.trim()}` : ""));
  return t.trim();
}

// What hc types into an agent: `<hc from="t7 review" reach="hc send t7 …">text</hc>`.
const HC_RE = /<hc from="([^"]*)"(?: reach="([^"]*)")?>([\s\S]*?)(?:<\/hc>|$)/g;
const TASK_RE = /<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/g;

export function hcEvent(text) {
  if (/^\S+ is blocked\b/.test(text)) return "blocked";
  if (/\bexited with\b/.test(text)) return "exited";
  return null;
}

const field = (body, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
  return m ? m[1].trim() : null;
};

// A person's message split into its own text, the hc messages and the task notes in it, in order.
export function userItems(text, time) {
  const out = [];
  const t = cleanUserText(text);
  if (!t) return out;
  const found = [
    ...[...t.matchAll(HC_RE)].map((m) => {
      const [address = "", ...name] = m[1].trim().split(/\s+/);
      const body = m[3].trim();
      return { at: m.index, len: m[0].length, item: {
        kind: "hc", from: address || null, name: name.join(" ") || null, reach: m[2] || null,
        event: hcEvent(body), text: cut(body, MAX_TEXT), time,
      } };
    }),
    ...[...t.matchAll(TASK_RE)].map((m) => {
      const detail = field(m[1], "result") ?? field(m[1], "event") ?? field(m[1], "note");
      return { at: m.index, len: m[0].length, item: {
        kind: "task", status: field(m[1], "status"), summary: cut(field(m[1], "summary") || "Background task", 600),
        detail: detail ? cut(detail, MAX_RESULT) : null, time,
      } };
    }),
  ].sort((a, b) => a.at - b.at);
  let at = 0;
  const own = (s) => {
    const v = s.trim();
    if (v) out.push({ kind: "user", text: cut(v, MAX_TEXT), time });
  };
  for (const f of found) {
    if (f.at < at) continue; // a tag quoted inside another one
    own(t.slice(at, f.at));
    out.push(f.item);
    at = f.at + f.len;
  }
  own(t.slice(at));
  return out;
}

// One line about a tool call: the command, file, pattern or address it acts on.
export function toolSummary(input) {
  if (!input || typeof input !== "object") return "";
  const pick = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query
    ?? input.description ?? input.prompt ?? input.skill ?? null;
  return cut(typeof pick === "string" ? pick : JSON.stringify(input), 600);
}

function resultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c && c.type === "text" ? c.text : c && c.type === "image" ? "[image]" : "")).filter(Boolean).join("\n");
}

// The items one transcript line adds.
export function itemsOf(entry) {
  if (!entry || typeof entry !== "object" || entry.isSidechain) return [];
  const time = entry.timestamp ? Date.parse(entry.timestamp) || null : null;
  const msg = entry.message;
  // A message typed while the agent was working, taken in mid-turn.
  if (entry.type === "attachment" && entry.attachment && entry.attachment.type === "queued_command") {
    const p = entry.attachment.prompt;
    return userItems(typeof p === "string" ? p : Array.isArray(p) ? resultText(p) : "", time);
  }
  if (entry.type === "user" && msg) {
    if (entry.isCompactSummary) return [{ kind: "note", text: "Context compacted", time }];
    const out = [];
    const parts = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
    for (const p of parts) {
      if (!p) continue;
      if (p.type === "tool_result") out.push({ kind: "result", id: p.tool_use_id, text: cut(resultText(p.content), MAX_RESULT), error: !!p.is_error, time });
      else if (p.type === "text" && !entry.isMeta) out.push(...userItems(p.text, time));
      else if (p.type === "image" && !entry.isMeta) out.push({ kind: "user", text: "[image]", time });
    }
    return out;
  }
  if (entry.type === "assistant" && msg && Array.isArray(msg.content)) {
    const out = [];
    for (const p of msg.content) {
      if (!p) continue;
      if (p.type === "text" && p.text && p.text.trim()) out.push({ kind: "assistant", text: cut(p.text.trim(), MAX_TEXT), time });
      else if (p.type === "tool_use") out.push({ kind: "tool", id: p.id, name: p.name, summary: toolSummary(p.input), time });
    }
    return out;
  }
  return [];
}

// A string's length in UTF-8 bytes: how far into the file the lines read so far reach.
export function utf8Len(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

// The shell script that reads a transcript from a byte offset: prints "<size> <start>", a line break, then the
// bytes from start to size. offset < 0 is a first read (the last `first` bytes); an offset past the end
// (the file was replaced) reads it again from its start.
export const READ_SCRIPT = 'f=$1; o=$2; n=$3; s=$(wc -c < "$f") || exit 1; s=$((s+0)); '
  + 'if [ "$o" -lt 0 ]; then if [ "$s" -gt "$n" ]; then o=$((s-n)); else o=0; fi; elif [ "$o" -gt "$s" ]; then o=0; fi; '
  + 'printf "%s %s\\n" "$s" "$o"; tail -c +$((o+1)) "$f" | head -c $((s-o))';

// That script's output as complete lines and where the next read starts. asked: the offset asked for (-1 a
// first read). A read that began inside the file other than where asked (a first read of a long transcript, or
// one replaced meanwhile: `reset`) starts inside a line, so its first line is dropped; a partial last line is
// left for the next read.
export function readFrom(stdout, asked) {
  const s = String(stdout ?? "");
  const nl = s.indexOf("\n");
  const head = /^(\d+) (\d+)$/.exec(nl < 0 ? "" : s.slice(0, nl));
  if (!head) return null;
  const size = Number(head[1]), start = Number(head[2]);
  const body = s.slice(nl + 1);
  const end = body.lastIndexOf("\n");
  const whole = end < 0 ? "" : body.slice(0, end + 1);
  const reset = asked >= 0 && start !== asked;
  const partial = start > 0 && (asked < 0 || reset);
  let lines = whole.split("\n");
  if (partial) lines = lines.slice(1);
  return { size, start, next: start + utf8Len(whole), lines: lines.filter((l) => l.trim()), reset, partial };
}

// Items from lines of JSON, each numbered on from `first`. A line that isn't JSON is skipped.
export function itemsFrom(lines, first = 0) {
  const out = [];
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    for (const it of itemsOf(entry)) out.push({ i: first + out.length, ...it });
  }
  return out;
}

// The rows the pane draws: messages as they are, each run of tool calls between two messages as one group;
// results go to their call (by id).
export function rowsOf(items) {
  const results = new Map();
  const rows = [];
  for (const it of items) {
    if (it.kind === "result") { results.set(it.id, it); continue; }
    if (it.kind === "tool") {
      const prev = rows[rows.length - 1];
      if (prev && prev.tools) prev.tools.push(it);
      else rows.push({ key: `g${it.i}`, tools: [it] });
    } else rows.push({ key: String(it.i), item: it });
  }
  return { rows, results };
}

// A folded group's line: "3 steps · 1 failed · Bash: npm test".
export function groupLine(tools, results) {
  const last = tools[tools.length - 1];
  const failed = tools.filter((t) => results.get(t.id)?.error).length;
  const first = String(last.summary ?? "").split("\n")[0];
  return {
    count: tools.length === 1 ? "1 step" : `${tools.length} steps`,
    failed: failed ? `${failed} failed` : null,
    latest: first ? `${last.name}: ${first}` : String(last.name ?? ""),
  };
}

// The pane's name in its header: "Conversation · <name>", the name being the terminal's own (hc's --name), else
// its pane's, else its tab's, else its address.
export function paneLabel(address, agentList, termList) {
  const a = (agentList ?? []).find((x) => x.address === address);
  const t = (termList ?? []).find((x) => x.address === address);
  const name = [t?.name, a?.pane_name, a?.tab_name].map((x) => String(x ?? "").trim()).find((x) => x && x.length <= 40);
  return `Conversation · ${name ?? address}`;
}

// An hc card's heading and the theme colour of its edge (a report's is green: ansi2, as `done` is blue in some themes).
export function hcHead(m) {
  const who = m.name ? `${m.name} · ${m.from}` : m.from ?? "hc";
  if (m.event === "blocked") return { what: "Needs an answer", who, tint: "blocked" };
  if (m.event === "exited") return { what: "Ended", who, tint: "dim" };
  if (m.reach) return { what: "Task from", who, tint: "accent" };
  return { what: "Report from", who, tint: "ansi2" };
}

// A background task's line: its summary, and its status when it didn't complete.
export function taskLine(it) {
  const failed = Boolean(it.status && it.status !== "completed");
  return { text: `${it.summary}${failed ? ` · ${it.status}` : ""}`, failed };
}

// Whether the list is at its end, from a scroll handle's numbers (gpui's rule, with some slack).
export const atEnd = (offsetY, viewH, contentH) => offsetY + viewH >= contentH - 24;

// HH:MM for a time stamp shown when more than 10 minutes passed since the last item shown.
export function stamps(items) {
  const m = new Map();
  let prev = null;
  for (const it of items) {
    if (it.kind === "result" || !it.time) continue;
    if (!prev || it.time - prev > 10 * 60 * 1000) {
      const d = new Date(it.time);
      m.set(it.i, `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`);
    }
    prev = it.time;
  }
  return m;
}

// Only https links open from a message; anything else is refused with its scheme (ws-changes/prdrafter.js'
// previewLink, the Markdown preview's rule).
export function previewLink(url) {
  const s = String(url ?? "").trim();
  if (/^https:\/\/[^\s"'`<>\\]+$/i.test(s) && s.length <= 2048) return { open: s };
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  return { blocked: m ? `${m[1].slice(0, 24).toLowerCase()}:` : s.startsWith("#") ? "#" : "other" };
}
