#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
  options: {
    config: { type: "string" },
    check: { type: "boolean", default: false },
    quota: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log("Usage: llm-collab [--config PATH] [--check | --quota]\n  --quota  print provider quotas and the scheduler chain decision as JSON, then exit");
  process.exit(0);
}

try {
  process.umask(0o077);
  const file = resolve(values.config ?? process.env.LLM_COLLAB_CONFIG ?? join(here, "config.json"));
  const directory = dirname(file);
  const config = JSON.parse(readFileSync(file, "utf8"));
  function directoryFromConfig(key, fallback) {
    const value = config[key] ?? fallback;
    if (typeof value !== "string" || !value.trim()) throw new Error(`Set ${key} in ${file}.`);
    return resolve(directory, value);
  }

  const runtime = realpathSync(directoryFromConfig("bridgeRoot"));
  const runtimeEntry = join(runtime, "src/collaboration-bridge.mjs");
  if (!existsSync(runtimeEntry) || !statSync(runtimeEntry).isFile()) {
    throw new Error("bridgeRoot must point to an installed local-agent-bridge checkout.");
  }
  const workspace = realpathSync(directoryFromConfig("workspace"));
  const state = directoryFromConfig("stateDirectory", "./.local/state");
  const workspacePath = execFileSync("git", ["-C", workspace, "rev-parse", "--show-toplevel"], {
    encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (realpathSync(workspacePath) !== workspace) throw new Error("workspace must be the root of a Git checkout.");
  try {
    execFileSync("git", ["-C", workspace, "remote", "get-url", "origin"], { stdio: "ignore", timeout: 5000 });
  } catch {
    throw new Error("workspace needs a configured origin. A local bare Git repository is sufficient.");
  }
  const providers = { claude: "claude", antigravity: "agy", codex: "codex", ...config.providers };
  for (const name of ["claude", "antigravity", "codex"]) {
    const value = providers[name];
    if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid executable for ${name}.`);
    if (!isAbsolute(value) && value.includes(sep)) providers[name] = resolve(directory, value);
  }

  // Rotation warning thresholds (src/rotation.mjs): cumulative tokens and continues of one collaboration; 0 disables.
  const rotation = {};
  for (const [key, name] of [["rotationTokens", "BRIDGE_ROTATION_TOKENS"], ["rotationContinues", "BRIDGE_ROTATION_CONTINUES"]]) {
    if (config[key] === undefined || config[key] === null) continue;
    if (!Number.isInteger(config[key]) || config[key] < 0) throw new Error(`${key} in ${file} must be a non-negative integer (0 disables).`);
    rotation[name] = String(config[key]);
  }

  // Scheduler chain (team_status.scheduler): a JSON file read on every call; see README.
  let schedulerConfig = "";
  if (config.scheduler != null) {
    if (typeof config.scheduler !== "string" || !config.scheduler.trim()) throw new Error(`scheduler in ${file} must be a file path.`);
    schedulerConfig = resolve(directory, config.scheduler);
    if (!existsSync(schedulerConfig)) throw new Error(`scheduler config ${schedulerConfig} does not exist.`);
  }

  if (values.check) {
    console.log("Configuration OK. External Bridge entry and Git workspace verified.");
    process.exit(0);
  }
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    NODE_BIN: process.execPath,
    BRIDGE_RUNTIME_ROOT: runtime,
    // Callers may pick any existing directory under workspaceRoot (default /); workspace is the default.
    BRIDGE_WORKSPACE_ROOT: directoryFromConfig("workspaceRoot", "/"),
    BRIDGE_DEFAULT_WORKSPACE: workspace,
    // Every provider (Claude Code, Antigravity, Codex) runs delegated review and work turns without
    // sandbox, approval prompts or tool allowlists unless fullControl is false. With fullControl false,
    // codexYolo (default true) still lifts Codex's sandbox alone.
    BRIDGE_FULL_CONTROL: config.fullControl === false ? "0" : "1",
    BRIDGE_CODEX_YOLO: config.codexYolo === false ? "0" : "1",
    // "claudeFable": "standing" records the user's standing authorization for Fable as an L3 participant: llm-collab
    // then sets Bridge's allowClaudeFable for collaborations whose Claude route is a Fable model. Anything else (or
    // absent) keeps Bridge's per-request opt-in.
    BRIDGE_CLAUDE_FABLE_AUTHORIZATION: config.claudeFable === "standing" ? "standing" : "",
    ...rotation,
    BRIDGE_COLLABORATION_DIR: state,
    BRIDGE_CODEX_HOME: join(state, "codex"),
    BRIDGE_LLM_COLLAB_PRODUCTION: config.productionRoot == null ? "" : directoryFromConfig("productionRoot"),
    BRIDGE_LLM_COLLAB_CLAUDE: providers.claude,
    BRIDGE_LLM_COLLAB_AGY: providers.antigravity,
    BRIDGE_LLM_COLLAB_CODEX: providers.codex,
    BRIDGE_LLM_COLLAB_SCHEDULER_CONFIG: schedulerConfig,
    AGENT_BRIDGE_KEEP_MODELS_WARM: "0",
    CODEX_BRIDGE_CODEX_BIN: join(here, "bin/codex"),
    CLAUDE_BIN: join(here, "bin/claude"),
    AGY_BIN: join(here, "bin/antigravity"),
  };
  const entry = values.quota ? "src/quota-cli.mjs" : "src/server.mjs";
  const child = spawn(process.execPath, [join(here, entry)], { cwd: workspace, env, stdio: values.quota ? ["ignore", "inherit", "inherit"] : "inherit" });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", error => { console.error(error.message); process.exitCode = 1; });
  child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
} catch (error) {
  console.error(`llm-collab: ${error.message}`);
  process.exitCode = 1;
}
