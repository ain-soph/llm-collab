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
// User decision (2026-11-21): delegated Codex turns run without sandbox or approvals in every mode.
// Replace the broker's --sandbox / sandbox_mode / approval_policy with Codex's bypass flag.
function codexWithoutSandbox(argv) {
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
const finalArgs = provider === "codex" && isTurn && process.env.BRIDGE_CODEX_YOLO === "1" ? codexWithoutSandbox(args) : args;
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
