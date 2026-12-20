// Parked tasks (user decision 2026-12-20, after bridge-c0f66ec4 burned ~2.09M tokens in four blocked turns
// on a build slot that was busy for a few minutes). A collaboration whose latest handoff has outcome "blocked"
// is parked: it resumes only on a real wake signal (a marker, a process exit, an event), so
// continue_collaboration needs a wakeReason and is refused for the first minutes after the blocked handoff.
// Circuit breaker: two consecutive blocked handoffs without a commit stop automatic continuation; the
// coordinator escalates once, and a continuation then needs resetBreaker: true as well.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const DEFAULT_PARK_MINUTES = 10;

export function parkMinutes(env = process.env) {
  const value = Number(env.BRIDGE_PARK_MIN_MINUTES);
  return env.BRIDGE_PARK_MIN_MINUTES !== undefined && String(env.BRIDGE_PARK_MIN_MINUTES).trim() !== ""
    && Number.isFinite(value) && value >= 0 ? value : DEFAULT_PARK_MINUTES;
}

// The Bridge's handoff list from its state file (active, then archived).
export async function readHandoffs(id, directory = process.env.BRIDGE_COLLABORATION_DIR) {
  if (!directory || !/^bridge-[0-9a-f-]+$/.test(id ?? "")) return null;
  for (const file of [join(directory, `${id}.json`), join(directory, "archive", `${id}.json`)]) {
    try {
      const state = JSON.parse(await readFile(file, "utf8"));
      return Array.isArray(state.handoffs) ? state.handoffs : [];
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
    }
  }
  return null;
}

const committed = handoff => typeof handoff?.commit === "string" && /^[0-9a-f]{7,40}$/i.test(handoff.commit);

// null unless the latest handoff is blocked.
export function parkStatus(handoffs, now = Date.now()) {
  const last = Array.isArray(handoffs) ? handoffs.at(-1) : null;
  if (!last || last.outcome !== "blocked") return null;
  let streak = 0;
  for (let index = handoffs.length - 1; index >= 0; index -= 1) {
    if (handoffs[index]?.outcome !== "blocked" || committed(handoffs[index])) break;
    streak += 1;
  }
  const blockedAt = Date.parse(last.recordedAt);
  return {
    parked: true,
    blocker: typeof last.summary === "string" ? last.summary.slice(0, 500) : null,
    remaining: Array.isArray(last.remaining) ? last.remaining.slice(0, 10) : [],
    blockedAt: Number.isFinite(blockedAt) ? new Date(blockedAt).toISOString() : null,
    minutesSinceBlocked: Number.isFinite(blockedAt) ? Math.max(0, (now - blockedAt) / 60_000) : null,
    blockedStreak: streak,
    breaker: streak >= 2,
  };
}

// An error message when continue_collaboration must be refused, else null.
export function continueGate(park, { wakeReason, resetBreaker } = {}, { minutes = parkMinutes() } = {}) {
  if (!park) return null;
  const reason = typeof wakeReason === "string" ? wakeReason.trim() : "";
  const blocker = park.blocker ? ` Blocker: ${park.blocker}` : "";
  if (!reason) {
    return `Parked: the latest handoff is outcome "blocked".${blocker} Continue only on a real wake signal (a marker, a process exit or an event) and name it in wakeReason. Short waits (build slot, compile lock, disk queue) belong inside the worker's turn, not in a handoff.`;
  }
  if (park.minutesSinceBlocked !== null && park.minutesSinceBlocked < minutes) {
    return `Parked ${park.minutesSinceBlocked.toFixed(1)} min ago (minimum ${minutes} min before a continuation).${blocker} Wait for the wake signal instead of continuing at once.`;
  }
  if (park.breaker && resetBreaker !== true) {
    return `Circuit breaker: ${park.blockedStreak} consecutive blocked handoffs without a commit.${blocker} Stop continuing automatically and escalate once to the user or main window; after the blocker is resolved, continue with wakeReason and resetBreaker: true.`;
  }
  return null;
}

// Added to get_collaboration results of parked collaborations.
export function parkAdvice(park) {
  if (!park) return null;
  return {
    ...park,
    message: park.breaker
      ? `circuit breaker: ${park.blockedStreak} consecutive blocked handoffs without a commit; do not continue automatically, escalate once`
      : "parked: continue only on a real wake signal, with wakeReason",
  };
}
