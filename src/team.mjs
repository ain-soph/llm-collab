import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let collectorsPromise;
function externalQuotaCollectors() {
  if (!collectorsPromise) {
    collectorsPromise = process.env.BRIDGE_RUNTIME_ROOT
      ? import(pathToFileURL(join(process.env.BRIDGE_RUNTIME_ROOT, "src/provider-quota.mjs")).href)
        .then(module => ({ claude: module.collectClaudeQuota, codex: module.collectCodexQuota }))
        .catch(() => ({}))
      : Promise.resolve({});
  }
  return collectorsPromise;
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

export async function quotaFor(provider) {
  const collector = (await externalQuotaCollectors())[provider];
  if (!collector) {
    try {
      if (provider !== "antigravity") return { provider, status: "unknown", remainingPercent: null };
      const recent = JSON.parse(await readFile(join(state, "agy-recent-success.json"), "utf8"));
      if (Date.now() - recent.at < maxAgeMs) return { provider, status: "ready", remainingPercent: null };
    } catch {}
    return { provider, status: "unknown", remainingPercent: null };
  }
  const file = join(state, `quota-${provider}.json`);
  let previous;
  try { previous = JSON.parse(await readFile(file, "utf8")); } catch {}
  const now = Date.now();
  if (previous && now - previous.checkedAt < maxAgeMs) return previous;

  let remainingPercent = null;
  let disabled = Boolean(previous?.disabled);
  if (!disabled) {
    try {
      const observation = await collector({ command: providerPaths[provider], timeoutMs: 5000 });
      const percentages = Object.values(observation.windows ?? {}).map(window => window?.remainingPercent).filter(Number.isFinite);
      if (percentages.length) remainingPercent = Math.min(...percentages);
    } catch (error) {
      disabled = error.permanent === true;
    }
  }
  const status = remainingPercent === null ? "unknown" : remainingPercent <= handoffThreshold ? "handoff" : "ready";
  const result = { provider, status, remainingPercent, checkedAt: now, disabled };
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(result) + "\n", { mode: 0o600 });
  await rename(tmp, file);
  return result;
}

export async function teamStatus() {
  const quotas = await Promise.all(priority.map(quotaFor));
  return {
    thresholdPercent: handoffThreshold,
    coordinatorPriority: priority,
    coordinatorCandidate: (quotas.find(entry => entry.status === "ready") ?? quotas.find(entry => entry.status === "unknown"))?.provider ?? null,
    quotas,
    note: "Unknown quota is not proof of eligibility. Confirm availability or let the bridge handle a verified provider failure.",
  };
}

export async function rememberAntigravitySuccess() {
  const file = join(state, "agy-recent-success.json");
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ at: Date.now() }) + "\n", { mode: 0o600 });
  await rename(temporary, file);
}

export function voteOutcome(turns, options) {
  const ballots = new Map();
  for (const turn of turns ?? []) {
    if (!priority.includes(turn.agent) || typeof turn.message !== "string") continue;
    const line = turn.message.split("\n").findLast(value => value.startsWith("VOTE:"));
    if (!line) continue;
    try {
      const ballot = JSON.parse(line.slice(5));
      if (Object.hasOwn(options, ballot.choice) && typeof ballot.reason === "string" && ballot.reason.trim()) {
        ballots.set(turn.agent, { voter: turn.agent, choice: ballot.choice, reason: ballot.reason.slice(0, 3000), turn: turn.number });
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
