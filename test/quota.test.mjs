import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scratch = await mkdtemp(join(tmpdir(), "llm-collab-quota-"));
process.env.BRIDGE_COLLABORATION_DIR = scratch;
const { collectAntigravityQuota, parseAntigravityUsage, parseResetText, quotaFor, schedulerRoute, schedulerChoice, loadSchedulerConfig, readingFromObservation } = await import("../src/team.mjs");

// The scheduler chain shape the llm-serving scheduler config uses (only the fields llm-collab reads).
const neonRoute = { agents: ["antigravity"], models: { antigravity: "gemini-4-neon-high" } };
const opusRoute = { agents: ["claude"], models: { claude: "claude-opus-5-5" }, reasoningEffort: { claude: "high" } };
const astraRoute = { agents: ["codex"], reasoningEffort: { codex: "high" } };
const chain = {
  hysteresis: 5,
  schedulers: [
    { name: "neon", reserve: 20, quota: { source: "llm-collab", provider: "antigravity" }, route: neonRoute },
    { name: "opus", reserve: 10, quota: { source: "llm-collab", provider: "claude" }, route: opusRoute },
    { name: "astra", reserve: 5, quota: { source: "llm-collab", provider: "codex" }, route: astraRoute },
  ],
};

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

test("Fable turns are gated by the Fable week as well; Opus/Sonnet turns only by the general windows", async () => {
  await rm(stateFile("claude"), { force: true });
  const observation = (fableLeft) => ({
    windows: { week: { remainingPercent: 89, windowMinutes: 10_080, resetsAt: null, resetsText: null } },
    modelWindows: { fable: { remainingPercent: fableLeft, windowMinutes: 10_080, resetsAt: null, resetsText: null } },
  });
  const general = await quotaFor("claude", { collectors: { claude: () => observation(2) }, ...at(t0) });
  assert.equal(general.status, "ready");
  assert.equal(general.remainingPercent, 89);
  const fable = await quotaFor("claude", { collectors: { claude: () => observation(2) }, ...at(t0 + 1000), model: "fable" });
  assert.equal(fable.status, "handoff");
  assert.equal(fable.remainingPercent, 2);
  // the last reading keeps both while the probe fails
  const fallback = await quotaFor("claude", { collectors: { claude: failing }, ...at(t0 + 2 * minute), model: "fable" });
  assert.equal(fallback.status, "handoff");
  assert.equal(fallback.source, "last-reading");
  assert.equal((await quotaFor("claude", { collectors: { claude: failing }, ...at(t0 + 3 * minute) })).status, "ready");
  // no Fable line in the reading: the general windows decide
  await rm(stateFile("claude"), { force: true });
  const noFable = await quotaFor("claude", { collectors: { claude: () => ({ windows: observation(50).windows }) }, ...at(t0), model: "fable" });
  assert.equal(noFable.remainingPercent, 89);
});

test("the provider wrapper blocks a Fable turn at an exhausted Fable week and still starts Opus turns", async () => {
  const provider = fileURLToPath(new URL("../src/provider.mjs", import.meta.url));
  const runtime = join(scratch, "runtime-fable");
  await mkdir(join(runtime, "src"), { recursive: true });
  await writeFile(join(runtime, "src/provider-quota.mjs"), "export async function collectClaudeQuota() { throw new Error('usage read failed'); }\n");
  const fake = join(scratch, "fake-claude");
  await writeFile(fake, "#!/bin/sh\necho ran\n", { mode: 0o755 });
  const env = { PATH: process.env.PATH, BRIDGE_COLLABORATION_DIR: scratch, BRIDGE_RUNTIME_ROOT: runtime, BRIDGE_LLM_COLLAB_CLAUDE: fake };
  const now = Date.now();
  await writeFile(stateFile("claude"), JSON.stringify({
    provider: "claude", status: "ready", remainingPercent: 80, source: "live", checkedAt: now - 5 * minute, disabled: false,
    lastReading: { observedAt: now - 5 * minute, windows: [{ name: "week", remainingPercent: 80, resetsAt: now + 3 * 1440 * minute }],
      modelWindows: { fable: [{ name: "week (fable)", remainingPercent: 1, resetsAt: now + 3 * 1440 * minute }] } },
  }));
  const blocked = spawnSync(process.execPath, [provider, "claude", "-p", "--model", "claude-fable-5-2", "--", "hi"], { env, encoding: "utf8" });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Quota handoff: claude \(fable: its own window and the general ones\) has 1% remaining/);
  const opus = spawnSync(process.execPath, [provider, "claude", "-p", "--model", "claude-opus-5-5", "--", "hi"], { env, encoding: "utf8" });
  assert.equal(opus.status, 0);
  assert.equal(opus.stdout.trim(), "ran");
});

// `agy usage --json` as printed by agy 1.5.30 (2026-12-13), with the remaining fractions as parameters.
const agyUsage = ({ geminiWeek = 0.7480188012123108, gemini5h = 1, thirdParty5h = 1, weekReset = "2026-12-14T01:35:47Z", fiveHourReset = "2026-12-14T00:29:04Z" } = {}) => ({
  conversation_id: "", status: "SUCCESS", response: "Gemini Models\tWeekly Limit Remaining\t75%\t…\n", duration_seconds: 0, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: { name: "usage", data: { description: "Within each group, models share a weekly limit and a 5-hour limit.", groups: [
    { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon)", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: geminiWeek, reset_time: weekReset },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: gemini5h, reset_time: fiveHourReset },
    ] },
    { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5", buckets: [
      { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
      { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: thirdParty5h },
    ] },
  ] } },
});

test("agy usage: only the Gemini group's windows count, with reset times and window lengths", () => {
  const parsed = parseAntigravityUsage(agyUsage({ thirdParty5h: 0 }));
  assert.deepEqual(parsed.windows, {
    "gemini-weekly": { remainingPercent: 0.7480188012123108 * 100, windowMinutes: 10_080, resetsAt: Date.parse("2026-12-14T01:35:47Z"), resetsText: null },
    "gemini-5h": { remainingPercent: 100, windowMinutes: 300, resetsAt: Date.parse("2026-12-14T00:29:04Z"), resetsText: null },
  });
  // An untouched bucket has no reset_time: the window length bounds the reading.
  const observed = Date.parse("2026-12-13T19:30:00Z");
  const reading = readingFromObservation(parseAntigravityUsage(agyUsage({ fiveHourReset: null })), observed);
  assert.deepEqual(reading.windows.find(window => window.name === "gemini-5h"), { name: "gemini-5h", windowMinutes: 300, remainingPercent: 100, resetsAt: observed + 300 * minute });
  assert.throws(() => parseAntigravityUsage({ ...agyUsage(), status: "ERROR" }), /status ERROR/);
  assert.throws(() => parseAntigravityUsage({ ...agyUsage(), command: { data: { groups: [] } } }), /no Gemini model group/);
  // Anything that looks like a model turn disables probing for good.
  for (const unsafe of [{ ...agyUsage(), num_turns: 1 }, { ...agyUsage(), conversation_id: "c1" }]) {
    assert.throws(() => parseAntigravityUsage(unsafe), error => error.permanent === true && /zero-turn/.test(error.message));
  }
});

test("antigravity: an exhausted Gemini window blocks until its reset, also when the next probe fails", async () => {
  await rm(stateFile("antigravity"), { force: true });
  const now = Date.parse("2026-12-07T04:36:00Z");
  const exhausted = () => parseAntigravityUsage(agyUsage({ gemini5h: 0, fiveHourReset: "2026-12-07T06:42:18Z", weekReset: "2026-12-10T00:00:00Z" }));
  const live = await quotaFor("antigravity", { collectors: { antigravity: exhausted }, ...at(now) });
  assert.equal(live.status, "handoff");
  assert.equal(live.source, "live");
  assert.equal(live.remainingPercent, 0);
  const fallback = await quotaFor("antigravity", { collectors: { antigravity: failing }, ...at(now + 2 * minute) });
  assert.equal(fallback.status, "handoff");
  assert.equal(fallback.source, "last-reading");
  assert.equal(fallback.validUntil, Date.parse("2026-12-07T06:42:18Z"));
  // After the 5-hour reset only the weekly window (74.8%) is still current.
  const afterReset = await quotaFor("antigravity", { collectors: { antigravity: failing }, ...at(Date.parse("2026-12-07T06:43:00Z")) });
  assert.equal(afterReset.status, "ready");
  assert.deepEqual(schedulerRoute([afterReset], chain), neonRoute);
  assert.equal(afterReset.remainingPercent, 0.7480188012123108 * 100);
});

test("collectAntigravityQuota runs `agy usage --json` and reports failures", async () => {
  const fakeAgy = join(scratch, "fake-agy");
  const payload = join(scratch, "agy-usage.json");
  await writeFile(payload, "warning: something\n" + JSON.stringify(agyUsage({ gemini5h: 0.5 })) + "\n");
  await writeFile(fakeAgy, `#!/bin/sh\n[ "$1 $2" = "usage --json" ] || exit 7\ncat "${payload}"\n`, { mode: 0o755 });
  const observation = await collectAntigravityQuota({ command: fakeAgy });
  assert.equal(observation.windows["gemini-5h"].remainingPercent, 50);
  const broken = join(scratch, "broken-agy");
  await writeFile(broken, "#!/bin/sh\necho 'not logged in' >&2\nexit 3\n", { mode: 0o755 });
  await assert.rejects(collectAntigravityQuota({ command: broken }), /usage exited 3: not logged in/);
  const slow = join(scratch, "slow-agy");
  await writeFile(slow, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
  await assert.rejects(collectAntigravityQuota({ command: slow, timeoutMs: 200 }), /usage timed out/);
});

test("the provider wrapper blocks an Antigravity turn at 2% and starts it otherwise", async () => {
  const provider = fileURLToPath(new URL("../src/provider.mjs", import.meta.url));
  const state = join(scratch, "agy-wrapper-state");
  await mkdir(state, { recursive: true });
  const payload = join(scratch, "agy-wrapper-usage.json");
  const fakeAgy = join(scratch, "fake-agy-wrapper");
  await writeFile(fakeAgy, `#!/bin/sh\nif [ "$1" = usage ]; then cat "${payload}"; else echo ran; fi\n`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, BRIDGE_COLLABORATION_DIR: state, BRIDGE_LLM_COLLAB_AGY: fakeAgy };
  await writeFile(payload, JSON.stringify(agyUsage({ gemini5h: 0.02, fiveHourReset: new Date(Date.now() + 60 * minute).toISOString() })));
  const blocked = spawnSync(process.execPath, [provider, "antigravity", "--print", "hi"], { env, encoding: "utf8" });
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, "");
  assert.match(blocked.stderr, /Quota handoff: antigravity has 2% remaining\. Do not start another turn\./);
  await rm(join(state, "quota-antigravity.json"), { force: true });
  await writeFile(payload, JSON.stringify(agyUsage({ gemini5h: 0.6 })));
  const started = spawnSync(process.execPath, [provider, "antigravity", "--print", "hi"], { env, encoding: "utf8" });
  assert.equal(started.status, 0);
  assert.equal(started.stdout.trim(), "ran");
  assert.equal(JSON.parse(await readFile(join(state, "quota-antigravity.json"), "utf8")).source, "live");
});

test("scheduler chain: every agy window counts, cached readings included, reserves per entry", async () => {
  const now = Date.parse("2026-12-13T21:00:00Z");
  for (const [gemini5h, geminiWeek, low] of [
    [0.20, 0.9, true], [0.8, 0.02, true], [0.8, 0.20, true], [0.2001, 0.2001, false], [0.9, 0.3, false],
  ]) {
    await rm(stateFile("antigravity"), { force: true });
    const antigravity = () => parseAntigravityUsage(agyUsage({ gemini5h, geminiWeek }));
    for (const delta of [0, minute / 2, 2 * minute]) {
      const q = await quotaFor("antigravity", { collectors: { antigravity: delta ? failing : antigravity }, ...at(now + delta) });
      const claude = { provider: "claude", status: "ready", remainingPercent: 42 };
      assert.deepEqual(schedulerRoute([q, claude], chain, { now: now + delta }), low ? opusRoute : neonRoute);
    }
  }
});

test("scheduler chain: reserves, unknown quota, hysteresis, exhaustion", () => {
  const quotas = (agy, claude, codex) => [
    { provider: "antigravity", status: agy === null ? "unknown" : "ready", remainingPercent: agy },
    { provider: "claude", status: claude === null ? "unknown" : "ready", remainingPercent: claude },
    { provider: "codex", status: codex === null ? "unknown" : "ready", remainingPercent: codex },
  ];
  assert.equal(schedulerChoice(quotas(21, 50, 50), chain).name, "neon");
  assert.equal(schedulerChoice(quotas(20, 50, 50), chain).name, "opus");
  assert.equal(schedulerChoice(quotas(20, 10, 50), chain).name, "astra");
  assert.equal(schedulerChoice(quotas(null, 10, 50), chain).name, "neon");   // unknown = above reserve
  // Moving back up needs reserve + hysteresis; staying needs only the reserve.
  assert.equal(schedulerChoice(quotas(24, 50, 50), chain, { current: "opus" }).name, "opus");
  assert.equal(schedulerChoice(quotas(26, 50, 50), chain, { current: "opus" }).name, "neon");
  assert.equal(schedulerChoice(quotas(21, 50, 50), chain, { current: "neon" }).name, "neon");
  const none = schedulerChoice(quotas(1, 2, 3), chain, { current: "astra" });
  assert.deepEqual([none.name, none.exhausted, none.route], ["astra", true, astraRoute]);
  assert.deepEqual(none.chain.map(row => [row.name, row.bar, row.eligible]), [["neon", 25, false], ["opus", 15, false], ["astra", 5, false]]);
  // Order is data: Astra first.
  const reordered = { ...chain, schedulers: [chain.schedulers[2], chain.schedulers[0]] };
  assert.equal(schedulerChoice(quotas(90, 50, 6), reordered).name, "astra");
  assert.equal(schedulerChoice(quotas(90, 50, 5), reordered).name, "neon");
  assert.equal(schedulerRoute(quotas(90, 50, 50), null), null);
  // The windows that have not reset count, not only the summary percentage.
  const reading = { windows: [{ name: "week", remainingPercent: 9, resetsAt: Date.now() + 3600e3 }, { name: "old", remainingPercent: 1, resetsAt: 1 }] };
  assert.equal(schedulerChoice([{ provider: "claude", status: "ready", remainingPercent: 40, lastReading: reading }], chain, { current: "opus" }).chain[1].remainingPercent, 9);
});

test("scheduler config is read from its file on every call", async () => {
  const file = join(scratch, "scheduler.json");
  await writeFile(file, JSON.stringify(chain));
  assert.deepEqual(loadSchedulerConfig(file).config, chain);
  await writeFile(file, JSON.stringify({ ...chain, schedulers: [chain.schedulers[1]] }));
  assert.deepEqual(loadSchedulerConfig(file).config.schedulers.map(e => e.name), ["opus"]);
  await writeFile(file, "{");
  assert.match(loadSchedulerConfig(file).error, /scheduler\.json/);
  assert.match(loadSchedulerConfig("").error, /no scheduler config/);
});
