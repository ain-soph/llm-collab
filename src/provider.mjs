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
const child = spawn(command, args, { stdio: "inherit" });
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
