// Rotation signal (user decision 2026-12-20): a collaboration that keeps being continued grows one huge provider context
// (single Codex collaborations reached 12–21M cumulative tokens). get_collaboration and continue_collaboration add a
// warning once the collaboration's cumulative tokens (Bridge's usage.<agent>.tokens, summed) or its continue count
// (Bridge's runSequence − 1) reach the configured thresholds. A warning only: nothing is refused.

export const DEFAULT_ROTATION_TOKENS = 3_000_000;
export const DEFAULT_ROTATION_CONTINUES = 3;
export const ROTATE_MESSAGE = "rotate: start a new collaboration from the latest checkpoint instead of continuing";

// A threshold from the environment: a non-negative integer, 0 disables that part; anything else keeps the default.
function threshold(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

export function rotationThresholds(env = process.env) {
  return {
    tokens: threshold(env.BRIDGE_ROTATION_TOKENS, DEFAULT_ROTATION_TOKENS),
    continues: threshold(env.BRIDGE_ROTATION_CONTINUES, DEFAULT_ROTATION_CONTINUES),
  };
}

// Cumulative tokens and continues of a Bridge collaboration view (compact or full). Either is null when the view does
// not carry it (usage is recorded per provider; agy reports 0).
export function collaborationLoad(view) {
  const entries = view?.usage && typeof view.usage === "object" ? Object.values(view.usage) : [];
  const counted = entries.filter(entry => Number.isFinite(entry?.tokens));
  const tokens = counted.length ? counted.reduce((sum, entry) => sum + entry.tokens, 0) : null;
  const continues = Number.isInteger(view?.runSequence) && view.runSequence >= 1 ? view.runSequence - 1 : null;
  return { tokens, continues };
}

// null below both thresholds; otherwise the advice object added to the tool result as rotationAdvice.
export function rotationAdvice(view, thresholds = rotationThresholds()) {
  const { tokens, continues } = collaborationLoad(view);
  const reasons = [];
  if (thresholds.tokens > 0 && tokens !== null && tokens >= thresholds.tokens) {
    reasons.push(`cumulative ${tokens.toLocaleString("en-US")} tokens >= ${thresholds.tokens.toLocaleString("en-US")}`);
  }
  if (thresholds.continues > 0 && continues !== null && continues >= thresholds.continues) {
    reasons.push(`${continues} continues >= ${thresholds.continues}`);
  }
  if (!reasons.length) return null;
  return {
    rotate: true,
    message: `${ROTATE_MESSAGE} (${reasons.join("; ")}).`,
    tokens, continues,
    thresholds: { tokens: thresholds.tokens, continues: thresholds.continues },
  };
}

// Adds rotationAdvice to a forwarded result: a structuredContent field and a leading text line. Error results and
// results without a view pass unchanged.
export function withRotationAdvice(result, advice) {
  if (!advice || result?.isError || !result?.structuredContent) return result;
  return {
    ...result,
    structuredContent: { ...result.structuredContent, rotationAdvice: advice },
    content: [{ type: "text", text: `WARNING ${advice.message}` }, ...(result.content ?? [])],
  };
}
