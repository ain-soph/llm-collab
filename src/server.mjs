import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { priority, teamStatus, voteOutcome, exportHandoff, latestHandoff, localWorkerStatus, quotaModelFamily } from "./team.mjs";
import { applyLocalLane, checkLocalGpuPolicy, L1_FALLBACK_EFFORT, L1_FALLBACK_MODEL } from "./local.mjs";
import { verificationArguments, verificationDescriptions, verificationFields, verificationNote } from "./verification.mjs";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const production = process.env.BRIDGE_LLM_COLLAB_PRODUCTION || null;
// Default (registered) workspace. A caller may pass any other existing directory; the upstream
// broker accepts it when it lies under BRIDGE_WORKSPACE_ROOT (set to / by the launcher).
const workspace = realpathSync(process.env.BRIDGE_DEFAULT_WORKSPACE || process.env.BRIDGE_WORKSPACE_ROOT);
// Full control (user decision 2026-11-21): every provider runs without sandbox, approvals or tool allowlists
// in review and work mode. Work mode uses the broker's yolo profile; the provider wrapper covers review mode.
const fullControl = process.env.BRIDGE_FULL_CONTROL === "1";
const codexYolo = fullControl || process.env.BRIDGE_CODEX_YOLO === "1";
const participants = priority;
// Providers a caller may select: the three coordinators plus the local worker (L1 executor; never a default).
const selectable = [...priority, "local"];
// Fable (claude-fable-5-2) as an equal L3 participant (user decision 2026-12-13): a standing authorization recorded in
// llm-collab.json ("claudeFable": "standing") replaces the per-request opt-in of the Bridge's Fable gate. The gate
// stays (Bridge's allowClaudeFable); llm-collab sets it for a collaboration only when its Claude route is a Fable
// model. Without the setting the old behaviour holds (the caller passes allowClaudeFable itself). Since 2026-12-19 the
// user does not use Fable at all: the deployment drops the setting and the Claude L3 seat is Opus; the feature stays.
const fableStanding = process.env.BRIDGE_CLAUDE_FABLE_AUTHORIZATION === "standing";
const forwarded = new Set([
  "start_collaboration", "get_collaboration", "list_collaborations",
  "continue_collaboration", "steer_collaboration", "cancel_collaboration", "record_decision",
  "acknowledge_handoff", "get_context_capsule", "record_native_chair_turn",
  "acknowledge_coordinator_wake", "archive_collaboration",
]);
const localFields = [
  "githubBuilder", "githubReview", "issueClaim", "issueTarget", "ciTracking",
  "workCommands", "worktree", "handoffPath",
  "browser", "permissionProfile", "deliveryProfile",
];
// llm-collab's own fields (never forwarded): the declared GPU need of a local-worker task, and the L1 fallback switch.
const ownFields = ["gpu", "l1Fallback"];
const command = process.env.NODE_BIN;
const upstream = new Client({ name: "llm-collab", version: "1.0.0" });
await upstream.connect(new StdioClientTransport({
  command,
  args: [join(process.env.BRIDGE_RUNTIME_ROOT, "src/collaboration-bridge.mjs")],
  cwd: workspace,
  env: { ...process.env },
}));

const statusTool = {
  name: "workspace_status",
  description: "Return a collaboration directory (default: the registered workspace), its Git state, and the recorded local production health status.",
  inputSchema: {
    type: "object",
    properties: {
      workspace: { type: "string", description: "Optional directory to inspect; absolute, or relative to the default workspace." },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

const checkpointTool = {
  name: "save_team_handoff",
  description: "Write a private handoff index, provider records, and any submitted subagent notes for the same collaboration ID before stopping work.",
  inputSchema: {
    type: "object",
    required: ["collaborationId", "summary", "next"],
    properties: {
      collaborationId: { type: "string" },
      summary: { type: "string", minLength: 1 },
      next: { type: "string", minLength: 1 },
      notes: { type: "array", items: {
        type: "object", required: ["name", "notes"],
        properties: { name: { type: "string" }, notes: { type: "string" } },
      } },
    },
  },
};

const voteTool = {
  name: "tally_team_vote",
  description: "Count one latest valid VOTE: JSON ballot per provider since afterTurn. A reversible technical option wins with two votes and a majority; the result and dissent are recorded.",
  inputSchema: {
    type: "object",
    required: ["collaborationId", "question", "options", "owner", "rollbackPath"],
    properties: {
      collaborationId: { type: "string" },
      afterTurn: { type: "integer", minimum: 0 },
      question: { type: "string", minLength: 1 },
      options: { type: "object", minProperties: 2, maxProperties: 10, additionalProperties: { type: "string" } },
      owner: { type: "string", minLength: 1 },
      rollbackPath: { type: "string", minLength: 1 },
    },
  },
};

const teamTool = {
  name: "team_status",
  description: "Read the 3% handoff threshold, quota observations, and coordinator priority order.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};

const policy = [
  "Coordinator priority: available Claude Code, then Antigravity, then Codex. The broker preserves the task below this role.",
  "At 3% remaining in any observed usage window, stop starting work. Ask your own active subagents to checkpoint their progress and send their own notes; write a combined summary including open checks, files, GPU lock/processes, and next step. Use save_team_handoff in the native coordinator. In delegated turns, emit the structured HANDOFF envelope so the controller receives it. Once safe to yield, another provider can continue the same collaboration.",
  "On a reversible technical disagreement, each provider should emit one line VOTE: followed by JSON containing choice (an agreed short option id) and reason. The coordinator uses tally_team_vote after the discussion. A tie or fewer than two agreeing votes triggers another bounded discussion or escalation. The user's explicit decisions and required publication or deployment authorization are fixed inputs.",
  "GPU: all GPU work (tests, benchmarks, loading models) must follow the gpu-lock rules in the AGENTS.md of the target repository or production directory: acquire the lock right before using the GPU and release it immediately afterwards. (Not for the local worker: see the local worker line.)",
  "Waiting (user decision): never wait on long jobs or the gpu-lock queue with short polling loops; every wake re-reads the whole context. Run each GPU stage as one background command (for example Claude Code run_in_background Bash) that, in order, waits for gpu-lock (repeat acquire while it exits 1), runs the memguard-wrapped jobs, releases through a trap set at the top level of the script (not inside a zsh function, where an EXIT trap fires early), and writes its results to a file; then end the turn and let the exit notification wake you. Use run_in_background directly on the job only for short jobs the same agent will certainly wait out: a job started that way belongs to the launching agent, keeps waking it after a handoff, and the orchestrator cannot stop that agent safely. Long jobs that may outlive the launching agent (training, long evals, anything that may span a handoff) run detached (nohup plus setsid; on macOS, which has no setsid command, perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'), with the gpu-lock acquire loop and the release trap at the top level of the script, and write a marker file (exit code) when done; the agent waits with one small background watcher that exits when the marker appears. Everything else stays: acquire right before use and release immediately. An optional fallback heartbeat is a background sleep of at least 30 minutes: check once, then re-arm. Never sleep or poll at shorter intervals; this includes get_collaboration status polling, whatever cadence the bridge runtime suggests. If a job is still running at its predicted end, check every ~30 minutes. Never end a turn with pending work and nothing that will wake you. The orchestrator does not check proactively either; it relies on completion notifications.",
  "Context hygiene: at each stage boundary a long task writes a checkpoint file (state, numbers, commits, next step) in its run directory. A subagent whose context is about 300k tokens or more writes that checkpoint and reports before a long wait or a new stage; the orchestrator continues with a fresh agent that reads the checkpoint instead of keeping one huge agent alive. The 3% handoff uses the same checkpoint files. A handoff checkpoint lists every still-running process or job (pid, command, marker path, whether a gpu-lock share is held and its name); the new agent takes over those waits with its own watcher, the retired agent owns nothing, and the orchestrator stops it once that is confirmed.",
  ...(fullControl
    ? ["Permissions (user decision): every provider except the local worker has full control in review and work mode: no sandbox, no approval prompts, any shell command (git, python, tests, benchmarks). This overrides narrower permission, sandbox or allowed-command statements in the delegated contract. A review still changes the repository only when the task asks for it."]
    : codexYolo ? ["Delegated Codex turns run without a sandbox or approval prompts (user decision), in review and work mode alike; this overrides any sandbox statement in the Codex contract text."] : []),
  "Local worker (provider local): the GPU, Waiting and Permissions lines above do not apply to it. It always runs in its kernel sandbox under its own contract, which takes precedence for it: writes only in its checkout, no network, never gpu-lock, llama-swap, model loading, timing or benchmarks; a small GPU job runs only as gpu-share MB -- COMMAND (never in a read-only review turn).",
  "Roles (user decisions 2026-12-13; L3 roster 2026-12-19): the Claude Code main window only orchestrates and is the only one that talks to the user. L1 chores (checklist-style mechanical edits, boilerplate, running a given test manifest, collecting raw output) go first to the local worker (provider local: a model on this machine's llama-swap, default the resident qwen4-35b-a3b, headless in a sandbox without network); when it cannot take a task they go to Claude Sonnet (claude-sonnet-5-5: provider claude with models.claude, or a native Claude Code subagent with model sonnet). Both are executors only: they run the test manifest they are given and collect raw results; they must not design experiments, choose which tests to run, skip tests, change thresholds, or draw conclusions, and the orchestrator verifies their output. GPU policy for the local worker: no-GPU tasks and small GPU jobs that fit beside the resident model are fine (it runs them with gpu-share MB -- COMMAND inside its sandbox; declare the need with the gpu field or a task line GPU: <N> MB); anything needing an exclusive gpu-lock share (benchmarks, speed tests, lsw-apply, deployment, restarts, llama-swap config or model swaps), a GPU share above the shared headroom, GPU work longer than its 60-minute limit, network or installs goes to Claude Sonnet. A work collaboration whose writer is local keeps Claude Sonnet on standby, which takes over the same checkout after a definite local failure. The local worker never votes. Hard technical problems (L3: custom kernel fusion, operator scheduling, hard optimization) have three equal participants from three model families: Claude Opus (provider claude without models.claude, so the configured claude-opus-5-5 at high effort; allowClaudeFable false), Antigravity (Neon planner + Hydrogen executor) and Codex Astra (gpt-6.3-astra at xhigh). Fable is not used in any discussion or collaboration (user decision 2026-12-19). Each participant writes an independent proposal, reviews the others' proposals and implementations (whoever writes, the others review), may co-design test manifests, and votes. The Claude seat is an Opus participant dispatched into the collaboration; it is a different role from the Claude Code main window. The main window (the orchestrator, also the native chair when it hosts the roundtable) does not propose or vote: it hosts, synthesizes the three proposals and reviews into the conclusion for the user, implements the decided design and verifies L1 output. A collaboration has one Claude seat with one ballot. Native chair receipts are not ballots. Antigravity, Codex Astra and the Opus L3 seat are used only for such hard technical work, never for chores. Settle performance disagreements with benchmark data, not votes.",
].join("\n");

const instructions = [
  policy,
  "Use list_collaborations to locate existing work by task ID, get_collaboration for plan and evidence (including latestHandoff), and continue_collaboration for a follow-up on that same ID.",
  "Use start_collaboration in review mode for a bounded discussion; for an L3 roundtable use agents claude, antigravity and codex without models.claude (the Claude seat is Opus; never Fable, allowClaudeFable false). Record the resulting plan and alternatives with record_decision.",
  "For an L1 chore, start a work collaboration with agents [\"local\"] (the local worker as writer; Claude Sonnet joins on standby automatically) and verify the result yourself; when the guard refuses it, use agents [\"claude\"] with models.claude claude-sonnet-5-5.",
  "For an authorized implementation, use work mode with the plan, acceptance checks and a stable resumeKey. Keep the other providers on the roster so a confirmed quota failure can transfer the task in place.",
  "start_collaboration accepts any existing directory as workspace (absolute, or relative to the default workspace); omit it for the registered workspace. The directory must be a Git repository; work mode without taskBranch writes in that checkout directly, and taskBranch makes a private clone under <workspace>/.bridge/writer-checkouts/.",
  "Use workspace_status (optionally with workspace) to find a checkout's Git state and the production directory.",
  "Perform any authorized production cutover from the original local client according to the serving AGENTS.md, using that deployment’s local operating procedures. Put the result and evidence paths in record_native_chair_turn or the handoff.",
].join("\n");
const server = new Server({ name: "llm-collab", version: "1.0.0" }, {
  capabilities: { tools: {} },
  instructions,
});

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const result = await upstream.listTools();
  const tools = result.tools.filter(tool => forwarded.has(tool.name)).map(tool => {
    const properties = Object.fromEntries(
      Object.entries(tool.inputSchema.properties || {}).filter(([key]) => !localFields.includes(key)),
    );
    // Verification fields are forwarded for work collaborations only (see verification.mjs).
    for (const key of verificationFields) {
      if (properties[key]) properties[key] = { ...properties[key], description: verificationDescriptions[key] };
    }
    if (["start_collaboration", "continue_collaboration"].includes(tool.name)) {
      properties.gpu = {
        type: "object",
        description: "Optional, for collaborations with the local worker (agents include local): the task's GPU need, { mb: <MB> | \"exclusive\", minutes: <M> } (0 MB = no GPU). The same can be a task line \"GPU: <N> MB[, <M> min]\" / \"GPU: exclusive\" / \"GPU: none\". Exclusive, more than the shared headroom beside the resident model, or more than 60 min is refused: use Claude Sonnet.",
        properties: { mb: { anyOf: [{ type: "integer", minimum: 0 }, { type: "string", enum: ["exclusive"] }] }, minutes: { type: "number", exclusiveMinimum: 0 } },
        additionalProperties: false,
      };
    }
    if (tool.name === "start_collaboration") {
      properties.l1Fallback = {
        type: "boolean",
        description: `Work mode with the local worker as writer (an L1 executor lane): append Claude on standby with models.claude ${L1_FALLBACK_MODEL} and reasoningEffort.claude ${L1_FALLBACK_EFFORT} unless set, so a definite local failure hands it the same checkout. Default true; false keeps the lane local-only.`,
      };
      properties.workspace = {
        type: "string",
        description: "Optional existing Git directory for this collaboration: absolute, or relative to the default workspace. Defaults to the registered collaboration workspace.",
      };
      properties.taskBranch = {
        type: "string",
        pattern: "^[a-z0-9][a-z0-9-]{0,59}$",
        description: "Optional name for a private Git checkout for a work task. Use different names for independent parallel tasks.",
      };
    }
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  });
  return { tools: [statusTool, teamTool, voteTool, checkpointTool, ...tools] };
});

function productionHealth() {
  try { return readFileSync(join(production, "logs/health/STATUS"), "utf8").trim(); }
  catch { return null; }
}

function workspaceFor(requested) {
  if (requested === undefined || requested === null || requested === "") return workspace;
  if (typeof requested !== "string") throw new Error("workspace must be a directory path.");
  const candidate = resolve(workspace, requested);
  let actual;
  try { actual = realpathSync(candidate); } catch { throw new Error(`Workspace does not exist: ${candidate}`); }
  if (!statSync(actual).isDirectory()) throw new Error(`Workspace is not a directory: ${actual}`);
  return actual;
}

function workspaceStatus(args = {}) {
  const directory = workspaceFor(args.workspace);
  const git = (...gitArgs) => {
    try {
      return execFileSync("git", ["-C", directory, ...gitArgs], {
        encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch { return null; }
  };
  const top = git("rev-parse", "--show-toplevel");
  return {
    workspace: directory,
    defaultWorkspace: workspace,
    gitRepository: top !== null,
    gitRoot: top,
    branch: top === null ? null : git("branch", "--show-current"),
    head: top === null ? null : git("rev-parse", "HEAD"),
    changes: top === null ? null : git("status", "--porcelain=v1"),
    production,
    health: production ? productionHealth() : null,
  };
}

// Bridge's own check for verification commands that would re-enter a provider's capacity pool
// (a turn running `codex ...` on Codex fails as a self-deadlock). Reused to reject them up front.
let reenteringCheck;
async function reentering() {
  if (reenteringCheck === undefined) {
    try {
      const module = await import(pathToFileURL(join(process.env.BRIDGE_RUNTIME_ROOT, "src/provider-concurrency.mjs")).href);
      const check = module.verificationCommandsReenteringPool;
      reenteringCheck = typeof check === "function"
        ? (provider, verificationCommands) => check({ provider, verificationCommands })
        : null;
    } catch { reenteringCheck = null; }
  }
  return reenteringCheck;
}

const isFable = value => quotaModelFamily(value) === "fable";
function routesClaudeToFable(models, modelFallbacks) {
  return isFable(models?.claude) || (Array.isArray(modelFallbacks?.claude) && modelFallbacks.claude.some(isFable));
}

// The local-worker GPU guard (src/local.mjs): headroom and resident models from a read-only gpu-lock status; unknown
// headroom -> only exclusive needs are refused here (the worker's gpu-share broker enforces the cap at run time).
// models.local must be a resident model (a non-resident one would take its whole capacities.gpu, beyond the headroom);
// the Bridge adapter also runs the worker with --resident-only, which refuses any other model at run time.
async function guardLocalTask({ text, verificationCommands, gpu, model }) {
  const status = await localWorkerStatus();
  const error = checkLocalGpuPolicy({
    text, verificationCommands: verificationCommands ?? [], gpu, model,
    headroomMb: Number.isFinite(status.headroomMb) ? status.headroomMb : null,
    residentModels: Array.isArray(status.residentModels) ? status.residentModels : null,
  });
  if (error) throw new Error(error);
}

async function localArguments(name, args) {
  if (name === "start_collaboration" && args.agents?.some(agent => !selectable.includes(agent))) {
    throw new Error("Select Codex, Claude, Antigravity or the local worker (local).");
  }
  if (["start_collaboration", "continue_collaboration"].includes(name) && args.gpu !== undefined && args.gpu !== null && typeof args.gpu !== "object") {
    throw new Error('gpu must be an object: { "mb": <MB> | "exclusive", "minutes": <M> }.');
  }
  const clean = Object.fromEntries(Object.entries(args).filter(([key]) => !localFields.includes(key) && !verificationFields.includes(key) && !ownFields.includes(key)));
  const verificationSupplied = verificationFields.some(key => args[key] !== undefined && args[key] !== null);
  let verification = { forward: {}, commands: [] };
  if (name === "start_collaboration") {
    const { taskBranch } = clean;
    delete clean.taskBranch;
    if (taskBranch !== undefined) {
      if (clean.mode !== "work" || typeof taskBranch !== "string" || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(taskBranch)) {
        throw new Error("taskBranch requires work mode and a lowercase name containing only letters, digits and hyphens.");
      }
      clean.worktree = { taskId: taskBranch, branch: `task/${taskBranch}` };
    }
    clean.workspace = workspaceFor(clean.workspace);
    clean.agents ??= participants;
    if (clean.agents.includes("local")) {
      await guardLocalTask({ text: args.task, verificationCommands: args.verificationCommands, gpu: args.gpu, model: clean.models?.local });
      Object.assign(clean, applyLocalLane(clean, { l1Fallback: args.l1Fallback !== false }));
    }
    if (fableStanding && clean.agents.includes("claude") && clean.allowClaudeFable === undefined
        && routesClaudeToFable(clean.models, clean.modelFallbacks)) {
      clean.allowClaudeFable = true;
    }
    // The upstream broker uses AGY_MODEL only for deny-rule checks and otherwise launches agy with its
    // own saved model, so pass it as the explicit Antigravity route unless the caller chose one.
    const agyModel = process.env.AGY_MODEL?.trim();
    if (agyModel && clean.agents.includes("antigravity") && !clean.models?.antigravity) {
      clean.models = { ...clean.models, antigravity: agyModel };
    }
    if (clean.mode !== "work" && !clean.startAgent && clean.agents.length > 1) {
      const { quotas } = await teamStatus();
      // the local worker never starts a review roundtable (quotas cover only the three coordinators)
      const eligible = quotas.filter(entry => clean.agents.includes(entry.provider));
      clean.startAgent = (eligible.find(entry => entry.status === "ready")
        ?? eligible.find(entry => entry.status === "unknown"))?.provider;
      if (!clean.startAgent) throw new Error("All selected providers are at the quota handoff threshold.");
    }
    clean.deliveryProfile = "local-only";
    if (clean.mode === "work") {
      clean.workProfile = "implement";
      clean.permissionProfile = fullControl ? "yolo" : "standard";
    }
    if (verificationSupplied) {
      verification = verificationArguments(args, { mode: clean.mode, providers: clean.agents, reentering: await reentering() });
    }
    Object.assign(clean, verification.forward);
  }
  if (name === "start_collaboration" && typeof clean.task === "string") {
    clean.task = [clean.task, verificationNote(verification.commands), policy].filter(Boolean).join("\n\n");
  }
  if (name === "continue_collaboration") {
    delete clean.workProfile;
    const current = fullControl || verificationSupplied || fableStanding || args.gpu || args.models?.local ? await collaborationSummary(clean.collaborationId) : null;
    if (current?.agents?.includes("local")) {
      await guardLocalTask({ text: args.message, verificationCommands: args.verificationCommands, gpu: args.gpu, model: clean.models?.local });
    }
    // Bridge resets Fable authorization on every continuation: re-grant it under the standing authorization when this
    // phase (or the stored collaboration) routes Claude to Fable.
    if (fableStanding && clean.allowClaudeFable === undefined) {
      const stored = routesClaudeToFable(clean.models, clean.modelFallbacks) ? null : await collaborationModels(clean.collaborationId);
      if (routesClaudeToFable(clean.models, clean.modelFallbacks) || routesClaudeToFable(stored?.models, stored?.modelFallbacks)) {
        clean.allowClaudeFable = true;
      }
    }
    // Full control also covers work collaborations started earlier with the standard/exact profile:
    // their stored profiles drive the provider contract text, so upgrade them on every continuation.
    if (fullControl && current?.mode === "work") {
      clean.workProfile = "implement";
      clean.permissionProfile = "yolo";
    }
    if (verificationSupplied) {
      verification = verificationArguments(args, {
        mode: current?.mode, providers: current?.agents?.length ? current.agents : participants, reentering: await reentering(),
      });
      Object.assign(clean, verification.forward);
    }
    if (typeof clean.message === "string") {
      clean.message = [clean.message, verificationNote(verification.commands), policy].filter(Boolean).join("\n\n");
    }
  }
  return clean;
}

function localResult(result) {
  return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
}

async function collaborationModels(id) {
  const result = await upstream.callTool({ name: "get_collaboration", arguments: { collaborationId: id, detail: "full", includeTurns: 1 } });
  return result.isError ? null : { models: result.structuredContent?.models, modelFallbacks: result.structuredContent?.modelFallbacks };
}

async function collaborationSummary(id) {
  const result = await upstream.callTool({ name: "get_collaboration", arguments: { collaborationId: id } });
  return result.isError ? null : result.structuredContent ?? null;
}

async function collaboration(id, afterTurn = 0) {
  const result = await upstream.callTool({
    name: "get_collaboration",
    arguments: { collaborationId: id, detail: "full", includeTurns: 50, afterTurn },
  });
  if (result.isError || !result.structuredContent) {
    throw new Error(result.content?.[0]?.text || "Could not load the collaboration.");
  }
  return result.structuredContent;
}

async function tally(args) {
  const options = args.options;
  if (!options || Object.keys(options).length < 2 || Object.keys(options).length > 10
      || Object.entries(options).some(([id, label]) => !/^[A-Za-z0-9_-]+$/.test(id) || typeof label !== "string" || !label.trim())) {
    throw new Error("Supply 2–10 options with short distinct IDs and labels.");
  }
  const view = await collaboration(args.collaborationId, args.afterTurn);
  if (["queued", "running", "recovering", "cancelling", "indeterminate"].includes(view.status)) {
    throw new Error("Wait for the discussion round to stop before counting ballots.");
  }
  const outcome = voteOutcome(view.turns, options);
  if (outcome.winner === null) return localResult({ ...outcome, action: "needs_discussion" });
  if (view.decisions?.some(decision => decision.question === args.question?.trim() && decision.action === "resolved")) {
    throw new Error("A decision has already been recorded for this question.");
  }
  const result = await upstream.callTool({
    name: "record_decision",
    arguments: {
      collaborationId: args.collaborationId, category: "reversible_technical",
      question: args.question, alternatives: Object.values(options), decision: options[outcome.winner],
      confidence: outcome.counts[outcome.winner] / outcome.votes.length,
      dissent: outcome.votes.filter(vote => vote.choice !== outcome.winner).map(vote => `${vote.voter} → ${vote.choice}: ${vote.reason}`),
      owner: args.owner, rollbackPath: args.rollbackPath,
    },
  });
  return result.isError ? result : localResult({ ...outcome, ...result.structuredContent });
}

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const args = params.arguments ?? {};
    if (params.name === statusTool.name) return localResult(workspaceStatus(args));
    if (params.name === teamTool.name) return localResult(await teamStatus());
    if (params.name === voteTool.name) return await tally(args);
    if (params.name === checkpointTool.name) {
      if (typeof args.summary !== "string" || !args.summary.trim() || typeof args.next !== "string" || !args.next.trim()) {
        throw new Error("Handoff progress and next step are required.");
      }
      if (args.notes && (!Array.isArray(args.notes) || args.notes.length > 50 ||
          args.notes.some(note => typeof note?.name !== "string" || typeof note?.notes !== "string"))) {
        throw new Error("Handoff notes must contain a name and text for each subagent.");
      }
      return localResult(await exportHandoff(await collaboration(args.collaborationId), args));
    }
    if (!forwarded.has(params.name)) throw new Error("Unknown local collaboration tool.");
    const result = await upstream.callTool({
      name: params.name, arguments: await localArguments(params.name, args),
    });
    if (params.name === "get_collaboration" && result.structuredContent && !result.isError) {
      const handoff = await latestHandoff(args.collaborationId);
      if (handoff) return localResult({ ...result.structuredContent, latestHandoff: handoff });
    }
    return result;
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
process.stdin.on("end", () => upstream.close().catch(() => {}));
