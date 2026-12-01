// Fake of Bridge's pool re-entry check: a command whose first word is the provider name re-enters it.
export function verificationCommandsReenteringPool({ provider, verificationCommands = [] } = {}) {
  return verificationCommands.filter(command => command.trim().split(/\s+/)[0] === provider);
}
