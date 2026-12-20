import { once } from "node:events";
import { realpathSync } from "node:fs";
import { slot } from "../src/slot.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
await mkdir(join(scratch, "state"));
const workspace = join(scratch, "ws");
execFileSync("git", ["init", "-q", workspace]);
const log = join(scratch, "bridge.log");
await writeFile(log, "");
// gpu-lock status as the local-worker guard reads it (31000 MB of shared headroom beside the resident model)
const gpuStatus = join(scratch, "gpu-status.txt");
await writeFile(gpuStatus, "free (0 of 82032 MB reserved)\nqueue:\nresident: qwen4-35b-a3b 51000 MB; shared shares beside them at most 31000 MB in all while users are around (pool 82032 MB)\nllama-swap: placeholders 0 MB held\n");
const fakeGpuLock = join(scratch, "gpu-lock");
await writeFile(fakeGpuLock, `#!/bin/sh\ncat ${gpuStatus}\n`, { mode: 0o755 });
const runner = join(scratch, "stub");
await writeFile(runner, '#!/bin/sh\necho entered >> "$HOME/requests"\necho ready\nread input || exit 0\n', { mode: 0o755 });
const client = new Client({ name: "server-test", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  cwd: workspace,
  env: {
    ...process.env, HOME: scratch, NODE_BIN: process.execPath, BRIDGE_RUNTIME_ROOT: fixture, BRIDGE_DEFAULT_WORKSPACE: workspace,
    BRIDGE_WORKSPACE_ROOT: "/", BRIDGE_FULL_CONTROL: "1", BRIDGE_COLLABORATION_DIR: join(scratch, "state"),
    BRIDGE_LLM_COLLAB_AGY: "/usr/bin/false", LOCAL_WORKER_RUN: runner, FAKE_BRIDGE_LOG: log, AGY_MODEL: "", LOCAL_WORKER_GPU_LOCK: fakeGpuLock, BRIDGE_CLAUDE_FABLE_AUTHORIZATION: "standing",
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

test("Neon schedules medium workers and a high-effort review", () => {
  const instructions = client.getInstructions();
  for (const phrase of [
    "Each Claude main window (chat session) runs its own scheduler instance",
    "separate provider session, rules file, state ledger, watch list and inbox",
    "Windows never share schedulers or subtasks", "Never dispatch, continue or track another window's work",
    "The scheduler chain applies independently to each instance", "first entry of the ordered chain whose quota is above its reserve",
    "more than 20% left, keeping the last 20% for important multi-party discussions",
    "model claude-opus-5-5, effort high) while every Claude window has more than 10% left, keeping the last 10% for the user's chat windows",
    "GPT 6.3 Astra high (codex) above 5%, the last resort", "5 points more than the reserve", "schedulerExhausted",
    "read on every call", "neither codes nor researches",
    "never a short --wait-seconds, and never set VERA20K_BUILD_SLOTS=1", "Every Rust build, test, check or clippy goes through cargo_run",
    "Park only for long or unbounded waits", "continue_collaboration on it needs wakeReason",
    "Circuit breaker: after two consecutive blocked handoffs without a commit", "Astra medium handles implementation",
    'reasoningEffort:{codex:"medium"}', 'reasoningEffort:{claude:"medium"} without models.claude',
    'models:{claude:"claude-sonnet-5-5"}', 'reasoningEffort:{codex:"high",claude:"high"}',
    'models:{antigravity:"gemini-4-neon-high"}', "allowClaudeFable false", "record_decision",
    "One party implements, the others review", "performance disagreements with benchmarks",
  ]) assert.ok(instructions.includes(phrase), phrase);
  assert.doesNotMatch(instructions, /schedules all projects|L1 chores|at xhigh|only orchestrates/);
});

test("delegated tasks carry the same role policy", async () => {
  const { forwarded } = await call("start_collaboration", { task: "Design it.", mode: "review", agents: ["codex"] });
  assert.match(forwarded.task, /^Design it\./);
  assert.match(forwarded.task, /Delegated turns must never call llm-collab/);
  assert.match(forwarded.task, /本地 worker 全机最多同时 1 个；忙时自动转 Sonnet.*不能实现、调试、分析、验收、判断或投票.*Never dispatch Fable/);
  assert.ok(forwarded.task.includes(client.getInstructions().split("\n").find(line => line.startsWith("Roles ("))));
  assert.doesNotMatch(forwarded.task, /Codex has two tiers/);
});

test("the shared policy exempts the local worker from the Permissions, GPU and Waiting lines", async () => {
  const { forwarded } = await call("start_collaboration", { task: "Rename foo.", mode: "work", agents: ["local"] });
  assert.match(forwarded.task, /^Permissions \(user decision\): every provider except the local worker has full control/m);
  assert.match(forwarded.task, /^GPU: all GPU work .*\(Not for the local worker: see the local worker line\.\)$/m);
  assert.match(forwarded.task, /^Local worker \(provider local\): the GPU, Waiting and Permissions lines above do not apply to it\. It always runs in its kernel sandbox under its own contract, which takes precedence for it: .*never gpu-lock, llama-swap, model loading, timing or benchmarks/m);
});

test("local worker: a work lane gets Claude Sonnet on standby; review keeps the roster", async () => {
  const lane = await call("start_collaboration", { task: "Rename foo to bar and run pytest -q.", mode: "work", agents: ["local"] });
  assert.ok(!lane.result.isError, JSON.stringify(lane.result));
  assert.deepEqual(lane.forwarded.agents, ["local", "claude"]);
  assert.equal(lane.forwarded.writer, "local");
  assert.equal(lane.forwarded.startAgent, "local");
  assert.deepEqual(lane.forwarded.models, { claude: "claude-sonnet-5-5" });
  assert.deepEqual(lane.forwarded.reasoningEffort, { claude: "medium" });
  assert.equal("gpu" in lane.forwarded || "l1Fallback" in lane.forwarded, false);

  const kept = await call("start_collaboration", {
    task: "Do it.", mode: "work", agents: ["local", "claude"], models: { claude: "claude-opus-5-5", local: "qwen4-35b-a3b" },
    reasoningEffort: { claude: "high" },
  });
  assert.deepEqual(kept.forwarded.models, { claude: "claude-opus-5-5", local: "qwen4-35b-a3b" });
  assert.deepEqual(kept.forwarded.reasoningEffort, { claude: "high" });

  const strict = await call("start_collaboration", { task: "Do it.", mode: "work", agents: ["local"], l1Fallback: false });
  assert.deepEqual(strict.forwarded.agents, ["local"]);
  assert.equal(strict.forwarded.models, undefined);

  const otherWriter = await call("start_collaboration", { task: "Do it.", mode: "work", agents: ["claude", "local"] });
  assert.deepEqual(otherWriter.forwarded.agents, ["claude", "local"]);
  assert.equal(otherWriter.forwarded.writer, undefined);

  const review = await call("start_collaboration", { task: "Check the diff.", mode: "review", agents: ["local", "claude"], startAgent: "claude" });
  assert.ok(!review.result.isError, review.result.content?.[0]?.text);
  assert.deepEqual(review.forwarded.agents, ["local", "claude"]);
  assert.equal(review.forwarded.writer, undefined);

  const unknown = await call("start_collaboration", { task: "Do it.", agents: ["ollama"] });
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.result.content[0].text, /local worker \(local\)/);
});

test("local worker GPU guard: small declared shares pass, exclusive / oversized / long / llama-swap work goes to Claude Sonnet", async () => {
  const allowed = [
    { task: "Run python3 eval.py on the 2B model.\nGPU: 6000 MB, 20 min" },
    { task: "Run the eval.", gpu: { mb: 29000 } },
    { task: "No GPU here.\nGPU: none" },
    { task: "Run `gpu-share 4000 -- python3 eval.py` and save the output." },
    { task: 'Create probe.py with print("gpu-share ok"), then run gpu-share 1000 -- python3 probe.py\nGPU: 1000 MB, 1 min' },
    { task: "Lint it.", verificationCommands: ["gpu-lock status"] },
    // mentions are not commands (only command forms are refused)
    { task: "Fix the typo in docs/lsw-apply.md and in the lsw-apply log message; grep lsw-apply README.md for others." },
    { task: 'Make print("lsw-apply done") say "applied".' },
    { task: "Document the /upstream/<id> endpoint and /api/models/unload in docs/api.md." },
    { task: "After the llama-swap restart the log rotates; add a test for that parser." },
    { task: "Do it.", models: { local: "qwen4-35b-a3b" } },
  ];
  for (const extra of allowed) {
    const { result, calls } = await call("start_collaboration", { mode: "work", agents: ["local"], ...extra });
    assert.ok(!result.isError, `${JSON.stringify(extra)} -> ${result.content?.[0]?.text}`);
    assert.equal(calls.filter(entry => entry.name === "start_collaboration").length, 1);
  }
  const refused = [
    [{ task: "Benchmark decode speed.", gpu: { mb: "exclusive" } }, /declares an exclusive GPU need/],
    [{ task: "Measure tok/s.\nGPU: exclusive" }, /declares an exclusive GPU need/],
    [{ task: "Run the eval.", gpu: { mb: 40000 } }, /above the local worker's cap of 29999 MB/],
    [{ task: "Train it.", gpu: { mb: 8000, minutes: 240 } }, /longer than the local worker's 60-minute limit/],
    [{ task: "Run ~/llm-serving/bin/gpu-lock acquire bench all, then the benchmark." }, /exclusive gpu-lock share/],
    [{ task: "Run gpu-lock run bench --lease-min 30 -- python3 bench.py" }, /exclusive gpu-lock share/],
    [{ task: "Apply the config with lsw-apply qwen." }, /lsw-apply/],
    [{ task: "Run gpu-share all -- python3 bench.py" }, /gpu-share all \(exclusive\)/],
    [{ task: "Run gpu-share 35000 -- python3 big.py" }, /gpu-share 35000 MB, above the local worker's cap/],
    [{ task: "Unload it: curl -X POST $U/api/models/unload/qwen4-35b-a3b" }, /llama-swap pause\/resume\/unload/],
    [{ task: "Run the eval.", verificationCommands: ["gpu-lock run ev 40000 -- python3 ev.py"] }, /verification command `gpu-lock run ev 40000/],
    [{ task: "Then run lsw-apply." }, /lsw-apply/],
    [{ task: "cd ~/llm-serving && bin/lsw-apply --force" }, /lsw-apply/],
    [{ task: "Warm it: curl -s http://127.0.0.1:8080/upstream/hy4-flash/health" }, /loading a llama-swap model/],
    [{ task: "Restart llama-swap, then rerun." }, /restarting llama-swap/],
    [{ task: "brew services restart llama-swap" }, /restarting llama-swap/],
    // a non-resident worker model: its whole capacities.gpu as a --via-swap share, beyond the headroom
    [{ task: "Do it.", models: { local: "hy4-flash" } }, /models\.local "hy4-flash" is not resident in llama-swap \(resident: qwen4-35b-a3b\)/],
    [{ task: "Do it.", models: { local: "qwen4-35b-a3b-uncensored" } }, /whole llama-swap reservation/],
  ];
  for (const [extra, pattern] of refused) {
    const { result, calls } = await call("start_collaboration", { mode: "work", agents: ["local"], ...extra });
    assert.equal(result.isError, true, JSON.stringify(extra));
    assert.match(result.content[0].text, pattern);
    assert.match(result.content[0].text, /use Claude Sonnet instead: start_collaboration with agents \["claude"\], models\.claude "claude-sonnet-5-5"/);
    assert.equal(calls.length, 0);
  }
  // The guard applies only when the local worker is on the roster.
  const claude = await call("start_collaboration", { task: "Measure tok/s.\nGPU: exclusive", mode: "work", agents: ["claude"] });
  assert.ok(!claude.result.isError);
  // and on continuation of a local collaboration
  const next = await call("continue_collaboration", { collaborationId: "bridge-local", message: "Now run lsw-apply." });
  assert.equal(next.result.isError, true);
  assert.match(next.result.content[0].text, /lsw-apply/);
  const fine = await call("continue_collaboration", { collaborationId: "bridge-local", message: "Fix the lint errors." });
  assert.ok(!fine.result.isError);
  const swap = await call("continue_collaboration", { collaborationId: "bridge-local", message: "Again.", models: { local: "hy4-flash" } });
  assert.equal(swap.result.isError, true);
  assert.match(swap.result.content[0].text, /not resident in llama-swap/);
});

test("Fable under the standing authorization: allowClaudeFable only when Claude is routed to Fable, also on continuation", async () => {
  const fable = await call("start_collaboration", {
    task: "Design the fused kernel.", mode: "review", agents: ["claude", "antigravity", "codex"], startAgent: "claude",
    models: { claude: "claude-fable-5-2", codex: "gpt-6.3-astra" }, reasoningEffort: { claude: "high", codex: "xhigh" },
  });
  assert.equal(fable.forwarded.allowClaudeFable, true);
  const opus = await call("start_collaboration", { task: "Design it.", mode: "review", agents: ["claude", "codex"], startAgent: "claude" });
  assert.equal("allowClaudeFable" in opus.forwarded, false);
  const fallback = await call("start_collaboration", { task: "Design it.", mode: "review", agents: ["claude"], modelFallbacks: { claude: ["claude-fable-5-2"] } });
  assert.equal(fallback.forwarded.allowClaudeFable, true);
  const explicitOff = await call("start_collaboration", { task: "Design it.", mode: "review", agents: ["claude"], models: { claude: "claude-fable-5-2" }, allowClaudeFable: false });
  assert.equal(explicitOff.forwarded.allowClaudeFable, false);
  const resumed = await call("continue_collaboration", { collaborationId: "bridge-fable", message: "Review the others." });
  assert.equal(resumed.forwarded.allowClaudeFable, true);
  const plain = await call("continue_collaboration", { collaborationId: "bridge-review", message: "Next." });
  assert.equal("allowClaudeFable" in plain.forwarded, false);
});

test("busy work, strict, review and continue bypass FIFO and transfer in place", async () => {
  const owner = spawn(slot, [], { env: { ...process.env, HOME: scratch, BRIDGE_LLM_COLLAB_RUN: runner } });
  const closed = once(owner, "close");
  try {
    assert.equal(await Promise.race([once(owner.stdout, "data").then(() => true), closed.then(() => false)]), true);
    const status = (await client.callTool({ name: "team_status", arguments: {} })).structuredContent.executors[0];
    assert.equal(status.holder.pid, owner.pid);
    assert.equal(status.status, "unavailable");
    for (const args of [
      { mode: "work", models: { claude: "claude-opus-5-5" }, reasoningEffort: { claude: "high" } },
      { mode: "work", task: "slot fixture skip local probe" },
      { mode: "work", l1Fallback: false },
      { mode: "review" },
      { collaborationId: "bridge-local", message: "slot fixture" },
    ]) {
      const { result, forwarded } = args.message ? await call("continue_collaboration", args)
        : await call("start_collaboration", { task: "slot fixture", agents: ["local"], ...args });
      assert.ok(!result.isError, result.content[0].text);
      assert.equal(forwarded.allowClaudeFable, false);
      const { failure, turns: [turn] } = result.structuredContent;
      assert.match(failure.reason, /本地 worker 正忙/);
      assert.equal(failure.nextAgent, "claude");
      assert.equal(turn.workspace, realpathSync(workspace));
      assert.equal(turn.agent, "claude");
      assert.equal(turn.models.claude, "claude-sonnet-5-5");
      assert.equal(turn.reasoningEffort.claude, "medium");
      assert.deepEqual(turn.modelFallbacks.claude, []);
    }
    assert.equal(await readFile(join(scratch, "requests"), "utf8"), "entered\n");
  } finally {
    owner.kill("SIGKILL");
    await closed;
  }
  const status = (await client.callTool({ name: "team_status", arguments: {} })).structuredContent.executors[0];
  assert.equal(status.holder, undefined);
  const { result } = await call("continue_collaboration", { collaborationId: "bridge-local", message: "slot fixture" });
  assert.equal(result.structuredContent.turns[0].agent, "local");
});

test("get and continue warn to rotate past the token or continue threshold, without refusing", async () => {
  const light = await call("get_collaboration", { collaborationId: "bridge-light" });
  assert.ok(!light.result.isError);
  assert.equal(light.result.structuredContent.rotationAdvice, undefined);
  assert.doesNotMatch(light.result.content[0].text, /rotate/);
  // 2.9M + 0.1M = 3M cumulative tokens across providers: at the default threshold
  const heavy = await call("get_collaboration", { collaborationId: "bridge-heavy" });
  const advice = heavy.result.structuredContent.rotationAdvice;
  assert.equal(advice.rotate, true);
  assert.equal(advice.tokens, 3000000);
  assert.equal(advice.continues, 1);
  assert.deepEqual(advice.thresholds, { tokens: 3000000, continues: 3 });
  assert.match(heavy.result.content[0].text, /^WARNING rotate: start a new collaboration from the latest checkpoint instead of continuing \(cumulative 3,000,000 tokens >= 3,000,000\)\.$/);
  // two continues so far: get stays quiet; the third continue is forwarded and then warns
  const long = await call("get_collaboration", { collaborationId: "bridge-long" });
  assert.equal(long.result.structuredContent.rotationAdvice, undefined);
  const third = await call("continue_collaboration", { collaborationId: "bridge-long", message: "Next." });
  assert.ok(!third.result.isError);
  assert.equal(third.forwarded.collaborationId, "bridge-long");
  assert.equal(third.result.structuredContent.rotationAdvice.continues, 3);
  assert.match(third.result.content[0].text, /^WARNING rotate: .*\(3 continues >= 3\)\.$/);
  const continued = await call("continue_collaboration", { collaborationId: "bridge-light", message: "Next." });
  assert.equal(continued.result.structuredContent.rotationAdvice, undefined);
  // a continue result without usage or runSequence falls back to the status view
  const plain = await call("continue_collaboration", { collaborationId: "bridge-work", message: "Next." });
  assert.ok(!plain.result.isError);
  assert.equal(plain.result.structuredContent.rotationAdvice, undefined);
  assert.ok(plain.calls.some(entry => entry.name === "get_collaboration" && entry.arguments.collaborationId === "bridge-work"));
});

test("server instructions and delegated work share the test efficiency rules", async () => {
  const { forwarded } = await call("start_collaboration", { task: "Do it.", mode: "work", agents: ["codex"] });
  for (const text of [client.getInstructions(), forwarded.task]) {
    for (const phrase of [
      "Test efficiency (user decision 2026-12-20)", "2–4 build slots", "cargo_run --slot-only --",
      "only affected tests and corresponding mutants", "full suite once before acceptance",
      "same tree with the same arguments", "cache them by commit hash",
      "total test time, parallelism and reasons for reruns",
    ]) assert.ok(text.includes(phrase), phrase);
  }
});

test("server instructions and delegated work share the CPU parallelism rules", async () => {
  const { forwarded } = await call("start_collaboration", { task: "Do it.", mode: "work", agents: ["codex"] });
  for (const text of [client.getInstructions(), forwarded.task]) {
    for (const phrase of [
      "CPU parallelism (user decision", "to sim_run all at once", "never one by one",
      "test groups, probes and load-scale steps concurrently", "every free cargo_run slot",
      "only for a real data dependency, and state that reason", "wall time, job count and peak/average concurrency",
      "par-run -f jobs.txt", "exits nonzero if any job failed", "par-audit", "SERIAL verdict is not accepted as is",
    ]) assert.ok(text.includes(phrase), phrase);
  }
});

test("policy carries the 200k checkpoint, resource-park and review-budget rules into every task", async () => {
  const { forwarded } = await call("start_collaboration", { task: "Do it.", mode: "work", agents: ["codex"] });
  assert.doesNotMatch(forwarded.task, /300k/);
  assert.match(forwarded.task, /about 200k tokens or more writes that checkpoint/);
  assert.match(forwarded.task, /When your own context reaches about 200k tokens, write the checkpoint \(state, numbers, commits, running processes\/markers, next step\) and end the turn with the HANDOFF envelope; do not rely on auto-compaction\. The coordinator continues in a new collaboration from the checkpoint\./);
  assert.match(forwarded.task, /HANDOFF outcome "blocked", naming the blocker/);
  assert.match(forwarded.task, /dispatches no substitute busywork/);
  assert.match(forwarded.task, /once, and again only when the request's state changes/);
  assert.match(forwarded.task, /one review round per change/);
  const next = await call("continue_collaboration", { collaborationId: "bridge-work", message: "Next." });
  assert.match(next.forwarded.message, /Review budget/);
});
