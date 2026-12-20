import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const slot = fileURLToPath(new URL("../bin/local-slot.py", import.meta.url));
export const busy = "本地 worker 正忙";

export function holder() {
  const pid = Number(execFileSync(slot, ["--holder"], { encoding: "utf8", timeout: 5000 }));
  return pid ? { pid } : null;
}

// The supervisor forwards NODE_* and BRIDGE_* per job, but drops LOCAL_*.
// Restore NODE_OPTIONS before the worker starts any provider or user command.
export function bridgeEnvironment(env) {
  const preload = new URL("./worker.mjs", import.meta.url).href;
  return {
    ...env,
    BRIDGE_LLM_COLLAB_RUN: env.LOCAL_WORKER_RUN || `${env.HOME}/llm-serving/platform/agent-bridge/local-worker/run`,
    NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(" "),
  };
}
