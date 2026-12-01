import assert from "node:assert/strict";
import test from "node:test";
import { verificationArguments, verificationNote } from "../src/verification.mjs";

const reentering = (provider, commands) => commands.filter(command => command.split(" ")[0] === provider);

test("no verification fields: nothing forwarded in any mode", () => {
  for (const mode of ["work", "review", undefined]) {
    assert.deepEqual(verificationArguments({ task: "x" }, { mode, providers: ["codex"], reentering }), { forward: {}, commands: [] });
  }
  assert.deepEqual(verificationArguments({ verificationCommands: null }, { mode: "review" }), { forward: {}, commands: [] });
});

test("work mode forwards commands and role for Codex and non-Codex rosters", () => {
  for (const providers of [["codex"], ["claude"], ["antigravity"], ["claude", "antigravity", "codex"]]) {
    const result = verificationArguments(
      { verificationCommands: [" npm test ", "npm test", "git log --oneline -1"], verificationRole: "quick" },
      { mode: "work", providers, reentering },
    );
    assert.deepEqual(result.forward, { verificationCommands: [" npm test ", "npm test", "git log --oneline -1"], verificationRole: "quick" });
    assert.deepEqual(result.commands, ["npm test", "git log --oneline -1"]);
  }
  assert.deepEqual(verificationArguments({ verificationRole: "full" }, { mode: "work" }), { forward: { verificationRole: "full" }, commands: [] });
});

test("review or unknown mode rejects verification fields", () => {
  for (const mode of ["review", undefined, null]) {
    assert.throws(() => verificationArguments({ verificationCommands: ["npm test"] }, { mode }), /only to work collaborations/);
    assert.throws(() => verificationArguments({ verificationRole: "quick" }, { mode }), /verificationRole apply only/);
  }
  // An empty list is still an explicit request.
  assert.throws(() => verificationArguments({ verificationCommands: [] }, { mode: "review" }), /only to work collaborations/);
});

test("commands that re-enter a roster provider are rejected; others pass", () => {
  assert.throws(
    () => verificationArguments({ verificationCommands: ["codex exec hi", "npm test"] }, { mode: "work", providers: ["claude", "codex"], reentering }),
    /self-deadlock: codex exec hi/,
  );
  const ok = verificationArguments({ verificationCommands: ["codex exec hi"] }, { mode: "work", providers: ["claude"], reentering });
  assert.deepEqual(ok.forward.verificationCommands, ["codex exec hi"]);
  // Without Bridge's check available, the broker remains the only guard.
  assert.deepEqual(verificationArguments({ verificationCommands: ["codex x"] }, { mode: "work", providers: ["codex"] }).commands, ["codex x"]);
});

test("invalid command lists are rejected", () => {
  assert.throws(() => verificationArguments({ verificationCommands: "npm test" }, { mode: "work" }), /array of command strings/);
  assert.throws(() => verificationArguments({ verificationCommands: [1] }, { mode: "work" }), /array of command strings/);
});

test("note lists commands only when there are any", () => {
  assert.equal(verificationNote([]), "");
  assert.match(verificationNote(["npm test"]), /exactly as written[^\n]*\n- npm test$/);
});
