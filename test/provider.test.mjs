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

function run(name, args, yolo) {
  return execFileSync(process.execPath, [provider, name, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      BRIDGE_COLLABORATION_DIR: scratch,
      BRIDGE_LLM_COLLAB_CODEX: fake,
      BRIDGE_LLM_COLLAB_CLAUDE: fake,
      BRIDGE_CODEX_YOLO: yolo,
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

test("Codex arguments stay unchanged when disabled, and other providers are never rewritten", () => {
  assert.deepEqual(run("codex", turn, "0"), turn);
  const claude = ["-p", "--permission-mode", "default", "prompt"];
  assert.deepEqual(run("claude", claude, "1"), claude);
});
