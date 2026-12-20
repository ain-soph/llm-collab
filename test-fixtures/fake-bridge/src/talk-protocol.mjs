// Model Bridge's failure callbacks, including a roster without a standby.
export async function runConversation(options) {
  const { startAgent, writer, send, standbyAgents } = options;
  try {
    return { turns: [await send(startAgent)] };
  } catch (error) {
    const next = standbyAgents[0] || null;
    await options.onAgentUnavailable({
      agent: startAgent, reason: error.message, previousWriter: writer, writer: next,
      nextAgent: next, availableAgents: next ? [next] : [],
    });
    await options.onState({ standbyAgents: [] });
    if (!next) throw error;
    return { turns: [await send(next)] };
  }
}
