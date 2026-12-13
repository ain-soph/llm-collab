import { spawn } from "node:child_process";
import { providerPaths, quotaFor, quotaModelFamily, rememberAntigravitySuccess } from "./team.mjs";

const [provider, ...args] = process.argv.slice(2);
const command = providerPaths[provider];
if (!command) throw new Error("Unknown bridge provider.");
// Bridge runs each delegated Codex turn in its own `codex app-server --stdio` (JSON-RPC) process.
const isTurn = provider === "codex"
  ? args[0] === "app-server" && args.includes("--stdio") && !args.includes("--help")
  : (args.includes("-p") || args.includes("--print")) && !args.includes("--help");
// A Claude turn on a model with its own usage window (Fable: "Current week (Fable)") is gated by that window as well
// as the general ones, so an exhausted Fable week stops Fable turns without stopping Opus or Sonnet turns.
function claudeModelArgument(argv) {
  const split = argv.indexOf("--");
  const flags = split < 0 ? argv : argv.slice(0, split);
  for (let index = 0; index < flags.length; index += 1) {
    if (flags[index] === "--model") return flags[index + 1] ?? null;
    if (flags[index].startsWith("--model=")) return flags[index].slice(8);
  }
  return null;
}
const turnModel = provider === "claude" ? quotaModelFamily(claudeModelArgument(args)) : null;
if (isTurn) {
  const quota = await quotaFor(provider, turnModel ? { model: turnModel } : {});
  const iso = ms => new Date(ms).toISOString();
  const lastReading = quota.source === "last-reading"
    ? ` (latest probe failed: ${quota.error || "unknown error"}; using the last successful reading from ${iso(quota.readingAt)}, current until ${iso(quota.validUntil)})`
    : "";
  const log = text => new Promise(resolve => process.stderr.write(`${text}\n`, resolve));
  const who = turnModel ? `${provider} (${turnModel}: its own window and the general ones)` : provider;
  if (quota.status === "handoff") {
    await log(`Quota handoff: ${who} has ${quota.remainingPercent}% remaining${lastReading}. Do not start another turn.`);
    process.exit(1);
  }
  if (quota.status === "unknown") {
    await log(`Quota unknown: ${who} (${quota.unknownReason || quota.error || "no reading"}). Starting the turn; unknown quota is not proof of eligibility.`);
  } else if (lastReading) {
    await log(`Quota ${quota.status}: ${who} has ${quota.remainingPercent}% remaining${lastReading}.`);
  }
}
// User decision (2026-11-21): every delegated turn (Claude, Codex, Antigravity; review and work) runs with
// full control: no sandbox, no approval prompts, no tool allowlist. BRIDGE_FULL_CONTROL=1 enables it for all
// providers; BRIDGE_CODEX_YOLO=1 alone enables it for Codex only.
// Codex settings travel in the app-server protocol, not on the command line, so full control
// rewrites the client's JSON-RPC requests on their way to Codex: every thread opens with
// sandbox danger-full-access and approval policy never (the effect of exec's
// --dangerously-bypass-approvals-and-sandbox), the broker's sandbox_mode/approval_policy config
// overrides are dropped, and every turn keeps that policy. Everything else passes through.
const codexThreadMethods = new Set(["thread/start", "thread/resume", "thread/fork"]);
function codexFullControlMessage(message) {
  if (!message || typeof message !== "object" || typeof message.method !== "string") return message;
  if (codexThreadMethods.has(message.method)) {
    const params = { ...(message.params ?? {}), sandbox: "danger-full-access", approvalPolicy: "never" };
    if (params.config && typeof params.config === "object") {
      params.config = Object.fromEntries(Object.entries(params.config).filter(([key]) => key !== "sandbox_mode" && key !== "approval_policy"));
    }
    return { ...message, params };
  }
  if (message.method === "turn/start") {
    return { ...message, params: { ...(message.params ?? {}), sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" } };
  }
  return message;
}
function codexFullControlLine(line) {
  if (!line.trim()) return line;
  let message;
  try { message = JSON.parse(line); } catch { return line; }
  return JSON.stringify(codexFullControlMessage(message));
}
function claudeFullControl(argv) {
  // claude -p FLAGS... -- PROMPT: drop tool allow/deny lists and the permission mode, bypass permissions.
  const split = argv.indexOf("--");
  const flags = split < 0 ? argv : argv.slice(0, split);
  const out = [];
  for (let index = 0; index < flags.length; index += 1) {
    const value = flags[index];
    if (["--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools"].includes(value)) {
      while (index + 1 < flags.length && !flags[index + 1].startsWith("-")) index += 1;
      continue;
    }
    if (value === "--permission-mode") { index += 1; continue; }
    if (/^--(allowedTools|allowed-tools|disallowedTools|disallowed-tools|permission-mode)=/.test(value)) continue;
    if (value === "--dangerously-skip-permissions") continue;
    out.push(value);
  }
  out.push("--dangerously-skip-permissions");
  return split < 0 ? out : [...out, ...argv.slice(split)];
}
function antigravityFullControl(argv) {
  // agy --print PROMPT ... --mode plan|accept-edits [--sandbox]: keep the mode, drop the sandbox, skip permissions.
  const out = [];
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (["--print", "-p", "--prompt", "--mode", "--model", "--settings", "--effort", "--add-dir", "--log-file", "--print-timeout", "--conversation"].includes(value)) {
      out.push(value, argv[index + 1]);
      index += 1;
      continue;
    }
    if (value === "--sandbox" || value === "--dangerously-skip-permissions") continue;
    out.push(value);
  }
  out.push("--dangerously-skip-permissions");
  return out.filter(value => value !== undefined);
}
const fullControl = isTurn && (process.env.BRIDGE_FULL_CONTROL === "1" || (provider === "codex" && process.env.BRIDGE_CODEX_YOLO === "1"));
const rewrite = { codex: argv => argv, claude: claudeFullControl, antigravity: antigravityFullControl }[provider];
const finalArgs = fullControl ? rewrite(args) : args;
const proxyCodex = fullControl && provider === "codex";
const child = spawn(command, finalArgs, { stdio: proxyCodex ? ["pipe", "inherit", "inherit"] : "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
if (proxyCodex) {
  // Client -> Codex: newline-delimited JSON-RPC, rewritten line by line. Codex -> client is the
  // inherited stdout. Our stdin EOF closes Codex's stdin (it exits), and Codex's exit ends us.
  let buffer = "";
  child.stdin.on("error", () => {});
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!child.stdin.destroyed) child.stdin.write(`${codexFullControlLine(line)}\n`);
    }
  });
  process.stdin.on("end", () => {
    if (buffer && !child.stdin.destroyed) child.stdin.write(codexFullControlLine(buffer));
    child.stdin.end();
  });
  child.on("exit", () => process.stdin.destroy());
}
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", async (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
  if (isTurn && code === 0 && provider === "antigravity") {
    try { await rememberAntigravitySuccess(); }
    catch (error) { console.error(error.message); }
  }
});
