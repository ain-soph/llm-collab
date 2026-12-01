import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scratch = await mkdtemp(join(tmpdir(), "llm-collab-quota-"));
process.env.BRIDGE_COLLABORATION_DIR = scratch;
const { parseResetText, quotaFor, readingFromObservation } = await import("../src/team.mjs");

test.after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const minute = 60_000;
const t0 = Date.parse("2026-11-30T20:00:00Z");
// Codex-shaped observation: numeric resetsAt in Unix seconds.
const codexObservation = (fiveHourLeft, weekLeft, { fiveHourReset = t0 + 60 * minute, weekReset = t0 + 3 * 1440 * minute } = {}) => ({
  windows: {
    fiveHour: { remainingPercent: fiveHourLeft, windowMinutes: 300, resetsAt: Math.floor(fiveHourReset / 1000), resetsText: null },
    week: { remainingPercent: weekLeft, windowMinutes: 10_080, resetsAt: Math.floor(weekReset / 1000), resetsText: null },
  },
});
const failing = () => { throw new Error("probe timed out"); };
const at = (ms) => ({ now: ms });
const stateFile = (provider) => join(scratch, `quota-${provider}.json`);

test("a failed probe keeps the last reading while its window is current (2% still blocks)", async () => {
  await rm(stateFile("codex"), { force: true });
  const live = await quotaFor("codex", { collectors: { codex: () => codexObservation(2, 60) }, ...at(t0) });
  assert.equal(live.status, "handoff");
  assert.equal(live.source, "live");
  assert.equal(live.remainingPercent, 2);
  // Two minutes later the probe fails: the 5-hour window resets at t0 + 60 min, so 2% still counts.
  const fallback = await quotaFor("codex", { collectors: { codex: failing }, ...at(t0 + 2 * minute) });
  assert.equal(fallback.status, "handoff");
  assert.equal(fallback.source, "last-reading");
  assert.equal(fallback.remainingPercent, 2);
  assert.equal(fallback.readingAt, t0);
  assert.equal(fallback.validUntil, t0 + 60 * minute);
  assert.match(fallback.error, /probe timed out/);
  const saved = JSON.parse(await readFile(stateFile("codex"), "utf8"));
  assert.equal(saved.lastReading.observedAt, t0);
  assert.equal(saved.source, "last-reading");
  // Within the 60 s cache the stored fallback is re-evaluated, not re-probed.
  const cached = await quotaFor("codex", { collectors: { codex: () => { throw new Error("must not probe"); } }, ...at(t0 + 2 * minute + 1000) });
  assert.equal(cached.status, "handoff");
});

test("after a window resets only the windows still current count; after all reset the quota is unknown", async () => {
  await rm(stateFile("codex"), { force: true });
  await quotaFor("codex", { collectors: { codex: () => codexObservation(2, 60) }, ...at(t0) });
  // Past the 5-hour reset, the week window (60%) is still current.
  const weekOnly = await quotaFor("codex", { collectors: { codex: failing }, ...at(t0 + 61 * minute) });
  assert.equal(weekOnly.status, "ready");
  assert.equal(weekOnly.source, "last-reading");
  assert.equal(weekOnly.remainingPercent, 60);
  // Past the week reset too: unknown, and said so.
  const expired = await quotaFor("codex", { collectors: { codex: failing }, ...at(t0 + 4 * 1440 * minute) });
  assert.equal(expired.status, "unknown");
  assert.equal(expired.remainingPercent, null);
  assert.equal(expired.source, "none");
  assert.match(expired.unknownReason, /passed its reset time/);
  // A later successful probe replaces the reading.
  const fresh = await quotaFor("codex", { collectors: { codex: () => codexObservation(90, 90) }, ...at(t0 + 5 * 1440 * minute) });
  assert.equal(fresh.status, "ready");
  assert.equal(fresh.remainingPercent, 90);
});

test("a provider never read successfully is unknown (also for state files from before readings were kept)", async () => {
  await rm(stateFile("claude"), { force: true });
  const never = await quotaFor("claude", { collectors: { claude: failing }, ...at(t0) });
  assert.equal(never.status, "unknown");
  assert.equal(never.source, "none");
  assert.match(never.unknownReason, /ever succeeded/);
  // Old record format: a bare percentage without windows or reset times is not a usable reading.
  await writeFile(stateFile("claude"), JSON.stringify({ provider: "claude", status: "handoff", remainingPercent: 1, checkedAt: t0 - 10 * minute, disabled: false }));
  const legacy = await quotaFor("claude", { collectors: { claude: failing }, ...at(t0) });
  assert.equal(legacy.status, "unknown");
  // A permanently failing probe (disabled) still uses a current last reading.
  await rm(stateFile("claude"), { force: true });
  await quotaFor("claude", { collectors: { claude: () => ({ windows: { fiveHour: { remainingPercent: 3, windowMinutes: 300, resetsAt: null, resetsText: "Nov 30 at 9pm (UTC)" } } }) }, ...at(t0) });
  const permanent = () => { const error = new Error("unsafe /usage response"); error.permanent = true; throw error; };
  const disabled = await quotaFor("claude", { collectors: { claude: permanent }, ...at(t0 + 2 * minute) });
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.status, "handoff");
  assert.equal(disabled.validUntil, Date.parse("2026-11-30T21:00:00Z"));
  const afterReset = await quotaFor("claude", { collectors: { claude: permanent }, ...at(Date.parse("2026-11-30T21:00:01Z")) });
  assert.equal(afterReset.status, "unknown");
});

test("antigravity has no quota collector: unknown, or ready right after a successful turn", async () => {
  await rm(join(scratch, "agy-recent-success.json"), { force: true });
  const unknown = await quotaFor("antigravity", { collectors: {} });
  assert.equal(unknown.status, "unknown");
  assert.match(unknown.unknownReason, /no quota collector/);
});

test("Claude reset texts parse in their time zone; unparseable text falls back to the window length", () => {
  const observed = Date.parse("2026-12-01T00:18:37Z");
  assert.equal(parseResetText("Nov 30 at 9pm (America/Los_Angeles)", observed), Date.parse("2026-12-01T05:00:00Z"));
  assert.equal(parseResetText("Dec 5 at 2pm (America/Los_Angeles)", observed), Date.parse("2026-12-05T22:00:00Z"));
  assert.equal(parseResetText("Dec 5, 2026 at 2:30pm (Europe/Berlin)", observed), Date.parse("2026-12-05T13:30:00Z"));
  // Time only: the next occurrence.
  assert.equal(parseResetText("9pm (UTC)", observed), Date.parse("2026-12-01T21:00:00Z"));
  // Year rollover: "Jan 2" read in late December is next year.
  assert.equal(parseResetText("Jan 2 at 1am (UTC)", Date.parse("2026-12-30T00:00:00Z")), Date.parse("2027-01-02T01:00:00Z"));
  // DST: Los Angeles is UTC-7 in July.
  assert.equal(parseResetText("Jul 4 at 12pm (America/Los_Angeles)", Date.parse("2026-07-01T00:00:00Z")), Date.parse("2026-07-04T19:00:00Z"));
  assert.equal(parseResetText("whenever", observed), null);
  const reading = readingFromObservation({ windows: {
    fiveHour: { remainingPercent: 50, windowMinutes: 300, resetsAt: null, resetsText: "soon" },
    week: { remainingPercent: 40, windowMinutes: 10_080, resetsAt: null, resetsText: "Dec 5 at 2pm (America/Los_Angeles)" },
  } }, observed);
  assert.deepEqual(reading.windows, [
    { name: "fiveHour", remainingPercent: 50, resetsAt: observed + 300 * minute },
    { name: "week", remainingPercent: 40, resetsAt: Date.parse("2026-12-05T22:00:00Z") },
  ]);
});

test("the provider wrapper blocks a turn on a last reading at 2% and logs unknown quota", async () => {
  const provider = fileURLToPath(new URL("../src/provider.mjs", import.meta.url));
  const runtime = join(scratch, "runtime");
  await mkdir(join(runtime, "src"), { recursive: true });
  await writeFile(join(runtime, "src/provider-quota.mjs"),
    "export async function collectCodexQuota() { throw new Error('rate-limit read failed'); }\n"
    + "export async function collectClaudeQuota() { throw new Error('usage read failed'); }\n");
  const fake = join(scratch, "fake-cli");
  await writeFile(fake, "#!/bin/sh\necho ran\n", { mode: 0o755 });
  const env = { PATH: process.env.PATH, BRIDGE_COLLABORATION_DIR: scratch, BRIDGE_RUNTIME_ROOT: runtime, BRIDGE_LLM_COLLAB_CLAUDE: fake, BRIDGE_LLM_COLLAB_CODEX: fake };
  const now = Date.now();
  await writeFile(stateFile("codex"), JSON.stringify({
    provider: "codex", status: "handoff", remainingPercent: 2, source: "live", checkedAt: now - 5 * minute, disabled: false,
    lastReading: { observedAt: now - 5 * minute, windows: [{ name: "fiveHour", remainingPercent: 2, resetsAt: now + 30 * minute }] },
  }));
  const blocked = spawnSync(process.execPath, [provider, "codex", "app-server", "--stdio"], { env, encoding: "utf8", input: "" });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Quota handoff: codex has 2% remaining \(latest probe failed: rate-limit read failed; using the last successful reading/);
  await rm(stateFile("claude"), { force: true });
  const unknown = spawnSync(process.execPath, [provider, "claude", "-p", "hi"], { env, encoding: "utf8" });
  assert.equal(unknown.status, 0);
  assert.equal(unknown.stdout.trim(), "ran");
  assert.match(unknown.stderr, /Quota unknown: claude \(no quota reading has ever succeeded\)\. Starting the turn/);
});
