import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const scratch = await mkdtemp(join(tmpdir(), "llm-collab-test-"));
process.env.HOME = scratch;
process.env.BRIDGE_COLLABORATION_DIR = scratch;
const { exportHandoff, latestHandoff, localWorkerStatus, parseGpuLockStatus, voteOutcome } = await import("../src/team.mjs");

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

test("Complex feature review: one Claude seat (one ballot, Opus since 2026-12-19), the native chair does not vote, the local worker never votes", () => {
  // a Claude turn routed to another model family keeps that family as a mark on the seat's ballot
  const fable = (choice, number) => ({ ...vote("claude", choice, number), metadata: { modelRouting: { model: "claude-fable-5-2" } } });
  // one Claude seat: a later Claude ballot replaces an earlier one, never adds to it
  const seat = voteOutcome([vote("claude", "A", 1), fable("B", 2), vote("codex", "A", 3), vote("local", "B", 4)], choices);
  assert.deepEqual(seat.votes.map(entry => entry.voter).sort(), ["claude", "codex"]);
  assert.equal(seat.votes.find(entry => entry.voter === "claude").model, "fable");
  assert.equal(seat.winner, null);
  assert.equal(voteOutcome([vote("local", "A", 1), vote("codex", "A", 2)], choices).winner, null);
  // the three-family roundtable: Opus high, Neon high, Astra high
  const three = voteOutcome([vote("claude", "A", 1), vote("antigravity", "B", 2), vote("codex", "B", 3)], choices);
  assert.equal(three.winner, "B");
  assert.deepEqual(three.votes.map(entry => entry.voter).sort(), ["antigravity", "claude", "codex"]);
  // a native chair receipt is not a ballot (old signature: a third argument is ignored)
  const chair = [{ provider: "claude", summary: "Synthesis.\nVOTE: " + JSON.stringify({ choice: "A", reason: "Opus prefers A." }) }];
  assert.equal(voteOutcome([vote("claude", "B", 1), vote("antigravity", "A", 2), vote("codex", "B", 3)], choices, chair).counts.A, 1);
  // Opus in the Claude seat votes as that seat, without a model mark
  assert.equal(voteOutcome([vote("claude", "A", 1), vote("codex", "A", 2)], choices).votes.find(entry => entry.voter === "claude").model, undefined);
});

test("gpu-lock status -> local worker availability and the shared headroom", async () => {
  const free = parseGpuLockStatus("free (0 of 82032 MB reserved)\nqueue:\nresident: qwen4-35b-a3b 51000 MB; shared shares beside them at most 31000 MB in all while users are around (pool 82032 MB)\nllama-swap: placeholders 0 MB held\n");
  assert.deepEqual(free, { readable: true, available: true, reasons: [], pool: 82032, headroom: 31000, residentModels: ["qwen4-35b-a3b"] });
  assert.deepEqual(parseGpuLockStatus("free (0 of 82032 MB reserved)\nresident: a,b 60000 MB; shared shares beside them at most 22000 MB in all while users are around (pool 82032 MB)\n").residentModels, ["a", "b"]);
  const busy = parseGpuLockStatus("reserved 82032 of 82032 MB; holders:\n  bench: 82032 MB, since x\nqueue: apply=82032MB(waiting 3s) w=4000MB(waiting 1s)\nllama-swap: paused for the holders\n");
  assert.deepEqual(busy.reasons, ["exclusive gpu-lock share held by bench", "exclusive gpu-lock request queued by apply", "llama-swap is paused"]);
  assert.equal(parseGpuLockStatus("free (0 of 82032 MB reserved)\nqueue:\n").headroom, 82032);
  assert.equal(parseGpuLockStatus("free (0 of 82032 MB reserved)\nqueue:\n").residentModels, null);
  assert.equal(parseGpuLockStatus("").readable, false);
  const script = join(scratch, "gpu-lock");
  await writeFile(script, "#!/bin/sh\necho 'reserved 1 of 82032 MB; holders:'\necho '  local_worker_1: 1 MB (via llama-swap), since x'\necho 'queue:'\n", { mode: 0o755 });
  const status = await localWorkerStatus({ command: script });
  assert.equal(status.status, "ready");
  assert.equal(status.quota, "local (no external quota)");
  assert.equal((await localWorkerStatus({ command: join(scratch, "missing") })).status, "unavailable");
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
