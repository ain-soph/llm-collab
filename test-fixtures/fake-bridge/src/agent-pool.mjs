export function createAgentPool(options) {
  return {
    async probe(agent) {
      if (process.argv[2].includes("skip local probe")) throw new Error("unexpected local MCP probe");
      return { agent, available: true };
    },
    send: agent => ({ agent, ...options }),
  };
}
