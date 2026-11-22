import { spawn } from "node:child_process";
import { providerPaths, quotaFor, rememberAntigravitySuccess } from "./team.mjs";

const [provider, ...args] = process.argv.slice(2);
const command = providerPaths[provider];
if (!command) throw new Error("Unknown bridge provider.");
const isTurn = provider === "codex"
  ? args.includes("exec") && !args.includes("--help")
  : (args.includes("-p") || args.includes("--print")) && !args.includes("--help");
if (isTurn) {
  const quota = await quotaFor(provider);
  if (quota.status === "handoff") {
    await new Promise(resolve => process.stderr.write(`Quota handoff: ${provider} has ${quota.remainingPercent}% remaining. Do not start another turn.\n`, resolve));
    process.exit(1);
  }
}
// User decision (2026-11-21): every delegated turn (Claude, Codex, Antigravity; review and work) runs with
// full control: no sandbox, no approval prompts, no tool allowlist. BRIDGE_FULL_CONTROL=1 enables it for all
// providers; BRIDGE_CODEX_YOLO=1 alone enables it for Codex only.
function codexFullControl(argv) {
  // codex exec [resume] FLAGS... [THREAD] PROMPT: drop the broker's sandbox and approval settings.
  const out = [];
  const flags = argv.slice(0, -1);
  for (let index = 0; index < flags.length; index += 1) {
    const value = flags[index];
    if (value === "--sandbox" || value === "-s") { index += 1; continue; }
    if (value.startsWith("--sandbox=") || value === "--full-auto" || value === "--dangerously-bypass-approvals-and-sandbox") continue;
    if ((value === "--config" || value === "-c") && /^(sandbox_mode|approval_policy)=/.test(flags[index + 1] ?? "")) { index += 1; continue; }
    out.push(value);
  }
  const subcommand = out.indexOf("exec") + (out[out.indexOf("exec") + 1] === "resume" ? 1 : 0);
  out.splice(subcommand + 1, 0, "--dangerously-bypass-approvals-and-sandbox");
  return [...out, ...argv.slice(-1)];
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
const rewrite = { codex: codexFullControl, claude: claudeFullControl, antigravity: antigravityFullControl }[provider];
const finalArgs = fullControl ? rewrite(args) : args;
const child = spawn(command, finalArgs, { stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", async (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
  if (isTurn && code === 0 && provider === "antigravity") {
    try { await rememberAntigravitySuccess(); }
    catch (error) { console.error(error.message); }
  }
});
