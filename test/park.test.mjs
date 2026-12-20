import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { continueGate, parkAdvice, parkMinutes, parkStatus, readHandoffs } from "../src/park.mjs";

const at = iso => Date.parse(iso);
const blocked = (recordedAt, extra = {}) => ({ outcome: "blocked", summary: "build slot busy", remaining: ["resume tests"], commit: null, recordedAt, ...extra });

test("parkStatus: only a blocked latest handoff parks; the streak stops at progress", () => {
  assert.equal(parkStatus([]), null);
  assert.equal(parkStatus([blocked("2026-12-20T17:17:04Z"), { outcome: "continue", recordedAt: "2026-12-20T17:18:00Z" }]), null);
  const one = parkStatus([{ outcome: "completed" }, blocked("2026-12-20T17:17:04Z")], at("2026-12-20T17:27:04Z"));
  assert.deepEqual([one.parked, one.blockedStreak, one.breaker, Math.round(one.minutesSinceBlocked)], [true, 1, false, 10]);
  const two = parkStatus([blocked("2026-12-20T17:17:04Z"), blocked("2026-12-20T17:18:00Z")], at("2026-12-20T18:00:00Z"));
  assert.deepEqual([two.blockedStreak, two.breaker], [2, true]);
  const progress = parkStatus([blocked("2026-12-20T17:17:04Z", { commit: "5a689e6" }), blocked("2026-12-20T17:18:00Z")]);
  assert.deepEqual([progress.blockedStreak, progress.breaker], [1, false]);
});

test("continueGate: wakeReason required, minimum park time, circuit breaker", () => {
  const now = at("2026-12-20T17:20:00Z");
  const fresh = parkStatus([blocked("2026-12-20T17:17:04Z")], now);
  assert.equal(continueGate(null, {}), null);
  assert.match(continueGate(fresh, {}), /wakeReason/);
  assert.match(continueGate(fresh, { wakeReason: "  " }), /wakeReason/);
  assert.match(continueGate(fresh, { wakeReason: "marker appeared" }, { minutes: 10 }), /minimum 10 min/);
  const later = parkStatus([blocked("2026-12-20T17:17:04Z")], at("2026-12-20T17:40:00Z"));
  assert.equal(continueGate(later, { wakeReason: "marker appeared" }, { minutes: 10 }), null);
  const loop = parkStatus([blocked("2026-12-20T17:17:04Z"), blocked("2026-12-20T17:18:00Z")], at("2026-12-20T18:00:00Z"));
  assert.match(continueGate(loop, { wakeReason: "slot free" }, { minutes: 10 }), /Circuit breaker: 2 consecutive/);
  assert.equal(continueGate(loop, { wakeReason: "slot free", resetBreaker: true }, { minutes: 10 }), null);
  assert.match(parkAdvice(loop).message, /circuit breaker/);
  assert.match(parkAdvice(later).message, /wakeReason/);
});

test("parkMinutes and readHandoffs", async () => {
  assert.equal(parkMinutes({}), 10);
  assert.equal(parkMinutes({ BRIDGE_PARK_MIN_MINUTES: "0" }), 0);
  assert.equal(parkMinutes({ BRIDGE_PARK_MIN_MINUTES: "x" }), 10);
  const dir = await mkdtemp(join(tmpdir(), "park-"));
  try {
    await mkdir(join(dir, "archive"));
    const id = "bridge-c0f66ec4-0000";
    await writeFile(join(dir, "archive", `${id}.json`), JSON.stringify({ handoffs: [blocked("2026-12-20T17:17:04Z")] }));
    assert.equal((await readHandoffs(id, dir)).length, 1);
    assert.equal(await readHandoffs("../etc", dir), null);
    assert.equal(await readHandoffs("bridge-ffff", dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
