import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const provider = fileURLToPath(new URL("../src/provider.mjs", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "llm-collab-provider-"));
const fake = join(scratch, "fake-cli");
await writeFile(fake, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
await chmod(fake, 0o755);
// Fake `codex app-server --stdio`: echoes every JSON-RPC line it receives as {"echo": <line>}
// on stdout, records its pid, and exits on stdin EOF.
const fakeAppServer = join(scratch, "fake-app-server");
await writeFile(fakeAppServer, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(process.env.FAKE_PID_FILE, process.pid + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    process.stdout.write(JSON.stringify({ echo: JSON.parse(line) }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`.replace("#!/usr/bin/env node", "#!" + process.execPath));
await chmod(fakeAppServer, 0o755);
await writeFile(join(scratch, "package.json"), "{\"type\":\"commonjs\"}\n");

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

const appServer = ["app-server", "--stdio"];
const threadStart = { id: 1, method: "thread/start", params: { cwd: "/work", sandbox: "read-only", approvalPolicy: "on-request",
  config: { sandbox_mode: "read-only", approval_policy: "untrusted", "sandbox_workspace_write.network_access": false, "mcp_servers.x.enabled": true } } };
const threadResume = { id: 2, method: "thread/resume", params: { threadId: "thread-1", cwd: "/work", sandbox: "workspace-write", approvalPolicy: "never" } };
const turnStart = { id: 3, method: "turn/start", params: { threadId: "thread-1", input: [{ type: "text", text: "prompt mentioning sandbox read-only", text_elements: [] }] } };
const initialize = { id: 0, method: "initialize", params: { clientInfo: { name: "bridge", version: "1" } } };
const approvalReply = { id: 7, result: { decision: "decline" } };

// Run provider.mjs codex app-server --stdio over the fake, send JSON-RPC lines, close stdin,
// and return what Codex received plus the fake's pid.
function proxied(messages, yolo, full = "0", quota = null) {
  const pidFile = join(scratch, `pids-${Math.random().toString(16).slice(2)}`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [provider, "codex", ...appServer], {
      env: {
        PATH: process.env.PATH,
        BRIDGE_COLLABORATION_DIR: quota ?? scratch,
        BRIDGE_LLM_COLLAB_CODEX: fakeAppServer,
        BRIDGE_CODEX_YOLO: yolo,
        BRIDGE_FULL_CONTROL: full,
        FAKE_PID_FILE: pidFile,
        ...(quota ? { BRIDGE_RUNTIME_ROOT: join(quota, "runtime") } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", async code => {
      let pids = [];
      try { pids = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number); } catch {}
      resolve({ code, stderr, pids, received: stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line).echo) });
    });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.end();
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("Codex app-server turns run without a sandbox or approvals when enabled", async () => {
  const { code, received, pids } = await proxied([initialize, threadStart, threadResume, turnStart, approvalReply], "1");
  assert.equal(code, 0);
  assert.deepEqual(received[0], initialize);
  assert.deepEqual(received[1].params, { cwd: "/work", sandbox: "danger-full-access", approvalPolicy: "never",
    config: { "sandbox_workspace_write.network_access": false, "mcp_servers.x.enabled": true } });
  assert.deepEqual(received[2].params, { threadId: "thread-1", cwd: "/work", sandbox: "danger-full-access", approvalPolicy: "never" });
  assert.deepEqual(received[3].params, { ...turnStart.params, sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" });
  assert.deepEqual(received[4], approvalReply);
  assert.equal(pids.length, 1);
  assert.equal(alive(pids[0]), false, "the app-server outlives the provider wrapper");
});
const claudeReview = ["-p", "--output-format", "stream-json", "--model", "m", "--allowedTools", "Read", "Glob", "Grep",
  "Bash(git status)", "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config", "/tmp/mcp.json", "--",
  "prompt with --allowedTools Bash(x) --permission-mode default"];
const claudeYolo = ["-p", "--model", "m", "--dangerously-skip-permissions", "--resume", "s1", "--", "prompt"];
const agyReview = ["--print", "--mode in the prompt --sandbox", "--print-timeout", "600s", "--mode", "plan", "--log-file", "/tmp/a.log",
  "--add-dir", "/work", "--sandbox", "--model", "m", "--settings", "{\"orchestrator\":{}}"];
const agyWork = ["--print", "prompt", "--mode", "accept-edits", "--add-dir", "/work", "--dangerously-skip-permissions",
  "--conversation", "c1"];

test("Arguments stay unchanged when disabled, and BRIDGE_CODEX_YOLO alone never rewrites other providers", async () => {
  const { received } = await proxied([initialize, threadStart, threadResume, turnStart], "0");
  assert.deepEqual(received, [initialize, threadStart, threadResume, turnStart]);
  assert.deepEqual(run("claude", claudeReview, "1"), claudeReview);
  assert.deepEqual(run("antigravity", agyReview, "1"), agyReview);
});

test("Full control rewrites every provider's turn", async () => {
  assert.deepEqual((await proxied([threadStart, turnStart], "0", "1")).received, (await proxied([threadStart, turnStart], "1")).received);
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
  assert.deepEqual(run("codex", ["app-server", "--help"], "0", "1"), ["app-server", "--help"]);
});

test("A Codex app-server turn is refused at the 3% quota handoff before Codex starts", async () => {
  const quotaDirectory = join(scratch, "quota");
  // A fresh cached observation is used as is; the stub collectors are never called.
  await mkdir(join(quotaDirectory, "runtime", "src"), { recursive: true });
  await writeFile(join(quotaDirectory, "runtime", "src", "provider-quota.mjs"),
    "export async function collectCodexQuota() { throw new Error('not called'); }\nexport async function collectClaudeQuota() { throw new Error('not called'); }\n");
  await writeFile(join(quotaDirectory, "quota-codex.json"), JSON.stringify({ provider: "codex", status: "handoff", remainingPercent: 2, checkedAt: Date.now(), disabled: false }));
  const { code, stderr, pids } = await proxied([initialize], "1", "0", quotaDirectory);
  assert.equal(code, 1);
  assert.match(stderr, /Quota handoff: codex has 2% remaining/);
  assert.deepEqual(pids, []);
});

test("A SIGKILLed provider wrapper leaves no app-server behind", async () => {
  const pidFile = join(scratch, "pids-killed");
  const child = spawn(process.execPath, [provider, "codex", ...appServer], {
    env: { PATH: process.env.PATH, BRIDGE_COLLABORATION_DIR: scratch, BRIDGE_LLM_COLLAB_CODEX: fakeAppServer,
      BRIDGE_CODEX_YOLO: "1", BRIDGE_FULL_CONTROL: "0", FAKE_PID_FILE: pidFile },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.write(`${JSON.stringify(initialize)}\n`);
  await new Promise(resolve => child.stdout.once("data", resolve));
  const [pid] = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
  assert.equal(alive(pid), true);
  child.kill("SIGKILL");
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(alive(pid), false, "the app-server must exit when its stdin closes");
});
