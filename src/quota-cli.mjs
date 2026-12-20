// `llm-collab --quota`: one JSON object with every provider's quota observation and the scheduler chain
// decision (the same evaluation as team_status), for schedulers outside an MCP client (sched quota).
import { priority, quotaFor, loadSchedulerConfig, schedulerChoice, minimumRemaining } from "./team.mjs";

const current = process.env.LLM_COLLAB_CURRENT_SCHEDULER || null;
const now = Date.now();
const quotas = await Promise.all(priority.map(provider => quotaFor(provider)));
const providers = {};
for (const quota of quotas) {
  const windows = (quota.lastReading?.windows ?? []).filter(w => Number.isFinite(w.resetsAt) && w.resetsAt > now);
  providers[quota.provider] = {
    status: quota.status,
    remainingPercent: minimumRemaining(quota, now),
    source: quota.source,
    windows: windows.map(({ name, remainingPercent, resetsAt }) => ({ name, remainingPercent, resetsAt })),
    ...(quota.readingAt ? { readingAt: quota.readingAt } : {}),
    ...(quota.unknownReason ? { unknownReason: quota.unknownReason } : {}),
    ...(quota.error ? { error: quota.error } : {}),
  };
}
const { config, error } = loadSchedulerConfig();
const choice = schedulerChoice(quotas, config, { current, now });
process.stdout.write(JSON.stringify({
  observedAt: now, providers,
  scheduler: choice.route, schedulerName: choice.name, schedulerExhausted: choice.exhausted, schedulerChain: choice.chain,
  ...(error ? { schedulerConfigError: error } : {}),
}) + "\n");
