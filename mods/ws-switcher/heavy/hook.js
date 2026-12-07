// Claude's PreToolUse hook for Bash (herdr-ws-agent adds it): a heavy command (tests, a build)
// is handed to herdr-ws-heavy, so it waits for a slot and runs under the mode's memory cap. It only
// rewrites the command; it never answers the permission question, which Claude asks about the
// command as written. Anything it can't read is left alone.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMachineFile, hookAnswer } from "./facts.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.join(here, "..", "bin", "herdr-ws-heavy");

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  try {
    if (process.env.HERDR_WS_HEAVY_HOOK === "off") return;
    let text = null;
    try { text = fs.readFileSync(path.join(os.homedir(), ".herdr", "settings.jsonc"), "utf8"); } catch {}
    const m = parseMachineFile(text);
    const answer = hookAnswer(JSON.parse(input), { patterns: m.heavy, bin, shell: "bash", on: m.hook });
    if (answer) process.stdout.write(JSON.stringify(answer));
  } catch { /* leave the command as it is */ }
});
