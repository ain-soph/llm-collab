import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const scratch = await mkdtemp(join(tmpdir(), "llm-collab-test-"));
process.env.BRIDGE_COLLABORATION_DIR = scratch;
const { exportHandoff, latestHandoff, voteOutcome } = await import("../src/team.mjs");

test.after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const choices = { A: "Plan A", B: "Plan B" };
const vote = (agent, choice, number) => ({
  agent, number, message: "VOTE: " + JSON.stringify({ choice, reason: "Fixture ballot" }),
});

test("one latest ballot per provider, with two votes and a majority", () => {
  assert.equal(voteOutcome([
    vote("claude", "A", 1), vote("antigravity", "A", 2), vote("codex", "B", 3),
  ], choices).winner, "A");
  assert.equal(voteOutcome([
    vote("claude", "A", 1), vote("antigravity", "B", 2),
  ], choices).winner, null);
  assert.equal(voteOutcome([
    vote("claude", "A", 1), vote("antigravity", "B", 2), vote("claude", "B", 3),
  ], choices).winner, "B");
  assert.equal(voteOutcome([vote("codex", "A", 1)], choices).winner, null);
});

test("recover the most recent handoff by the task ID", async () => {
  const id = "bridge-1234";
  const view = { id, task: "Evaluate a model", workspace: scratch, status: "turn_limit", turns: [] };
  assert.equal(await latestHandoff(id), null);
  const first = await exportHandoff(view, { summary: "Baseline complete", next: "Run comparison" });
  const second = await exportHandoff(view, {
    summary: "Comparison complete", next: "Review evidence", notes: [{ name: "worker", notes: "Logs saved" }],
  });
  assert.notEqual(first.document, second.document);
  assert.deepEqual(await latestHandoff(id), second);
  assert.match(await readFile(second.document, "utf8"), /Comparison complete/);
  assert.match(await readFile(join(second.directory, "subagent-1.md"), "utf8"), /Logs saved/);
});
