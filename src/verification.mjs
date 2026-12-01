// Verification commands for work collaborations.
//
// Bridge records a delegated turn's run of a listed command (exact match; Codex after unwrapping one
// shell layer) in turns[].metadata.verificationResults. In work mode that is all it does: Codex's and
// Antigravity's prompts are unchanged, Claude's work contract lists the commands as allowed, and the
// worker keeps no receipts for a mutable checkout. In review mode Bridge would withhold the commands
// from Codex and tell it not to run them, and tell Antigravity not to run other commands, which
// narrows full control; so the coordinator forwards them only for work collaborations.

export const verificationFields = ["verificationCommands", "verificationRole"];

export const verificationDescriptions = {
  verificationCommands: "Work mode only (rejected for a review). Exact single-line shell commands (up to 20, 500 characters each) whose runs Bridge records: when a delegated turn runs one exactly as written (Codex: after unwrapping its one-level login-shell wrapper), turns[].metadata.verificationResults in get_collaboration gets command, reportedCommand, exitCode, start/end time and an output digest and summary. Recording only: nothing is blocked, no permission narrows, and a turn that does not run them still completes. Say in the task whether to run them; Antigravity's results are not captured. On continue_collaboration a new list replaces the stored one; omit it to keep the stored list. Commands that start a provider CLI (codex, claude, antigravity) or a Bridge entry point are rejected because Bridge would fail that turn as a capacity self-deadlock.",
  verificationRole: "Work mode only. A named verification role (quick, full, prePublish, integration, preRetire) whose commands come from the workspace's .agent-bridge/delivery-policy.json and are added to verificationCommands; it adds nothing when the repository defines no such role.",
};

function list(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(command => typeof command !== "string")) {
    throw new Error("verificationCommands must be an array of command strings.");
  }
  return value;
}

/**
 * Split the verification fields off one start/continue request.
 * mode: the collaboration's mode ("work" or "review"); providers: the roster to check against;
 * reentering(provider, commands) -> commands that would re-enter that provider's capacity pool.
 * Returns the fields to forward ({} when the caller supplied none) and the commands to note in the task.
 */
export function verificationArguments(args, { mode, providers = [], reentering = null } = {}) {
  const supplied = verificationFields.filter(key => args[key] !== undefined && args[key] !== null);
  if (!supplied.length) return { forward: {}, commands: [] };
  const commands = list(args.verificationCommands);
  if (mode !== "work") {
    throw new Error(`${supplied.join(" and ")} apply only to work collaborations. In a review, Bridge withholds the commands from Codex and tells it not to run them, so the coordinator does not forward them; put the commands in the review task instead.`);
  }
  if (reentering) {
    const blocked = [...new Set(providers.flatMap(provider => reentering(provider, commands)))];
    if (blocked.length) {
      throw new Error(`These verification commands would start a provider CLI or a Bridge entry point, which Bridge fails as a capacity self-deadlock: ${blocked.join(", ")}. Leave them out of verificationCommands and ask for them in the task text.`);
    }
  }
  const forward = Object.fromEntries(supplied.map(key => [key, args[key]]));
  return { forward, commands: [...new Set(commands.map(command => command.trim()).filter(Boolean))] };
}

/** Task text appended when verification commands are forwarded, so a turn runs them in a recordable form. */
export function verificationNote(commands) {
  if (!commands.length) return "";
  return [
    "Verification commands (Bridge records each run in verificationResults when it is run on its own, exactly as written: no cd prefix, pipe, redirection or extra arguments):",
    ...commands.map(command => `- ${command}`),
  ].join("\n");
}
