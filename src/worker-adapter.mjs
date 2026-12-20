import { spawn } from "node:child_process";
import { once } from "node:events";
import { busy, holder, slot } from "./slot.mjs";

// One pool per detached worker. Keep its explicit routes for ordinary
// failures, switching only the busy replacement, including legacy lanes.
let routes, busyAtProbe;
export function createAgentPool(original, options) {
  routes = {
    models: { ...options.models },
    reasoningEffort: { ...options.reasoningEffort },
    modelFallbacks: { ...options.modelFallbacks },
  };
  const pool = original({ ...options, ...routes });
  // Preflight normally removes an unavailable provider before the turn
  // callbacks can record a transfer. If occupied, skip the local MCP probe
  // and report that refusal through the same capacity path as a late race.
  busyAtProbe = false;
  const probe = pool.probe.bind(pool);
  pool.probe = async agent => {
    if (agent === "local" && holder()) {
      busyAtProbe = true;
      return { agent, available: true };
    }
    return probe(agent);
  };
  return pool;
}

// Replace both local FIFOs with one nonblocking lease. Closing stdin on
// release or worker death frees admission. A surviving run owns byte 1.
export async function acquireProviderCapacity(original, root, options) {
  if (options.provider !== "local") return original(root, options);
  if (busyAtProbe) throw new Error(`${busy} [failure-class: transient_capacity]`);
  const gate = spawn(slot, ["--admit"], { stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(gate, "close");
  const ready = await Promise.race([once(gate.stdout, "data"), closed]);
  if (ready[0] === 75) throw new Error(`${busy} [failure-class: transient_capacity]`);
  if (String(ready[0]).trim() !== "ready") throw new Error("Local admission failed");
  // Bridge deliberately skips release on indeterminate ownership. Do not
  // keep that worker alive solely for our pipe. The run lock remains valid.
  gate.unref();
  gate.stdin.unref();
  gate.stdout.unref();
  return {
    limit: 1, slot: 1,
    async release() {
      gate.ref();
      gate.stdin.end();
      await closed;
    },
  };
}

// Bridge handles ordinary writer failover itself. A review, a legacy strict
// lane or a differently ordered standby list may have no Claude successor.
// Resume from Bridge's failure snapshot so it builds a Claude prompt, takes
// Claude capacity and records the actual speaker in the same checkout.
export async function runConversation(original, options) {
  if (!options.agents.includes("local")) return original(options);
  const resume = new Error("resume with Sonnet");
  const completed = [];
  let redirect, snapshot;
  try {
    return await original({
      ...options,
      async onAgentUnavailable(failure) {
        if (failure.agent === "local" && failure.reason.includes(busy)) {
          routes.models.claude = "claude-sonnet-5-5";
          routes.reasoningEffort.claude = "medium";
          routes.modelFallbacks.claude = [];
          if (failure.nextAgent === "claude" && (failure.previousWriter !== "local" || failure.writer === "claude")) {
            return options.onAgentUnavailable(failure);
          }
          redirect = {
            ...failure, nextAgent: "claude", rosterExhausted: false, writerExhausted: false,
            writer: failure.previousWriter === "local" ? "claude" : failure.writer,
            availableAgents: [...new Set(["claude", ...failure.availableAgents])],
          };
        }
        await options.onAgentUnavailable(redirect || failure);
      },
      async onState(state, turn) {
        if (redirect) {
          snapshot = { ...state, nextAgent: "claude", writer: redirect.writer,
            availableAgents: redirect.availableAgents, standbyAgents: state.standbyAgents.filter(a => a !== "claude") };
          await options.onState(snapshot);
          throw resume;
        }
        if (turn) completed.push(turn);
        await options.onState(state, turn);
      },
    });
  } catch (error) {
    if (error !== resume) throw error;
    const result = await original({ ...options, initialState: snapshot, agents: snapshot.availableAgents,
      standbyAgents: snapshot.standbyAgents, writer: snapshot.writer, startAgent: "claude",
      maxTurns: options.maxTurns - completed.length });
    return { ...result, turns: [...completed, ...result.turns] };
  }
}
