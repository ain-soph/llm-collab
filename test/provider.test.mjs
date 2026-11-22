import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const provider = fileURLToPath(new URL("../src/provider.mjs", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "llm-collab-provider-"));
const fake = join(scratch, "fake-cli");
await writeFile(fake, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
await chmod(fake, 0o755);

test.after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function run(name, args, yolo, full = "0") {
  return execFileSync(process.execPath, [provider, name, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      BRIDGE_COLLABORATION_DIR: scratch,
      BRIDGE_LLM_COLLAB_CODEX: fake,
      BRIDGE_LLM_COLLAB_CLAUDE: fake,
      BRIDGE_LLM_COLLAB_AGY: fake,
      BRIDGE_CODEX_YOLO: yolo,
      BRIDGE_FULL_CONTROL: full,
    },
  }).trimEnd().split("\n");
}

const turn = ["exec", "--json", "--sandbox", "read-only", "--cd", "/work", "--config", "approval_policy=\"never\"",
  "--config", "sandbox_workspace_write.network_access=false", "prompt mentioning --sandbox"];
const resume = ["exec", "resume", "--json", "--config", "sandbox_mode=\"workspace-write\"", "--config",
  "approval_policy=\"never\"", "thread-1", "prompt"];

test("Codex turns bypass the sandbox and approvals when enabled", () => {
  assert.deepEqual(run("codex", turn, "1"), ["exec", "--dangerously-bypass-approvals-and-sandbox", "--json", "--cd", "/work",
    "--config", "sandbox_workspace_write.network_access=false", "prompt mentioning --sandbox"]);
  assert.deepEqual(run("codex", resume, "1"), ["exec", "resume", "--dangerously-bypass-approvals-and-sandbox", "--json",
    "thread-1", "prompt"]);
});

const claudeReview = ["-p", "--output-format", "stream-json", "--model", "m", "--allowedTools", "Read", "Glob", "Grep",
  "Bash(git status)", "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config", "/tmp/mcp.json", "--",
  "prompt with --allowedTools Bash(x) --permission-mode default"];
const claudeYolo = ["-p", "--model", "m", "--dangerously-skip-permissions", "--resume", "s1", "--", "prompt"];
const agyReview = ["--print", "--mode in the prompt --sandbox", "--print-timeout", "600s", "--mode", "plan", "--log-file", "/tmp/a.log",
  "--add-dir", "/work", "--sandbox", "--model", "m", "--settings", "{\"orchestrator\":{}}"];
const agyWork = ["--print", "prompt", "--mode", "accept-edits", "--add-dir", "/work", "--dangerously-skip-permissions",
  "--conversation", "c1"];

test("Arguments stay unchanged when disabled, and BRIDGE_CODEX_YOLO alone never rewrites other providers", () => {
  assert.deepEqual(run("codex", turn, "0"), turn);
  assert.deepEqual(run("claude", claudeReview, "1"), claudeReview);
  assert.deepEqual(run("antigravity", agyReview, "1"), agyReview);
});

test("Full control rewrites every provider's turn", () => {
  assert.deepEqual(run("codex", turn, "0", "1"), run("codex", turn, "1"));
  assert.deepEqual(run("claude", claudeReview, "0", "1"), ["-p", "--output-format", "stream-json", "--model", "m",
    "--strict-mcp-config", "--mcp-config", "/tmp/mcp.json", "--dangerously-skip-permissions", "--",
    "prompt with --allowedTools Bash(x) --permission-mode default"]);
  assert.deepEqual(run("claude", claudeYolo, "0", "1"), ["-p", "--model", "m", "--resume", "s1",
    "--dangerously-skip-permissions", "--", "prompt"]);
  assert.deepEqual(run("antigravity", agyReview, "0", "1"), ["--print", "--mode in the prompt --sandbox", "--print-timeout", "600s",
    "--mode", "plan", "--log-file", "/tmp/a.log", "--add-dir", "/work", "--model", "m", "--settings", "{\"orchestrator\":{}}",
    "--dangerously-skip-permissions"]);
  assert.deepEqual(run("antigravity", agyWork, "0", "1"), ["--print", "prompt", "--mode", "accept-edits", "--add-dir", "/work",
    "--conversation", "c1", "--dangerously-skip-permissions"]);
});

test("Full control leaves non-turn invocations alone", () => {
  assert.deepEqual(run("claude", ["--version"], "0", "1"), ["--version"]);
  assert.deepEqual(run("antigravity", ["--help"], "0", "1"), ["--help"]);
  assert.deepEqual(run("codex", ["--version"], "0", "1"), ["--version"]);
});
