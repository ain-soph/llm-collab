import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Runs the real server.mjs against a fake Bridge that logs the arguments it receives.
const fixture = fileURLToPath(new URL("../test-fixtures/fake-bridge", import.meta.url));
const serverPath = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "llm-collab-server-"));
const workspace = join(scratch, "ws");
execFileSync("git", ["init", "-q", workspace]);
const log = join(scratch, "bridge.log");
await writeFile(log, "");
const client = new Client({ name: "server-test", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  cwd: workspace,
  env: {
    ...process.env, NODE_BIN: process.execPath, BRIDGE_RUNTIME_ROOT: fixture, BRIDGE_DEFAULT_WORKSPACE: workspace,
    BRIDGE_WORKSPACE_ROOT: "/", BRIDGE_FULL_CONTROL: "1", BRIDGE_COLLABORATION_DIR: join(scratch, "state"),
    FAKE_BRIDGE_LOG: log, AGY_MODEL: "",
  },
  stderr: "ignore",
}));
test.after(async () => {
  await client.close();
  await rm(scratch, { recursive: true, force: true });
});

async function call(name, args) {
  await writeFile(log, "");
  const result = await client.callTool({ name, arguments: args });
  const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { result, calls, forwarded: calls.find(entry => entry.name === name)?.arguments ?? null };
}

test("tool schemas keep the verification fields with coordinator descriptions", async () => {
  const { tools } = await client.listTools();
  for (const name of ["start_collaboration", "continue_collaboration"]) {
    const properties = tools.find(tool => tool.name === name).inputSchema.properties;
    assert.match(properties.verificationCommands.description, /^Work mode only/);
    assert.deepEqual(properties.verificationCommands.items, { type: "string" });
    assert.match(properties.verificationRole.description, /^Work mode only/);
    assert.equal(properties.githubBuilder, undefined);
  }
});

test("start without verification fields forwards none and leaves the task unchanged", async () => {
  for (const agents of [["codex"], ["claude"], ["antigravity"]]) {
    for (const mode of ["work", "review"]) {
      const { result, forwarded } = await call("start_collaboration", { task: "Do it.", mode, agents });
      assert.ok(!result.isError, JSON.stringify(result));
      assert.equal("verificationCommands" in forwarded, false);
      assert.equal("verificationRole" in forwarded, false);
      assert.doesNotMatch(forwarded.task, /Verification commands/);
      assert.match(forwarded.task, /^Do it\.\n\nCoordinator priority/);
    }
  }
});

test("work start forwards commands and role for Codex and non-Codex writers", async () => {
  for (const agents of [["codex"], ["claude"], ["antigravity"], ["claude", "antigravity", "codex"]]) {
    const { result, forwarded } = await call("start_collaboration", {
      task: "Do it.", mode: "work", agents, verificationCommands: ["git log --oneline -1"], verificationRole: "quick",
      githubBuilder: { repository: "a/b" },
    });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.deepEqual(forwarded.verificationCommands, ["git log --oneline -1"]);
    assert.equal(forwarded.verificationRole, "quick");
    assert.equal(forwarded.githubBuilder, undefined);
    assert.equal(forwarded.permissionProfile, "yolo");
    assert.match(forwarded.task, /^Do it\.\n\nVerification commands \(Bridge records[^\n]*\n- git log --oneline -1\n\nCoordinator priority/);
  }
});

test("review start with verification fields is rejected before reaching Bridge", async () => {
  for (const args of [{ verificationCommands: ["npm test"] }, { verificationRole: "quick" }]) {
    const { result, calls } = await call("start_collaboration", { task: "Look.", mode: "review", agents: ["codex"], ...args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /only to work collaborations/);
    assert.equal(calls.length, 0);
  }
  // Mode defaults to review upstream, so an omitted mode is rejected too.
  const { result } = await call("start_collaboration", { task: "Look.", agents: ["claude"], verificationCommands: ["npm test"] });
  assert.equal(result.isError, true);
});

test("a command that would re-enter a roster provider is rejected up front", async () => {
  const { result, calls } = await call("start_collaboration", {
    task: "Do it.", mode: "work", agents: ["codex"], verificationCommands: ["codex exec hi"],
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /self-deadlock: codex exec hi/);
  assert.equal(calls.length, 0);
  const allowed = await call("start_collaboration", { task: "Do it.", mode: "work", agents: ["claude"], verificationCommands: ["codex exec hi"] });
  assert.ok(!allowed.result.isError);
});

test("continue forwards verification fields for a work collaboration only", async () => {
  const plain = await call("continue_collaboration", { collaborationId: "bridge-work", message: "Next." });
  assert.equal("verificationCommands" in plain.forwarded, false);
  assert.match(plain.forwarded.message, /^Next\.\n\nCoordinator priority/);
  assert.equal(plain.forwarded.permissionProfile, "yolo");

  const work = await call("continue_collaboration", { collaborationId: "bridge-work", message: "Next.", verificationCommands: ["npm test"] });
  assert.ok(!work.result.isError);
  assert.deepEqual(work.forwarded.verificationCommands, ["npm test"]);
  assert.match(work.forwarded.message, /^Next\.\n\nVerification commands[^\n]*\n- npm test\n\nCoordinator priority/);

  const reentry = await call("continue_collaboration", { collaborationId: "bridge-work", message: "Next.", verificationCommands: ["claude -p hi"] });
  assert.equal(reentry.result.isError, true);

  const review = await call("continue_collaboration", { collaborationId: "bridge-review", message: "Next.", verificationCommands: ["npm test"] });
  assert.equal(review.result.isError, true);
  assert.match(review.result.content[0].text, /only to work collaborations/);
  assert.equal(review.calls.some(entry => entry.name === "continue_collaboration"), false);
  const reviewPlain = await call("continue_collaboration", { collaborationId: "bridge-review", message: "Next." });
  assert.ok(!reviewPlain.result.isError);
  assert.equal(reviewPlain.forwarded.permissionProfile, undefined);
});

test("the role policy gives Codex an executor tier and a voting design tier (user decision 2026-12-13)", () => {
  const instructions = client.getInstructions();
  assert.match(instructions, /default executor tier \(gpt-6\.2-sol\) only writes low-complexity code/);
  assert.match(instructions, /design tier \(Codex Astra: gpt-6\.3-astra at xhigh, selected per collaboration with models\.codex and reasoningEffort\.codex\)/);
  assert.match(instructions, /may co-design test manifests, and votes/);
  assert.match(instructions, /Claude, Antigravity and Codex Astra first write independent proposals/);
  assert.match(instructions, /Settle performance disagreements with benchmark data, not votes\./);
  assert.doesNotMatch(instructions, /Codex does not vote/);
});

test("delegated tasks carry the same role policy", async () => {
  const { forwarded } = await call("start_collaboration", { task: "Design it.", mode: "review", agents: ["codex"] });
  assert.match(forwarded.task, /^Design it\./);
  assert.match(forwarded.task, /Codex has two tiers\./);
  assert.doesNotMatch(forwarded.task, /Codex does not vote/);
});
