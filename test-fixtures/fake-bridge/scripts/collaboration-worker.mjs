import { spawnSync } from "node:child_process";
import { createAgentPool } from "../src/agent-pool.mjs";
import { acquireProviderCapacity } from "../src/provider-concurrency.mjs";
import { runConversation } from "../src/talk-protocol.mjs";

const args = JSON.parse(process.argv[2]);
const pool = createAgentPool({ workspace: process.cwd(), models: args.models, reasoningEffort: args.reasoningEffort });
// Exercise preflight and the independent late-race capacity boundary.
if (args.task?.startsWith("slot fixture skip local probe")) await pool.probe("local");
let failure;
const result = await runConversation({
  agents: ["local"], startAgent: "local", writer: args.mode === "work" ? "local" : null,
  standbyAgents: args.agents.includes("claude") ? ["claude"] : [], maxTurns: 1,
  onAgentUnavailable: async value => { failure = value; },
  onState: async () => {},
  async send(agent) {
    const lease = await acquireProviderCapacity(".", { provider: agent, role: args.mode });
    try {
      if (agent === "local") {
        const child = spawnSync(process.env.LOCAL_WORKER_RUN, ["--resident-only"], { encoding: "utf8" });
        if (child.status !== 0) throw new Error(child.stderr || child.error?.message);
      } else if (lease.provider !== agent) throw new Error("missing Claude capacity");
      return pool.send(agent);
    } finally { await lease.release(); }
  },
});
console.log(JSON.stringify({ ...result, failure }));
