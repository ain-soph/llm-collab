import { busy, holder } from "./slot.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let collectorsPromise;
function externalQuotaCollectors() {
  if (!collectorsPromise) {
    collectorsPromise = (process.env.BRIDGE_RUNTIME_ROOT
      ? import(pathToFileURL(join(process.env.BRIDGE_RUNTIME_ROOT, "src/provider-quota.mjs")).href)
        .then(module => ({ claude: module.collectClaudeQuota, codex: module.collectCodexQuota }))
        .catch(() => ({}))
      : Promise.resolve({}))
      .then(external => ({ ...external, antigravity: collectAntigravityQuota }));
  }
  return collectorsPromise;
}

// Antigravity quota (2026-12-13): `agy usage --json` prints the account's quota without starting a
// model turn (num_turns 0, conversation_id empty, about 1-2 s). Models are grouped; each group shares
// a weekly and a 5-hour limit, and each bucket has remaining_fraction and reset_time (ISO; absent
// while the bucket is untouched, which the window length then bounds). Bridge's Antigravity turns
// run Gemini models (AGY_MODEL is an orchestrator over Gemini 4 Neon + Hydrogen), so only groups
// whose name mentions Gemini count; the separate "Claude and GPT models" group does not gate them.
const antigravityWindowMinutes = { weekly: 10_080, "5h": 300 };

function windowMinutesFor(window) {
  if (Object.hasOwn(antigravityWindowMinutes, window)) return antigravityWindowMinutes[window];
  const match = String(window ?? "").match(/^(\d+)\s*([hd])$/i);
  if (!match) return null;
  return Number(match[1]) * (match[2].toLowerCase() === "h" ? 60 : 1440);
}

export function parseAntigravityUsage(result) {
  if (!result || typeof result !== "object") throw new Error("agy usage returned no JSON object");
  if (result.num_turns !== 0 || (result.conversation_id ?? "") !== "") {
    const error = new Error("agy usage did not return a zero-turn result; automatic quota probing was disabled");
    error.permanent = true;
    throw error;
  }
  if (result.status !== "SUCCESS") throw new Error(`agy usage status ${String(result.status).slice(0, 80)}`);
  const groups = (result.command?.data?.groups ?? []).filter(group => /gemini/i.test(String(group?.name ?? "")));
  if (!groups.length) throw new Error("agy usage reported no Gemini model group");
  const windows = {};
  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      const fraction = Number(bucket?.remaining_fraction);
      if (bucket?.remaining_fraction === null || bucket?.remaining_fraction === undefined || !Number.isFinite(fraction)) continue;
      const resetsAt = Date.parse(bucket.reset_time ?? "");
      const name = String(bucket.id || `${group.name}:${bucket.window ?? bucket.name ?? "window"}`);
      windows[name] = {
        remainingPercent: Math.min(1, Math.max(0, fraction)) * 100,
        windowMinutes: windowMinutesFor(bucket.window),
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
        resetsText: null,
      };
    }
  }
  return { provider: "antigravity", source: "agy_usage_command", windows };
}

export function collectAntigravityQuota({ command = providerPaths.antigravity, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ["usage", "--json"], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`${command} usage timed out`)), timeoutMs);
    child.on("error", error => finish(error));
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 1_048_576) finish(new Error(`${command} usage response was too large`));
    });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", code => {
      if (settled) return;
      const detail = String(stderr || stdout).trim().replace(/\s+/g, " ").slice(0, 200);
      if (code !== 0) return finish(new Error(`${command} usage exited ${code}${detail ? `: ${detail}` : ""}`));
      let result;
      // One JSON object; take the last line that parses in case anything is printed before it.
      for (const line of [stdout.trim(), ...stdout.trim().split("\n").reverse()]) {
        try { result = JSON.parse(line); break; } catch {}
      }
      if (result === undefined) return finish(new Error(`${command} usage printed no JSON${detail ? `: ${detail}` : ""}`));
      try { finish(null, parseAntigravityUsage(result)); } catch (error) { finish(error); }
    });
  });
}

export const priority = ["claude", "antigravity", "codex"];
export const handoffThreshold = 3;
export const providerPaths = {
  claude: process.env.BRIDGE_LLM_COLLAB_CLAUDE || "claude",
  antigravity: process.env.BRIDGE_LLM_COLLAB_AGY || "agy",
  codex: process.env.BRIDGE_LLM_COLLAB_CODEX || "codex",
};
const state = process.env.BRIDGE_COLLABORATION_DIR;
const maxAgeMs = 60_000;

// Quota readings (user decision 2026-11-30): a failed probe does not erase what we knew. Every
// successful reading is kept in the state file with its windows and each window's reset time; while
// a window has not reached its reset time, its remaining percentage still counts toward the applicable
// handoff threshold (usage within a window only grows until it resets, so the old reading is an
// upper bound on what is left). Only when no window of the last reading is still current, or no
// reading ever succeeded, is the quota unknown; unknown keeps the old behaviour (the turn may
// start) but says so in the status and in the provider wrapper's log line.
const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function zoneParts(ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(ms)).map(part => [part.type, Number(part.value)]));
  return { year: parts.year, month: parts.month - 1, day: parts.day, hour: parts.hour % 24, minute: parts.minute, second: parts.second };
}

function zonedTime({ year, month, day, hour, minute }, timeZone) {
  // Wall-clock time in timeZone -> epoch ms (two passes settle DST offsets).
  const wall = Date.UTC(year, month, day, hour, minute);
  let epoch = wall;
  for (let pass = 0; pass < 2; pass += 1) {
    const seen = zoneParts(epoch, timeZone);
    epoch += wall - Date.UTC(seen.year, seen.month, seen.day, seen.hour, seen.minute, seen.second);
  }
  return epoch;
}

// Claude's /usage gives reset times only as text, for example "Nov 30 at 9pm (America/Los_Angeles)",
// "Dec 5, 2026 at 2:30pm (Europe/Berlin)" or "9pm (UTC)". Returns epoch ms, or null if unparseable.
export function parseResetText(text, observedAt = Date.now()) {
  const match = String(text ?? "").trim().match(
    /^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?$/i,
  );
  if (!match) return null;
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem, zone] = match;
  const timeZone = zone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  let today;
  try { today = zoneParts(observedAt, timeZone); } catch { return null; }
  if (!monthName) {
    let at = zonedTime({ ...today, hour, minute }, timeZone);
    if (at <= observedAt) at = zonedTime({ ...zoneParts(observedAt + 86_400_000, timeZone), hour, minute }, timeZone);
    return at;
  }
  const month = months[monthName.toLowerCase()];
  const day = Number(dayText);
  if (month === undefined || day < 1 || day > 31) return null;
  if (yearText) return zonedTime({ year: Number(yearText), month, day, hour, minute }, timeZone);
  let at = zonedTime({ year: today.year, month, day, hour, minute }, timeZone);
  // A reset is never far in the past; "Jan 2" read on Dec 30 means next year.
  if (at < observedAt - 86_400_000) at = zonedTime({ year: today.year + 1, month, day, hour, minute }, timeZone);
  return at;
}

// One reading's windows with the time each stops being current: the earlier of the reported reset
// and observedAt + window length (a window cannot reset later than one window length after any
// moment inside it), so an unparseable reset text still expires.
function readingWindow(name, window, observedAt) {
  if (!Number.isFinite(window?.remainingPercent)) return null;
  const candidates = [];
  if (Number.isFinite(window.resetsAt)) candidates.push(window.resetsAt < 1e12 ? window.resetsAt * 1000 : window.resetsAt);
  else if (window.resetsText) {
    const parsed = parseResetText(window.resetsText, observedAt);
    if (parsed !== null) candidates.push(parsed);
  }
  if (Number.isFinite(window.windowMinutes) && window.windowMinutes > 0) candidates.push(observedAt + window.windowMinutes * 60_000);
  return { name, remainingPercent: window.remainingPercent, resetsAt: candidates.length ? Math.min(...candidates) : null };
}

// Per-model windows (Claude's "Current week (Fable)", as observation.modelWindows.fable) are kept apart: they gate
// only that model's turns (quotaFor(provider, { model })), never the provider's other models (2026-12-13).
export function readingFromObservation(observation, observedAt) {
  const windows = Object.entries(observation?.windows ?? {}).map(([name, window]) => {
    const entry = readingWindow(name, window, observedAt);
    if (entry && observation.provider === "antigravity") entry.windowMinutes = window.windowMinutes;
    return entry;
  }).filter(Boolean);
  if (!windows.length) return null;
  const modelWindows = {};
  for (const [model, window] of Object.entries(observation?.modelWindows ?? {})) {
    const entry = readingWindow(`week (${model})`, window, observedAt);
    if (entry) modelWindows[model.toLowerCase()] = [entry];
  }
  return Object.keys(modelWindows).length ? { observedAt, windows, modelWindows } : { observedAt, windows };
}

// The model family whose own windows gate a turn: "fable" for any Fable model id, else null.
export function quotaModelFamily(model) {
  return typeof model === "string" && /fable/i.test(model) ? "fable" : null;
}

function statusFrom(remainingPercent) {
  return remainingPercent === null ? "unknown" : remainingPercent <= handoffThreshold ? "handoff" : "ready";
}

// Quota from the last successful reading at time now: the windows that have not reset yet (with model, also that
// model family's own windows).
export function quotaFromReading(reading, now, model = null) {
  const scoped = model ? (reading?.modelWindows?.[model] ?? []) : [];
  const current = [...(reading?.windows ?? []), ...scoped].filter(window => Number.isFinite(window.resetsAt) && window.resetsAt > now);
  if (!current.length) return null;
  return {
    remainingPercent: Math.min(...current.map(window => window.remainingPercent)),
    readingAt: reading.observedAt,
    validUntil: Math.min(...current.map(window => window.resetsAt)),
  };
}

function evaluate(provider, record, now, model = null) {
  const base = { provider, checkedAt: record.checkedAt, disabled: Boolean(record.disabled), lastReading: record.lastReading ?? null };
  if (model) base.model = model;
  if (record.error) base.error = record.error;
  if (provider === "antigravity" && record.lastReading) {
    const current = record.lastReading.windows.filter(w => w.resetsAt > now);
    if (current.length) {
      // Earlier caches kept bucket IDs but dropped durations.
      const duration = w => w.windowMinutes ?? windowMinutesFor(w.name.split(/[-:]/).pop());
      const threshold = w => {
        const minutes = duration(w);
        if (minutes === antigravityWindowMinutes["5h"]) return 5;
        if (minutes === antigravityWindowMinutes.weekly) return 2;
        return handoffThreshold;
      };
      const low = current.find(w => w.remainingPercent <= threshold(w));
      return {
        ...base, source: record.source === "live" ? "live" : "last-reading",
        status: low ? "handoff" : "ready",
        remainingPercent: low?.remainingPercent ?? Math.min(...current.map(w => w.remainingPercent)),
        bothWindowsCurrent: Object.values(antigravityWindowMinutes).every(m => current.some(w => duration(w) === m)),
        handoffWindow: low?.name ?? null,
        readingAt: record.lastReading.observedAt,
        validUntil: Math.min(...current.map(w => w.resetsAt)),
      };
    }
  } else if (record.source === "live") {
    const scoped = model ? quotaFromReading(record.lastReading, now, model) : null;
    const remainingPercent = scoped ? scoped.remainingPercent : record.remainingPercent;
    return { ...base, status: statusFrom(remainingPercent), remainingPercent, source: "live", readingAt: record.lastReading?.observedAt ?? record.checkedAt };
  }
  const fallback = quotaFromReading(record.lastReading, now, model);
  if (fallback) {
    return { ...base, status: statusFrom(fallback.remainingPercent), remainingPercent: fallback.remainingPercent, source: "last-reading", readingAt: fallback.readingAt, validUntil: fallback.validUntil };
  }
  return {
    ...base, status: "unknown", remainingPercent: null, source: "none",
    unknownReason: record.lastReading ? "every window of the last successful reading has passed its reset time" : "no quota reading has ever succeeded",
  };
}

async function writeState(file, record) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(record) + "\n", { mode: 0o600 });
  await rename(tmp, file);
}

// model: a model family with its own windows ("fable"): the result then counts those windows too.
export async function quotaFor(provider, { collectors, now: nowMs, model = null } = {}) {
  const collector = (collectors ?? await externalQuotaCollectors())[provider];
  if (!collector) {
    try {
      if (provider !== "antigravity") return { provider, status: "unknown", remainingPercent: null, source: "none", unknownReason: "no quota collector for this provider" };
      const recent = JSON.parse(await readFile(join(state, "agy-recent-success.json"), "utf8"));
      if ((nowMs ?? Date.now()) - recent.at < maxAgeMs) return { provider, status: "ready", remainingPercent: null, source: "recent-success" };
    } catch {}
    return { provider, status: "unknown", remainingPercent: null, source: "none", unknownReason: "no quota collector for this provider" };
  }
  const file = join(state, `quota-${provider}.json`);
  let previous;
  try { previous = JSON.parse(await readFile(file, "utf8")); } catch {}
  const now = nowMs ?? Date.now();
  // Records written before last readings were kept have no lastReading; they count as never read.
  const lastReading = previous?.lastReading ?? null;
  if (previous && now - previous.checkedAt < maxAgeMs) {
    // A fresh record from before readings were kept (no source) was a live probe result.
    const cached = previous.source ? previous : { ...previous, source: Number.isFinite(previous.remainingPercent) ? "live" : "fallback" };
    return evaluate(provider, cached, now, model);
  }

  let disabled = Boolean(previous?.disabled);
  let record;
  if (!disabled) {
    try {
      const observation = await collector({ command: providerPaths[provider], timeoutMs: 5000 });
      const reading = readingFromObservation(observation, now);
      if (!reading) throw new Error("the quota probe returned no usage window");
      record = { checkedAt: now, disabled, source: "live", remainingPercent: Math.min(...reading.windows.map(window => window.remainingPercent)), lastReading: reading };
    } catch (error) {
      disabled = error.permanent === true;
      record = { checkedAt: now, disabled, source: "fallback", lastReading, error: String(error?.message || error).slice(0, 240) };
    }
  } else {
    record = { checkedAt: now, disabled, source: "fallback", lastReading, error: "quota probing is disabled after an unsafe response" };
  }
  const result = evaluate(provider, record, now);
  await writeState(file, { ...result, source: record.source === "live" ? "live" : result.source });
  return model ? evaluate(provider, record, now, model) : result;
}

// Scheduler chain (user decision 2026-12-20). The scheduler is data: an ordered list of entries of one
// shape ({ name, reserve, quota: { source, provider }, route, ... }) read from the file named by
// llm-collab.json "scheduler" (BRIDGE_LLM_COLLAB_SCHEDULER_CONFIG) on every call, so editing it changes
// team_status.scheduler at once. The first entry whose provider quota is above its reserve wins; an entry
// above `current` must clear reserve + hysteresis; unknown quota counts as above the reserve. With every
// entry at or below its reserve the last one is used and `exhausted` is set. No entry is special.
export function loadSchedulerConfig(file = process.env.BRIDGE_LLM_COLLAB_SCHEDULER_CONFIG) {
  if (!file) return { config: null, error: "no scheduler config (llm-collab.json \"scheduler\")" };
  try {
    const config = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(config.schedulers) || !config.schedulers.length) throw new Error("schedulers must be a non-empty list");
    return { config, error: null };
  } catch (error) {
    return { config: null, error: `${file}: ${error.message}` };
  }
}

// Lowest remaining percentage over the windows that have not reset yet (null when unknown).
export function minimumRemaining(quota, now = Date.now()) {
  if (!quota || quota.status === "unknown") return null;
  const current = (quota.lastReading?.windows ?? []).filter(w => Number.isFinite(w.resetsAt) && w.resetsAt > now && Number.isFinite(w.remainingPercent));
  if (current.length) return Math.min(...current.map(w => w.remainingPercent));
  return Number.isFinite(quota.remainingPercent) ? quota.remainingPercent : null;
}

export function schedulerChoice(quotas, config, { current = null, now = Date.now() } = {}) {
  const chain = Array.isArray(config?.schedulers) ? config.schedulers.filter(e => e && typeof e.name === "string") : [];
  if (!chain.length) return { name: null, route: null, exhausted: false, chain: [] };
  const position = chain.findIndex(entry => entry.name === current);
  const hysteresis = Number(config.hysteresis ?? 0) || 0;
  const rows = chain.map((entry, index) => {
    const source = entry.quota?.source ?? "none";
    const provider = entry.quota?.provider ?? null;
    const observed = source === "llm-collab" ? quotas.find(q => q.provider === provider) : null;
    const remainingPercent = minimumRemaining(observed, now);
    const reserve = Number(entry.reserve ?? 0) || 0;
    const bar = reserve + (position >= 0 && index < position ? hysteresis : 0);
    const eligible = remainingPercent === null || remainingPercent > bar;
    return { name: entry.name, label: entry.label ?? entry.name, provider, reserve, bar, remainingPercent, source: observed?.source ?? source, eligible };
  });
  const pick = rows.find(row => row.eligible) ?? rows.at(-1);
  const route = chain.find(entry => entry.name === pick.name).route;
  return { name: pick.name, route: route ? structuredClone(route) : null, exhausted: !rows.some(row => row.eligible), chain: rows };
}

// Native coordinators consume this route. Never rewrite a delegated review or work seat.
export function schedulerRoute(quotas, config = loadSchedulerConfig().config, options) {
  return schedulerChoice(quotas, config, options).route;
}

export async function teamStatus({ currentScheduler = null } = {}) {
  const quotas = await Promise.all(priority.map(provider => quotaFor(provider)));
  // Fable (claude-fable-5-2, provider claude with models.claude) is gated by its own weekly window as well.
  const claude = quotas.find(entry => entry.provider === "claude");
  if (claude?.lastReading?.modelWindows?.fable) {
    const fable = await quotaFor("claude", { model: "fable" });
    claude.models = { fable: { status: fable.status, remainingPercent: fable.remainingPercent, source: fable.source } };
  }
  const { config, error: schedulerConfigError } = loadSchedulerConfig();
  const choice = schedulerChoice(quotas, config, { current: currentScheduler });
  return {
    thresholdPercent: handoffThreshold,
    scheduler: choice.route,
    schedulerName: choice.name,
    schedulerExhausted: choice.exhausted,
    schedulerChain: choice.chain,
    ...(schedulerConfigError ? { schedulerConfigError } : {}),
    coordinatorPriority: priority,
    coordinatorCandidate: (quotas.find(entry => entry.status === "ready") ?? quotas.find(entry => entry.status === "unknown"))?.provider ?? null,
    quotas,
    executors: [await localWorkerStatus()],
    note: "Unknown quota is not proof of eligibility. Confirm availability or let the bridge handle a verified provider failure. source last-reading means the latest probe failed and the most recent successful reading is used until its window resets. executors: the local worker (provider local) has no external quota; holder.pid identifies the busy slot. It is unavailable while occupied, while gpu-lock holds or queues an exclusive share or llama-swap is paused (use Claude Sonnet then).",
  };
}

// ---- the local worker (provider "local", llm-serving platform/agent-bridge/local-worker): an L1 executor on a model
// this machine's llama-swap serves. No external quota; availability and the shared GPU headroom come from a
// read-only `gpu-lock status` (about 0.1-1 s).
export const executors = ["local"];
export const localWorkerPaths = {
  gpuLock: process.env.LOCAL_WORKER_GPU_LOCK || join(process.env.HOME || "", "llm-serving/bin/gpu-lock"),
};

export function parseGpuLockStatus(text) {
  const lines = String(text ?? "").split("\n");
  let pool = null;
  let headroom = null;
  let residentModels = null;
  const holders = {};
  const queue = [];
  const reasons = [];
  let paused = false;
  for (const line of lines) {
    const total = line.match(/^(?:free \(\d+|reserved \d+) of (\d+) MB/);
    if (total) pool = Number(total[1]);
    const holder = line.match(/^ {2}([A-Za-z0-9_.]+): (\d+) MB/);
    if (holder) holders[holder[1]] = Number(holder[2]);
    if (line.startsWith("queue:")) {
      for (const entry of line.slice(6).trim().split(/\s+/).filter(Boolean)) {
        const ticket = entry.match(/^([^=]+)=(\d+)MB/);
        if (ticket) queue.push({ name: ticket[1], mb: Number(ticket[2]) });
      }
    }
    const resident = line.match(/^resident: .* at most (\d+) MB/);
    if (resident) headroom = Number(resident[1]);
    // "resident: <id>[,<id>...] <MB> MB; ..." (gpu-lock status)
    const names = line.match(/^resident: (\S+) \d+ MB/);
    if (names) residentModels = names[1].split(",").filter(Boolean);
    if (/^llama-swap: (paused for the holders|PAUSED)/.test(line)) paused = true;
  }
  if (pool === null) return { readable: false, available: false, reasons: ["gpu-lock status was not readable"], pool: null, headroom: null, residentModels: null };
  for (const [name, mb] of Object.entries(holders)) if (mb >= pool) reasons.push(`exclusive gpu-lock share held by ${name}`);
  for (const ticket of queue) if (ticket.mb >= pool) reasons.push(`exclusive gpu-lock request queued by ${ticket.name}`);
  if (paused) reasons.push("llama-swap is paused");
  return { readable: true, available: reasons.length === 0, reasons, pool, headroom: headroom ?? pool, residentModels };
}

export async function localWorkerStatus(options) {
  const status = await gpuStatus(options);
  try {
    const owner = holder();
    if (!owner) return status;
    return { ...status, status: "unavailable", holder: owner, reasons: [busy, ...status.reasons] };
  } catch {
    return { ...status, status: "unavailable", reasons: ["Cannot inspect local worker slot", ...status.reasons] };
  }
}

function gpuStatus({ command = localWorkerPaths.gpuLock, timeoutMs = 10_000 } = {}) {
  return new Promise(resolve => {
    const base = { provider: "local", quota: "local (no external quota)", remainingPercent: null, source: "gpu-lock status" };
    let child;
    try { child = spawn(command, ["status"], { stdio: ["ignore", "pipe", "ignore"] }); }
    catch (error) { resolve({ ...base, status: "unavailable", reasons: [`gpu-lock not runnable: ${error.message}`] }); return; }
    let stdout = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.on("error", error => { clearTimeout(timer); resolve({ ...base, status: "unavailable", reasons: [`gpu-lock not runnable: ${error.message}`] }); });
    child.on("close", () => {
      clearTimeout(timer);
      const parsed = parseGpuLockStatus(stdout);
      resolve({ ...base, status: parsed.available ? "ready" : "unavailable", reasons: parsed.reasons, poolMb: parsed.pool, headroomMb: parsed.headroom, residentModels: parsed.residentModels });
    });
  });
}

export async function rememberAntigravitySuccess() {
  const file = join(state, "agy-recent-success.json");
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ at: Date.now() }) + "\n", { mode: 0o600 });
  await rename(temporary, file);
}

// Complex feature review: Astra high, Opus high and Neon high each have one ballot.
// Scheduler and main-window receipts do not vote. Keep the latest ballot per provider,
// including any model family mark for separate quota windows. Local never votes.
export function voteOutcome(turns, options) {
  const ballots = new Map();
  for (const turn of turns ?? []) {
    if (!priority.includes(turn.agent) || typeof turn.message !== "string") continue;
    const line = turn.message.split("\n").findLast(value => value.startsWith("VOTE:"));
    if (!line) continue;
    const routing = turn.metadata?.modelRouting;
    const family = turn.agent === "claude" ? quotaModelFamily(routing?.model ?? routing?.requestedModel ?? turn.model) : null;
    try {
      const ballot = JSON.parse(line.slice(5));
      if (Object.hasOwn(options, ballot.choice) && typeof ballot.reason === "string" && ballot.reason.trim()) {
        ballots.set(turn.agent, { voter: turn.agent, choice: ballot.choice, reason: ballot.reason.slice(0, 3000), turn: turn.number, ...(family ? { model: family } : {}) });
      }
    } catch {}
  }
  const votes = [...ballots.values()];
  const counts = Object.fromEntries(Object.keys(options).map(key => [key, 0]));
  for (const vote of votes) counts[vote.choice] += 1;
  const winner = Object.keys(counts).find(key => counts[key] >= 2 && counts[key] > votes.length / 2) ?? null;
  return { winner, votes, counts };
}

export async function latestHandoff(id) {
  if (!/^bridge-[0-9a-f-]+$/.test(id)) return null;
  try {
    return JSON.parse(await readFile(join(state, "handoffs", id, "latest.json"), "utf8"));
  } catch { return null; }
}

export async function exportHandoff(view, { summary, next, notes = [] }) {
  if (!/^bridge-[0-9a-f-]+$/.test(view.id)) throw new Error("Invalid collaboration ID.");
  const directory = join(state, "handoffs", view.id, randomUUID());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const provider of priority) {
    const turns = (view.turns ?? []).filter(turn => turn.agent === provider);
    const content = turns.map(turn => `## 回合 ${turn.number ?? "?"}\n\n${turn.message ?? ""}`).join("\n\n");
    await writeFile(join(directory, `${provider}.md`), `# ${provider} 交接\n\n${content || "账本无已完成的回合。"}\n`, { mode: 0o600 });
  }
  const subagents = [];
  for (const [index, note] of notes.entries()) {
    const file = `subagent-${index + 1}.md`;
    await writeFile(join(directory, file), `# ${note.name} 交接\n\n${note.notes}\n`, { mode: 0o600 });
    subagents.push(`- [${note.name}](${file})`);
  }
  const manifest = join(directory, "HANDOFF.md");
  await writeFile(manifest, [
    `# 交接 ${view.id}`,
    `工作区 ${view.workspace}\n\n任务状态 ${view.status}`,
    `## 当前进展\n\n${summary}`,
    `## 下一步\n\n${next}`,
    `## 任务的完整记录\n\n${view.task ?? ""}`,
    "## 各方记录\n\n" + priority.map(p => `- [${p}](${p}.md)`).concat(subagents).join("\n"),
  ].join("\n\n") + "\n", { mode: 0o600 });
  const result = { task: view.id, document: manifest, directory };
  const index = join(state, "handoffs", view.id, "latest.json");
  const temporary = `${index}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(result) + "\n", { mode: 0o600 });
  await rename(temporary, index);
  return result;
}
