// Conversation: an agent's conversation, readable, in a pane beside its terminal. Claude Code draws hc's
// messages (`<hc from="t7 review" reach="hc send t7 …">…</hc>`) as raw tags, and Herdr can't redraw what Claude
// draws; this pane reads the agent's transcript (Claude Code's session JSONL) and shows them as cards, the way
// Herdr Pilot's History view does on the phone.
//
// Opened from the Agents list's right-click menu (Conversation, a Claude agent on this computer) as a mod pane
// split to the right of the agent's terminal: props { terminal, file } (`file`: the transcript the Agents list
// knew, used only until the resume hook's note names one). Saved with its tab like any pane.
//
// What it reads: the resume hook's note for the terminal (~/.herdr/resume/<core>/<terminal>.session: the session
// id, then the transcript's path; a /clear writes a new one, and the pane starts over), then the transcript from
// where it stopped (`tail -c` from a byte offset; the first read takes its last FIRST_READ bytes). It writes and
// runs nothing else. It reads again every 1.5 s while the agent works and every 5 s otherwise, only while the
// window is visible and the terminal is still there.
//
// What it shows (convfacts.js): the person's own messages (Claude Code's tags taken out) on the right; hc's
// messages as cards (Report from, Task from with its Reply line, Needs an answer, Ended); background-task notes as
// one dim line; the agent's replies as Markdown (TextView.markdown, as ws-changes' markdownPreview draws it; only
// https links open); each run of tool calls between two messages folded into one dim line that unfolds to the
// calls and their output; "Working…" at the end while the agent works. Thinking and sub-agent lines are left out.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, run, theme, props, home, notify, checking, readTextFile, window } from "herdr";
import { exec } from "./posix.js";
import { parseSessionNote, okAddress, READ_SCRIPT, FIRST_READ, MAX_ITEMS, readFrom, itemsFrom, rowsOf, groupLine, hcHead, paneLabel, taskLine, atEnd, stamps, previewLink } from "./convfacts.js";

const MONO = "JetBrains Mono";
const BUSY_MS = 1500;
const QUIET_MS = 5000;

export default class Conversation extends View {
  init(_p, cx) {
    const p = props();
    this.terminal = okAddress(p?.terminal) ? p.terminal : null;
    this.hint = typeof p?.file === "string" ? p.file : null;
    this.session = null;
    this.file = null;
    this.offset = -1;
    this.partial = false;
    this.items = [];
    this.error = null;
    this.loaded = false;
    this.reading = false;
    this.open = new Set();    // unfolded groups, by key
    this.openTool = new Set(); // unfolded calls, by item number
    this.width = 480;
    this.scroll = ScrollHandle.new();
    this.lastRead = 0;
    if (checking() || !this.terminal) return;
    this.read(cx);
    this.naming = 0;
    cx.timer.every(BUSY_MS, (cx) => {
      if (this.naming < 3) this.nameSelf();
      if (window()?.visible === false || this.reading) return;
      if (!terminals().some((t) => t.address === this.terminal)) return;
      const due = this.status() === "working" ? BUSY_MS : QUIET_MS;
      if (Date.now() - this.lastRead >= due - 100) this.read(cx);
    });
  }

  // Herdr's header names a mod pane after its folder; a new Conversation pane names itself once, the only
  // one of its kind without a name (a name given later, or by hand, stays).
  nameSelf() {
    this.naming++;
    const mine = panes().filter((x) => x.mod === "ws-conversation" && !x.name);
    if (mine.length !== 1) return;
    run("pane.rename", { pane: mine[0].pane, name: paneLabel(this.terminal, agents(), terminals()) });
    this.naming = 3;
  }

  status() {
    // A sub-agent without a pane isn't in agents(); terminals() has its status as a word.
    return agents().find((a) => a.address === this.terminal)?.status ?? terminals().find((x) => x.address === this.terminal)?.status ?? null;
  }

  // The transcript the terminal's note names, else the one the Agents list knew.
  async where() {
    const h = home();
    for (const core of ["default"]) {
      const note = await readTextFile(`${h}/.herdr/resume/${core}/${this.terminal}.session`).catch(() => null);
      const s = note ? parseSessionNote(note, h) : null;
      if (s) return s;
    }
    const hint = this.hint ? parseSessionNote(`\n${this.hint}`, h) : null;
    return hint ? { id: null, file: hint.file } : null;
  }

  read(cx) {
    this.reading = true;
    this.lastRead = Date.now();
    cx.spawn(async (cx) => {
      try {
        const s = await this.where();
        if (!s) { this.error = "No conversation found for this terminal. It shows once its Claude Code session has started."; return; }
        if (s.file !== this.file || (s.id && this.session && s.id !== this.session)) {
          this.file = s.file; this.session = s.id; this.offset = -1; this.items = []; this.open.clear(); this.openTool.clear(); this.partial = false;
        }
        const r = await exec("sh", ["-c", READ_SCRIPT, "conversation", this.file, String(this.offset), String(FIRST_READ)], { timeout: 20000 });
        const got = r.code === 0 ? readFrom(r.stdout, this.offset) : null;
        if (!got) { this.error = "Couldn't read the conversation's transcript."; return; }
        this.error = null;
        if (got.reset) { this.items = []; this.open.clear(); this.openTool.clear(); }
        if (this.offset < 0 || got.reset) this.partial = got.partial;
        const atBottom = !this.loaded || this.atBottom();
        const fresh = itemsFrom(got.lines, this.items.length ? this.items[this.items.length - 1].i + 1 : 0);
        this.offset = got.next;
        if (fresh.length) {
          this.items = this.items.concat(fresh);
          if (this.items.length > MAX_ITEMS) { this.items = this.items.slice(this.items.length - MAX_ITEMS); this.partial = true; }
        }
        this.loaded = true;
        if (fresh.length && atBottom) this.stick = true;
      } catch (e) {
        this.error = `Couldn't read the conversation: ${String(e?.message ?? e).slice(0, 200)}`;
      } finally {
        this.reading = false;
        cx.notify();
      }
    });
  }

  atBottom() {
    try {
      return atEnd(this.scroll.offset().y, this.scroll.viewport_size().height, this.scroll.content_size().height);
    } catch {
      return true;
    }
  }

  close() {
    try { this.scroll.release(); } catch { /* gone */ }
  }

  render(cx) {
    const t = theme();
    const root = v_flex().id("conv-root").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change((size) => { this.width = size.width; });
    if (!this.terminal) return root.child(this.empty(t, "This pane has no terminal to follow."));
    if (!this.loaded) return root.child(this.error ? this.empty(t, this.error) : this.empty(t, "Reading the conversation…"));
    const { rows, results } = rowsOf(this.items);
    const times = stamps(this.items);
    const working = this.status() === "working";
    const list = [];
    if (this.partial) list.push(div().flex_none().text_size(11.5).text_color(t.dim).text_center().py(4).child("Earlier messages aren't shown here."));
    if (!rows.length) list.push(div().flex_none().text_size(12.5).text_color(t.dim).text_center().mt(24).child("Nothing in this conversation yet."));
    rows.forEach((row, n) => {
      if (row.tools) { list.push(this.group(t, row, results, working && n === rows.length - 1)); return; }
      const it = row.item;
      const stamp = times.get(it.i);
      if (stamp) list.push(div().flex_none().text_size(11).text_color(t.dim).text_center().mt(4).child(stamp));
      list.push(this.message(t, it));
    });
    if (working && !(rows.length && rows[rows.length - 1].tools)) {
      list.push(h_flex().flex_none().gap(8).items_center().py(4).px(2)
        .child(div().size(8).rounded_full().bg(t.working).flex_none())
        .child(div().text_size(12.5).text_color(t.muted).child("Working…")));
    }
    if (this.stick) {
      this.stick = false;
      this.scroll.scroll_to_item(list.length - 1);
    }
    return root
      .when(Boolean(this.error), (el) => el.child(div().flex_none().px(12).py(6).text_size(12).text_color(t.blocked).border_b_1().border_color(t.border).child(this.error)))
      .child(v_flex().id("conv-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(12).py(10).gap(6).children(list));
  }

  empty(t, text) {
    return div().flex_1().flex().items_center().justify_center().p(24).text_size(12.5).text_color(t.dim).text_center().child(text);
  }

  md(id, text) {
    return TextView.markdown(id, text).selectable(true).scrollable(false).on_link_click((url, cx) => {
      const l = previewLink(url);
      if (l.open) cx.open_url(l.open);
      else notify({ title: "Only https links open from the conversation", body: `This one starts with ${l.blocked}`, level: "info", timeout: 4000 });
    });
  }

  message(t, it) {
    const key = `${this.session ?? "s"}-${it.i}`;
    const wide = Math.max(220, this.width * 0.88);
    if (it.kind === "note") return div().flex_none().text_size(11.5).text_color(t.dim).text_center().py(4).child(`— ${it.text} —`);
    if (it.kind === "user") {
      return h_flex().flex_none().justify_end().my(2)
        .child(div().max_w(wide).px(12).py(8).rounded(10).bg(t.selected).text_size(13).whitespace_normal().child(it.text));
    }
    if (it.kind === "hc") {
      const h = hcHead(it);
      const tint = t[h.tint] ?? t.accent;
      return v_flex().flex_none().max_w(Math.max(220, this.width * 0.94)).gap(4).my(2).px(12).py(8).rounded(8).bg(t.surface).border_l_2().border_color(tint)
        .child(h_flex().gap(6).text_size(12).overflow_hidden()
          .child(div().flex_none().font_weight(700).text_color(tint).child(h.what))
          .child(div().min_w(0).truncate().font_medium().text_color(t.muted).child(h.who)))
        .child(div().text_size(13).child(this.md(`conv-md-${key}`, it.text)))
        .when(Boolean(it.reach), (el) => el.child(div().text_size(11.5).text_color(t.dim).truncate().child(`Reply: ${it.reach}`)));
    }
    if (it.kind === "task") {
      const l = taskLine(it);
      return div().flex_none().text_size(12).text_color(l.failed ? t.blocked : t.dim).py(2).px(4).truncate().child(`⚑ ${l.text}`);
    }
    return div().flex_none().px(2).py(2).child(this.md(`conv-md-${key}`, it.text));
  }

  group(t, row, results, live) {
    const open = this.open.has(row.key);
    const line = groupLine(row.tools, results);
    const head = h_flex().id(`conv-g-${row.key}`).flex_none().gap(6).items_center().py(3).px(4).rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(open ? "Hide the steps" : "Show the steps and their output")
      .on_click((_e, cx) => { if (open) this.open.delete(row.key); else this.open.add(row.key); cx.notify(); })
      .child(live
        ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
        : svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(h_flex().min_w(0).flex_1().gap(0).text_size(12.5).text_color(t.dim).overflow_hidden()
        .child(div().flex_none().child(line.count))
        .when(Boolean(line.failed), (el) => el.child(div().flex_none().text_color(t.blocked).child(` · ${line.failed}`)))
        .child(div().min_w(0).truncate().child(` · ${line.latest}`)));
    if (!open) return head;
    return v_flex().flex_none().gap(4)
      .child(head)
      .child(v_flex().gap(4).pl(18).children(row.tools.map((tool) => this.tool(t, tool, results.get(tool.id)))));
  }

  tool(t, tool, result) {
    const open = this.openTool.has(tool.i);
    const dot = !result ? t.working : result.error ? t.blocked : t.done;
    return v_flex().id(`conv-t-${tool.i}`).flex_none().px(10).py(6).rounded(6).bg(t.surface).border_1().border_color(t.border).cursor_pointer()
      .on_click((_e, cx) => { if (open) this.openTool.delete(tool.i); else this.openTool.add(tool.i); cx.notify(); })
      .child(h_flex().gap(6).items_center().overflow_hidden()
        .child(div().size(6).rounded_full().bg(dot).flex_none())
        .child(div().flex_none().text_size(12).font_weight(700).text_color(t.muted).child(String(tool.name ?? "")))
        .child(div().min_w(0).flex_1().text_size(12).font_family(MONO).text_color(t.dim).when(!open, (el) => el.truncate()).child(tool.summary)))
      .when(open, (el) => el.child(div().mt(6).text_size(11.5).font_family(MONO).text_color(result?.error ? t.blocked : t.muted).whitespace_normal()
        .child(result ? (result.text || "(no output)") : "Running…")));
  }
}
